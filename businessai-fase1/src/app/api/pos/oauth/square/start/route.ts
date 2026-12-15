import { NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import { createClient } from '@/lib/supabase/server'
import { getActiveMembership } from '@/lib/active-company'
import { readPosConfig } from '@/lib/pos/config'
import { resolveAppOrigin } from '@/lib/app-origin'
import { squareAuthorizeUrl } from '@/lib/pos/adapters/square'
import { issueOAuthState, OAUTH_COOKIE, OAUTH_TTL_SECONDS } from '@/lib/pos/oauth-state'

export const runtime = 'nodejs'

/** where the browser returns: the configured app URL (never a forged Host), as the email links do */
const appOrigin = (request: Request) => resolveAppOrigin(process.env, request.headers.get('host')) ?? new URL(request.url).origin

/**
 * Starts Square OAuth. Only a signed-in user holding pos.manage in the ACTIVE company may start it; the state
 * cookie binds the flow to that user and that company (checked again in the callback).
 */
export async function GET(request: Request) {
  const cfg = readPosConfig()
  const back = new URL('/pos/integrations', appOrigin(request))
  if (cfg.square.configured !== true || !cfg.core) { back.searchParams.set('error', 'not_configured'); return NextResponse.redirect(back) }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.redirect(new URL('/login?next=/pos/integrations', appOrigin(request)))
  const m = await getActiveMembership(supabase, user.id)
  const { data: can } = m ? await supabase.rpc('has_permission', { target: m.companyId, permission: 'pos.manage' }) : { data: false }
  if (!m || can !== true) { back.searchParams.set('error', 'forbidden'); return NextResponse.redirect(back) }
  const { state, cookie } = issueOAuthState(cfg.core.serverKeys[0], 'square', user.id, m.companyId)
  ;(await cookies()).set(OAUTH_COOKIE, cookie, { httpOnly: true, sameSite: 'lax', secure: appOrigin(request).startsWith('https:'), path: '/api/pos/oauth', maxAge: OAUTH_TTL_SECONDS })
  return NextResponse.redirect(squareAuthorizeUrl(cfg.square.oauthURL, cfg.square.appId, state))
}
