/**
 * Assistant configuration (SERVER ONLY). Read from the server environment;
 * nothing here is ever sent to the browser. Closed by default: without a
 * provider key AND a server signing key the assistant does not start.
 *
 *   ANTHROPIC_API_KEY       provider key (never logged or returned)
 *   ASSISTANT_SERVER_KEYS   "<id>:<base64 ≥ 32 bytes>[,<id>:<base64>…]" — signs the
 *                           assistant's internal writes (0030); first entry signs.
 *                           The same key must be registered in the database.
 *   ASSISTANT_MODEL         optional: pins a REGISTERED model for the tiers it is approved for
 *   ASSISTANT_ROUTER=off    optional: one model (P2 policy) for every request
 *   ASSISTANT_ROUTER_POLICY=benchmark  approved tiers come ONLY from human-approved real benchmark runs
 *                           (src/lib/intelligence/approvals.json). ALWAYS on in production (the variable cannot
 *                           turn it off there: no unapproved model is ever used silently; with no approval the
 *                           assistant refuses with 'no_approved_model'). Elsewhere the default is provisional.
 *   ASSISTANT_TURN_DEADLINE_MS  optional, 10 000 – 55 000 (default 50 000; the
 *                           stream route allows 60 s of execution)
 *   ANTHROPIC_BASE_URL      optional; https only. Outside production a loopback http URL
 *                           is accepted for the local test double (costs are marked 'test')
 *   ASSISTANT_METERED_PROXY=1  outside production only: the loopback URL is the SPEND GUARD of the real-provider
 *                           tests (scripts/assistant/spend-guard.mjs), which forwards to the real API — costs
 *                           are then real and recorded as such (not 'test')
 *   ASSISTANT_DISABLED=1    turns the assistant off
 *
 * PREVIEW SPEND GUARD (src/lib/intelligence/spend-guard.ts, migration 0054): required in the Preview
 * (VERCEL_ENV=preview, or APP_ENV=staging outside Vercel Production). Every real call then reserves its worst
 * case in the database (cap US$4.50) before it is sent. It needs the service-role server variables
 * (the Supabase URL and the service-role key) and the provider at api.anthropic.com (or a loopback
 * test double); otherwise the assistant does not start ('spend_guard_unavailable'). Never on Production.
 */
import { getAppEnv } from '@/lib/env'
import { findModel } from '@/lib/intelligence/registry'
import { parseServerKeys, type ServerKey } from '@/lib/intelligence/server-auth'
import { spendGuardApplies } from '@/lib/intelligence/spend-guard'

export type AssistantConfig =
  | { configured: true; apiKey: string; baseURL: string | undefined; testDouble: boolean; serverKeys: ServerKey[]; pinnedModel: string | null; routerEnabled: boolean; routerPolicy: 'provisional' | 'benchmark'; deadlineMs: number
      /** every real provider call goes through the Preview spend guard */
      spendGuard: boolean }
  | { configured: false; reason: 'missing_key' | 'missing_server_key' | 'disabled' | 'invalid_base_url' | 'invalid_model' | 'spend_guard_unavailable' }

export function readAssistantConfig(env: Record<string, string | undefined> = process.env): AssistantConfig {
  if (env.ASSISTANT_DISABLED === '1') return { configured: false, reason: 'disabled' }
  const apiKey = (env.ANTHROPIC_API_KEY ?? '').trim()
  if (!apiKey) return { configured: false, reason: 'missing_key' }
  const serverKeys = parseServerKeys(env.ASSISTANT_SERVER_KEYS)
  if (!serverKeys.length) return { configured: false, reason: 'missing_server_key' }
  const pinned = (env.ASSISTANT_MODEL ?? '').trim() || null
  if (pinned && !findModel(pinned)) return { configured: false, reason: 'invalid_model' }
  const baseURL = (env.ANTHROPIC_BASE_URL ?? '').trim() || undefined
  const appEnvironment = appEnv(env)
  if (baseURL && !baseUrlAllowed(baseURL, appEnvironment)) return { configured: false, reason: 'invalid_base_url' }
  const metered = env.ASSISTANT_METERED_PROXY === '1' && appEnvironment !== 'production'
  const testDouble = !!baseURL && new URL(baseURL).protocol === 'http:' && !metered
  const d = Number(env.ASSISTANT_TURN_DEADLINE_MS ?? 50000)
  const spendGuard = spendGuardApplies(env, testDouble)
  if (spendGuard) {
    // the guard keeps its record in the database through the service-role client; and real calls go only to the
    // official API (a loopback URL is the local test double / guard of the tests)
    if (!(env.SUPABASE_SERVICE_ROLE_KEY ?? '').trim() || !(env.NEXT_PUBLIC_SUPABASE_URL ?? '').trim()) return { configured: false, reason: 'spend_guard_unavailable' }
    if (baseURL && !(new URL(baseURL).hostname === 'api.anthropic.com' || ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(baseURL).hostname))) return { configured: false, reason: 'invalid_base_url' }
  }
  return { configured: true, apiKey, baseURL, testDouble, serverKeys, pinnedModel: pinned, routerEnabled: env.ASSISTANT_ROUTER !== 'off', spendGuard,
    routerPolicy: appEnvironment === 'production' || env.ASSISTANT_ROUTER_POLICY === 'benchmark' ? 'benchmark' : 'provisional',
    deadlineMs: Number.isFinite(d) ? Math.min(55000, Math.max(10000, Math.round(d))) : 50000 }
}

function appEnv(env: Record<string, string | undefined>): string {
  if (env !== process.env) return env.APP_ENV ?? 'development'
  try { return getAppEnv() } catch { return 'production' }   // unknown: the strictest rules
}

/** https anywhere; plain http only to the local machine and never in production. */
export function baseUrlAllowed(url: string, appEnvironment: string): boolean {
  let u: URL
  try { u = new URL(url) } catch { return false }
  if (u.username || u.password) return false
  if (u.protocol === 'https:') return true
  return u.protocol === 'http:' && appEnvironment !== 'production' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]')
}

/** What the UI may know: whether it works and why not. Never a key or the URL. */
export function publicAssistantState(cfg: AssistantConfig): { configured: boolean; reason: string | null } {
  return cfg.configured ? { configured: true, reason: null } : { configured: false, reason: cfg.reason }
}
