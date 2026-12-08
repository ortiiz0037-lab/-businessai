-- Rollback of 0047 (assistant levels 3 and 4, document e-mail log): restores assistant_propose of 0046 and
-- assistant_decide of 0030, removes assistant_decide_strong, document_email_start / _finish, the
-- document_emails table, the confirm_digest column and the five kinds of 0047.
-- Refuses — changing nothing — while an action of a kind of 0047 or of level write / important exists, or
-- while document_emails holds rows (the log of e-mails sent to clients is never dropped silently).
begin;
-- Roll back in reverse order: refuse while a later draft that builds on this one is still applied (nothing changed).
do $$ begin
  if exists (select 1 from public.assistant_action_kinds where kind = 'inventory_po_draft') then
    raise exception 'BA0047 rollback: draft 0049 is still applied; roll it back first. Nothing was changed.';
  end if;
end $$;
set local lock_timeout = '5s';
do $$ begin
  if exists (select 1 from public.assistant_actions where level in ('write', 'important')
             or kind in ('client_update', 'catalog_item_update', 'crm_opportunity_move', 'document_issue', 'document_email')) then
    raise exception 'BA0047 rollback: actions of level write / important exist; nothing was changed.';
  end if;
  if to_regclass('public.document_emails') is not null and exists (select 1 from public.document_emails) then
    raise exception 'BA0047 rollback: document_emails holds the log of sent e-mails; nothing was changed.';
  end if;
end $$;

-- no level-4 action exists, so no mismatch event can exist either (they belong to level-4 actions)
alter table public.assistant_events drop constraint if exists assistant_events_event_check;
alter table public.assistant_events add constraint assistant_events_event_check check (event in ('turn', 'tool', 'tool_denied', 'limit', 'provider_error', 'refused', 'flagged',
  'action_proposed', 'action_confirmed', 'action_cancelled', 'action_expired', 'action_executed', 'action_failed', 'conversation_archived', 'action_claimed',
  'budget_alert', 'turn_abandoned'));
drop function if exists public.assistant_decide_strong(uuid, uuid, text);
drop function if exists public.document_email_start(uuid, text, text, text, uuid);
drop function if exists public.document_email_finish(uuid, boolean, text, text);
drop table if exists public.document_emails;
alter table public.assistant_actions drop constraint if exists assistant_actions_confirm_digest_check;
alter table public.assistant_actions drop column if exists confirm_digest;
delete from public.assistant_action_kinds where kind in ('client_update', 'catalog_item_update', 'crm_opportunity_move', 'document_issue', 'document_email');

-- assistant_propose exactly as in 0046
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

-- assistant_decide exactly as in 0030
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
commit;
