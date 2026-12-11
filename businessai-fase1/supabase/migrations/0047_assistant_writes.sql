-- =====================================================================
-- BusinessAI · Migration 0047 · Assistant levels 3 (write) and 4 (important) — global assistant, Phases 3 and 4
-- =====================================================================
-- STAGING-GATE: approval required (scripts/staging/draft-gate.sh: applied only when named in APPROVED_DRAFTS)
-- STATUS: DRAFT — NOT APPLIED ANYWHERE (promoted to supabase/migrations/, gated by STAGING-GATE). Earlier kept in supabase/drafts/ so that no
-- Staging or Production script can see it; tested only on local databases (supabase/tests/local, scenario 56).
-- Requires 0046 (assistant_action_kinds) and 0015 (document lifecycle).
--
-- Level 3 'write' — changes business data. The proposal MUST carry what the user will see on the
--   confirmation card: payload.target (what is changed), payload.before and payload.after (objects).
--   The action re-checks at execution time that the record still equals "before" (or its version), so a
--   confirmation never applies over a change made meanwhile.
-- Level 4 'important' — sends e-mails / documents, issues invoices. The proposal MUST carry payload.review
--   (recipients, amounts, summary as shown). It expires after 10 minutes and the plain decision function
--   cannot confirm it: assistant_decide_strong must receive the SHA-256 of the exact payload the screen
--   displayed (confirm_digest). Only the confirmation card on screen sends it; the model has no tool that
--   decides, and a typed or spoken "yes" never confirms anything.
-- Level 5 (money movements, collections, payroll close, roles, deletions) still has no level: it can never
--   be registered as an action (assistant_action_kinds.level accepts only draft / write / important).
--
-- New kinds (module, level, every permission required to propose):
--   client_update          clients    write      clients.edit
--   catalog_item_update    catalog    write      catalog.manage
--   crm_opportunity_move   crm        write      crm.manage
--   document_issue         documents  important  documents.view + documents.edit
--   document_email         documents  important  documents.view + documents.edit
-- And public.document_emails: the log of documents sent by e-mail (from the document screen or the
-- assistant), readable with documents.view, written only through document_email_start / _finish.
-- Rollback: supabase/rollback/0047_rollback.sql (refuses while rows of 0047 exist).
-- =====================================================================

begin;

set local lock_timeout = '5s';

do $$ begin
  if to_regclass('public.assistant_action_kinds') is null then
    raise exception 'BA0047: requires 0046 (assistant_action_kinds)';
  end if;
  if to_regclass('public.documents') is null or to_regprocedure('public.has_permission(uuid, text)') is null then
    raise exception 'BA0047: requires documents and has_permission';
  end if;
end $$;

-- ------------------------------------------------------------- registry: the kinds of Phases 3 and 4
insert into public.assistant_action_kinds (kind, module, level, permissions) values
  ('client_update',        'clients',   'write',     array['clients.edit']),
  ('catalog_item_update',  'catalog',   'write',     array['catalog.manage']),
  ('crm_opportunity_move', 'crm',       'write',     array['crm.manage']),
  ('document_issue',       'documents', 'important', array['documents.view', 'documents.edit']),
  ('document_email',       'documents', 'important', array['documents.view', 'documents.edit'])
on conflict (kind) do nothing;

-- audit: a reinforced confirmation whose digest does not match what was proposed
alter table public.assistant_events drop constraint if exists assistant_events_event_check;
alter table public.assistant_events add constraint assistant_events_event_check check (event in ('turn', 'tool', 'tool_denied', 'limit', 'provider_error', 'refused', 'flagged',
  'action_proposed', 'action_confirmed', 'action_cancelled', 'action_expired', 'action_executed', 'action_failed', 'conversation_archived', 'action_claimed',
  'budget_alert', 'turn_abandoned', 'action_confirm_mismatch'));

-- SHA-256 of the payload shown on the confirmation card (level 4)
alter table public.assistant_actions add column if not exists confirm_digest text;
alter table public.assistant_actions drop constraint if exists assistant_actions_confirm_digest_check;
alter table public.assistant_actions add constraint assistant_actions_confirm_digest_check
  check (confirm_digest is null or confirm_digest ~ '^[0-9a-f]{64}$');

