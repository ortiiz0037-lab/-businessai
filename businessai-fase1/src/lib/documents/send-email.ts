/**
 * Sends an issued invoice or quote by e-mail (SERVER ONLY), with the user's session: RLS and
 * document_email_start (draft 0047) decide who may send what; the send is logged once per idempotency key,
 * so a retry never e-mails the client twice. Used by the document screen and the assistant's level-4 action.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { emailConfigured, sendEmail } from '@/lib/email/resend'
import { documentEmail, validRecipient, type EmailDoc } from '@/lib/documents/email'

export type SendDocumentResult = { ok: true; status: 'sent' | 'already_sent'; recipient: string } | { ok: false; error: string }

export type SendDocumentInput = {
  documentId: string; companyId: string; recipient?: string | null; message?: string | null
  origin: 'screen' | 'assistant'; idempotencyKey: string; locale?: 'es' | 'en'
  /** tests only */
  send?: typeof sendEmail; configured?: () => boolean
}

const codeOf = (e: { message?: string; code?: string } | null) => {
  const m = e?.message ?? ''
  for (const c of ['DOCUMENT_EMAIL_STATUS', 'DOCUMENT_EMAIL_LIMIT', 'DOCUMENT_EMAIL_INVALID', 'DOCUMENT_NOT_FOUND', 'FORBIDDEN']) if (m.includes(c)) return c.toLowerCase()
  if (/does not exist|schema cache|PGRST202/i.test(`${m} ${e?.code ?? ''}`)) return 'email_log_unavailable'
  return 'email_failed'
}

export type PreparedEmail = { recipient: string; subject: string; text: string; replyTo: string | null; fromName: string | null; number: string | null; total: number | string; client: string | null }

/** Loads the issued document and builds exactly the e-mail that would be sent (also the assistant's preview). */
export async function prepareDocumentEmail(supabase: SupabaseClient, input: Pick<SendDocumentInput, 'documentId' | 'companyId' | 'recipient' | 'message' | 'locale'>):
  Promise<{ ok: true; email: PreparedEmail } | { ok: false; error: string }> {
  const { data: d, error: de } = await supabase.from('documents')
    .select('id, company_id, client_id, document_type, document_number, title, status, issue_date, due_date, subtotal, tax, total, items, payment_info, notes, language')
    .eq('id', input.documentId).eq('company_id', input.companyId).maybeSingle()
  if (de || !d) return { ok: false, error: 'document_not_found' }
  const doc = d as EmailDoc & { client_id: string | null; status: string }
  if (!['invoice', 'quote'].includes(doc.document_type) || doc.status === 'draft' || doc.status === 'cancelled') return { ok: false, error: 'document_email_status' }
  const [{ data: client }, { data: co }, { data: settings }] = await Promise.all([
    doc.client_id ? supabase.from('clients').select('name, email').eq('id', doc.client_id).eq('company_id', input.companyId).maybeSingle() : Promise.resolve({ data: null }),
    supabase.from('companies').select('name').eq('id', input.companyId).maybeSingle(),
    supabase.from('collection_settings').select('sender_name, reply_to').eq('company_id', input.companyId).maybeSingle(),
  ])
  const c = client as { name?: string; email?: string | null } | null
  const recipient = (input.recipient ?? c?.email ?? '').trim()
  if (!validRecipient(recipient)) return { ok: false, error: input.recipient ? 'email_invalid' : 'client_has_no_email' }
  const s = settings as { sender_name?: string | null; reply_to?: string | null } | null
  const company = s?.sender_name || (co as { name?: string } | null)?.name || ''
  const msg = documentEmail(doc, { company, client: c?.name ?? null, message: input.message ?? null, locale: input.locale })
  return { ok: true, email: { recipient, subject: msg.subject, text: msg.text, replyTo: s?.reply_to ?? null, fromName: company || null, number: doc.document_number, total: doc.total ?? 0, client: c?.name ?? null } }
}

export async function sendDocumentEmail(supabase: SupabaseClient, input: SendDocumentInput): Promise<SendDocumentResult> {
  if (!(input.configured ?? emailConfigured)()) return { ok: false, error: 'email_not_configured' }
  const prep = await prepareDocumentEmail(supabase, input)
  if (!prep.ok) return prep
  const { recipient, subject, text, replyTo, fromName } = prep.email
  const { data: started, error: se } = await supabase.rpc('document_email_start', {
    doc: input.documentId, p_recipient: recipient, p_subject: subject, p_origin: input.origin, idem: input.idempotencyKey,
  })
  if (se) return { ok: false, error: codeOf(se) }
  const row = ((started ?? []) as { email_id: string; existing_status: string | null }[])[0]
  if (!row) return { ok: false, error: 'email_failed' }
  if (row.existing_status === 'sent') return { ok: true, status: 'already_sent', recipient }
  // 'pending' from an earlier attempt: it may have reached the provider — never send again blindly
  if (row.existing_status === 'pending') return { ok: false, error: 'email_state_unknown' }
  if (row.existing_status === 'failed') return { ok: false, error: 'email_failed' }

  const r = await (input.send ?? sendEmail)({ to: recipient, subject, text, replyTo, fromName })
  const { error: fe } = await supabase.rpc('document_email_finish', { email: row.email_id, ok: r.ok, p_provider_id: r.ok ? r.id : null, p_error: r.ok ? null : r.error })
  if (fe) console.error('DOCUMENT_EMAIL_FINISH_ERROR', { code: fe.code })
  return r.ok ? { ok: true, status: 'sent', recipient } : { ok: false, error: r.notConfigured ? 'email_not_configured' : 'email_failed' }
}
