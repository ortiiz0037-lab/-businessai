/**
 * OAuth state of a POS connection (SERVER ONLY). The state sent to the provider is random; the httpOnly cookie
 * binds it to the user who started, the company that will own the connection and an expiry, under an HMAC
 * with the server key (POS_SERVER_KEYS). The callback accepts the code only for the same user, the same company
 * (still the active one) and within 10 minutes — a code delivered to another session, another company or
 * replayed later is refused before it is exchanged.
 *   cookie = state.userId.companyId.exp.mac     mac = HMAC-SHA256(key, "pos_oauth|v1|provider|state|user|company|exp")
 */
import { createHmac, randomBytes } from 'node:crypto'
import { safeEqual } from '@/lib/pos/adapters/common'
import type { ServerKey } from '@/lib/intelligence/server-auth'

export const OAUTH_COOKIE = 'ba_pos_oauth'
export const OAUTH_TTL_SECONDS = 600
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const mac = (key: ServerKey, provider: string, state: string, user: string, company: string, exp: number) =>
  createHmac('sha256', key.secret).update(['pos_oauth', 'v1', provider, state, user.toLowerCase(), company.toLowerCase(), String(exp)].join('|'), 'utf8').digest('base64url')

export function issueOAuthState(key: ServerKey, provider: string, userId: string, companyId: string, now = Math.floor(Date.now() / 1000)) {
  const state = randomBytes(24).toString('base64url'), exp = now + OAUTH_TTL_SECONDS
  return { state, cookie: [state, userId, companyId, exp, mac(key, provider, state, userId, companyId, exp)].join('.') }
}

export type OAuthStateCheck = { ok: true; companyId: string } | { ok: false; reason: 'missing' | 'tampered' | 'state' | 'expired' | 'user' | 'company' }
/** the cookie must be intact (any server key), match the returned state, belong to this user and this active company */
export function checkOAuthState(keys: ServerKey[], provider: string, cookie: string | undefined, returnedState: string | null, userId: string, activeCompanyId: string | null,
  now = Math.floor(Date.now() / 1000)): OAuthStateCheck {
  const parts = (cookie ?? '').split('.')
  if (parts.length !== 5) return { ok: false, reason: 'missing' }
  const [state, user, company, expText, got] = parts
  const exp = Number(expText)
  if (!UUID.test(user) || !UUID.test(company) || !/^\d{9,12}$/.test(expText)) return { ok: false, reason: 'tampered' }
  if (!keys.some((k) => safeEqual(mac(k, provider, state, user, company, exp), got))) return { ok: false, reason: 'tampered' }
  if (!returnedState || !safeEqual(state, returnedState)) return { ok: false, reason: 'state' }
  if (now > exp) return { ok: false, reason: 'expired' }
  if (user.toLowerCase() !== userId.toLowerCase()) return { ok: false, reason: 'user' }
  if (!activeCompanyId || company.toLowerCase() !== activeCompanyId.toLowerCase()) return { ok: false, reason: 'company' }
  return { ok: true, companyId: company }
}