create or replace function public.assistant_propose(turn uuid, act_kind text, act_summary text, act_payload jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare t public.assistant_turns; me uuid := (select auth.uid()); k public.assistant_action_kinds; nid uuid;
begin
  select * into t from public.assistant_turns x where x.id = turn;
  if t.id is null or t.user_id is distinct from me or t.status <> 'open' or t.expires_at < now() or not public.has_permission(t.company_id, 'assistant.use') then
    raise exception 'ASSISTANT_NOT_FOUND' using errcode = 'P0001';
  end if;
  select * into k from public.assistant_action_kinds x where x.kind = act_kind and x.enabled;
  if k.kind is null then raise exception 'ASSISTANT_INVALID' using errcode = 'P0001', hint = 'kind'; end if;
  if k.level not in ('draft', 'write', 'important') then raise exception 'ASSISTANT_INVALID' using errcode = 'P0001', hint = 'level_not_enabled'; end if;
  if exists (select 1 from unnest(k.permissions) p where not public.has_permission(t.company_id, p)) then
    raise exception 'FORBIDDEN' using errcode = 'P0001';
  end if;
  if act_summary is null or char_length(btrim(act_summary)) not between 1 and 400 then raise exception 'ASSISTANT_INVALID' using errcode = 'P0001', hint = 'summary'; end if;
  if act_payload is null or jsonb_typeof(act_payload) <> 'object' then raise exception 'ASSISTANT_INVALID' using errcode = 'P0001', hint = 'payload'; end if;
  -- 0047: level 3 shows before / after; level 4 shows what is sent / issued
  if k.level = 'write' and not coalesce(jsonb_typeof(act_payload -> 'target') = 'object' and jsonb_typeof(act_payload -> 'before') = 'object'
                                and jsonb_typeof(act_payload -> 'after') = 'object' and act_payload -> 'before' <> act_payload -> 'after', false) then
    raise exception 'ASSISTANT_INVALID' using errcode = 'P0001', hint = 'before_after_required';
  end if;
  if k.level = 'important' and jsonb_typeof(act_payload -> 'review') is distinct from 'object' then
    raise exception 'ASSISTANT_INVALID' using errcode = 'P0001', hint = 'review_required';
  end if;
  if (select count(*) from public.assistant_actions a where a.conversation_id = t.conversation_id and a.status = 'proposed' and a.expires_at > now()) >= 5 then
    raise exception 'ASSISTANT_INVALID' using errcode = 'P0001', hint = 'too_many_pending';
  end if;
  insert into public.assistant_actions (company_id, conversation_id, user_id, kind, level, summary, payload, turn_id, expires_at, confirm_digest)
  values (t.company_id, t.conversation_id, me, k.kind, k.level, left(btrim(act_summary), 400), act_payload, t.id,
          case when k.level = 'important' then now() + interval '10 minutes' else now() + interval '30 minutes' end,
          case when k.level = 'important' then encode(sha256(convert_to(act_payload::text, 'UTF8')), 'hex') end)
  returning id into nid;
  insert into public.assistant_events (company_id, user_id, conversation_id, action_id, event, detail)
  values (t.company_id, me, t.conversation_id, nid, 'action_proposed', jsonb_build_object('kind', k.kind, 'level', k.level));
  return nid;
end $$;
revoke all on function public.assistant_propose(uuid, text, text, jsonb) from public, anon;
grant execute on function public.assistant_propose(uuid, text, text, jsonb) to authenticated;

-- the plain decision (0030) can cancel anything but cannot CONFIRM a level-4 action
create or replace function public.assistant_decide(act uuid, decision text, request_key uuid)
returns table (id uuid, kind text, status text)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare a public.assistant_actions; ns text;
begin
  select * into a from public.assistant_actions x where x.id = act for update;
  if a.id is null or a.user_id is distinct from (select auth.uid()) or not public.has_permission(a.company_id, 'assistant.use') then
    raise exception 'ASSISTANT_NOT_FOUND' using errcode = 'P0001';
  end if;
  if decision not in ('confirm', 'cancel') or request_key is null then raise exception 'ASSISTANT_INVALID' using errcode = 'P0001', hint = 'decision'; end if;
  if a.status <> 'proposed' then
    if a.decision_key = request_key then return query select a.id, a.kind, a.status; return; end if;
    raise exception 'ASSISTANT_ALREADY_DECIDED' using errcode = 'P0001', hint = a.status;
  end if;
  if decision = 'confirm' and a.level = 'important' then
    raise exception 'ASSISTANT_INVALID' using errcode = 'P0001', hint = 'strong_confirmation_required';
  end if;
  if a.expires_at <= now() then
    update public.assistant_actions set status = 'expired', decided_at = now(), decision_key = request_key where id = a.id;
    insert into public.assistant_events (company_id, user_id, conversation_id, action_id, event) values (a.company_id, a.user_id, a.conversation_id, a.id, 'action_expired');
    return query select a.id, a.kind, 'expired'::text; return;
  end if;
  ns := case when decision = 'confirm' then 'confirmed' else 'cancelled' end;
  update public.assistant_actions set status = ns, decided_at = now(), decision_key = request_key where id = a.id;
  insert into public.assistant_events (company_id, user_id, conversation_id, action_id, event, detail)
  values (a.company_id, a.user_id, a.conversation_id, a.id, case when ns = 'confirmed' then 'action_confirmed' else 'action_cancelled' end, jsonb_build_object('kind', a.kind));
  return query select a.id, a.kind, ns;
end $$;
revoke all on function public.assistant_decide(uuid, text, uuid) from public, anon;
grant execute on function public.assistant_decide(uuid, text, uuid) to authenticated, service_role;

/**
 * Reinforced confirmation of a level-4 action: only its owner, before it expires (10 minutes), with the
 * SHA-256 of exactly the payload the confirmation card displayed. Idempotent per request_key.
 */
create or replace function public.assistant_decide_strong(act uuid, request_key uuid, digest text)
returns table (id uuid, kind text, status text)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare a public.assistant_actions;
begin
  select * into a from public.assistant_actions x where x.id = act for update;
  if a.id is null or a.user_id is distinct from (select auth.uid()) or not public.has_permission(a.company_id, 'assistant.use') then
    raise exception 'ASSISTANT_NOT_FOUND' using errcode = 'P0001';
  end if;
  if request_key is null or a.level <> 'important' then raise exception 'ASSISTANT_INVALID' using errcode = 'P0001', hint = 'decision'; end if;
  if a.status <> 'proposed' then
    if a.decision_key = request_key then return query select a.id, a.kind, a.status; return; end if;
    raise exception 'ASSISTANT_ALREADY_DECIDED' using errcode = 'P0001', hint = a.status;
  end if;
  if a.expires_at <= now() then
    update public.assistant_actions set status = 'expired', decided_at = now(), decision_key = request_key where id = a.id;
    insert into public.assistant_events (company_id, user_id, conversation_id, action_id, event) values (a.company_id, a.user_id, a.conversation_id, a.id, 'action_expired');
    return query select a.id, a.kind, 'expired'::text; return;
  end if;
  if digest is null or a.confirm_digest is null or digest <> a.confirm_digest then
    insert into public.assistant_events (company_id, user_id, conversation_id, action_id, event, detail)
    values (a.company_id, a.user_id, a.conversation_id, a.id, 'action_confirm_mismatch', jsonb_build_object('kind', a.kind));
    -- the event must stay: no exception after it; the caller receives no row
    return;
  end if;
  update public.assistant_actions set status = 'confirmed', decided_at = now(), decision_key = request_key where id = a.id;
  insert into public.assistant_events (company_id, user_id, conversation_id, action_id, event, detail)
  values (a.company_id, a.user_id, a.conversation_id, a.id, 'action_confirmed', jsonb_build_object('kind', a.kind, 'strong', true));
  return query select a.id, a.kind, 'confirmed'::text;
end $$;
revoke all on function public.assistant_decide_strong(uuid, uuid, text) from public, anon;
grant execute on function public.assistant_decide_strong(uuid, uuid, text) to authenticated, service_role;

-- ------------------------------------------------------------- documents sent by e-mail
create table if not exists public.document_emails (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id) on delete cascade,
  document_id uuid not null references public.documents (id) on delete cascade,
  recipient text not null check (char_length(recipient) between 3 and 160 and recipient ~ '^[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]+$'),
  subject text not null check (char_length(subject) between 1 and 200),
  origin text not null check (origin in ('screen', 'assistant')),
  status text not null default 'pending' check (status in ('pending', 'sent', 'failed')),
  provider_id text check (provider_id is null or char_length(provider_id) <= 120),
  error text check (error is null or char_length(error) <= 120),
  idempotency_key uuid not null,
  sent_by uuid not null,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (company_id, idempotency_key)
);
create index if not exists document_emails_doc_idx on public.document_emails (company_id, document_id, created_at desc);
alter table public.document_emails enable row level security;
revoke all on public.document_emails from public, anon, authenticated;
grant select on public.document_emails to authenticated;
drop policy if exists ba_document_emails_select on public.document_emails;
create policy ba_document_emails_select on public.document_emails for select to authenticated using (public.has_permission(company_id, 'documents.view'));

