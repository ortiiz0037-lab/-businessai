-- Rollback of 0054_ai_spend_guard (Staging only).
-- Refuses while the guard holds a spend record or an open reservation: dropping it would reset the
-- accumulated spend that the US$4.50 cap depends on. With only refusals (or nothing) recorded, it removes
-- the functions and tables and the catalog is identical to before 0054.
begin;
set local lock_timeout = '5s';
do $$
begin
  if to_regclass('ba_private.ai_spend_calls') is not null
     and exists (select 1 from ba_private.ai_spend_calls where status <> 'refused') then
    raise exception 'BA0054 rollback: the spend guard has recorded calls (spend or reservations); keep it (switch the assistant off with ASSISTANT_DISABLED=1 instead)';
  end if;
end $$;
drop function if exists public.ai_spend_reserve(uuid, uuid, uuid, text, bigint);
drop function if exists public.ai_spend_settle(uuid, text, bigint, text, integer, integer, integer, integer, text);
drop function if exists public.ai_spend_status();
drop function if exists ba_private.ai_spend_totals();
drop function if exists ba_private.ai_spend_allow_models(text[]);
drop function if exists ba_private.ai_spend_resume();
drop table if exists ba_private.ai_spend_calls;
drop table if exists ba_private.ai_spend_state;
commit;
