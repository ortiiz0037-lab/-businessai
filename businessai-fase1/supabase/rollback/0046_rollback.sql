-- Rollback of 0046 (assistant action registry): restores the 0041 definitions (CHECK list of kinds,
-- level CHECK, hard-coded assistant_propose). Refuses — changing nothing — when an action exists whose
-- kind is not one of the six of 0041 or whose level is 'write' / 'important' (they would not fit 0041).
begin;
-- Roll back in reverse order: refuse while a later draft that builds on this one is still applied (nothing changed).
do $$ begin
  if to_regprocedure('public.assistant_decide_strong(uuid, uuid, text)') is not null or exists (select 1 from public.assistant_action_kinds where kind = 'inventory_po_draft') then
    raise exception 'BA0046 rollback: draft 0047 or 0049 is still applied; roll it back first. Nothing was changed.';
  end if;
end $$;
set local lock_timeout = '5s';
do $$ begin
  if exists (select 1 from public.assistant_actions where kind not in ('studio_draft', 'crm_note', 'crm_task', 'studio_collection_letter', 'studio_payment_voucher', 'studio_edit')
             or level not in ('draft', 'execute', 'issue')) then
    raise exception 'BA0046 rollback: actions of kinds or levels registered after 0046 exist; nothing was changed.';
  end if;
end $$;
alter table public.assistant_actions drop constraint if exists assistant_actions_kind_fkey;
alter table public.assistant_actions drop constraint if exists assistant_actions_kind_check;
alter table public.assistant_actions add constraint assistant_actions_kind_check
  check (kind in ('studio_draft', 'crm_note', 'crm_task', 'studio_collection_letter', 'studio_payment_voucher', 'studio_edit'));
alter table public.assistant_actions drop constraint if exists assistant_actions_level_check;
alter table public.assistant_actions add constraint assistant_actions_level_check check (level in ('draft', 'execute', 'issue'));

-- assistant_propose exactly as in 0041 (create or replace keeps its grants)
create or replace function public.assistant_propose(turn uuid, act_kind text, act_summary text, act_payload jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare t public.assistant_turns; me uuid := (select auth.uid()); lvl text; nid uuid;
begin
  select * into t from public.assistant_turns x where x.id = turn;
  if t.id is null or t.user_id is distinct from me or t.status <> 'open' or t.expires_at < now() or not public.has_permission(t.company_id, 'assistant.use') then
    raise exception 'ASSISTANT_NOT_FOUND' using errcode = 'P0001';
  end if;
  lvl := case act_kind when 'studio_draft' then 'draft' when 'crm_note' then 'draft' when 'crm_task' then 'draft'
                       when 'studio_collection_letter' then 'draft' when 'studio_payment_voucher' then 'draft'
                       when 'studio_edit' then 'draft' end;
  if lvl is null then raise exception 'ASSISTANT_INVALID' using errcode = 'P0001', hint = 'kind'; end if;
  if act_kind = 'studio_draft' and not public.has_permission(t.company_id, 'studio.edit') then raise exception 'FORBIDDEN' using errcode = 'P0001'; end if;
  if act_kind in ('crm_note', 'crm_task') and not public.has_permission(t.company_id, 'crm.manage') then raise exception 'FORBIDDEN' using errcode = 'P0001'; end if;
  -- 0040: Studio drafts about Finance records need Studio AND the module that owns the record (same rules as the screens)
  if act_kind = 'studio_collection_letter' and not (public.has_permission(t.company_id, 'studio.edit') and public.has_permission(t.company_id, 'documents.view')) then
    raise exception 'FORBIDDEN' using errcode = 'P0001';
  end if;
  -- 0041: an edit of an existing Studio DRAFT (applied only after the user confirms, with the version it was proposed on)
  if act_kind = 'studio_edit' and not public.has_permission(t.company_id, 'studio.edit') then raise exception 'FORBIDDEN' using errcode = 'P0001'; end if;
  if act_kind = 'studio_payment_voucher' and not (public.has_permission(t.company_id, 'studio.edit') and public.has_permission(t.company_id, 'payables.view')) then
    raise exception 'FORBIDDEN' using errcode = 'P0001';
  end if;
  if act_summary is null or char_length(btrim(act_summary)) not between 1 and 400 then raise exception 'ASSISTANT_INVALID' using errcode = 'P0001', hint = 'summary'; end if;
  if (select count(*) from public.assistant_actions a where a.conversation_id = t.conversation_id and a.status = 'proposed' and a.expires_at > now()) >= 5 then
    raise exception 'ASSISTANT_INVALID' using errcode = 'P0001', hint = 'too_many_pending';
  end if;
  insert into public.assistant_actions (company_id, conversation_id, user_id, kind, level, summary, payload, turn_id)
  values (t.company_id, t.conversation_id, me, act_kind, lvl, left(btrim(act_summary), 400), act_payload, t.id)
  returning id into nid;
  insert into public.assistant_events (company_id, user_id, conversation_id, action_id, event, detail)
  values (t.company_id, me, t.conversation_id, nid, 'action_proposed', jsonb_build_object('kind', act_kind, 'level', lvl));
  return nid;
end $$;

drop table if exists public.assistant_action_kinds;
drop function if exists ba_private.assistant_action_kind_check();
commit;
