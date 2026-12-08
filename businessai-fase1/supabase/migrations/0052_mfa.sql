-- =====================================================================
-- BusinessAI · Migration 0052 · Two-factor authentication (TOTP) enforced in the database
-- =====================================================================
-- STAGING-GATE: approval required (scripts/staging/draft-gate.sh: applied only when named in APPROVED_DRAFTS)
-- STATUS: DRAFT — NOT APPLIED ANYWHERE (gated by STAGING-GATE). Requires 0014a (permission helpers) and Supabase Auth's MFA tables
-- (auth.mfa_factors, present in every Supabase project; the local shim mirrors the columns used here).
-- Tested only on local databases (supabase/tests/local/136_mfa.test.sql, scenario 63).
--
-- Each user decides whether to turn on a second factor (Settings → Security). Once a user HAS a verified factor,
-- a session that only passed the password (JWT claim aal = 'aal1') is not a member of ANY company for the
-- database: the three helpers every tenant policy and module function uses (has_permission, is_company_member,
-- has_company_role) answer false until the session completes the second factor (aal = 'aal2'). So a stolen
-- password used directly against the API reads and writes nothing. Users without a factor are unaffected.
-- The helpers keep their signature, grants and every other condition (active membership, role matrix).
-- Also guarded (security review): the account-level functions that do not use the helpers (ownership transfer,
-- leaving a company, account deletion, company creation, invitations, employee link, payables_role, wf_is_self),
-- and a RESTRICTIVE policy ba_mfa_required on every company/user table as defence in depth.
begin;
set local lock_timeout = '5s';

do $$ begin
  if to_regprocedure('public.has_permission(uuid, text)') is null or to_regprocedure('public.is_company_member(uuid)') is null
     or to_regprocedure('public.has_company_role(uuid, text[])') is null then
    raise exception 'BA0052: requires 0014a (permission helpers)';
  end if;
  if to_regclass('auth.mfa_factors') is null or to_regprocedure('auth.jwt()') is null then
    raise exception 'BA0052: requires Supabase Auth MFA (auth.mfa_factors, auth.jwt())';
  end if;
  if to_regprocedure('public.account_deletion_request(text)') is null or to_regprocedure('public.payables_role(uuid)') is null
     or to_regprocedure('public.claim_employee_access(text)') is null then
    raise exception 'BA0052: requires migrations up to 0045';
  end if;
end $$;

create schema if not exists ba_private;
revoke all on schema ba_private from public;

-- true when this session may act as a member: it completed MFA, or its user has no verified factor
create or replace function ba_private.mfa_ok() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select auth.jwt() ->> 'aal'), '') = 'aal2'
      or not exists (select 1 from auth.mfa_factors f where f.user_id = (select auth.uid()) and f.status::text = 'verified')
$$;
revoke all on function ba_private.mfa_ok() from public, anon, authenticated;

create or replace function public.has_permission(target uuid, permission text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.memberships m
    join public.role_permissions rp on rp.role = m.role and rp.permission_key = permission
    where m.company_id = target
      and m.user_id = (select auth.uid())
      and m.status = 'active'
  ) and ba_private.mfa_ok();
$$;

create or replace function public.is_company_member(target uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.memberships m
                 where m.company_id = target and m.user_id = (select auth.uid())
                   and m.status = 'active') and ba_private.mfa_ok();
$$;

create or replace function public.has_company_role(target uuid, roles text[]) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.memberships m
                 where m.company_id = target and m.user_id = (select auth.uid())
                   and m.status = 'active' and m.role = any (roles)) and ba_private.mfa_ok();
$$;

-- a signed-in user can ask whether this session still needs its second factor (the app's login step uses it)
create or replace function public.mfa_session_status() returns table (has_factor boolean, session_level text)
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from auth.mfa_factors f where f.user_id = (select auth.uid()) and f.status::text = 'verified'),
         coalesce((select auth.jwt() ->> 'aal'), 'aal1')
  where (select auth.uid()) is not null
$$;


-- ---------------------------------------------------------------------------------------------------------------
-- Account-level functions that decide on their own (memberships / user_id, not the three helpers). Found by the
-- review of every SECURITY DEFINER function callable by `authenticated`: without this, a password-only session
-- could transfer ownership, leave a company, request the account's deletion, create a company, accept an
-- invitation or link an employee record through the API. Bodies are the 0045 ones plus one guard line.
-- ---------------------------------------------------------------------------------------------------------------
create or replace function ba_private.require_mfa() returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if not ba_private.mfa_ok() then
    raise exception 'MFA_REQUIRED' using errcode = '42501', hint = 'Complete the second factor (aal2) first.';
  end if;
end $$;
revoke all on function ba_private.require_mfa() from public, anon, authenticated;

