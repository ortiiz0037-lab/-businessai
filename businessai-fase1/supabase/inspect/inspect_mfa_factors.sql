-- =====================================================================
-- READ-ONLY: are there users with an enrolled (verified) MFA factor? (plan §13.5.3, risk R7)
-- =====================================================================
-- One headed row ('|' separated), counts only: no ids, no emails, no factor data. If
-- users_with_verified_factor > 0, the app deployed on Production must already ask for the second
-- factor BEFORE 0052_mfa is applied (0052 makes the database require aal2 for those users).
-- scripts/production/inspect.sh prints only yes/no; migrate.sh refuses 0052 without MFA_APP_READY=yes.
-- =====================================================================
-- auth.mfa_factors exists in every Supabase project (and in the local shim).
select count(distinct user_id) as users_with_verified_factor from auth.mfa_factors where status = 'verified';
