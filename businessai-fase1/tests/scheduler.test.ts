import { describe, expect, it, vi } from 'vitest'
import { runScheduler } from '@/lib/scheduler'
import type { SupabaseClient } from '@supabase/supabase-js'

type Call = { fn: string; args: unknown }
function fakeDb(answers: Record<string, { data?: unknown; error?: { message: string; code?: string } | null }>) {
  const calls: Call[] = []
  const db = { rpc: async (fn: string, args?: unknown) => { calls.push({ fn, args }); return { data: null, error: null, ...(answers[fn] ?? {}) } } }
  return { db: db as unknown as SupabaseClient, calls }
}
const JOBS = [{ job: 'recurring_bills', companies: 2, items: '3', errors: 0 }, { job: 'ar_refresh', companies: 2, items: 1, errors: 0 }]
const ROW = { reminder_id: 'r1', company_id: 'c1', document_id: 'd1', to_email: 'cliente@ejemplo.com', language: 'es', document_number: 'F-0001', due_date: '2026-11-01',
  client_name: 'Cliente Uno', balance_cents: '100000', company_name: 'Mi Empresa', sender_name: null, reply_to: 'cobros@ejemplo.com', message_es: null, message_en: null }

describe('runScheduler', () => {
  it('reports the database jobs and, without e-mail configured, claims nothing', async () => {
    const { db, calls } = fakeDb({ scheduler_run: { data: JOBS } })
    const send = vi.fn()
    const r = await runScheduler(db, { configured: () => false, send })
    expect(r).toEqual({ ok: true, jobs: [{ job: 'recurring_bills', companies: 2, items: 3, errors: 0 }, { job: 'ar_refresh', companies: 2, items: 1, errors: 0 }],
      reminders: { claimed: 0, sent: 0, failed: 0, skipped: 'email_not_configured' } })
    expect(calls.map((c) => c.fn)).toEqual(['scheduler_run'])
    expect(send).not.toHaveBeenCalled()
  })

  it('maps a missing draft and other database errors without leaking details', async () => {
    let r = await runScheduler(fakeDb({ scheduler_run: { error: { message: 'Could not find the function public.scheduler_run', code: 'PGRST202' } } }).db, { configured: () => true })
    expect(r).toMatchObject({ ok: false, error: 'scheduler_unavailable', jobs: [] })
    r = await runScheduler(fakeDb({ scheduler_run: { error: { message: 'FORBIDDEN secret-ish detail', code: 'P0001' } } }).db, { configured: () => true })
    expect(r).toMatchObject({ ok: false, error: 'scheduler_failed' })
    expect(JSON.stringify(r)).not.toContain('secret-ish')
    r = await runScheduler(fakeDb({ scheduler_run: { data: [] }, scheduler_claim_reminders: { error: { message: 'x' } } }).db, { configured: () => true })
    expect(r).toMatchObject({ ok: false, error: 'claim_failed' })
  })

  it('sends each claimed reminder once with the company template and reports every result', async () => {
    const rows = [ROW, { ...ROW, reminder_id: 'r2', to_email: 'otro@ejemplo.com', language: 'en', message_en: 'Hi {client}, {invoice} owes {balance}. {company}', sender_name: 'Billing Co' }]
    const { db, calls } = fakeDb({ scheduler_run: { data: [] }, scheduler_claim_reminders: { data: rows } })
    const send = vi.fn().mockResolvedValueOnce({ ok: true, id: 'em_1' }).mockResolvedValueOnce({ ok: false, error: 'provider_rejected' })
    const r = await runScheduler(db, { configured: () => true, send, maxReminders: 7 })
    expect(r.reminders).toEqual({ claimed: 2, sent: 1, failed: 1, skipped: null })
    expect(calls[1]).toEqual({ fn: 'scheduler_claim_reminders', args: { max_rows: 7 } })
    expect(send).toHaveBeenCalledTimes(2)
    const [first] = send.mock.calls[0]
    expect(first).toMatchObject({ to: 'cliente@ejemplo.com', replyTo: 'cobros@ejemplo.com', fromName: 'Mi Empresa' })
    expect(first.subject).toMatch(/^Recordatorio de pago: factura F-0001/)
    expect(first.text).toContain('1,000.00')
    const [second] = send.mock.calls[1]
    expect(second).toMatchObject({ to: 'otro@ejemplo.com', fromName: 'Billing Co', text: 'Hi Cliente Uno, F-0001 owes $1,000.00. Billing Co' })
    expect(calls.filter((c) => c.fn === 'scheduler_reminder_result').map((c) => c.args)).toEqual([
      { reminder: 'r1', ok: true, err: null }, { reminder: 'r2', ok: false, err: 'provider_rejected' }])
  })

  it('never calls anything that approves, pays or records payments', async () => {
    const { db, calls } = fakeDb({ scheduler_run: { data: JOBS }, scheduler_claim_reminders: { data: [ROW] } })
    await runScheduler(db, { configured: () => true, send: async () => ({ ok: true, id: 'x' }) })
    expect(new Set(calls.map((c) => c.fn))).toEqual(new Set(['scheduler_run', 'scheduler_claim_reminders', 'scheduler_reminder_result']))
  })
})