/**
 * Starts a send (before calling the e-mail provider). Only an issued invoice or quote of the caller's company,
 * with documents.edit. Returns the log row id and whether a send with this key already exists (a retry never
 * sends twice: 'pending' or 'sent' means "do not send again").
 */
create or replace function public.document_email_start(doc uuid, p_recipient text, p_subject text, p_origin text, idem uuid)
returns table (email_id uuid, existing_status text)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare d public.documents; me uuid := (select auth.uid()); e public.document_emails; nid uuid;
begin
  select * into d from public.documents x where x.id = doc;
  if d.id is null or me is null or not public.has_permission(d.company_id, 'documents.view') then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  if not public.has_permission(d.company_id, 'documents.edit') then raise exception 'FORBIDDEN' using errcode = 'P0001'; end if;
  if d.document_type not in ('invoice', 'quote') or d.status in ('draft', 'cancelled') then raise exception 'DOCUMENT_EMAIL_STATUS' using errcode = 'P0001'; end if;
  if idem is null or p_origin not in ('screen', 'assistant') then raise exception 'DOCUMENT_EMAIL_INVALID' using errcode = 'P0001'; end if;
  select * into e from public.document_emails x where x.company_id = d.company_id and x.idempotency_key = idem;
  if e.id is not null then
    if e.document_id <> d.id then raise exception 'DOCUMENT_EMAIL_INVALID' using errcode = 'P0001'; end if;
    return query select e.id, e.status; return;
  end if;
  -- at most 20 e-mails per document per day (protects clients and the sending domain)
  if (select count(*) from public.document_emails x where x.document_id = d.id and x.created_at > now() - interval '1 day') >= 20 then
    raise exception 'DOCUMENT_EMAIL_LIMIT' using errcode = 'P0001';
  end if;
  insert into public.document_emails (company_id, document_id, recipient, subject, origin, idempotency_key, sent_by)
  values (d.company_id, d.id, btrim(p_recipient), left(btrim(p_subject), 200), p_origin, idem, me)
  returning id into nid;
  return query select nid, null::text;
