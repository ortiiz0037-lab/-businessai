import { NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import { createClient } from '@/lib/supabase/server'
import { getActiveMembership } from '@/lib/active-company'
import { readPosConfig } from '@/lib/pos/config'
import { resolveAppOrigin } from '@/lib/app-origin'
import { encryptPosToken } from '@/lib/pos/crypto'
import { PosSigner } from '@/lib/pos/signer'
import { squareExchangeCode, SquareClient, squareScopeProblem, squareTokenStatus } from '@/lib/pos/adapters/square'
import { checkOAuthState, OAUTH_COOKIE } from '@/lib/pos/oauth-state'

export const runtime = 'nodejs'

/** where the browser returns: the configured app URL (never a forged Host), as the email links do */
const appOrigin = (request: Request) => resolveAppOrigin(process.env, request.headers.get('host')) ?? new URL(request.url).origin

/**
 * Square OAuth callback:
 *   1. the signed state cookie must match the returned state, this user and the active company (oauth-state.ts);
 *   2. the user must still hold pos.manage there (checked here and again by pos_integration_connect);
 *   3. the code is exchanged; the permissions really granted are read (token/status) and must include the read
 *      scopes the integration needs and no write scope — otherwise nothing is stored and the token is discarded.
 *      It is NOT revoked here: Square revokes every token of the app for that merchant, which would also cut a
 *      connection that already works (the same merchant connected before, or held by another company);
 *   4. the tokens are encrypted (AES-256-GCM) and stored through the server-signed pos_integration_connect; when the
 *      same merchant was waiting to be reconnected ('login_required'), that integration becomes 'active' again with
 *      the new tokens (same id: history, mappings and cursor are kept) and the page says "Square reconnected".
 * Locations are listed for mapping; no token is logged or returned to the browser.
 */
export async function GET(request: Request) {
  const url = new URL(request.url)
  const back = new URL('/pos/integrations', appOrigin(request))
  const fail = (e: string) => { back.searchParams.set('error', e); return NextResponse.redirect(back) }
  const cfg = readPosConfig()
  if (cfg.square.configured !== true || !cfg.core) return fail('not_configured')
  const jar = await cookies()
  const cookie = jar.get(OAUTH_COOKIE)?.value
  jar.delete({ name: OAUTH_COOKIE, path: '/api/pos/oauth' })
  if (url.searchParams.get('error')) return fail('pos_oauth_denied')   // the merchant declined on Square's screen
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.redirect(new URL('/login', appOrigin(request)))
  const m = await getActiveMembership(supabase, user.id)
  const st = checkOAuthState(cfg.core.serverKeys, 'square', cookie, url.searchParams.get('state'), user.id, m?.companyId ?? null)
  if (!st.ok) return fail(st.reason === 'company' ? 'pos_oauth_company' : st.reason === 'expired' ? 'pos_oauth_expired' : 'pos_integration_invalid')
  const { data: can } = await supabase.rpc('has_permission', { target: st.companyId, permission: 'pos.manage' })
  if (can !== true) return fail('forbidden')
  const code = url.searchParams.get('code')
  if (!code || code.length > 512) return fail('pos_integration_invalid')
  const sq = cfg.square
  let tok
  try { tok = await squareExchangeCode(sq.oauthURL, sq.appId, sq.secret, code) } catch { return fail('pos_integration_invalid') }
  // the granted permissions: all the read scopes we need, and nothing that could write
  let status
  try { status = await squareTokenStatus(sq.oauthURL, tok.accessToken) } catch { status = null }
  const problem = status ? squareScopeProblem(status.scopes) : 'missing'
  if (problem || (status?.merchantId && status.merchantId !== tok.merchantId)) return fail(problem === 'excess' ? 'pos_oauth_scopes_excess' : 'pos_oauth_scopes')
  const locations = await new SquareClient(sq.baseURL, tok.accessToken).locations().catch(() => [])
  const expiresAt = tok.expiresAt ?? status?.expiresAt ?? null
  const enc = encryptPosToken(JSON.stringify({ access_token: tok.accessToken, refresh_token: tok.refreshToken, expires_at: expiresAt }), cfg.core.tokenKeys)
  const payload = JSON.stringify({ provider: 'square', environment: sq.environment, external_account_id: tok.merchantId, display_name: 'Square',
    token_ciphertext: enc.ciphertext, key_version: enc.keyVersion, expires_at: expiresAt,
    settings: { locations: locations.map((l) => ({ id: l.id, name: l.name })), scopes: status?.scopes ?? [] } })
  // the same merchant waiting to be reconnected (login_required): connecting again reactivates that integration
  const { data: prev } = await supabase.from('pos_integrations').select('status').eq('company_id', st.companyId).eq('provider', 'square')
    .eq('external_account_id', tok.merchantId).neq('status', 'disconnected').maybeSingle()
  const s = new PosSigner(cfg.core.serverKeys[0]).connect(user.id, st.companyId, payload)
  const { error } = await supabase.rpc('pos_integration_connect', { target: st.companyId, payload, key: s.key, ts: s.ts, nonce: s.nonce, mac: s.mac })
  if (error) {
    return fail(/TAKEN/.test(error.message) ? 'pos_integration_taken' : /FORBIDDEN/.test(error.message) ? 'forbidden' : 'save')
  }
  back.searchParams.set('done', prev?.status === 'login_required' ? 'square_reconnected' : 'square')
  return NextResponse.redirect(back)
}
