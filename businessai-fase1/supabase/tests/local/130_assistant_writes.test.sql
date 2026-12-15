-- Assistant levels 3 (write) and 4 (important) and the document e-mail log (draft 0047). TEST-ONLY, local
-- throw-away database with every migration up to 0045 plus drafts 0046 and 0047. Schema aw.
--   * the five kinds of 0047 are registered with their level and permissions; every permission is required;
--   * level 3 needs target / before / after (and before <> after); level 4 needs review, expires in 10 minutes
--     and records the SHA-256 of its payload;
--   * the plain decision cannot confirm a level-4 action (it can cancel it); the reinforced decision needs the
--     exact digest, is idempotent per request key, refuses other users, other levels and expired actions;
--   * document_email_start / _finish: only issued invoices / quotes, documents.edit, idempotent, once, per user,
--     limited per day, isolated per company; the table is read-only from the API.
\set ON_ERROR_STOP 1
set client_min_messages = notice;
create schema aw;
create table aw.ctx (key text primary key, val text not null);
create function aw.id(k text) returns uuid language sql stable as $$ select val::uuid from aw.ctx where key = k $$;
create table aw.failures (msg text);
create function aw.ok(cond boolean, msg text) returns void language plpgsql as $$
begin
  if coalesce(cond, false) then raise notice 'PASS: %', msg;
  else raise notice 'FAIL: %', msg; insert into aw.failures values (msg); end if;
end $$;
create function aw.call(who text, stmt text) returns text language plpgsql as $$
declare r text;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', aw.id(who), 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin execute stmt into r; exception when others then r := 'ERR:' || sqlerrm || ' ' || coalesce((select ''), ''); end;
  reset role; perform set_config('request.jwt.claims', '', true);
  return r;
end $$;
-- the hint carries the reason (before_after_required, review_required, strong_confirmation_required)
create function aw.call_hint(who text, stmt text) returns text language plpgsql as $$
declare r text; h text;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', aw.id(who), 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin execute stmt into r; exception when others then get stacked diagnostics h = pg_exception_hint; r := 'ERR:' || sqlerrm || ' hint=' || coalesce(h, ''); end;
  reset role; perform set_config('request.jwt.claims', '', true);
  return r;
end $$;
create function aw.propose(who text, turn text, kind text, payload jsonb) returns text language sql as $$
  select aw.call_hint(who, format('select public.assistant_propose(%L, %L, %L, %L)::text', aw.id(turn), kind, 'Propuesta ' || kind, payload))
$$;
grant usage on schema aw to authenticated;
grant select on aw.ctx to authenticated;
grant execute on all functions in schema aw to authenticated;
insert into aw.ctx values
  ('owner', 'f7100000-0000-4000-8000-000000000001'), ('member', 'f7100000-0000-4000-8000-000000000003'), ('other', 'f7100000-0000-4000-8000-000000000004'),
  ('A', 'f7200000-0000-4000-8000-000000000001'), ('B', 'f7200000-0000-4000-8000-000000000002'),
  ('cO', 'f7300000-0000-4000-8000-000000000001'), ('cM', 'f7300000-0000-4000-8000-000000000003'), ('cX', 'f7300000-0000-4000-8000-000000000004'),
  ('tO', 'f7400000-0000-4000-8000-000000000001'), ('tM', 'f7400000-0000-4000-8000-000000000003'), ('tX', 'f7400000-0000-4000-8000-000000000004'),
  ('cli', 'f7500000-0000-4000-8000-000000000001'), ('cliB', 'f7500000-0000-4000-8000-000000000002'),
  ('docDraft', 'f7600000-0000-4000-8000-000000000001'), ('docSent', 'f7600000-0000-4000-8000-000000000002'), ('docB', 'f7600000-0000-4000-8000-000000000003'),
  ('k1', 'f7700000-0000-4000-8000-000000000001'), ('k2', 'f7700000-0000-4000-8000-000000000002'), ('k3', 'f7700000-0000-4000-8000-000000000003');
