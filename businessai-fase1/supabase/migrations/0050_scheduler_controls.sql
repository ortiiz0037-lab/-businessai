-- =====================================================================
-- BusinessAI · Migration 0050 · Scheduler controls and overdue invoices
-- =====================================================================
-- STAGING-GATE: approval required (scripts/staging/draft-gate.sh: applied only when named in APPROVED_DRAFTS)
-- STATUS: DRAFT — NOT APPLIED ANYWHERE (gated by STAGING-GATE). Requires 0048 (scheduler). Tested only on local databases
-- (supabase/tests/local/134_scheduler_controls.test.sql, scenario 60).
--
--   * scheduler_settings: a company can PAUSE each of its scheduled jobs (recurring_bills, ar_refresh,
--     invoices_overdue). Default: every job ON, as with 0048. Only company.settings.manage changes it
--     (scheduler_set_job), and every change is logged in scheduler_runs (trigger 'manual', actor).
--   * New job invoices_overdue: an issued invoice (status 'sent') whose due date has passed becomes 'overdue'
--     (the transition 0015 / 0025 already allow; nothing is posted to the ledger, no money moves, no e-mail).
--     Each change is logged in receivables_events ('marked_overdue').
--   * scheduler_run_company(target): "run now" for ONE company by a signed-in user with company.settings.manage;
--     each job runs only if the user ALSO has that module's permission (recurring bills: payables.manage;
--     collections and overdue invoices: receivables.manage) and the job is not paused. At most once every
--     5 minutes per company. Never sends e-mail (the e-mail step stays with the cron route).
--   * scheduler_runs gains trigger ('cron' | 'manual') and actor; scheduler_last_pass(target) tells a settings
--     manager WHEN the scheduler last ran (a time only, even when the pass had nothing to do for the company).
-- Rollback: supabase/rollback/0050_rollback.sql (restores 0048's scheduler_run; invoices already marked overdue stay
-- overdue — that is their real state).
-- =====================================================================

begin;

set local lock_timeout = '5s';

do $$ begin
  if to_regprocedure('public.scheduler_run()') is null or to_regclass('public.scheduler_runs') is null then
    raise exception 'BA0050: requires the draft 0048 (scheduler)';
  end if;
end $$;

-- ------------------------------------------------------------- run log: new job, trigger and actor
alter table public.scheduler_runs drop constraint if exists scheduler_runs_job_check;
alter table public.scheduler_runs add constraint scheduler_runs_job_check
  check (job in ('recurring_bills', 'ar_refresh', 'wf_meal_sweep', 'reminder_send', 'invoices_overdue'));
alter table public.scheduler_runs add column if not exists trigger text not null default 'cron';
alter table public.scheduler_runs drop constraint if exists scheduler_runs_trigger_check;
alter table public.scheduler_runs add constraint scheduler_runs_trigger_check check (trigger in ('cron', 'manual'));
alter table public.scheduler_runs add column if not exists actor uuid references auth.users(id) on delete set null;

-- ------------------------------------------------------------- per-company job switches
create table if not exists public.scheduler_settings (
  company_id uuid not null references public.companies(id) on delete cascade,
  job text not null check (job in ('recurring_bills', 'ar_refresh', 'invoices_overdue')),
  enabled boolean not null default true,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (company_id, job)
);
alter table public.scheduler_settings enable row level security;
revoke all on public.scheduler_settings from public, anon, authenticated;
grant select on public.scheduler_settings to authenticated;
grant all on public.scheduler_settings to service_role;
drop policy if exists ba_scheduler_settings_select on public.scheduler_settings;
create policy ba_scheduler_settings_select on public.scheduler_settings for select to authenticated
  using (public.has_permission(company_id, 'company.settings.manage'));

create or replace function ba_private.scheduler_job_on(target uuid, p_job text)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select s.enabled from public.scheduler_settings s where s.company_id = target and s.job = p_job), true)
$$;
revoke all on function ba_private.scheduler_job_on(uuid, text) from public, anon, authenticated;

create or replace function public.scheduler_set_job(target uuid, p_job text, p_enabled boolean)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := (select auth.uid());
  was boolean;
begin
  if uid is null or not public.has_permission(target, 'company.settings.manage') then
    raise exception 'FORBIDDEN' using errcode = 'P0001';
  end if;
  if p_job is null or p_job not in ('recurring_bills', 'ar_refresh', 'invoices_overdue') or p_enabled is null then
    raise exception 'INVALID_JOB' using errcode = 'P0001';
  end if;
  was := ba_private.scheduler_job_on(target, p_job);
  if was = p_enabled then return p_enabled; end if;
  insert into public.scheduler_settings (company_id, job, enabled, updated_by, updated_at)
  values (target, p_job, p_enabled, uid, now())
  on conflict (company_id, job) do update set enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = excluded.updated_at;
  insert into public.scheduler_runs (run_id, job, company_id, status, result, trigger, actor)
  values (gen_random_uuid(), p_job, target, 'ok', jsonb_build_object('setting', case when p_enabled then 'resumed' else 'paused' end), 'manual', uid);
  return p_enabled;
