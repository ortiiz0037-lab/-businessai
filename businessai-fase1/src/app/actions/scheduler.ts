'use server'
/**
 * Scheduler controls (draft 0050), with the user's own session: the database checks company.settings.manage (and,
 * for "run now", each job's module permission), logs every change and limits manual runs to one per 5 minutes.
 * Nothing here sends e-mail, approves or pays.
 */
import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { getActiveMembership } from '@/lib/active-company'
import { isCompanyJob } from '@/lib/scheduler'

const BACK = '/settings/automation'
const go = (params: Record<string, string>): never => redirect(`${BACK}?${new URLSearchParams(params).toString()}`)

async function company() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')
  const m = await getActiveMembership(supabase, user.id)
  if (!m) redirect('/onboarding')
  return { supabase, companyId: m.companyId }
}

function code(e: { message?: string; code?: string }): string {
  const s = `${e.message ?? ''} ${e.code ?? ''}`
  if (/FORBIDDEN|42501/.test(s)) return 'forbidden'
  if (/RATE_LIMITED/.test(s)) return 'rate_limited'
  if (/RUN_IN_PROGRESS/.test(s)) return 'in_progress'
  if (/does not exist|PGRST202|PGRST205/.test(s)) return 'unavailable'
  return 'failed'
}

export async function setSchedulerJob(formData: FormData) {
  const job = String(formData.get('job') ?? '')
  if (!isCompanyJob(job)) go({ error: 'failed' })
  const enabled = String(formData.get('enabled') ?? '') === 'true'
  const { supabase, companyId } = await company()
  const { error } = await supabase.rpc('scheduler_set_job', { target: companyId, p_job: job, p_enabled: enabled })
  if (error) go({ error: code(error) })
  revalidatePath(BACK)
  go({ done: enabled ? 'resumed' : 'paused', job })
}

export async function runSchedulerNow() {
  const { supabase, companyId } = await company()
  const { data, error } = await supabase.rpc('scheduler_run_company', { target: companyId })
  if (error) go({ error: code(error) })
  const rows = (data ?? []) as { job: string; status: string; items: number }[]
  revalidatePath(BACK)
  revalidatePath('/settings/activity')
  go({ done: 'ran', summary: rows.map((r) => `${r.job}:${r.status}:${r.items}`).join(',') })
}
