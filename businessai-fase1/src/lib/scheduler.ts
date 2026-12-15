/**
 * The scheduler pass (SERVER ONLY), called by /api/cron/run with CRON_SECRET (draft 0048):
 *   1. scheduler_run(): recurring bills, collection follow-up and workforce alerts, in the database;
 *   2. automatic collection reminders (only companies that turned auto_send ON): claimed in the database
 *      (lease, one claim per reminder), rendered with the company template, sent through Resend and reported.
 * Without e-mail configured nothing is claimed, so nothing is marked failed for a missing provider.
 * Nothing here approves, pays or records payments.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { emailConfigured, sendEmail } from '@/lib/email/resend'
import { renderReminder } from '@/lib/finance/receivables'

export type JobResult = { job: string; companies: number | null; items: number; errors: number }
export type SchedulerResult = { ok: boolean; jobs: JobResult[]; reminders: { claimed: number; sent: number; failed: number; skipped: 'email_not_configured' | null }; error?: string }

type Claimed = {
  reminder_id: string; company_id: string; document_id: string; to_email: string; language: string; document_number: string | null; due_date: string | null
  client_name: string | null; balance_cents: number | string; company_name: string | null; sender_name: string | null; reply_to: string | null
  message_es: string | null; message_en: string | null
}

export async function runScheduler(db: SupabaseClient, deps: { send?: typeof sendEmail; configured?: () => boolean; maxReminders?: number } = {}): Promise<SchedulerResult> {
  const reminders: SchedulerResult['reminders'] = { claimed: 0, sent: 0, failed: 0, skipped: null }
  const { data, error } = await db.rpc('scheduler_run')
  if (error) return { ok: false, jobs: [], reminders, error: /does not exist|PGRST202/i.test(`${error.message} ${error.code}`) ? 'scheduler_unavailable' : 'scheduler_failed' }
  const jobs = ((data ?? []) as JobResult[]).map((j) => ({ job: j.job, companies: j.companies, items: Number(j.items ?? 0), errors: Number(j.errors ?? 0) }))

  if (!(deps.configured ?? emailConfigured)()) { reminders.skipped = 'email_not_configured'; return { ok: true, jobs, reminders } }
  const { data: claimed, error: ce } = await db.rpc('scheduler_claim_reminders', { max_rows: deps.maxReminders ?? 50 })
  if (ce) return { ok: false, jobs, reminders, error: 'claim_failed' }
  const rows = (claimed ?? []) as Claimed[]
  reminders.claimed = rows.length
  for (const r of rows) {
    const locale = r.language === 'en' ? 'en' : 'es'
    const company = r.sender_name || r.company_name || ''
    const msg = renderReminder({ locale, template: locale === 'en' ? r.message_en : r.message_es, client: r.client_name ?? '', invoice: r.document_number ?? '',
      balanceCents: r.balance_cents, due: r.due_date ?? '', company })
    const sent = await (deps.send ?? sendEmail)({ to: r.to_email, subject: msg.subject, text: msg.text, replyTo: r.reply_to, fromName: company || null })
    const { error: re } = await db.rpc('scheduler_reminder_result', { reminder: r.reminder_id, ok: sent.ok, err: sent.ok ? null : sent.error })
    if (re) console.error('SCHEDULER_REMINDER_RESULT_ERROR', { code: re.code })
    if (sent.ok) reminders.sent++; else reminders.failed++
  }
  return { ok: true, jobs, reminders }
}

// ------------------------------------------------------------- controls (draft 0050) — pure helpers for /settings/automation

/** Jobs a company can pause and run now (draft 0050); the e-mail step keeps its own switch in receivables settings. */
export const COMPANY_JOBS = ['recurring_bills', 'ar_refresh', 'invoices_overdue'] as const
export type CompanyJob = (typeof COMPANY_JOBS)[number]
export const isCompanyJob = (j: string): j is CompanyJob => (COMPANY_JOBS as readonly string[]).includes(j)

type Env = Record<string, string | undefined>
/**
 * What the server has configured for the automatic pass — presence only, never a value. Whether something actually
 * CALLS /api/cron/run on a schedule cannot be seen from here: the page shows the last automatic pass instead.
 */
export function schedulerReadiness(env: Env = process.env): { cronSecret: boolean; serviceRole: boolean; email: boolean } {
  return {
    cronSecret: (env.CRON_SECRET?.trim().length ?? 0) >= 32,
    serviceRole: (env.SUPABASE_SERVICE_ROLE_KEY?.trim().length ?? 0) > 0,
    email: emailConfigured(env),
  }
}

export type RunRow = { id: number | string; job: string; status: 'ok' | 'error'; result: Record<string, unknown> | null; error: string | null; trigger?: string | null; actor?: string | null; created_at: string }
export type JobView = { job: CompanyJob; enabled: boolean; last: RunRow | null; lastError: RunRow | null }

/** Pure: per company job, whether it is ON (no row = ON) and its latest run / latest error (pause / resume log rows are not runs). */
export function jobViews(runs: RunRow[], settings: { job: string; enabled: boolean }[]): JobView[] {
  const isRun = (r: RunRow) => !(r.result && typeof r.result === 'object' && 'setting' in r.result)
  const newest = [...runs].sort((a, b) => b.created_at.localeCompare(a.created_at))
  return COMPANY_JOBS.map((job) => ({
    job,
    enabled: settings.find((s) => s.job === job)?.enabled ?? true,
    last: newest.find((r) => r.job === job && isRun(r)) ?? null,
    lastError: newest.find((r) => r.job === job && r.status === 'error') ?? null,
  }))
}

/** Pure: the newest pass made by the scheduler itself (not a manual run), to show whether the cron is calling. */
export function lastAutomaticPass(runs: RunRow[]): string | null {
  return runs.filter((r) => (r.trigger ?? 'cron') === 'cron').map((r) => r.created_at).sort().at(-1) ?? null
}

/** Pure: the counted items of a run, as one short text (bills: 2 · reminders_queued: 1). */
export function runSummary(r: RunRow): string {
  const res = r.result ?? {}
  return Object.entries(res).filter(([k, v]) => k !== 'manual_run' && (typeof v === 'number' || typeof v === 'string')).map(([k, v]) => `${k}: ${v}`).join(' · ')
}
