-- =====================================================================
-- BusinessAI · Migration 0046 · Assistant action registry (global assistant, Phase 1)
-- =====================================================================
-- STAGING-GATE: approval required (scripts/staging/draft-gate.sh: applied only when named in APPROVED_DRAFTS)
-- STATUS: DRAFT — NOT APPLIED ANYWHERE (promoted to supabase/migrations/, gated by STAGING-GATE). Earlier kept in supabase/drafts/ so that no
-- Staging or Production script can see it; tested only on local databases (supabase/tests/local, scenario 54).
-- Promoting it (move to supabase/migrations/, staging ORDER, docs/MIGRATIONS.md, inspect state) needs the owner's approval.
-- Requires 0041 (assistant_propose with studio_edit) and 0014a (permission catalog).
--
-- Until 0041 each new kind of confirmed action meant editing the CHECK of assistant_actions.kind and
-- a hard-coded CASE / IF chain in assistant_propose. The global assistant needs one registry:
-- public.assistant_action_kinds says, per kind, its module, its level and EVERY permission needed to
-- propose it. assistant_propose reads it; assistant_actions.kind references it (foreign key).
--
-- Levels (approved architecture): 0 consult and 1 recommend are tools without actions; 2 = 'draft';
-- 3 = 'write' (confirm with before / after); 4 = 'important' (reinforced, tap-only confirmation, 10-minute
-- expiry). Level 5 (money movements, collections, payroll close, roles, deletions) is screen-only and
-- has NO level here on purpose: it can never be registered as an action.
-- Phase 1 enables only 'draft': a kind of another level is refused by assistant_propose
-- ('level_not_enabled') until the migration of its phase adds the confirmation it needs.
--
-- Behaviour is unchanged: the six existing kinds are seeded with level 'draft' and exactly the
-- permissions of 0041; assistant_propose keeps its signature, grants, errors, limits and audit event.
-- The table is written only by migrations (no grant to anon / authenticated).
-- Rollback: supabase/rollback/0046_rollback.sql (restores the 0041 definitions).
-- =====================================================================

begin;

set local lock_timeout = '5s';

do $$ begin
  if to_regprocedure('public.assistant_propose(uuid, text, text, jsonb)') is null or to_regclass('public.assistant_actions') is null
     or to_regclass('public.permissions') is null then
    raise exception 'BA0046: requires 0029/0030/0041 (assistant) and 0014a (permissions)';
  end if;
end $$;

create table if not exists public.assistant_action_kinds (
  kind text primary key check (kind ~ '^[a-z]+(_[a-z]+)+$' and char_length(kind) <= 60),
  module text not null check (module ~ '^[a-z]+$'),
  level text not null check (level in ('draft', 'write', 'important')),
  permissions text[] not null check (cardinality(permissions) between 1 and 5 and array_position(permissions, null) is null),
  enabled boolean not null default true,
  created_at timestamptz not null default now()
);
alter table public.assistant_action_kinds enable row level security;
revoke all on public.assistant_action_kinds from public, anon, authenticated;

insert into public.assistant_action_kinds (kind, module, level, permissions) values
  ('studio_draft',             'studio', 'draft', array['studio.edit']),
  ('studio_edit',              'studio', 'draft', array['studio.edit']),
  ('studio_collection_letter', 'studio', 'draft', array['studio.edit', 'documents.view']),
  ('studio_payment_voucher',   'studio', 'draft', array['studio.edit', 'payables.view']),
  ('crm_note',                 'crm',    'draft', array['crm.manage']),
  ('crm_task',                 'crm',    'draft', array['crm.manage'])
on conflict (kind) do nothing;

-- every permission named by a kind must exist in the catalog (a typo would silently refuse everyone)
create or replace function ba_private.assistant_action_kind_check() returns trigger language plpgsql set search_path = '' as $$
begin
  if exists (select 1 from unnest(new.permissions) p where not exists (select 1 from public.permissions x where x.key = p)) then
    raise exception 'BA0046: unknown permission in assistant_action_kinds.%', new.kind;
  end if;
  return new;
end $$;
revoke all on function ba_private.assistant_action_kind_check() from public, anon, authenticated;
drop trigger if exists ba_assistant_action_kind_check on public.assistant_action_kinds;
create trigger ba_assistant_action_kind_check before insert or update on public.assistant_action_kinds
  for each row execute function ba_private.assistant_action_kind_check();