create or replace function public.transfer_ownership(target uuid, new_owner uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  me public.memberships;
  m public.memberships;
begin
  perform ba_private.require_mfa();
  select * into me from public.memberships
   where company_id = target and user_id = (select auth.uid()) and status = 'active' for update;
  if not found or me.role <> 'owner' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  select * into m from public.memberships where company_id = target and user_id = new_owner for update;
  if not found or m.user_id = me.user_id then
    raise exception 'MEMBER_NOT_FOUND' using errcode = 'P0001';
  end if;
  if m.status <> 'active' then
    raise exception 'MEMBER_SUSPENDED' using errcode = 'P0001';
  end if;
  update public.memberships set role = 'admin' where id = me.id;
  update public.memberships set role = 'owner' where id = m.id;
  perform public.team_log(target, 'ownership_transferred', new_owner, null, m.role, 'owner');
end $function$;

create or replace function public.leave_company(target uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  m public.memberships;
begin
  perform ba_private.require_mfa();
  select * into m from public.memberships where company_id = target and user_id = (select auth.uid()) for update;
  if not found then
    raise exception 'MEMBER_NOT_FOUND' using errcode = 'P0001';
  end if;
  if m.role = 'owner' then
    raise exception 'MEMBER_IS_OWNER' using errcode = 'P0001', detail = 'Transfer the ownership first.';
  end if;
  delete from public.memberships where id = m.id;
  perform public.team_log(target, 'left', m.user_id, null, m.role, null);
end $function$;

create or replace function public.account_deletion_request(p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare me uuid := (select auth.uid()); sole integer;
begin
  perform ba_private.require_mfa();
  if me is null then raise exception 'FORBIDDEN' using errcode = 'P0001'; end if;
  -- companies where this user is the only active owner: they must be transferred or closed first
  select count(*) into sole from public.memberships m where m.user_id = me and m.role = 'owner' and m.status = 'active'
    and not exists (select 1 from public.memberships o where o.company_id = m.company_id and o.role = 'owner' and o.status = 'active' and o.user_id <> me);
  insert into public.account_deletion_requests (user_id, status, reason, sole_owner_of) values (me, 'pending', nullif(left(btrim(coalesce(p_reason, '')), 500), ''), sole)
  on conflict (user_id) do update set status = 'pending', reason = excluded.reason, sole_owner_of = excluded.sole_owner_of, requested_at = now(), processed_at = null
    where public.account_deletion_requests.status <> 'completed';
  return jsonb_build_object('status', 'pending', 'sole_owner_of', sole);
end $function$;

create or replace function public.account_deletion_cancel()
 RETURNS void
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  update public.account_deletion_requests set status = 'cancelled', processed_at = now() where user_id = (select auth.uid()) and status = 'pending'
    and ba_private.mfa_ok()
$function$;

create or replace function public.create_company(company_name text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  uid uuid := (select auth.uid());
  new_id uuid;
begin
  perform ba_private.require_mfa();
  if uid is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  company_name := btrim(company_name);
  if company_name is null or char_length(company_name) not between 2 and 120 then
    raise exception 'invalid_name' using errcode = '22023';
  end if;
  insert into public.companies (name, created_by) values (company_name, uid) returning id into new_id;
  insert into public.memberships (company_id, user_id, role) values (new_id, uid, 'owner');
  return new_id;
end $function$;

create or replace function public.accept_invitation(raw_token text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  uid uuid := (select auth.uid());
  inv record;
  me record;
  existing record;
begin
  perform ba_private.require_mfa();
  if uid is null then
    raise exception 'AUTH_REQUIRED' using errcode = '42501';
  end if;
  if raw_token is null or raw_token !~ '^[0-9a-f]{64}$' then
    raise exception 'INVITATION_INVALID' using errcode = 'P0001';
  end if;
  select * into inv from public.invitations where token_hash = public.team_token_hash(raw_token) for update;
  if not found then
    raise exception 'INVITATION_INVALID' using errcode = 'P0001';
  end if;
  if inv.revoked_at is not null then
    raise exception 'INVITATION_REVOKED' using errcode = 'P0001';
  end if;
  if inv.accepted_at is not null then
    raise exception 'INVITATION_USED' using errcode = 'P0001';
  end if;
  if inv.expires_at <= now() then
    raise exception 'INVITATION_EXPIRED' using errcode = 'P0001';
  end if;
  select * into me from public.team_user_email(uid);
  if me.email is distinct from inv.email then
    raise exception 'INVITATION_EMAIL_MISMATCH' using errcode = 'P0001';
  end if;
  if not me.confirmed then
    raise exception 'INVITATION_EMAIL_UNCONFIRMED' using errcode = 'P0001';
  end if;
  select * into existing from public.memberships where company_id = inv.company_id and user_id = uid;
  if found then
    -- A suspended member cannot reactivate themselves with an invitation.
    raise exception 'INVITATION_ALREADY_MEMBER' using errcode = 'P0001', hint = existing.status;
  end if;
  -- The 0011 trigger checks the plan's member limit and the subscription.
  insert into public.memberships (company_id, user_id, role, status) values (inv.company_id, uid, inv.role, 'active');
  update public.invitations set accepted_at = now(), accepted_by = uid where id = inv.id;
  perform public.team_log(inv.company_id, 'invitation_accepted', uid, inv.email, null, inv.role);
  return inv.company_id;
end $function$;

create or replace function public.claim_employee_access(raw_token text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  e public.employees;
  uid uuid := (select auth.uid());
  mail text;
  h text;
  used public.employee_access_uses;
begin
  perform ba_private.require_mfa();
  if uid is null then
    raise exception 'AUTH_REQUIRED' using errcode = '42501';
  end if;
  if raw_token is null or raw_token !~ '^[0-9a-f]{64}$' then
    raise exception 'ACCESS_INVALID' using errcode = 'P0001';
  end if;
  h := encode(sha256(convert_to(raw_token, 'UTF8')), 'hex');
  select * into e from public.employees where access_token_hash = h for update;
  if not found then
    select * into used from public.employee_access_uses u where u.token_hash = h;
    if found then
      -- the same account pressing again (back button, second tap): already done, nothing changes
      if used.user_id = uid and exists (select 1 from public.employees x where x.id = used.employee_id and x.user_id = uid) then
        return used.employee_id;
      end if;
      raise exception 'ACCESS_USED' using errcode = 'P0001';
    end if;
    raise exception 'ACCESS_INVALID' using errcode = 'P0001';
  end if;
  if e.access_expires_at <= now() or e.status <> 'active' then
    raise exception 'ACCESS_EXPIRED' using errcode = 'P0001';
  end if;
  select lower(btrim(u.email)) into mail from auth.users u where u.id = uid;
  if mail is distinct from e.email then
    raise exception 'ACCESS_EMAIL_MISMATCH' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.employees x where x.company_id = e.company_id and x.user_id = uid and x.id <> e.id) then
    raise exception 'ACCESS_ALREADY_LINKED' using errcode = 'P0001';
  end if;
  perform set_config('ba.wf_link', 'on', true);
  update public.employees set user_id = uid, access_token_hash = null, access_expires_at = null where id = e.id;
  perform set_config('ba.wf_link', '', true);
  insert into public.employee_access_uses (token_hash, employee_id, user_id) values (h, e.id, uid)
    on conflict (token_hash) do nothing;
  perform public.wf_log(e.company_id, e.id, 'employees', e.id::text, 'access_linked', '{}');
  return e.id;
end $function$;

create or replace function public.payables_role(target uuid)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select m.role from public.memberships m
  where m.company_id = target and m.user_id = (select auth.uid()) and m.status = 'active'
    and ba_private.mfa_ok()
$function$;

create or replace function public.wf_is_self(emp uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select exists (select 1 from public.employees e where e.id = emp and e.user_id = (select auth.uid())
                 and (select auth.uid()) is not null and e.status <> 'terminated')
         and ba_private.mfa_ok()
$function$;

-- ---------------------------------------------------------------------------------------------------------------
-- Defence in depth: a RESTRICTIVE policy on every table that holds company or user data. Policies that do not go
-- through the helpers (employee self-service keyed on user_id, own deletion request, …) are covered too, and so is
-- any future permissive policy that forgets the check. Applies to `authenticated` only (service role and SECURITY
-- DEFINER functions bypass RLS as before; anon policies are untouched). Evaluated once per statement.
-- ---------------------------------------------------------------------------------------------------------------
create or replace function public.mfa_verified_session() returns boolean
language sql stable security definer set search_path = '' as $$ select ba_private.mfa_ok() $$;
revoke all on function public.mfa_verified_session() from public, anon;
grant execute on function public.mfa_verified_session() to authenticated;

do $$
declare t record;
begin
  for t in
    select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity
      and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname in ('company_id', 'user_id') and not a.attisdropped)
    order by 1
  loop
    execute format('drop policy if exists ba_mfa_required on public.%I', t.relname);
    execute format('create policy ba_mfa_required on public.%I as restrictive for all to authenticated '
                   'using ((select public.mfa_verified_session())) with check ((select public.mfa_verified_session()))', t.relname);
  end loop;
end $$;

revoke all on function public.has_permission(uuid, text), public.is_company_member(uuid), public.has_company_role(uuid, text[]) from public, anon;
grant execute on function public.has_permission(uuid, text), public.is_company_member(uuid), public.has_company_role(uuid, text[]) to authenticated, service_role;
revoke all on function public.mfa_session_status() from public, anon;
grant execute on function public.mfa_session_status() to authenticated;

do $$ begin
  if has_function_privilege('anon', 'public.has_permission(uuid, text)', 'execute')
     or has_function_privilege('authenticated', 'ba_private.mfa_ok()', 'execute')
     or has_function_privilege('anon', 'public.mfa_session_status()', 'execute')
     or has_function_privilege('authenticated', 'ba_private.require_mfa()', 'execute')
     or has_function_privilege('anon', 'public.mfa_verified_session()', 'execute') then
    raise exception 'BA0052 self-check failed: grants';
  end if;
  if exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
             where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity
               and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname in ('company_id', 'user_id') and not a.attisdropped)
               and not exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname and p.policyname = 'ba_mfa_required')) then
    raise exception 'BA0052 self-check failed: a company/user table has no ba_mfa_required policy';
  end if;
end $$;

commit;
