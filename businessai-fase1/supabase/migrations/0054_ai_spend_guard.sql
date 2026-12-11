-- STAGING-GATE: approval required (Staging only: never part of the Production plan)
-- =====================================================================
-- 0054 · AI spend guard of the Preview (Staging) — server side, in the database
--
-- Every real call of BusinessAI Preview to the Anthropic API goes through this
-- guard (src/lib/intelligence/spend-guard.ts): the server RESERVES the
-- worst-case cost BEFORE the call and SETTLES the real cost after it.
--
--   * Cap: US$4.50 accumulated (cap_nanos, 1 USD = 1e9). A CHECK constraint
--     keeps it ≤ 4.50: raising it needs a new migration, not an UPDATE.
--   * Reservations and spend live in this table: they survive restarts and
--     are shared by every server instance. ai_spend_reserve locks the single
--     state row (FOR UPDATE), so concurrent reservations are serialized and
--     the sum spent + reserved can never exceed the cap.
--   * A reservation not settled within 15 minutes (a crashed instance) is
--     charged IN FULL ('expired'): an unknown outcome never frees budget.
--   * Only models in allowed_models (set by the owner; EMPTY at creation:
--     nothing is called until the owner approves models) are reserved.
--   * A real cost above its reservation stops the guard ('unsafe');
--     only the owner resumes it (ba_private.ai_spend_resume).
--   * Every attempt is logged: company, user, turn, model requested and
--     served, reservation, cost, tokens, outcome (refusals included).
--
-- Callable only by the server (service_role); anon / authenticated have no
-- access. The tables are in ba_private (not exposed by the API).
-- Refuses to run on a database without the Staging marker (ba_meta.environment
-- = 'staging'): it can never be applied to Production by mistake.
-- Rollback: supabase/rollback/0054_rollback.sql (refuses while spend is recorded).
-- =====================================================================
begin;
set local lock_timeout = '5s';

do $$
begin
  -- (the table is checked first: a query on a missing table would fail with an unclear message)
  if to_regclass('ba_meta.environment') is null then
    raise exception 'BA0054: Staging only (no ba_meta.environment marker: this is not Staging); never applied to Production';
  end if;
  if not exists (select 1 from ba_meta.environment where name = 'staging') then
    raise exception 'BA0054: Staging only (ba_meta.environment is not ''staging''); never applied to Production';
  end if;
  if to_regclass('public.account_deletion_requests') is null then
    raise exception 'BA0054: requires 0001–0045 (0045_platform_stabilization)';
  end if;
end $$;

create schema if not exists ba_private;

create table if not exists ba_private.ai_spend_state (
  id smallint primary key default 1 check (id = 1),
  cap_nanos bigint not null default 4500000000 check (cap_nanos > 0 and cap_nanos <= 4500000000),
  allowed_models text[] not null default '{}',
  stopped_at timestamptz,
  stopped_reason text,
  updated_at timestamptz not null default now()
);
insert into ba_private.ai_spend_state (id) values (1) on conflict (id) do nothing;

create table if not exists ba_private.ai_spend_calls (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  company_id uuid,
  user_id uuid,
  turn_id uuid,
  model_requested text not null check (length(model_requested) between 1 and 80),
  model_served text check (model_served is null or length(model_served) <= 120),
  reserved_nanos bigint not null default 0 check (reserved_nanos >= 0),
  cost_nanos bigint check (cost_nanos is null or cost_nanos >= 0),
  status text not null check (status in ('reserved', 'settled', 'released', 'expired', 'unsafe', 'refused')),
  outcome text not null check (length(outcome) between 1 and 60),
  input_tokens integer check (input_tokens is null or input_tokens >= 0),
  output_tokens integer check (output_tokens is null or output_tokens >= 0),
  cache_read_tokens integer check (cache_read_tokens is null or cache_read_tokens >= 0),
  cache_write_tokens integer check (cache_write_tokens is null or cache_write_tokens >= 0),
  request_id text check (request_id is null or length(request_id) <= 120),
  settled_at timestamptz
);
create index if not exists ai_spend_calls_open on ba_private.ai_spend_calls (created_at) where status = 'reserved';
create index if not exists ai_spend_calls_company on ba_private.ai_spend_calls (company_id, created_at);

