-- READ-ONLY diagnosis of ONE Staging account's password-recovery path (never Production).
-- The account is identified only by sha256(lower(trim(email))) in :'h' and of its local part in :'lh':
-- no address is stored in the repository or printed here (only booleans, dates, counts and domains).
-- Why these tables answer "why did the recovery email never reach Resend":
--   Supabase Auth (POST /recover) returns 200 WITHOUT sending when no account has that address; when an account
--   exists it writes the audit entry `user_recovery_requested` and sets recovery_sent_at in the SAME transaction
--   as handing the email to SMTP, so both are rolled back when the SMTP hand-off fails.
begin transaction read only;

\echo '== 1. accounts with exactly this address (normalised)'
select count(*) as accounts from auth.users where encode(sha256(convert_to(lower(btrim(email)), 'UTF8')), 'hex') = :'h';

select (email_confirmed_at is not null) as confirmed,
       (banned_until is not null and banned_until > now()) as banned,
       (deleted_at is not null) as soft_deleted,
       (coalesce(encrypted_password, '') <> '') as has_password,
       coalesce(raw_app_meta_data->>'provider', '-') as provider,
       coalesce(is_anonymous, false) as anonymous,
       (raw_user_meta_data ? 'businessai_e2e') as e2e_test_account,
       (email <> lower(btrim(email))) as stored_with_case_or_spaces,
       aud, created_at, last_sign_in_at, recovery_sent_at, confirmation_sent_at,
       (email_change is not null and email_change <> '') as email_change_pending
from auth.users where encode(sha256(convert_to(lower(btrim(email)), 'UTF8')), 'hex') = :'h';

\echo '== 2. accounts with the same local part at ANOTHER domain (domain only)'
select split_part(lower(email), '@', 2) as domain, count(*) as accounts,
       bool_or(email_confirmed_at is not null) as any_confirmed
from auth.users
where encode(sha256(convert_to(split_part(lower(btrim(email)), '@', 1), 'UTF8')), 'hex') = :'lh'
  and encode(sha256(convert_to(lower(btrim(email)), 'UTF8')), 'hex') <> :'h'
group by 1 order by 1;

\echo '== 3. Auth audit trail of this address, last 30 days (actions only)'
select created_at, payload->>'action' as action, coalesce(payload->>'log_type', '-') as log_type
from auth.audit_log_entries
where created_at > now() - interval '30 days'
  and :'h' in (encode(sha256(convert_to(lower(btrim(coalesce(payload->>'actor_username', ''))), 'UTF8')), 'hex'),
               encode(sha256(convert_to(lower(btrim(coalesce(payload->'traits'->>'user_email', ''))), 'UTF8')), 'hex'))
order by created_at desc limit 60;

\echo '== 4. whole project: e-mails Auth handed to SMTP per day since 2026-11-15 (all accounts, counts only)'
select date_trunc('day', created_at)::date as day, payload->>'action' as action, count(*) as n
from auth.audit_log_entries
where created_at >= '2026-11-15'
  and payload->>'action' in ('user_recovery_requested', 'user_confirmation_requested', 'user_signedup', 'user_invited',
                             'user_reauthenticate_requested', 'user_deleted')
group by 1, 2 order by 1 desc, 2 limit 120;

rollback;
