-- Rollback of draft 0048 (scheduler). Refuses while automatic sending is ON for any company or a reminder
-- is claimed by a pass in progress (nothing is changed then). The run log is dropped (it only records passes);
-- bills, reminders and events created by passes stay (they are the company's records).
-- Roll back in reverse order: refuse while a later draft that builds on this one is still applied (nothing changed).
begin;

do $$ begin
  if to_regclass('public.scheduler_settings') is not null then
    raise exception 'BA0048 rollback: draft 0050 is still applied; roll it back first. Nothing was changed.';
  end if;
end $$;
do $$ begin
  if exists (select 1 from public.collection_settings where auto_send) or exists (select 1 from public.collection_reminders where claimed_until > now()) then
    raise exception 'BA0048 rollback: automatic reminder sending is ON or a pass is sending; turn it off and retry. Nothing was changed.';
  end if;
end $$;

drop function if exists public.scheduler_run();
drop function if exists public.scheduler_claim_reminders(integer);
drop function if exists public.scheduler_reminder_result(uuid, boolean, text);
drop function if exists public.ar_set_auto_send(uuid, boolean);
drop table if exists public.scheduler_runs;
alter table public.collection_settings drop column if exists auto_send;
alter table public.collection_reminders drop column if exists claimed_until;

-- recurring_generate back to its 0024 body
create or replace function public.recurring_generate(target uuid)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  r public.recurring_expenses;
  d date;
  n integer := 0;
  k integer;
  bid uuid;
  today date := public.ba_today();
begin
  if not public.has_permission(target, 'payables.manage') then
    raise exception 'FORBIDDEN' using errcode = 'P0001';
  end if;
  perform public.payables_ensure(target);
  for r in select * from public.recurring_expenses where company_id = target and status = 'active' and next_date <= today
           order by created_at for update loop
    d := r.next_date;
    k := 0;
    while d <= today and (r.end_date is null or d <= r.end_date) and k < 36 loop
      insert into public.bills (company_id, vendor_id, bill_date, due_date, description, recurring_id, recurring_period)
      values (target, r.vendor_id, d, d + r.due_days, r.description, r.id, d)
      on conflict (recurring_id, recurring_period) where recurring_id is not null do nothing
      returning id into bid;
      if bid is not null then
        insert into public.bill_lines (company_id, bill_id, line_no, category_id, description, amount_cents)
        values (target, bid, 1, r.category_id, r.description, r.amount_cents);
        if r.auto_submit then perform public.bill_submit(bid); end if;
        n := n + 1;
      end if;
      bid := null;
      d := public.recurring_next(d, r.frequency);
      k := k + 1;
    end loop;
    update public.recurring_expenses set next_date = d where id = r.id;
  end loop;
  perform public.payables_log(target, 'recurring_expenses', target::text, 'generated', jsonb_build_object('bills', n, 'up_to', today));
  return n;
end $$;
drop function if exists ba_private.recurring_generate_core(uuid);

commit;
