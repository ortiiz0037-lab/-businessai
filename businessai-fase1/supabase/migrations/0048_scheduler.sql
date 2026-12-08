-- 0048 — Scheduler: the periodic jobs that until now ran only when someone pressed a button.
-- STAGING-GATE: approval required (scripts/staging/draft-gate.sh: applied only when named in APPROVED_DRAFTS)
-- DRAFT (gated by STAGING-GATE): Staging applies it only when approved; never Production. Requires 0001–0045.
--
-- What it adds
--   * public.scheduler_run(): one pass of every periodic job, for the scheduler only (service_role / the
--     database owner, never a signed-in user). Each job and company runs in its own sub-transaction: one
--     failure is recorded and does not stop the others. Two passes never overlap (advisory lock).
--       - recurring_bills : due recurring expenses become bills (as on /payables/recurring); with
--                           auto_submit they are submitted for approval (never approved or paid).
--       - ar_refresh      : payment promises resolved and collection reminders queued (as «Actualizar seguimiento»).
--       - wf_meal_sweep   : meal / break alerts of open time-clock sessions (0033).
--   * public.scheduler_runs: one row per job and company and pass (status, result, error). Readable by
--     who may edit the company settings; written only by the scheduler.
--   * Automatic sending of collection reminders, OFF by default per company (collection_settings.auto_send,
--     changed only with receivables.manage through ar_set_auto_send). The app sends them (Resend) after
--     claiming them here: scheduler_claim_reminders (lease of 10 minutes, at most 3 attempts, only open
--     invoices) and scheduler_reminder_result. A claimed reminder is never sent twice by two passes.
--   * public.recurring_generate keeps its behaviour for users; its body moves to
--     ba_private.recurring_generate_core so the scheduler can run it without a user.
--
-- Money: nothing here approves, pays, records payments or posts to the ledger.
-- Rollback: supabase/rollback/0048_rollback.sql.

begin;
set local lock_timeout = '5s';

create schema if not exists ba_private;

do $$ begin
  if to_regprocedure('public.recurring_generate(uuid)') is null or to_regprocedure('public.ar_refresh(uuid)') is null
     or to_regclass('public.collection_reminders') is null or to_regprocedure('public.has_permission(uuid, text)') is null then
    raise exception 'BA0048: requires 0024 (payables), 0025 (receivables) and 0014a (permissions)';
  end if;
end $$;

-- ------------------------------------------------------------- run log
create table if not exists public.scheduler_runs (
  id bigint generated always as identity primary key,
  run_id uuid not null,
  job text not null check (job in ('recurring_bills', 'ar_refresh', 'wf_meal_sweep', 'reminder_send')),
  company_id uuid references public.companies(id) on delete cascade,
  status text not null check (status in ('ok', 'error')),
  result jsonb not null default '{}'::jsonb,
  error text check (error is null or char_length(error) <= 500),
  created_at timestamptz not null default now()
);
create index if not exists scheduler_runs_company_idx on public.scheduler_runs (company_id, created_at desc);
create index if not exists scheduler_runs_run_idx on public.scheduler_runs (run_id);
alter table public.scheduler_runs enable row level security;
revoke all on public.scheduler_runs from public, anon, authenticated;
grant select on public.scheduler_runs to authenticated;
grant all on public.scheduler_runs to service_role;
drop policy if exists ba_scheduler_runs_select on public.scheduler_runs;
create policy ba_scheduler_runs_select on public.scheduler_runs for select to authenticated
  using (company_id is not null and public.has_permission(company_id, 'company.settings.manage'));

-- ------------------------------------------------------------- automatic reminders (off by default)
alter table public.collection_settings add column if not exists auto_send boolean not null default false;
alter table public.collection_reminders add column if not exists claimed_until timestamptz;