insert into auth.users (id, email) select val::uuid, key || '@aw.test' from aw.ctx where key in ('owner', 'member', 'other');
insert into public.companies (id, name, created_by) values (aw.id('A'), 'Escrituras A', aw.id('owner')), (aw.id('B'), 'Escrituras B', aw.id('other'));
insert into public.company_subscriptions (company_id, stripe_customer_id, stripe_subscription_id, plan, status) values
  (aw.id('A'), 'cus_aw_a', 'sub_aw_a', 'premium', 'active'), (aw.id('B'), 'cus_aw_b', 'sub_aw_b', 'premium', 'active');
insert into public.memberships (company_id, user_id, role) values (aw.id('A'), aw.id('owner'), 'owner'), (aw.id('A'), aw.id('member'), 'member'), (aw.id('B'), aw.id('other'), 'owner');
insert into public.assistant_conversations (id, company_id, user_id, title) values
  (aw.id('cO'), aw.id('A'), aw.id('owner'), 'Dueño'), (aw.id('cM'), aw.id('A'), aw.id('member'), 'Miembro'), (aw.id('cX'), aw.id('B'), aw.id('other'), 'Otra');
insert into public.assistant_turns (id, company_id, conversation_id, user_id) values
  (aw.id('tO'), aw.id('A'), aw.id('cO'), aw.id('owner')), (aw.id('tM'), aw.id('A'), aw.id('cM'), aw.id('member')), (aw.id('tX'), aw.id('B'), aw.id('cX'), aw.id('other'));
insert into public.clients (id, company_id, name, email, status) values
  (aw.id('cli'), aw.id('A'), 'Cliente Uno', 'uno@cliente.test', 'active'), (aw.id('cliB'), aw.id('B'), 'Cliente B', 'b@cliente.test', 'active');
insert into public.documents (id, company_id, client_id, document_type, document_number, status, title, issue_date, due_date, subtotal, tax, total, items) values
  (aw.id('docDraft'), aw.id('A'), aw.id('cli'), 'invoice', null, 'draft', 'Borrador', current_date, current_date + 30, 100, 0, 100, '[]'),
  (aw.id('docSent'), aw.id('A'), aw.id('cli'), 'invoice', 'AW-0001', 'sent', 'Emitida', current_date, current_date + 30, 250, 0, 250, '[]'),
  (aw.id('docB'), aw.id('B'), aw.id('cliB'), 'invoice', 'AWB-0001', 'sent', 'Otra empresa', current_date, current_date + 30, 75, 0, 75, '[]');

-- ------------------------------------------------------------- registry
do $$ begin
  perform aw.ok((select string_agg(kind || ':' || module || ':' || level || ':' || array_to_string(permissions, '+'), ',' order by kind) from public.assistant_action_kinds
                 where kind in ('client_update', 'catalog_item_update', 'crm_opportunity_move', 'document_issue', 'document_email')) =
    'catalog_item_update:catalog:write:catalog.manage,client_update:clients:write:clients.edit,crm_opportunity_move:crm:write:crm.manage,document_email:documents:important:documents.view+documents.edit,document_issue:documents:important:documents.view+documents.edit',
    'the five kinds of 0047 with module, level and permissions');
  perform aw.ok((select count(*) from public.assistant_action_kinds where kind in ('studio_draft', 'studio_edit', 'studio_collection_letter', 'studio_payment_voucher', 'crm_note', 'crm_task') and level = 'draft') = 6,
    'the six draft kinds are unchanged');
  -- level 5 still cannot be registered
  begin
    insert into public.assistant_action_kinds (kind, module, level, permissions) values ('bank_transfer_send', 'bank', 'screen', array['bank.manage']);
    perform aw.ok(false, 'a level-5 kind cannot be registered');
  exception when check_violation then perform aw.ok(true, 'a level-5 kind cannot be registered (no such level)'); end;
end $$;

