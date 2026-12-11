import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { COMPANY_JOBS, isCompanyJob, jobViews, lastAutomaticPass, runSummary, schedulerReadiness, type RunRow } from '@/lib/scheduler'

const run = (p: Partial<RunRow>): RunRow => ({ id: Math.random(), job: 'invoices_overdue', status: 'ok', result: {}, error: null, trigger: 'cron', actor: null, created_at: '2026-12-01T10:00:00Z', ...p })

describe('scheduler controls (draft 0050)', () => {
  it('company jobs match the database switch list', () => {
    const sql = readFileSync('supabase/migrations/0050_scheduler_controls.sql', 'utf8')
    for (const j of COMPANY_JOBS) expect(sql).toContain(`'${j}'`)
    expect(isCompanyJob('wf_meal_sweep')).toBe(false)
    expect(isCompanyJob('reminder_send')).toBe(false)
  })
  it('readiness reports presence only', () => {
    expect(schedulerReadiness({})).toEqual({ cronSecret: false, serviceRole: false, email: false })
    const r = schedulerReadiness({ CRON_SECRET: 'x'.repeat(32), SUPABASE_SERVICE_ROLE_KEY: 'k' })
    expect(r.cronSecret && r.serviceRole).toBe(true)
    expect(schedulerReadiness({ CRON_SECRET: 'short' }).cronSecret).toBe(false)
    expect(JSON.stringify(r)).not.toContain('xxxx')
  })
  it('job views: ON by default, last run ignores pause rows, last error kept', () => {
    const runs = [
      run({ job: 'invoices_overdue', result: { invoices: 2 }, created_at: '2026-12-01T10:00:00Z' }),
      run({ job: 'invoices_overdue', result: { setting: 'paused' }, trigger: 'manual', created_at: '2026-12-02T10:00:00Z' }),
      run({ job: 'ar_refresh', status: 'error', error: 'boom', result: {}, created_at: '2026-12-03T10:00:00Z' }),
    ]
    const v = jobViews(runs, [{ job: 'invoices_overdue', enabled: false }])
    expect(v.map((x) => x.job)).toEqual([...COMPANY_JOBS])
    const inv = v.find((x) => x.job === 'invoices_overdue')!
    expect(inv.enabled).toBe(false)
    expect(inv.last?.created_at).toBe('2026-12-01T10:00:00Z')
    expect(v.find((x) => x.job === 'recurring_bills')!.enabled).toBe(true)
    expect(v.find((x) => x.job === 'ar_refresh')!.lastError?.error).toBe('boom')
  })
  it('last automatic pass ignores manual runs; summaries skip the manual flag', () => {
    expect(lastAutomaticPass([run({ trigger: 'manual', created_at: '2026-12-05T00:00:00Z' }), run({ created_at: '2026-12-04T00:00:00Z' })])).toBe('2026-12-04T00:00:00Z')
    expect(lastAutomaticPass([])).toBeNull()
    expect(runSummary(run({ result: { invoices: 3, manual_run: true } }))).toBe('invoices: 3')
  })
})