end $$;
revoke all on function public.scheduler_set_job(uuid, text, boolean) from public, anon;
grant execute on function public.scheduler_set_job(uuid, text, boolean) to authenticated;

-- when the scheduler last ran at all (a pass with nothing to do for this company leaves no row of it): a time only
create or replace function public.scheduler_last_pass(target uuid)
returns timestamptz language plpgsql stable security definer set search_path = '' as $$
begin
  if (select auth.uid()) is null or not public.has_permission(target, 'company.settings.manage') then
    raise exception 'FORBIDDEN' using errcode = 'P0001';
  end if;
  return (select max(r.created_at) from public.scheduler_runs r where r.trigger = 'cron');
end $$;
revoke all on function public.scheduler_last_pass(uuid) from public, anon;
grant execute on function public.scheduler_last_pass(uuid) to authenticated;

-- ------------------------------------------------------------- overdue invoices
create or replace function ba_private.invoices_overdue_core(target uuid)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  r record;
  n integer := 0;
begin
  for r in select d.id, d.client_id, d.due_date from public.documents d
           where d.company_id = target and d.document_type = 'invoice' and d.status = 'sent'
             and d.due_date is not null and d.due_date < public.ba_today()
           order by d.due_date, d.id for update skip locked loop
    update public.documents set status = 'overdue' where id = r.id and status = 'sent';
    if found then
      n := n + 1;
      perform public.ar_log(target, r.client_id, r.id, 'documents', r.id::text, 'marked_overdue', jsonb_build_object('due_date', r.due_date));
    end if;
  end loop;
  return n;
end $$;
revoke all on function ba_private.invoices_overdue_core(uuid) from public, anon, authenticated;

-- ------------------------------------------------------------- one pass (0048 + pauses + overdue invoices)
create or replace function public.scheduler_run()
returns table (run_id uuid, job text, companies integer, items integer, errors integer)
language plpgsql security definer set search_path = '' as $$
declare
  rid uuid := gen_random_uuid();
  c record;
  n integer; res record;
  j_items integer; j_comp integer; j_err integer;
begin
  if (select auth.uid()) is not null then raise exception 'FORBIDDEN' using errcode = 'P0001'; end if;
  if not pg_try_advisory_xact_lock(hashtextextended('ba_scheduler_run', 0)) then return; end if;

  j_items := 0; j_comp := 0; j_err := 0;
  for c in select distinct x.company_id from public.recurring_expenses x where x.status = 'active' and x.next_date <= public.ba_today() loop
    continue when not ba_private.scheduler_job_on(c.company_id, 'recurring_bills');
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

  j_items := 0; j_comp := 0; j_err := 0;
  for c in select s.company_id from public.collection_settings s where s.reminders_enabled
           union select p.company_id from public.payment_promises p where p.status = 'pending' loop
    continue when not ba_private.scheduler_job_on(c.company_id, 'ar_refresh');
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

  j_items := 0; j_comp := 0; j_err := 0;
  for c in select distinct d.company_id from public.documents d
           where d.document_type = 'invoice' and d.status = 'sent' and d.due_date is not null and d.due_date < public.ba_today() loop
    continue when not ba_private.scheduler_job_on(c.company_id, 'invoices_overdue');
    begin
      n := ba_private.invoices_overdue_core(c.company_id);
      insert into public.scheduler_runs (run_id, job, company_id, status, result) values (rid, 'invoices_overdue', c.company_id, 'ok', jsonb_build_object('invoices', n));
      j_items := j_items + n; j_comp := j_comp + 1;
    exception when others then
      insert into public.scheduler_runs (run_id, job, company_id, status, error) values (rid, 'invoices_overdue', c.company_id, 'error', left(sqlerrm, 500));
      j_err := j_err + 1;
    end;
  end loop;
  run_id := rid; job := 'invoices_overdue'; companies := j_comp; items := j_items; errors := j_err; return next;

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
revoke all on function public.scheduler_run() from public, anon, authenticated;
grant execute on function public.scheduler_run() to service_role;

-- ------------------------------------------------------------- run now, for one company, by a user
create or replace function public.scheduler_run_company(target uuid)
returns table (job text, status text, items integer)
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := (select auth.uid());
  rid uuid := gen_random_uuid();
  n integer; res record;