create or replace function public.ar_set_auto_send(target uuid, enabled boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.has_permission(target, 'receivables.manage') then raise exception 'FORBIDDEN' using errcode = 'P0001'; end if;
  if enabled is null then raise exception 'STATUS_INVALID' using errcode = 'P0001'; end if;
  insert into public.collection_settings (company_id, auto_send) values (target, enabled)
  on conflict (company_id) do update set auto_send = excluded.auto_send, updated_at = now();
  perform public.ar_log(target, null, null, 'collection_settings', target::text, case when enabled then 'auto_send_on' else 'auto_send_off' end, '{}'::jsonb);
end $$;

-- ------------------------------------------------------------- recurring bills without a user
create or replace function ba_private.recurring_generate_core(target uuid)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  r public.recurring_expenses;
  d date;
  n integer := 0;
  k integer;
  bid uuid;
  tot bigint;
  today date := public.ba_today();
  by_user boolean := (select auth.uid()) is not null;
begin
  perform public.payables_ensure(target);
  for r in select * from public.recurring_expenses where company_id = target and status = 'active' and next_date <= today
           order by created_at for update loop
    d := r.next_date;
    k := 0;
    while d <= today and (r.end_date is null or d <= r.end_date) and k < 36 loop
      insert into public.bills (company_id, vendor_id, bill_date, due_date, description, recurring_id, recurring_period)
      values (target, r.vendor_id, d, d + r.due_days, r.description, r.id, d)
      on conflict (recurring_id, recurring_period) where recurring_id is not null do nothing
      returning id into bid;
      if bid is not null then
        insert into public.bill_lines (company_id, bill_id, line_no, category_id, description, amount_cents)
        values (target, bid, 1, r.category_id, r.description, r.amount_cents);
        if r.auto_submit then
          if by_user then perform public.bill_submit(bid);
          else
            -- the scheduler submits for APPROVAL only (same transition as bill_submit, by the system)
            select total_cents into tot from public.bills where id = bid;
            if tot > 0 then
              update public.bills set status = 'pending_approval', submitted_by = null, submitted_at = now(),
                     rejected_by = null, rejected_at = null, rejection_reason = null
               where id = bid and status = 'draft';
              perform public.payables_log(target, 'bills', bid::text, 'submitted', jsonb_build_object('total_cents', tot, 'by', 'scheduler'));
            end if;
          end if;
        end if;
        n := n + 1;
      end if;
      bid := null;
      d := public.recurring_next(d, r.frequency);
      k := k + 1;
    end loop;
    update public.recurring_expenses set next_date = d where id = r.id;
  end loop;
  if n > 0 or by_user then
    perform public.payables_log(target, 'recurring_expenses', target::text, 'generated',
      jsonb_build_object('bills', n, 'up_to', today) || case when by_user then '{}'::jsonb else jsonb_build_object('by', 'scheduler') end);
  end if;
  return n;
end $$;

create or replace function public.recurring_generate(target uuid)
returns integer language plpgsql security definer set search_path = '' as $$
begin
  if not public.has_permission(target, 'payables.manage') then
    raise exception 'FORBIDDEN' using errcode = 'P0001';
  end if;
  return ba_private.recurring_generate_core(target);
end $$;

-- ------------------------------------------------------------- one pass of the scheduler
create or replace function public.scheduler_run()
returns table (run_id uuid, job text, companies integer, items integer, errors integer)
language plpgsql security definer set search_path = '' as $$
declare
  rid uuid := gen_random_uuid();
  c record;
  n integer; res record;
  j_items integer; j_comp integer; j_err integer;
begin
  -- the scheduler only: never a signed-in user (service_role or the database owner)
  if (select auth.uid()) is not null then raise exception 'FORBIDDEN' using errcode = 'P0001'; end if;
  if not pg_try_advisory_xact_lock(hashtextextended('ba_scheduler_run', 0)) then return; end if;   -- a pass is running

  -- recurring bills: companies with a due recurring expense
  j_items := 0; j_comp := 0; j_err := 0;
  for c in select distinct x.company_id from public.recurring_expenses x where x.status = 'active' and x.next_date <= public.ba_today() loop
    begin
      n := ba_private.recurring_generate_core(c.company_id);
      insert into public.scheduler_runs (run_id, job, company_id, status, result) values (rid, 'recurring_bills', c.company_id, 'ok', jsonb_build_object('bills', n));
      j_items := j_items + n; j_comp := j_comp + 1;
    exception when others then
      insert into public.scheduler_runs (run_id, job, company_id, status, error) values (rid, 'recurring_bills', c.company_id, 'error', left(sqlerrm, 500));
      j_err := j_err + 1;
    end;
  end loop;
  run_id := rid; job := 'recurring_bills'; companies := j_comp; items := j_items; errors := j_err; return next;

  -- collections: companies with reminders on or a pending promise
  j_items := 0; j_comp := 0; j_err := 0;
  for c in select s.company_id from public.collection_settings s where s.reminders_enabled
           union select p.company_id from public.payment_promises p where p.status = 'pending' loop
    begin
      select * into res from public.ar_refresh(c.company_id);
      insert into public.scheduler_runs (run_id, job, company_id, status, result)
      values (rid, 'ar_refresh', c.company_id, 'ok', jsonb_build_object('promises_resolved', res.promises_resolved, 'reminders_queued', res.reminders_queued));
      j_items := j_items + coalesce(res.reminders_queued, 0); j_comp := j_comp + 1;
    exception when others then
      insert into public.scheduler_runs (run_id, job, company_id, status, error) values (rid, 'ar_refresh', c.company_id, 'error', left(sqlerrm, 500));
      j_err := j_err + 1;
    end;
  end loop;
  run_id := rid; job := 'ar_refresh'; companies := j_comp; items := j_items; errors := j_err; return next;

  -- workforce meal / break alerts (0033), when present
  j_items := 0; j_err := 0;
  if to_regprocedure('public.wf_meal_sweep()') is not null then
    begin
      execute 'select public.wf_meal_sweep()' into j_items;
      insert into public.scheduler_runs (run_id, job, company_id, status, result) values (rid, 'wf_meal_sweep', null, 'ok', jsonb_build_object('alerts', j_items));
    exception when others then
      insert into public.scheduler_runs (run_id, job, company_id, status, error) values (rid, 'wf_meal_sweep', null, 'error', left(sqlerrm, 500));
      j_err := 1;
    end;
  end if;
  run_id := rid; job := 'wf_meal_sweep'; companies := null; items := coalesce(j_items, 0); errors := j_err; return next;
end $$;

-- ------------------------------------------------------------- reminder sending (the app sends, the database decides)
-- Claims reminders due today or earlier, of companies with auto_send ON, with an address, an open invoice and
-- fewer than 3 attempts; each claim is a 10-minute lease (skip locked: two passes never claim the same one).
create or replace function public.scheduler_claim_reminders(max_rows integer default 50)
returns table (reminder_id uuid, company_id uuid, document_id uuid, to_email text, language text, document_number text, due_date date,
               client_name text, balance_cents bigint, company_name text, sender_name text, reply_to text, message_es text, message_en text)
language plpgsql security definer set search_path = '' as $$
declare r record; res_bal record; today date := public.ba_today();
begin
  if (select auth.uid()) is not null then raise exception 'FORBIDDEN' using errcode = 'P0001'; end if;
  for r in
    select cr.* from public.collection_reminders cr
    join public.collection_settings s on s.company_id = cr.company_id and s.auto_send and s.reminders_enabled
    where cr.status in ('pending', 'failed') and cr.to_email is not null and cr.attempts < 3 and cr.scheduled_for <= today
      and (cr.claimed_until is null or cr.claimed_until < now())
    order by cr.scheduled_for, cr.id
    limit greatest(1, least(coalesce(max_rows, 50), 200))
    for update of cr skip locked
  loop
    select b.balance_cents, b.due_date, b.issue_date into res_bal from public.ar_invoice_balances(r.company_id, today) b where b.document_id = r.document_id;
    if coalesce(res_bal.balance_cents, 0) <= 0 then
      -- paid meanwhile: nothing to send
      update public.collection_reminders set status = 'cancelled', claimed_until = null, updated_at = now() where id = r.id;
      perform public.ar_log(r.company_id, r.client_id, r.document_id, 'collection_reminders', r.id::text, 'reminder_cancelled', jsonb_build_object('reason', 'paid', 'by', 'scheduler'));
      continue;
    end if;
    update public.collection_reminders set claimed_until = now() + interval '10 minutes', updated_at = now() where id = r.id;
    return query
      select r.id, r.company_id, r.document_id, r.to_email, r.language, d.document_number, coalesce(res_bal.due_date, res_bal.issue_date),
             cl.name, res_bal.balance_cents::bigint, co.name, s.sender_name, s.reply_to, s.message_es, s.message_en
      from public.documents d
      join public.companies co on co.id = r.company_id
      join public.collection_settings s on s.company_id = r.company_id
      left join public.clients cl on cl.id = r.client_id
      where d.id = r.document_id;
  end loop;
end $$;

create or replace function public.scheduler_reminder_result(reminder uuid, ok boolean, err text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare rm public.collection_reminders;
begin
  if (select auth.uid()) is not null then raise exception 'FORBIDDEN' using errcode = 'P0001'; end if;
  select * into rm from public.collection_reminders where id = reminder for update;
  if rm.id is null or rm.claimed_until is null or rm.status not in ('pending', 'failed') then raise exception 'REMINDER_CLOSED' using errcode = 'P0001'; end if;
  update public.collection_reminders
     set status = case when ok then 'sent' else 'failed' end, attempts = attempts + 1, claimed_until = null,
         last_error = case when ok then last_error else left(coalesce(err, 'error'), 500) end,
         sent_at = case when ok then now() end, sent_by = null, updated_at = now()
   where id = rm.id;
  perform public.ar_log(rm.company_id, rm.client_id, rm.document_id, 'collection_reminders', rm.id::text, case when ok then 'reminder_sent' else 'reminder_failed' end,
    jsonb_build_object('by', 'scheduler') || case when err is not null then jsonb_build_object('error', left(err, 200)) else '{}'::jsonb end);
end $$;

-- ------------------------------------------------------------- grants
revoke all on function public.scheduler_run(), public.scheduler_claim_reminders(integer), public.scheduler_reminder_result(uuid, boolean, text),
  ba_private.recurring_generate_core(uuid) from public, anon, authenticated;
grant execute on function public.scheduler_run(), public.scheduler_claim_reminders(integer), public.scheduler_reminder_result(uuid, boolean, text) to service_role;
revoke all on function public.ar_set_auto_send(uuid, boolean) from public, anon;
grant execute on function public.ar_set_auto_send(uuid, boolean) to authenticated;
revoke all on function public.recurring_generate(uuid) from public, anon;
grant execute on function public.recurring_generate(uuid) to authenticated;

-- ------------------------------------------------------------- self-check
do $$ begin
  if has_function_privilege('authenticated', 'public.scheduler_run()', 'EXECUTE') or has_function_privilege('anon', 'public.scheduler_run()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.scheduler_claim_reminders(integer)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.scheduler_reminder_result(uuid, boolean, text)', 'EXECUTE')
     or has_function_privilege('authenticated', 'ba_private.recurring_generate_core(uuid)', 'EXECUTE')
     or has_table_privilege('authenticated', 'public.scheduler_runs', 'INSERT') or has_table_privilege('authenticated', 'public.scheduler_runs', 'UPDATE') then
    raise exception 'BA0048 self-check: the scheduler functions and log must not be reachable by users';
  end if;
  if exists (select 1 from public.collection_settings where auto_send) then
    raise exception 'BA0048 self-check: automatic reminder sending must start OFF';
  end if;
end $$;

commit;