end $$;

/** Result of the provider call, once, by the user who started it. */
create or replace function public.document_email_finish(email uuid, ok boolean, p_provider_id text, p_error text)
returns void language plpgsql security definer set search_path = '' as $$
declare e public.document_emails;
begin
  select * into e from public.document_emails x where x.id = email for update;
  if e.id is null or e.sent_by is distinct from (select auth.uid()) then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  if e.status <> 'pending' then raise exception 'DOCUMENT_EMAIL_FINISHED' using errcode = 'P0001'; end if;
  update public.document_emails set status = case when ok then 'sent' else 'failed' end, provider_id = left(p_provider_id, 120),
    error = case when ok then null else left(coalesce(p_error, 'failed'), 120) end, finished_at = now() where id = e.id;
end $$;

revoke all on function public.document_email_start(uuid, text, text, text, uuid) from public, anon;
revoke all on function public.document_email_finish(uuid, boolean, text, text) from public, anon;
grant execute on function public.document_email_start(uuid, text, text, text, uuid) to authenticated;
grant execute on function public.document_email_finish(uuid, boolean, text, text) to authenticated;

-- ------------------------------------------------------------- self-check
do $$ begin
  if (select count(*) from public.assistant_action_kinds where kind in ('client_update', 'catalog_item_update', 'crm_opportunity_move', 'document_issue', 'document_email')) <> 5 then
    raise exception 'BA0047 self-check failed: kinds';
  end if;
  if exists (select 1 from public.assistant_action_kinds where level not in ('draft', 'write', 'important')) then
    raise exception 'BA0047 self-check failed: level';
  end if;
  if has_table_privilege('authenticated', 'public.document_emails', 'INSERT') or has_table_privilege('authenticated', 'public.document_emails', 'UPDATE')
     or has_table_privilege('authenticated', 'public.document_emails', 'DELETE') or has_table_privilege('anon', 'public.document_emails', 'SELECT') then
    raise exception 'BA0047 self-check failed: document_emails privileges';
  end if;
  if has_function_privilege('anon', 'public.assistant_decide_strong(uuid, uuid, text)', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.assistant_decide_strong(uuid, uuid, text)', 'EXECUTE') then
    raise exception 'BA0047 self-check failed: assistant_decide_strong grants';
  end if;
end $$;

commit;
