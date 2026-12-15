-- =====================================================================
-- BusinessAI · Migration 0055 (PROPOSAL) · Square: "reconnect needed" state, signed
-- =====================================================================
-- STAGING-GATE: approval required (scripts/staging/draft-gate.sh: applied only when named in APPROVED_DRAFTS)
-- STATUS: LOCAL PROPOSAL — NOT APPLIED ANYWHERE. Kept in supabase/proposals/, outside supabase/migrations, so no
-- Staging or Production script can see it. Promoting it (moving it to supabase/migrations, adding it to the
-- Staging order, docs/MIGRATIONS.md and the harness) needs the owner's authorization.
-- Requires 0044 (POS) and 0045 (token renewal). Independent of 0046–0054. Creates no table, changes no column.
--
-- Problem: when Square rejects the refresh token (revoked, expired, app uninstalled) the server had no way of its
-- own to say "the merchant must connect again"; it recorded an EMPTY failed sync run through pos_ingest_batch with
-- error_code 'login_required'. That works, but it fakes a sync run on every attempt, keeps no reason and logs
-- nothing in the integration's history.
--
-- public.pos_integration_reconnect_required (signed by the server, like every POS machine write):
--   pos_reconnect|v1|key|integration|ts|nonce|sha(payload)        payload: {"reason": "<reason>"}
--   reason ∈ refresh_missing (no refresh token), refresh_rejected (Square refused the renewal),
--            access_revoked (a freshly renewed token is still refused)
--   * Square integrations only (other POS providers are not changed by this proposal);
--   * a disconnected or unknown integration → POS_NOT_FOUND; a signed-in caller needs pos.manage;
--   * sets status 'login_required' and error_code = reason; idempotent: already 'login_required' → changed:false
--     and nothing is logged twice;
--   * one 'reconnect_required' entry in pos_events with the reason and the previous status;
--   * does not touch the stored token, the sync cursor, the mappings or any sale.
-- Leaving 'login_required' is unchanged: a successful renewal (pos_integration_token_update, 0045) or a new
-- OAuth connection of the same merchant (pos_integration_connect, 0044) sets the integration 'active' again.
-- Rollback: supabase/proposals/0055_rollback.sql (drops the function; the catalog is identical to before).
-- =====================================================================
begin;
set local lock_timeout = '5s';

create or replace function public.pos_integration_reconnect_required(integration uuid, payload text, key text, ts bigint, nonce uuid, mac text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare i public.pos_integrations; p jsonb; why text;
begin
  perform ba_private.pos_verify(key, concat_ws('|', 'pos_reconnect', 'v1', key, integration::text, ts::text, nonce::text, ba_private.sha_hex(payload)), mac, ts, nonce);
  select * into i from public.pos_integrations where id = integration for update;
  if i.id is null or i.status = 'disconnected' then raise exception 'POS_NOT_FOUND' using errcode = 'P0001'; end if;
  if (select auth.uid()) is not null and not public.has_permission(i.company_id, 'pos.manage') then raise exception 'FORBIDDEN' using errcode = 'P0001'; end if;
  if i.provider <> 'square' then raise exception 'POS_PROVIDER_UNSUPPORTED' using errcode = 'P0001'; end if;
  begin p := payload::jsonb; exception when others then raise exception 'POS_RECONNECT_INVALID' using errcode = 'P0001'; end;
  why := case when jsonb_typeof(p) = 'object' then p ->> 'reason' end;
  if coalesce(why, '') not in ('refresh_missing', 'refresh_rejected', 'access_revoked') then raise exception 'POS_RECONNECT_INVALID' using errcode = 'P0001'; end if;
  if i.status = 'login_required' then
    return jsonb_build_object('status', 'login_required', 'changed', false, 'reason', coalesce(i.error_code, why));
  end if;
  update public.pos_integrations set status = 'login_required', error_code = why where id = i.id;
  perform ba_private.pos_log(i.company_id, 'pos_integrations', i.id::text, 'reconnect_required', jsonb_build_object('reason', why, 'previous_status', i.status));
  return jsonb_build_object('status', 'login_required', 'changed', true, 'reason', why);
end $$;

revoke all on function public.pos_integration_reconnect_required(uuid, text, text, bigint, uuid, text) from public;
grant execute on function public.pos_integration_reconnect_required(uuid, text, text, bigint, uuid, text) to anon, authenticated, service_role;

commit;
