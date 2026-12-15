-- Security surface without a session. TEST-ONLY, local throw-away database (all migrations; the harness also runs
-- it with the local drafts 0046–0048). Schema ss. Checks that:
--   * the SECURITY DEFINER functions an anonymous caller can execute are EXACTLY the reviewed list below
--     (kiosk by device token, invitation preview by token, and the server-to-database calls signed with the
--     integration key: banking and POS). A new function exposed to anon fails this suite until it is reviewed;
--   * every one of them, called anonymously with junk arguments, returns nothing or refuses — and writes nothing
--     anywhere in public;
--   * there is no view or materialized view in public (a view would run with its owner's rights and skip RLS);
--   * no function in public is executable by PUBLIC except that reviewed list (new functions are executable
--     by PUBLIC by default in Postgres: each migration must revoke it).
drop schema if exists ss cascade;
create schema ss;
create table ss.failures (msg text);
create table ss.passes (msg text);
create function ss.ok(cond boolean, msg text) returns void language plpgsql as $$
begin
  if coalesce(cond, false) then insert into ss.passes values (msg); raise notice 'PASS: %', msg;
  else insert into ss.failures values (msg); raise notice 'FAIL: %', msg; end if;
end $$;

create function ss.rows_everywhere() returns bigint language plpgsql as $$
declare t record; n bigint; total bigint := 0;
begin
  for t in select c.relname from pg_class c join pg_namespace s on s.oid = c.relnamespace where s.nspname = 'public' and c.relkind = 'r' loop
    execute format('select count(*) from public.%I', t.relname) into n;
    total := total + n;
  end loop;
  return total;
end $$;

do $$
declare
  reviewed text[] := array[
    'invitation_preview(text)', 'kiosk_info(text)', 'kiosk_punch(text,text,text,text)',
    'bank_sync_context(uuid,text,bigint,uuid,text)', 'bank_sync_apply(uuid,text,text,bigint,uuid,text)',
    'bank_webhook_record(text,text,text,text,bigint,uuid,text)',
    'pos_integration_context(uuid,text,bigint,uuid,text)', 'pos_bridge_resolve(text,text,bigint,uuid,text)',
    'pos_webhook_record(text,text,text,text,bigint,uuid,text)', 'pos_ingest_batch(uuid,text,text,bigint,uuid,text)',
    'pos_sync_due(text,bigint,uuid,text,integer)', 'pos_settlement_record(uuid,text,text,bigint,uuid,text)',
    'pos_integration_token_update(uuid,text,text,bigint,uuid,text)', 'pos_integrations_active(text,text,bigint,uuid,text)'];
  exposed text[];
  extra text; missing text;
  f record; args text; res text; e text; leaked text := ''; refused integer := 0; empty integer := 0;
  before bigint; after bigint;
begin
  -- the deployed surface (some functions only exist after later migrations: only those present are expected)
  select coalesce(array_agg(p.oid::regprocedure::text order by 1), '{}') into exposed
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.prosecdef and has_function_privilege('anon', p.oid, 'EXECUTE');
  select string_agg(x, ' ') into extra from unnest(exposed) x where x <> all (reviewed);
  perform ss.ok(extra is null, 'A: no SECURITY DEFINER function beyond the reviewed list is executable without a session ' || coalesce(extra, ''));
  select string_agg(x, ' ') into missing from unnest(reviewed) x where to_regprocedure('public.' || x) is not null and x <> all (exposed);
  perform ss.ok(missing is null, 'A: the reviewed list matches what is deployed (' || cardinality(exposed) || ' functions) ' || coalesce(missing, ''));

  -- junk calls as anon: nothing comes back, nothing is written
  before := ss.rows_everywhere();
  for f in select p.oid, p.proname, p.proargtypes from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.prosecdef and has_function_privilege('anon', p.oid, 'EXECUTE') loop
    select string_agg(case t::regtype::text when 'text' then quote_literal('junk-' || md5(random()::text)) when 'uuid' then quote_literal(gen_random_uuid()::text) || '::uuid'
                                            when 'bigint' then extract(epoch from now())::bigint::text when 'integer' then '5' when 'jsonb' then '''{}''::jsonb' else 'null' end, ', ' order by o)
      into args from unnest(f.proargtypes::oid[]) with ordinality u(t, o);
    begin
      perform set_config('request.jwt.claims', '{"role":"anon"}', true);
      set local role anon;
      execute format('select to_jsonb(x)::text from public.%I(%s) x limit 1', f.proname, coalesce(args, '')) into res;
      reset role;
      if res is null or res in ('null', '""', '[]', '{}', 'false', '0') or res ~ '^\{("[a-z_]+": (null|false|0|"")(, )?)*\}$' then empty := empty + 1;
      -- an explicit refusal: every non-null value is a status / error / code that says invalid, forbidden, expired…
      elsif left(res, 1) = '{' and not exists (select 1 from jsonb_each(res::jsonb) kv where kv.value <> 'null'::jsonb
              and not (kv.key in ('status', 'error', 'code', 'reason') and kv.value #>> '{}' ~* '(invalid|forbidden|denied|not_found|expired|unknown|refused|signature)')) then refused := refused + 1;
      else leaked := leaked || f.proname || '=' || left(res, 80) || ' '; end if;
    exception when others then
      reset role; refused := refused + 1;
    end;
  end loop;
  after := ss.rows_everywhere();
  perform ss.ok(leaked = '', format('B: junk anonymous calls return nothing (%s refused, %s empty) %s', refused, empty, leaked));
  perform ss.ok(after = before, format('B: … and write nothing in public (%s rows before, %s after)', before, after));

  -- views would bypass RLS (they run as their owner)
  select string_agg(c.relname, ' ') into extra from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind in ('v', 'm') and not coalesce(c.reloptions::text like '%security_invoker=true%', false);
  perform ss.ok(extra is null, 'C: no owner-rights view or materialized view in public ' || coalesce(extra, ''));

  -- PUBLIC keeps EXECUTE only on the reviewed functions (plain SQL helpers without SECURITY DEFINER run with the caller's rights)
  select string_agg(p.oid::regprocedure::text, ' ') into extra from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.prosecdef
     and exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0 and a.privilege_type = 'EXECUTE')
     and p.oid::regprocedure::text <> all (reviewed);
  perform ss.ok(extra is null, 'D: no other SECURITY DEFINER function keeps the default EXECUTE for PUBLIC ' || coalesce(extra, ''));
end $$;

do $$ begin
  if exists (select 1 from ss.failures) then
    raise exception 'SECURITY SURFACE TESTS FAILED: %', (select string_agg(msg, ' | ') from ss.failures);
  end if;
  raise notice 'ALL SECURITY SURFACE TESTS PASSED (%)', (select count(*) from ss.passes);
end $$;
