-- Rollback of the 0055_pos_reconnect_state proposal (local only).
-- Drops the signed function. Integrations already marked 'login_required' stay so (a valid state since 0044):
-- they leave it as before, by a successful renewal or by connecting Square again. The server falls back to the
-- previous mechanism (an empty failed sync run with error_code 'login_required') when the function is absent.
begin;
set local lock_timeout = '5s';
drop function if exists public.pos_integration_reconnect_required(uuid, text, text, bigint, uuid, text);
commit;
