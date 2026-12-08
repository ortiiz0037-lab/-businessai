-- Rollback of draft 0052 (MFA in the database): the three helpers return to their 0014a bodies, the account-level
-- functions to their 0045 bodies, the ba_mfa_required policies are dropped; the factors users
-- enrolled stay in Supabase Auth (the app's login step still asks for them, but the database no longer requires it).
begin;
create or replace function public.has_permission(target uuid, permission text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.memberships m
    join public.role_permissions rp on rp.role = m.role and rp.permission_key = permission
    where m.company_id = target
      and m.user_id = (select auth.uid())
      and m.status = 'active'
  );
$$;

create or replace function public.is_company_member(target uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.memberships m
                 where m.company_id = target and m.user_id = (select auth.uid())
                   and m.status = 'active');
$$;

create or replace function public.has_company_role(target uuid, roles text[]) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.memberships m
                 where m.company_id = target and m.user_id = (select auth.uid())
                   and m.status = 'active' and m.role = any (roles));
$$;
do $$
declare t record;
begin
  for t in select tablename from pg_policies where schemaname = 'public' and policyname = 'ba_mfa_required' loop
    execute format('drop policy ba_mfa_required on public.%I', t.tablename);
  end loop;
end $$;
drop function if exists public.mfa_verified_session();

-- account-level functions back to their 0045 bodies (without the MFA guard)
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
$function$;

create or replace function public.wf_is_self(emp uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select exists (select 1 from public.employees e where e.id = emp and e.user_id = (select auth.uid())
                 and (select auth.uid()) is not null and e.status <> 'terminated')
$function$;

drop function if exists ba_private.require_mfa();
drop function if exists public.mfa_session_status();
drop function if exists ba_private.mfa_ok();
commit;