revoke all on ba_private.ai_spend_state, ba_private.ai_spend_calls from public, anon, authenticated;

-- totals (charged = settled + expired + unsafe; held = open reservations), after expiring stale reservations
create or replace function ba_private.ai_spend_totals(out spent bigint, out held bigint)
language plpgsql security definer set search_path = '' as $$
begin
  update ba_private.ai_spend_calls set status = 'expired', cost_nanos = reserved_nanos, outcome = 'expired_reservation', settled_at = now()
   where status = 'reserved' and created_at < now() - interval '15 minutes';
  select coalesce(sum(c.cost_nanos) filter (where c.status in ('settled', 'expired', 'unsafe')), 0),
         coalesce(sum(c.reserved_nanos) filter (where c.status = 'reserved'), 0)
    into spent, held from ba_private.ai_spend_calls c;
end $$;

/** Reserve the worst-case cost of ONE call before sending it. Refusals are logged too. */
create or replace function public.ai_spend_reserve(p_company uuid, p_user uuid, p_turn uuid, p_model text, p_reserve_nanos bigint)
returns table (call_id uuid, allowed boolean, reason text, remaining_nanos bigint)
language plpgsql security definer set search_path = '' as $$
declare
  s ba_private.ai_spend_state%rowtype;
  t record;
  v_reason text;
  v_id uuid;
begin
  if p_model is null or length(p_model) not between 1 and 80 then raise exception 'AI_SPEND_INVALID' using errcode = 'P0001', hint = 'model'; end if;
  if p_reserve_nanos is null or p_reserve_nanos <= 0 then raise exception 'AI_SPEND_INVALID' using errcode = 'P0001', hint = 'reserve'; end if;
  -- one guard for every server instance: reservations are serialized here
  select * into s from ba_private.ai_spend_state where id = 1 for update;
  if not found then raise exception 'AI_SPEND_UNAVAILABLE' using errcode = 'P0001'; end if;
  select * into t from ba_private.ai_spend_totals();
  v_reason := case
    when s.stopped_at is not null then 'stopped'
    when not (p_model = any (s.allowed_models)) then 'model_not_allowed'
    when t.spent + t.held + p_reserve_nanos > s.cap_nanos then 'budget_exceeded'
  end;
  if v_reason is not null then
    insert into ba_private.ai_spend_calls (company_id, user_id, turn_id, model_requested, reserved_nanos, cost_nanos, status, outcome, settled_at)
    values (p_company, p_user, p_turn, p_model, 0, 0, 'refused', v_reason, now()) returning id into v_id;
    return query select v_id, false, v_reason, greatest(s.cap_nanos - t.spent - t.held, 0);
    return;
  end if;
  insert into ba_private.ai_spend_calls (company_id, user_id, turn_id, model_requested, reserved_nanos, status, outcome)
  values (p_company, p_user, p_turn, p_model, p_reserve_nanos, 'reserved', 'pending') returning id into v_id;
  return query select v_id, true, 'ok'::text, s.cap_nanos - t.spent - t.held - p_reserve_nanos;
end $$;

/** Settle a reservation with the cost to charge (0 = the provider rejected the request: not billed). */
create or replace function public.ai_spend_settle(p_call uuid, p_model_served text, p_cost_nanos bigint, p_outcome text,
  p_input integer, p_output integer, p_cache_read integer, p_cache_write integer, p_request_id text)
returns text
language plpgsql security definer set search_path = '' as $$
declare
  c ba_private.ai_spend_calls%rowtype;
  v_status text;