-- levels of the approved architecture (the old 'execute' / 'issue' stay accepted: rows may exist)
alter table public.assistant_actions drop constraint if exists assistant_actions_level_check;
alter table public.assistant_actions add constraint assistant_actions_level_check check (level in ('draft', 'write', 'important', 'execute', 'issue'));

-- the kind of an action is a registered kind (replaces the CHECK list of 0041)
alter table public.assistant_actions drop constraint if exists assistant_actions_kind_check;
alter table public.assistant_actions drop constraint if exists assistant_actions_kind_fkey;
alter table public.assistant_actions add constraint assistant_actions_kind_fkey foreign key (kind) references public.assistant_action_kinds (kind);

create or replace function public.assistant_propose(turn uuid, act_kind text, act_summary text, act_payload jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare t public.assistant_turns; me uuid := (select auth.uid()); k public.assistant_action_kinds; nid uuid;
begin
  select * into t from public.assistant_turns x where x.id = turn;
  if t.id is null or t.user_id is distinct from me or t.status <> 'open' or t.expires_at < now() or not public.has_permission(t.company_id, 'assistant.use') then
    raise exception 'ASSISTANT_NOT_FOUND' using errcode = 'P0001';
  end if;
  -- 0046: the registry gives the level and the permissions (all of them are required)
  select * into k from public.assistant_action_kinds x where x.kind = act_kind and x.enabled;
  if k.kind is null then raise exception 'ASSISTANT_INVALID' using errcode = 'P0001', hint = 'kind'; end if;
  if k.level <> 'draft' then raise exception 'ASSISTANT_INVALID' using errcode = 'P0001', hint = 'level_not_enabled'; end if;
  if exists (select 1 from unnest(k.permissions) p where not public.has_permission(t.company_id, p)) then
    raise exception 'FORBIDDEN' using errcode = 'P0001';
  end if;
  if act_summary is null or char_length(btrim(act_summary)) not between 1 and 400 then raise exception 'ASSISTANT_INVALID' using errcode = 'P0001', hint = 'summary'; end if;
  if (select count(*) from public.assistant_actions a where a.conversation_id = t.conversation_id and a.status = 'proposed' and a.expires_at > now()) >= 5 then
    raise exception 'ASSISTANT_INVALID' using errcode = 'P0001', hint = 'too_many_pending';
  end if;
  insert into public.assistant_actions (company_id, conversation_id, user_id, kind, level, summary, payload, turn_id)
  values (t.company_id, t.conversation_id, me, k.kind, k.level, left(btrim(act_summary), 400), act_payload, t.id)
  returning id into nid;
  insert into public.assistant_events (company_id, user_id, conversation_id, action_id, event, detail)
  values (t.company_id, me, t.conversation_id, nid, 'action_proposed', jsonb_build_object('kind', k.kind, 'level', k.level));
  return nid;
end $$;
-- same privileges as 0030 / 0041 (create or replace keeps them; stated again for a fresh database)
revoke all on function public.assistant_propose(uuid, text, text, jsonb) from public, anon;
grant execute on function public.assistant_propose(uuid, text, text, jsonb) to authenticated;

-- ------------------------------------------------------------- self-check
do $$ begin
  if (select count(*) from public.assistant_action_kinds where kind in ('studio_draft', 'studio_edit', 'studio_collection_letter', 'studio_payment_voucher', 'crm_note', 'crm_task') and level = 'draft' and enabled) <> 6 then
    raise exception 'BA0046 self-check failed: seed';
  end if;
  if has_table_privilege('authenticated', 'public.assistant_action_kinds', 'SELECT') or has_table_privilege('anon', 'public.assistant_action_kinds', 'SELECT')
     or has_table_privilege('authenticated', 'public.assistant_action_kinds', 'INSERT') or has_table_privilege('authenticated', 'public.assistant_action_kinds', 'UPDATE') then
    raise exception 'BA0046 self-check failed: registry is reachable from the API';
  end if;
  if not has_function_privilege('authenticated', 'public.assistant_propose(uuid, text, text, jsonb)', 'EXECUTE')
     or has_function_privilege('anon', 'public.assistant_propose(uuid, text, text, jsonb)', 'EXECUTE') then
    raise exception 'BA0046 self-check failed: assistant_propose grants changed';
  end if;
  if exists (select 1 from pg_constraint where conname = 'assistant_actions_kind_check')
     or not exists (select 1 from pg_constraint where conname = 'assistant_actions_kind_fkey') then
    raise exception 'BA0046 self-check failed: kind constraint';
  end if;
end $$;

commit;