begin
  if uid is null or not public.has_permission(target, 'company.settings.manage') then
    raise exception 'FORBIDDEN' using errcode = 'P0001';
  end if;
  if not pg_try_advisory_xact_lock(hashtextextended('ba_scheduler_company:' || target::text, 0)) then
    raise exception 'RUN_IN_PROGRESS' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.scheduler_runs r where r.company_id = target and r.trigger = 'manual' and r.result ? 'manual_run'
             and r.created_at > now() - interval '5 minutes') then
    raise exception 'RATE_LIMITED' using errcode = 'P0001';
  end if;

  -- recurring bills (as the "generate" button of payables)
  if not ba_private.scheduler_job_on(target, 'recurring_bills') then job := 'recurring_bills'; status := 'paused'; items := 0; return next;
  elsif not public.has_permission(target, 'payables.manage') then job := 'recurring_bills'; status := 'not_allowed'; items := 0; return next;
  else
    begin
      n := ba_private.recurring_generate_core(target);
      insert into public.scheduler_runs (run_id, job, company_id, status, result, trigger, actor) values (rid, 'recurring_bills', target, 'ok', jsonb_build_object('bills', n, 'manual_run', true), 'manual', uid);
      job := 'recurring_bills'; status := 'ok'; items := n; return next;
    exception when others then
      insert into public.scheduler_runs (run_id, job, company_id, status, error, result, trigger, actor) values (rid, 'recurring_bills', target, 'error', left(sqlerrm, 500), '{"manual_run": true}', 'manual', uid);
      job := 'recurring_bills'; status := 'error'; items := 0; return next;
    end;
  end if;

  -- collections follow-up (reminders are queued, never sent here)
  if not ba_private.scheduler_job_on(target, 'ar_refresh') then job := 'ar_refresh'; status := 'paused'; items := 0; return next;
  elsif not public.has_permission(target, 'receivables.manage') then job := 'ar_refresh'; status := 'not_allowed'; items := 0; return next;
  else
    begin
      select * into res from public.ar_refresh(target);
      insert into public.scheduler_runs (run_id, job, company_id, status, result, trigger, actor)
      values (rid, 'ar_refresh', target, 'ok', jsonb_build_object('promises_resolved', res.promises_resolved, 'reminders_queued', res.reminders_queued, 'manual_run', true), 'manual', uid);
      job := 'ar_refresh'; status := 'ok'; items := coalesce(res.reminders_queued, 0); return next;
    exception when others then
      insert into public.scheduler_runs (run_id, job, company_id, status, error, result, trigger, actor) values (rid, 'ar_refresh', target, 'error', left(sqlerrm, 500), '{"manual_run": true}', 'manual', uid);
      job := 'ar_refresh'; status := 'error'; items := 0; return next;
    end;
  end if;

  -- overdue invoices
  if not ba_private.scheduler_job_on(target, 'invoices_overdue') then job := 'invoices_overdue'; status := 'paused'; items := 0; return next;
  elsif not public.has_permission(target, 'receivables.manage') then job := 'invoices_overdue'; status := 'not_allowed'; items := 0; return next;
  else
    begin
      n := ba_private.invoices_overdue_core(target);
      insert into public.scheduler_runs (run_id, job, company_id, status, result, trigger, actor) values (rid, 'invoices_overdue', target, 'ok', jsonb_build_object('invoices', n, 'manual_run', true), 'manual', uid);
      job := 'invoices_overdue'; status := 'ok'; items := n; return next;
    exception when others then
      insert into public.scheduler_runs (run_id, job, company_id, status, error, result, trigger, actor) values (rid, 'invoices_overdue', target, 'error', left(sqlerrm, 500), '{"manual_run": true}', 'manual', uid);
      job := 'invoices_overdue'; status := 'error'; items := 0; return next;
    end;
  end if;
end $$;
revoke all on function public.scheduler_run_company(uuid) from public, anon;
grant execute on function public.scheduler_run_company(uuid) to authenticated;

do $$ begin
  if has_function_privilege('anon', 'public.scheduler_run_company(uuid)', 'execute')
     or has_function_privilege('anon', 'public.scheduler_set_job(uuid, text, boolean)', 'execute')
     or has_function_privilege('anon', 'public.scheduler_last_pass(uuid)', 'execute')
     or has_function_privilege('authenticated', 'public.scheduler_run()', 'execute')
     or has_function_privilege('authenticated', 'ba_private.invoices_overdue_core(uuid)', 'execute')
     or has_function_privilege('authenticated', 'ba_private.scheduler_job_on(uuid, text)', 'execute')
     or has_function_privilege('anon', 'ba_private.scheduler_job_on(uuid, text)', 'execute') then
    raise exception 'BA0050 self-check failed: grants';
  end if;
end $$;

commit;