begin
  if p_cost_nanos is null or p_cost_nanos < 0 then raise exception 'AI_SPEND_INVALID' using errcode = 'P0001', hint = 'cost'; end if;
  if p_outcome is null or length(p_outcome) not between 1 and 60 then raise exception 'AI_SPEND_INVALID' using errcode = 'P0001', hint = 'outcome'; end if;
  perform 1 from ba_private.ai_spend_state where id = 1 for update;
  select * into c from ba_private.ai_spend_calls where id = p_call for update;
  if not found then raise exception 'AI_SPEND_NOT_FOUND' using errcode = 'P0001'; end if;
  if c.status not in ('reserved', 'expired') then raise exception 'AI_SPEND_SETTLED' using errcode = 'P0001'; end if;
  v_status := case when p_cost_nanos > c.reserved_nanos then 'unsafe' when p_cost_nanos = 0 then 'released' else 'settled' end;
  update ba_private.ai_spend_calls set status = v_status, cost_nanos = p_cost_nanos, outcome = p_outcome,
    model_served = left(p_model_served, 120), input_tokens = p_input, output_tokens = p_output,
    cache_read_tokens = p_cache_read, cache_write_tokens = p_cache_write, request_id = left(p_request_id, 120), settled_at = now()
   where id = p_call;
  if v_status = 'unsafe' then
    -- the real cost exceeded the worst case: nothing more is reserved until the owner reviews it
    update ba_private.ai_spend_state set stopped_at = now(), stopped_reason = 'cost_above_reservation', updated_at = now() where id = 1;
  end if;
  return v_status;
end $$;

/** Cap, spend, open reservations, remaining, stop and approved models (no prompt, no key). */
create or replace function public.ai_spend_status()
returns table (cap_nanos bigint, spent_nanos bigint, reserved_nanos bigint, remaining_nanos bigint, stopped boolean, stopped_reason text, allowed_models text[], calls bigint)
language plpgsql security definer set search_path = '' as $$
declare s ba_private.ai_spend_state%rowtype; t record;
begin
  select * into s from ba_private.ai_spend_state where id = 1 for update;
  select * into t from ba_private.ai_spend_totals();
  return query select s.cap_nanos, t.spent, t.held, greatest(s.cap_nanos - t.spent - t.held, 0), s.stopped_at is not null, s.stopped_reason, s.allowed_models,
    (select count(*) from ba_private.ai_spend_calls);
end $$;

-- owner only (SQL editor, as the database owner; not exposed by the API, granted to nobody)
create or replace function ba_private.ai_spend_allow_models(models text[])
returns text[] language plpgsql security definer set search_path = '' as $$
declare r text[];
begin
  if models is null or exists (select 1 from unnest(models) m where m !~ '^claude-[a-z0-9.-]{1,60}$') then raise exception 'AI_SPEND_INVALID' using hint = 'models'; end if;
  update ba_private.ai_spend_state set allowed_models = models, updated_at = now() where id = 1 returning allowed_models into r;
  return r;
end $$;
create or replace function ba_private.ai_spend_resume()
returns void language plpgsql security definer set search_path = '' as $$
begin
  update ba_private.ai_spend_state set stopped_at = null, stopped_reason = null, updated_at = now() where id = 1;
end $$;

revoke all on function ba_private.ai_spend_totals(), ba_private.ai_spend_allow_models(text[]), ba_private.ai_spend_resume() from public, anon, authenticated, service_role;
revoke all on function public.ai_spend_reserve(uuid, uuid, uuid, text, bigint), public.ai_spend_settle(uuid, text, bigint, text, integer, integer, integer, integer, text),
  public.ai_spend_status() from public, anon, authenticated;
grant execute on function public.ai_spend_reserve(uuid, uuid, uuid, text, bigint), public.ai_spend_settle(uuid, text, bigint, text, integer, integer, integer, integer, text),
  public.ai_spend_status() to service_role;

-- self-check
do $$
begin
  if (select cap_nanos from ba_private.ai_spend_state where id = 1) <> 4500000000 then raise exception 'BA0054 self-check: cap'; end if;
  if has_function_privilege('authenticated', 'public.ai_spend_reserve(uuid, uuid, uuid, text, bigint)', 'execute')
     or has_function_privilege('anon', 'public.ai_spend_status()', 'execute') then raise exception 'BA0054 self-check: grants'; end if;
end $$;

commit;