-- ------------------------------------------------------------- level 3: before / after
do $$
declare r text; good jsonb := jsonb_build_object('target', jsonb_build_object('client_id', aw.id('cli')), 'before', jsonb_build_object('phone', null), 'after', jsonb_build_object('phone', '787-555-0101'));
begin
  r := aw.propose('owner', 'tO', 'client_update', '{}');
  perform aw.ok(r like '%before_after_required%', 'a write proposal without target / before / after is refused: ' || r);
  r := aw.propose('owner', 'tO', 'client_update', jsonb_build_object('target', jsonb_build_object('client_id', aw.id('cli')), 'before', jsonb_build_object('phone', 'x'), 'after', jsonb_build_object('phone', 'x')));
  perform aw.ok(r like '%before_after_required%', 'a write that changes nothing (before = after) is refused');
  r := aw.propose('owner', 'tO', 'client_update', jsonb_build_object('target', 'x', 'before', jsonb_build_object('a', 1), 'after', jsonb_build_object('a', 2)));
  perform aw.ok(r like '%before_after_required%', 'target must be an object');
  r := aw.propose('owner', 'tO', 'client_update', good);
  perform aw.ok(r ~ '^[0-9a-f-]{36}$', 'the owner proposes a client update with before / after: ' || r);
  perform aw.ok((select level || '/' || status || '/' || (confirm_digest is null)::text from public.assistant_actions where id = r::uuid) = 'write/proposed/true', 'level write, proposed, no digest');
  perform aw.ok((select expires_at between now() + interval '29 minutes' and now() + interval '31 minutes' from public.assistant_actions where id = r::uuid), 'a write proposal expires in 30 minutes');
  insert into aw.ctx values ('aWrite', r);
  r := aw.propose('member', 'tM', 'catalog_item_update', jsonb_build_object('target', jsonb_build_object('item_id', gen_random_uuid()), 'before', jsonb_build_object('price', '1.00'), 'after', jsonb_build_object('price', '2.00')));
  perform aw.ok(r like '%FORBIDDEN%', 'a member without catalog.manage cannot propose a catalog change');
  r := aw.propose('member', 'tM', 'crm_opportunity_move', jsonb_build_object('target', jsonb_build_object('opportunity_id', gen_random_uuid()), 'before', jsonb_build_object('stage', 'a'), 'after', jsonb_build_object('stage', 'b')));
  perform aw.ok(r ~ '^[0-9a-f-]{36}$', 'a member with crm.manage proposes an opportunity move');
  r := aw.propose('other', 'tO', 'client_update', good);
  perform aw.ok(r like '%ASSISTANT_NOT_FOUND%', 'another company cannot use the turn');
  -- the plain decision confirms a write
  r := aw.call('owner', format('select status from public.assistant_decide(%L, %L, %L)', aw.id('aWrite'), 'confirm', aw.id('k1')));
  perform aw.ok(r = 'confirmed', 'the owner confirms the write on screen: ' || r);
  r := aw.call('owner', format('select status from public.assistant_decide_strong(%L, %L, %L)', aw.id('aWrite'), aw.id('k2'), repeat('0', 64)));
  perform aw.ok(r like '%ASSISTANT_INVALID%', 'the reinforced decision is only for level 4');
end $$;

-- ------------------------------------------------------------- level 4: reinforced confirmation
do $$
declare r text; p jsonb := jsonb_build_object('document_id', aw.id('docSent'), 'review', jsonb_build_object('to', 'uno@cliente.test', 'number', 'AW-0001', 'total', '250.00'));
  d text;
