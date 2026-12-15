'use server'
/**
 * Clients import (CSV) with the user's own session: RLS (clients.create, branch scope) and the plan limit are enforced
 * by the database on every insert. Each row is validated like the form; duplicates (in the file and against the
 * company's clients, by e-mail / phone / tax id / name) are skipped and reported. A preview writes nothing.
 */
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { getActiveMembership } from '@/lib/active-company'
import { billingErrorCode } from '@/lib/billing/state'
import { crmAvailable } from '@/lib/documents/capabilities'
import { MAX_IMPORT_BYTES, parseClientImport, type ImportIssue } from '@/lib/crm/client-csv'

export type ImportSummary = {
  mode: 'preview' | 'import'
  error?: string
  total: number; valid: number; created: number
  invalid: ImportIssue[]; duplicates: ImportIssue[]; failed: ImportIssue[]
  stopped?: string
}
const EMPTY: ImportSummary = { mode: 'preview', total: 0, valid: 0, created: 0, invalid: [], duplicates: [], failed: [] }

export async function importClients(_prev: ImportSummary | null, formData: FormData): Promise<ImportSummary> {
  const mode = formData.get('mode') === 'import' ? 'import' : 'preview'
  const file = formData.get('file')
  if (!(file instanceof File) || file.size === 0) return { ...EMPTY, mode, error: 'empty' }
  if (file.size > MAX_IMPORT_BYTES) return { ...EMPTY, mode, error: 'too_large' }
  const parsed = parseClientImport(await file.text())
  if (parsed.error) return { ...EMPTY, mode, total: parsed.total, error: parsed.error }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ...EMPTY, mode, error: 'auth' }
  const member = await getActiveMembership(supabase, user.id)
  if (!member) return { ...EMPTY, mode, error: 'auth' }
  const { data: can } = await supabase.rpc('has_permission', { target: member.companyId, permission: 'clients.create' })
  if (can !== true) return { ...EMPTY, mode, error: 'forbidden' }

  const crm = await crmAvailable()
  const out: ImportSummary = { mode, total: parsed.total, valid: 0, created: 0, invalid: parsed.issues, duplicates: [...parsed.duplicatesInFile], failed: [] }
  for (const r of parsed.rows) {
    const found: { reasons: string[] }[] = []
    if (crm) {
      const { data: dups, error: de } = await supabase.rpc('crm_find_duplicates', { target: member.companyId, p_name: r.client.name, p_email: r.client.email,
        p_phone: r.client.phone, p_tax_id: r.crm.tax_id, exclude: null })
      if (de) return { ...out, error: 'duplicates_unchecked' }
      found.push(...((dups ?? []) as { reasons: string[] }[]))
    } else {
      // without the CRM module: exact name match only (case-insensitive), through RLS
      const { data: same, error: se } = await supabase.from('clients').select('id').eq('company_id', member.companyId).ilike('name', (r.client.name ?? '').replace(/[\\%_]/g, (c) => '\\' + c)).limit(1)
      if (se) return { ...out, error: 'duplicates_unchecked' }
      if (same?.length) found.push({ reasons: ['name'] })
    }
    if (found.length) { out.duplicates.push({ line: r.line, problem: `exists:${found[0].reasons.join('+')}` }); continue }
    out.valid++
    if (mode === 'preview') continue
    const { error } = await supabase.from('clients').insert({ company_id: member.companyId, ...r.client, ...(crm ? r.crm : {}), status: 'active' })
    if (error) {
      const billing = billingErrorCode(error)
      if (billing) { out.stopped = billing; out.failed.push({ line: r.line, problem: billing }); break }
      out.failed.push({ line: r.line, problem: /row-level security|42501/.test(`${error.message} ${error.code}`) ? 'forbidden' : 'save' })
      continue
    }
    out.created++
  }
  if (mode === 'import' && out.created) { revalidatePath('/clients'); revalidatePath('/dashboard') }
  return out
}
