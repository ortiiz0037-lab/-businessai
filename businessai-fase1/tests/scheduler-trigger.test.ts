import { describe, expect, it } from 'vitest'
import { planPass, summarize, triggerPass } from '../scripts/scheduler/trigger-pass.mjs'

const SECRET = 's'.repeat(40)

describe('scheduler trigger script', () => {
  it('refuses a short secret, a non-https URL, a path, an unknown environment and a production host for Staging', () => {
    const p = (env: Record<string, string>) => planPass({ CRON_SECRET: SECRET, EXPECT_ENV: 'staging', ...env }).problems.join(' | ')
    expect(planPass({ SCHEDULER_URL: 'https://staging.mybusinessai.site', CRON_SECRET: SECRET, EXPECT_ENV: 'staging' }).problems).toEqual([])
    expect(p({ SCHEDULER_URL: 'https://staging.mybusinessai.site', CRON_SECRET: 'short' })).toMatch(/shorter than 32/)
    expect(p({ SCHEDULER_URL: 'http://staging.mybusinessai.site' })).toMatch(/must be https/)
    expect(p({ SCHEDULER_URL: 'https://staging.mybusinessai.site/api/cron/run' })).toMatch(/origin only/)
    expect(p({ SCHEDULER_URL: 'https://staging.mybusinessai.site', EXPECT_ENV: 'prod' })).toMatch(/EXPECT_ENV/)
    expect(p({ SCHEDULER_URL: 'https://mybusinessai.site' })).toMatch(/production host/)
    expect(p({ SCHEDULER_URL: 'https://WWW.mybusinessai.site' })).toMatch(/production host/)
    expect(p({ SCHEDULER_URL: 'https://app.example.com', PRODUCTION_HOSTS: 'app.example.com' })).toMatch(/production host/)
    expect(p({ SCHEDULER_URL: 'https://staging.mybusinessai.site', EXPECT_ENV: 'local' })).toMatch(/not localhost/)
    expect(planPass({ SCHEDULER_URL: 'http://localhost:3000', CRON_SECRET: SECRET, EXPECT_ENV: 'local' }).problems).toEqual([])
    expect(planPass({ SCHEDULER_URL: 'https://mybusinessai.site', CRON_SECRET: SECRET, EXPECT_ENV: 'production' }).endpoint).toBe('https://mybusinessai.site/api/cron/run')
  })

  it('a refused plan calls nothing; the summary carries counts only', async () => {
    let called = 0
    const r = await triggerPass({ SCHEDULER_URL: 'https://mybusinessai.site', CRON_SECRET: SECRET, EXPECT_ENV: 'staging' }, { fetchImpl: async () => { called++; return new Response('{}') } })
    expect(r.exit).toBe(2)
    expect(called).toBe(0)
    const lines = summarize(200, { ok: true, jobs: [{ job: 'recurring_bills', companies: 3, items: 1, errors: 0 }], reminders: { claimed: 0, sent: 0, failed: 0, skipped: 'email_not_configured' } })
    expect(lines).toEqual(['HTTP 200', 'ok: true', 'job recurring_bills: companies=3 items=1 errors=0', 'reminders: claimed=0 sent=0 failed=0 skipped=email_not_configured'])
  })
})

describe('vercel.json cron', () => {
  it('calls the scheduler route once a day (accepted by every Vercel plan) and nothing else', async () => {
    const { readFileSync, existsSync } = await import('node:fs')
    const cfg = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'))
    expect(cfg.crons).toHaveLength(1)
    const [c] = cfg.crons
    expect(c.path).toBe('/api/cron/run')
    expect(existsSync(new URL('../src/app/api/cron/run/route.ts', import.meta.url))).toBe(true)
    const [min, hour, dom, mon, dow] = c.schedule.split(' ')
    expect([/^\d+$/.test(min), /^\d+$/.test(hour), dom, mon, dow]).toEqual([true, true, '*', '*', '*'])
    expect(Object.keys(cfg).sort()).toEqual(['$schema', 'crons'])
  })
})

describe('staging-scheduler.yml', () => {
  it('runs only on its own label from this repository (or by hand), targets Staging and has no active schedule', async () => {
    const { readFileSync } = await import('node:fs')
    const yml = readFileSync(new URL('../../.github/workflows/staging-scheduler.yml', import.meta.url), 'utf8')
    expect(yml).toMatch(/pull_request:\n\s+types: \[labeled\]/)
    expect(yml).toMatch(/github\.event\.label\.name == 'staging:scheduler-pass' &&\n\s+github\.event\.pull_request\.head\.repo\.full_name == github\.repository/)
    expect(yml).toMatch(/EXPECT_ENV: staging/)
    expect(yml).toMatch(/SCHEDULER_URL: \$\{\{ vars\.STAGING_URL \}\}/)
    expect(yml).not.toMatch(/^\s+schedule:/m)
    expect(yml).not.toMatch(/PRODUCTION_DB_URL|rugqcumiuqrjbfwpuslm/)
  })
})