begin
  r := aw.propose('owner', 'tO', 'document_email', jsonb_build_object('document_id', aw.id('docSent')));
  perform aw.ok(r like '%review_required%', 'an important proposal without review is refused: ' || r);
  r := aw.propose('owner', 'tO', 'document_email', p);
  perform aw.ok(r ~ '^[0-9a-f-]{36}$', 'the owner proposes sending the invoice: ' || r);
  insert into aw.ctx values ('aMail', r);
  select confirm_digest into d from public.assistant_actions where id = r::uuid;
  perform aw.ok(d = encode(sha256(convert_to(p::text, 'UTF8')), 'hex'), 'the digest is the SHA-256 of the payload');
  perform aw.ok((select level = 'important' and expires_at <= now() + interval '10 minutes' and expires_at > now() + interval '9 minutes' from public.assistant_actions where id = r::uuid),
    'level important, expires in 10 minutes');
  r := aw.call_hint('owner', format('select status from public.assistant_decide(%L, %L, %L)', aw.id('aMail'), 'confirm', aw.id('k1')));
  perform aw.ok(r like '%strong_confirmation_required%', 'the plain decision cannot confirm a level-4 action: ' || r);
  perform aw.ok((select status from public.assistant_actions where id = aw.id('aMail')) = 'proposed', '… and it stays proposed');
  r := aw.call('owner', format('select coalesce((select status from public.assistant_decide_strong(%L, %L, %L)), %L)', aw.id('aMail'), aw.id('k2'), repeat('a', 64), 'no row'));
  perform aw.ok(r = 'no row', 'a wrong digest confirms nothing: ' || r);
  perform aw.ok((select status from public.assistant_actions where id = aw.id('aMail')) = 'proposed', '… the action stays proposed');
  perform aw.ok(exists (select 1 from public.assistant_events where action_id = aw.id('aMail') and event = 'action_confirm_mismatch'), '… and the mismatch is audited');
  r := aw.call('member', format('select status from public.assistant_decide_strong(%L, %L, %L)', aw.id('aMail'), aw.id('k2'), d));
  perform aw.ok(r like '%ASSISTANT_NOT_FOUND%', 'another user cannot confirm it');
  r := aw.call('other', format('select status from public.assistant_decide_strong(%L, %L, %L)', aw.id('aMail'), aw.id('k2'), d));
  perform aw.ok(r like '%ASSISTANT_NOT_FOUND%', 'another company cannot confirm it');
  r := aw.call('owner', format('select status from public.assistant_decide_strong(%L, %L, %L)', aw.id('aMail'), aw.id('k2'), d));
  perform aw.ok(r = 'confirmed', 'the owner confirms with the exact digest: ' || r);
  perform aw.ok((select detail ->> 'strong' from public.assistant_events where action_id = aw.id('aMail') and event = 'action_confirmed') = 'true', 'the reinforced confirmation is audited');
  r := aw.call('owner', format('select status from public.assistant_decide_strong(%L, %L, %L)', aw.id('aMail'), aw.id('k2'), d));
  perform aw.ok(r = 'confirmed', 'the same request again is idempotent');
  r := aw.call('owner', format('select status from public.assistant_decide_strong(%L, %L, %L)', aw.id('aMail'), aw.id('k3'), d));
  perform aw.ok(r like '%ALREADY_DECIDED%', 'another request after the decision is refused');
  -- cancel is allowed with the plain decision
  r := aw.propose('owner', 'tO', 'document_issue', jsonb_build_object('document_id', aw.id('docDraft'), 'review', jsonb_build_object('number', null, 'total', '100.00')));
  perform aw.ok(r ~ '^[0-9a-f-]{36}$', 'the owner proposes issuing the draft invoice');
  insert into aw.ctx values ('aIssue', r);
  r := aw.call('owner', format('select status from public.assistant_decide(%L, %L, %L)', aw.id('aIssue'), 'cancel', gen_random_uuid()));
  perform aw.ok(r = 'cancelled', 'a level-4 action can be cancelled with the plain decision');
  -- an expired level-4 action
  r := aw.propose('owner', 'tO', 'document_issue', jsonb_build_object('document_id', aw.id('docDraft'), 'review', jsonb_build_object('number', null, 'total', '100.00')));
  update public.assistant_actions set expires_at = now() - interval '1 second' where id = r::uuid;
  select confirm_digest into d from public.assistant_actions where id = r::uuid;
  perform aw.ok(aw.call('owner', format('select status from public.assistant_decide_strong(%L, %L, %L)', r, gen_random_uuid(), d)) = 'expired', 'after 10 minutes it expires instead of confirming');
end $$;

