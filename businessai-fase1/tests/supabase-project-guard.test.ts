import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { assertSupabaseProjectAllowed, getServiceRoleConfig, PRODUCTION_SUPABASE_REF, STAGING_SUPABASE_REF, supabaseRef, supabaseUrl } from '../src/lib/env'

const prod = `https://${PRODUCTION_SUPABASE_REF}.supabase.co`
const staging = `https://${STAGING_SUPABASE_REF}.supabase.co`
const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')

describe('each environment can only use its own Supabase project', () => {
  it('the pinned refs are the same as in the Production scripts and the staging workflows', () => {
    expect(read('../scripts/production/lib.sh')).toContain(`PRODUCTION_REF=${PRODUCTION_SUPABASE_REF}`)
    expect(read('../scripts/production/lib.sh')).toContain(`STAGING_REF=${STAGING_SUPABASE_REF}`)
    expect(read('../../.github/workflows/staging.yml')).toContain(`PINNED_STAGING_REF: ${STAGING_SUPABASE_REF}`)
    expect(read('../../.github/workflows/staging.yml')).toContain(`PINNED_PRODUCTION_REF: ${PRODUCTION_SUPABASE_REF}`)
  })
  it('reads the ref only from a *.supabase.co host', () => {
    expect(supabaseRef(prod)).toBe(PRODUCTION_SUPABASE_REF)
    expect(supabaseRef(`${staging}/`)).toBe(STAGING_SUPABASE_REF)
    expect(supabaseRef('http://127.0.0.1:54321')).toBeNull()
    expect(supabaseRef(`https://evil.example/${PRODUCTION_SUPABASE_REF}.supabase.co`)).toBeNull()
    expect(supabaseRef('not a url')).toBeNull()
  })
  it('development and staging refuse the Production project (businessai-dev)', () => {
    for (const env of ['development', 'staging'] as const) {
      expect(() => assertSupabaseProjectAllowed(prod, env)).toThrow(/PRODUCTION Supabase project/)
      expect(() => assertSupabaseProjectAllowed(staging, env)).not.toThrow()
      expect(() => assertSupabaseProjectAllowed('http://127.0.0.1:54321', env)).not.toThrow()
    }
    // APP_ENV unset means development: Production is refused
    expect(() => supabaseUrl({ NEXT_PUBLIC_SUPABASE_URL: prod })).toThrow(/APP_ENV=development/)
    expect(() => getServiceRoleConfig({ APP_ENV: 'staging', NEXT_PUBLIC_SUPABASE_URL: prod, SUPABASE_SERVICE_ROLE_KEY: 'x' })).toThrow(/PRODUCTION/)
  })
  it('production refuses the Staging project and accepts its own', () => {
    expect(() => assertSupabaseProjectAllowed(staging, 'production')).toThrow(/STAGING/)
    expect(supabaseUrl({ APP_ENV: 'production', NEXT_PUBLIC_SUPABASE_URL: ` ${prod} ` })).toBe(prod)
    expect(getServiceRoleConfig({ APP_ENV: 'production', NEXT_PUBLIC_SUPABASE_URL: prod, SUPABASE_SERVICE_ROLE_KEY: 'k' }).url).toBe(prod)
  })
  it('every server-side Supabase client goes through the check', () => {
    for (const f of ['../src/lib/supabase/server.ts', '../src/lib/supabase/proxy.ts', '../src/lib/banking/anon.ts']) {
      const s = read(f)
      expect(s).toContain('supabaseUrl()')
      expect(s).not.toContain('process.env.NEXT_PUBLIC_SUPABASE_URL!')
    }
    expect(read('../src/lib/supabase/admin.ts')).toContain('getServiceRoleConfig()')
  })
})
