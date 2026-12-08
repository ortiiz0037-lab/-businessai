-- Rollback of draft 0050 (scheduler controls). Restores 0048's scheduler_run. Invoices already marked overdue stay
-- overdue (their real state) and their receivables events stay. The run-log rows of the new job are removed (the
-- 0048 log does not know it); pauses are dropped (every job runs again, as with 0048).
begin;
drop function if exists public.scheduler_run_company(uuid);
drop function if exists public.scheduler_last_pass(uuid);
drop function if exists public.scheduler_set_job(uuid, text, boolean);
drop function if exists ba_private.invoices_overdue_core(uuid);
drop function if exists ba_private.scheduler_job_on(uuid, text);
drop table if exists public.scheduler_settings;
delete from public.scheduler_runs where job = 'invoices_overdue';
alter table public.scheduler_runs drop constraint if exists scheduler_runs_trigger_check;
alter table public.scheduler_runs drop column if exists trigger;
alter table public.scheduler_runs drop column if exists actor;
alter table public.scheduler_runs drop constraint if exists scheduler_runs_job_check;
alter table public.scheduler_runs add constraint scheduler_runs_job_check check (job in ('recurring_bills', 'ar_refresh', 'wf_meal_sweep', 'reminder_send'));

-- scheduler_run back to its 0048 body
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
revoke all on function public.scheduler_run() from public, anon, authenticated;
grant execute on function public.scheduler_run() to service_role;
commit;
