import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { integrationReadiness, INTEGRATION_NAMES } from '@/lib/integrations/readiness'

const SECRET = 'super-secret-value-that-must-not-leak-1234567890'
const byId = (env: Record<string, string>) => Object.fromEntries(integrationReadiness({ APP_ENV: 'development', ...env }).map((x) => [x.id, x]))

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(n) ? [p] : [] })
}

describe('integration readiness (presence only, no provider call)', () => {
  it('every integration links to a documentation file that exists in the repository', () => {
    for (const x of integrationReadiness({ APP_ENV: 'development' })) {
      expect(x.docs, x.id).toMatch(/^docs\/[A-Z_]+\.md$/)
      expect(statSync(join(process.cwd(), x.docs)).isFile(), `${x.id} → ${x.docs}`).toBe(true)
    }
  })
  it('nothing configured: every integration is missing (or not used), with the variable names it needs', () => {
    const r = byId({})
    expect(Object.keys(r).sort()).toEqual(Object.keys(INTEGRATION_NAMES).sort())
    expect(r.stripe.state).toBe('missing')
    expect(r.anthropic.needs).toEqual(['ANTHROPIC_API_KEY', 'ASSISTANT_SERVER_KEYS'])
    expect(r.resend.needs).toEqual(['RESEND_API_KEY', 'EMAIL_FROM'])
    expect(r.plaid.state).toBe('missing')
    expect(r.azure_ocr.state).toBe('not_used')
    expect(r.square.needs).toContain('POS_SERVER_KEYS')
  })
  it('a provider sandbox is shown as such; in production it is invalid and names the variable to fix', () => {
    const K = Buffer.alloc(32, 7).toString('base64')
    const plaid = { PLAID_CLIENT_ID: 'cid', PLAID_SECRET: 'sec', BANK_SERVER_KEYS: `kb:${K}`, BANK_TOKEN_KEYS: `t1:${K}` }
    const square = { POS_SERVER_KEYS: `k1:${K}`, POS_TOKEN_KEYS: `t1:${K}`, SQUARE_APPLICATION_ID: 'id', SQUARE_APPLICATION_SECRET: 's' }
    expect(byId({ APP_ENV: 'staging', ...plaid, ...square }).plaid.state).toBe('sandbox')
    expect(byId({ APP_ENV: 'staging', ...plaid, ...square }).square.state).toBe('sandbox')
    const prod = Object.fromEntries(integrationReadiness({ APP_ENV: 'production', ...plaid, ...square }).map((x) => [x.id, x]))
    expect(prod.plaid).toMatchObject({ state: 'invalid', needs: ['PLAID_ENV'] })
    expect(prod.square).toMatchObject({ state: 'invalid', needs: ['SQUARE_ENV'] })
    const live = Object.fromEntries(integrationReadiness({ APP_ENV: 'production', ...plaid, ...square, PLAID_ENV: 'production', SQUARE_ENV: 'production' }).map((x) => [x.id, x]))
    expect(live.plaid.state).toBe('configured'); expect(live.square.state).toBe('configured')
  })
  it('never returns a value, only names', () => {
    const r = integrationReadiness({ APP_ENV: 'development', STRIPE_SECRET_KEY: SECRET, RESEND_API_KEY: SECRET, ANTHROPIC_API_KEY: SECRET, CRON_SECRET: SECRET, PLAID_SECRET: SECRET })
    expect(JSON.stringify(r)).not.toContain(SECRET)
  })
  it('a wrong-mode or malformed key is invalid, not configured', () => {
    expect(byId({ STRIPE_SECRET_KEY: 'sk_live_x', NEXT_PUBLIC_APP_URL: 'http://localhost:3000' }).stripe.state).toBe('invalid')
    expect(byId({ RESEND_API_KEY: 'not-a-resend-key', EMAIL_FROM: 'a@b.co' }).resend.state).toBe('invalid')
    expect(byId({ CRON_SECRET: 'short' }).scheduler.state).toBe('invalid')
  })
  it('configured and local test doubles are told apart', () => {
    expect(byId({ RESEND_API_KEY: 're_abcdefghijk', EMAIL_FROM: 'a@b.co' }).resend.state).toBe('configured')
    expect(byId({ RESEND_API_KEY: 're_abcdefghijk', EMAIL_FROM: 'a@b.co', RESEND_BASE_URL: 'http://127.0.0.1:9' }).resend.state).toBe('test_double')
    expect(byId({ CRON_SECRET: 'x'.repeat(32) }).scheduler.state).toBe('configured')
  })
  it('every environment variable the code reads is documented in .env.example', () => {
    const example = readFileSync('.env.example', 'utf8')
    const used = new Set<string>()
    for (const f of files('src')) for (const m of readFileSync(f, 'utf8').matchAll(/\b(?:env|source|process\.env)\.([A-Z][A-Z0-9_]{2,})\b/g)) used.add(m[1])
    const ignored = new Set(['NODE_ENV', 'VERCEL_ENV', 'VERCEL_URL', 'VERCEL_GIT_COMMIT_SHA'])
    const undocumented = [...used].filter((k) => !ignored.has(k) && !new RegExp(`\\b${k}\\b`).test(example)).sort()
    expect(undocumented).toEqual([])
  })
})