-- ------------------------------------------------------------- document e-mail log
do $$
declare r text; eid text;
begin
  r := aw.call('owner', format('select email_id::text from public.document_email_start(%L, %L, %L, %L, %L)', aw.id('docDraft'), 'uno@cliente.test', 'Factura', 'screen', gen_random_uuid()));
  perform aw.ok(r like '%DOCUMENT_EMAIL_STATUS%', 'a draft is never e-mailed: ' || r);
  eid := aw.call('owner', format('select email_id::text from public.document_email_start(%L, %L, %L, %L, %L)', aw.id('docSent'), 'uno@cliente.test', 'Factura AW-0001', 'assistant', aw.id('k1')));
  perform aw.ok(eid ~ '^[0-9a-f-]{36}$', 'an issued invoice can be e-mailed: ' || eid);
  r := aw.call('owner', format('select coalesce(existing_status, %L) from public.document_email_start(%L, %L, %L, %L, %L)', 'new', aw.id('docSent'), 'uno@cliente.test', 'Factura AW-0001', 'assistant', aw.id('k1')));
  perform aw.ok(r = 'pending', 'the same key again reports the pending send (never sent twice)');
  r := aw.call('member', format('select public.document_email_finish(%L, true, %L, null)::text', eid, 'msg_1'));
  perform aw.ok(r like '%DOCUMENT_NOT_FOUND%', 'another user cannot finish it');
  r := aw.call('owner', format('select public.document_email_finish(%L, true, %L, null)::text', eid, 'msg_1'));
  perform aw.ok(r is null or r = '', 'the user who started it records the result');
  perform aw.ok((select status || '/' || provider_id from public.document_emails where id = eid::uuid) = 'sent/msg_1', 'status sent with the provider id');
  r := aw.call('owner', format('select public.document_email_finish(%L, false, null, %L)::text', eid, 'x'));
  perform aw.ok(r like '%DOCUMENT_EMAIL_FINISHED%', 'the result is recorded once');
  r := aw.call('owner', format('select coalesce(existing_status, %L) from public.document_email_start(%L, %L, %L, %L, %L)', 'new', aw.id('docSent'), 'uno@cliente.test', 'Factura AW-0001', 'assistant', aw.id('k1')));
  perform aw.ok(r = 'sent', 'a retry after the send reports it as sent');
  r := aw.call('owner', format('select email_id::text from public.document_email_start(%L, %L, %L, %L, %L)', aw.id('docB'), 'b@cliente.test', 'x', 'screen', gen_random_uuid()));
  perform aw.ok(r like '%DOCUMENT_NOT_FOUND%', 'a document of another company is not found');
  r := aw.call('other', format('select count(*)::text from public.document_emails'));
  perform aw.ok(r = '0', 'another company sees none of A''s e-mails');
  r := aw.call('member', format('select count(*)::text from public.document_emails'));
  perform aw.ok(r = '1', 'a member with documents.view sees the log of A');
  r := aw.call('owner', format('insert into public.document_emails (company_id, document_id, recipient, subject, origin, idempotency_key, sent_by) values (%L, %L, %L, %L, %L, %L, %L) returning id::text',
    aw.id('A'), aw.id('docSent'), 'x@y.test', 's', 'screen', gen_random_uuid(), aw.id('owner')));
  perform aw.ok(r like '%permission denied%', 'the log cannot be written directly');
  r := aw.call('owner', format('update public.document_emails set status = %L returning id::text', 'failed'));
  perform aw.ok(r like '%permission denied%', 'nor changed');
  r := aw.call('owner', format('select email_id::text from public.document_email_start(%L, %L, %L, %L, %L)', aw.id('docSent'), 'not-an-email', 'x', 'screen', gen_random_uuid()));
  perform aw.ok(r like '%ERR%', 'an invalid recipient is refused');
  -- daily limit: 20 per document
  for i in 1..19 loop
    perform aw.call('owner', format('select email_id::text from public.document_email_start(%L, %L, %L, %L, %L)', aw.id('docSent'), 'uno@cliente.test', 'Factura', 'screen', gen_random_uuid()));
  end loop;
  r := aw.call('owner', format('select email_id::text from public.document_email_start(%L, %L, %L, %L, %L)', aw.id('docSent'), 'uno@cliente.test', 'Factura', 'screen', gen_random_uuid()));
  perform aw.ok(r like '%DOCUMENT_EMAIL_LIMIT%', 'at most 20 e-mails per document per day: ' || r);
  perform aw.ok(not has_function_privilege('anon', 'public.document_email_start(uuid, text, text, text, uuid)', 'EXECUTE')
    and not has_table_privilege('anon', 'public.document_emails', 'SELECT'), 'nothing is reachable without a session');
end $$;

do $$ begin
  if exists (select 1 from aw.failures) then raise exception 'ASSISTANT WRITES TESTS FAILED: %', (select string_agg(msg, ' | ') from aw.failures); end if;
  raise notice 'ALL ASSISTANT WRITES TESTS PASSED';
end $$;
