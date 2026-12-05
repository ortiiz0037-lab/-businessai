import { resolveAppOrigin } from '@/lib/app-origin'
import { assertSupabaseProjectAllowed, getAppEnv, PRODUCTION_SUPABASE_REF, STAGING_SUPABASE_REF, supabaseRef } from '@/lib/env'

/**
 * Read-only answer to "which Supabase project does THIS deployment's sign-in use, and does Auth accept its key?"
 * One GET to <supabase>/auth/v1/settings with the publishable key (no user, no email, no write).
 * Returns no secret and no personal data: never the key, an address or a user — only names, a project ref (public:
 * it is in every page's client bundle), booleans, an HTTP status and the host used in emailed links.
 */
export type AuthHealth = {
  commit: string | null
  app_env: string
  supabase_ref: string | null
  supabase_project: 'staging' | 'production' | 'other' | 'missing'
  project_allowed: boolean
  key_present: boolean
  key_accepted: boolean | null
  auth_status: number | null
  email_signup_enabled: boolean | null
  email_link_host: string | null
  ok: boolean
}

type Env = Record<string, string | undefined>
type FetchLike = (url: string, init: RequestInit) => Promise<Response>

export async function authHealth(env: Env, fetchImpl: FetchLike = fetch): Promise<AuthHealth> {
  let appEnv = 'invalid'
  try { appEnv = getAppEnv(env) } catch { /* reported as invalid */ }
  const url = env.NEXT_PUBLIC_SUPABASE_URL?.trim() ?? ''
  const ref = supabaseRef(url)
  const project = !url ? 'missing' : ref === STAGING_SUPABASE_REF ? 'staging' : ref === PRODUCTION_SUPABASE_REF ? 'production' : 'other'
  let allowed = appEnv !== 'invalid' && Boolean(url)
  if (allowed) {
    try { assertSupabaseProjectAllowed(url, appEnv as 'development' | 'staging' | 'production') } catch { allowed = false }
  }
  const key = env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim() ?? ''
  const origin = resolveAppOrigin(env, null)
  let status: number | null = null
  let signup: boolean | null = null
  if (allowed && key) {
    try {
      const res = await fetchImpl(`${url.replace(/\/+$/, '')}/auth/v1/settings`, {
        headers: { apikey: key }, cache: 'no-store', signal: AbortSignal.timeout(8_000),
      })
      status = res.status
      if (res.ok) {
        const body = (await res.json().catch(() => null)) as { external?: { email?: boolean }; disable_signup?: boolean } | null
        signup = body ? Boolean(body.external?.email) && !body.disable_signup : null
      }
    } catch { status = 0 }
  }
  const accepted = status === null ? null : status >= 200 && status < 300
  return {
    commit: env.VERCEL_GIT_COMMIT_SHA?.trim().slice(0, 7) || null,
    app_env: appEnv,
    supabase_ref: ref,
    supabase_project: project,
    project_allowed: allowed,
    key_present: Boolean(key),
    key_accepted: accepted,
    auth_status: status,
    email_signup_enabled: signup,
    email_link_host: origin ? new URL(origin).host : null,
    ok: allowed && accepted === true && Boolean(origin),
  }
}
