import { readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const wf = (f: string) => readFileSync(new URL(`../../.github/workflows/${f}`, import.meta.url), 'utf8')
const all = readdirSync(new URL('../../.github/workflows/', import.meta.url)).filter((f) => f.endsWith('.yml'))

describe('Supabase credentials: no personal all-account token, read and write separated', () => {
  it('no workflow uses the old all-purpose SUPABASE_ACCESS_TOKEN secret', () => {
    for (const f of all) expect(wf(f), f).not.toContain('secrets.SUPABASE_ACCESS_TOKEN')
  })
  for (const [f, lab] of [['staging-auth-smtp.yml', 'staging:auth-smtp'], ['staging-auth-templates.yml', 'staging:auth-templates']]) {
    it(`${f}: the plan gets only the read token; apply needs the write token and the repository owner`, () => {
      const y = wf(f)
      expect(y).toContain(`SUPABASE_ACCESS_TOKEN: \${{ github.event.label.name == '${lab}-apply' && secrets.STAGING_SUPABASE_CONFIG_WRITE_TOKEN || secrets.STAGING_SUPABASE_CONFIG_READ_TOKEN }}`)
      expect(y).toContain(`(github.event.label.name == '${lab}-apply' && github.event.sender.login == github.repository_owner)`)
      expect(y).toMatch(/if \[ "\$MODE" = apply \]; then \[ "\$HAS_WRITE" = true \]/)
      expect(y.match(/STAGING_SUPABASE_CONFIG_WRITE_TOKEN/g)?.length).toBeGreaterThanOrEqual(2)
    })
  }
  it('the weekly health check is read-only: read token, --check modes, never the write token', () => {
    const y = wf('staging-auth-health.yml')
    expect(y).toContain("cron: '17 13 * * 1'")
    expect(y).not.toContain('STAGING_SUPABASE_CONFIG_WRITE_TOKEN }}')
    expect(y).not.toMatch(/--apply|--plan/)
    expect(y).toContain('node scripts/staging/auth-smtp.mjs --check')
    expect(y).toContain('node scripts/staging/auth-templates.mjs --check')
    expect(y).toContain('vars.STAGING_SUPABASE_CONFIG_READ_TOKEN_EXPIRES')
  })
})
