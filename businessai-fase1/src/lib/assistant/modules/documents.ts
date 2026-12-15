/**
 * Documents (invoices and quotes): level-4 IMPORTANT actions of the global assistant (Phase 4).
 * Issuing a draft and e-mailing an issued document are only PROPOSED here: the confirmation card shows the
 * recipient, the amounts and the document exactly as they will go out, it expires in 10 minutes and only a
 * tap on screen with the digest of that payload confirms it (draft 0047, assistant_decide_strong).
 * Recording payments, voiding or deleting documents stays level 5 (screen only, prepare_operation).
 * (SERVER ONLY; rules in src/lib/assistant/tools.ts.)
 */
import { z } from 'zod'
import { def, uuid, fail, dbFail, out, propose, numericToCents, type ToolContext } from '@/lib/assistant/kit'
import { defineAction } from '@/lib/assistant/actions'
import { centsToDecimal } from '@/lib/intelligence/facts'
import { prepareDocumentEmail, sendDocumentEmail } from '@/lib/documents/send-email'

type Doc = { id: string; client_id: string | null; document_type: string; document_number: string | null; title: string | null; status: string; issue_date: string | null
  due_date: string | null; subtotal: number | string; tax: number | string; total: number | string; items: unknown; payment_info: string | null; notes: string | null; language: string | null; updated_at: string }
const COLS = 'id, client_id, document_type, document_number, title, status, issue_date, due_date, subtotal, tax, total, items, payment_info, notes, language, updated_at'

async function loadDoc(ctx: ToolContext, id: string) {
  const { data, error } = await ctx.supabase.from('documents').select(COLS).eq('company_id', ctx.companyId).eq('id', id).maybeSingle(); dbFail(error)
  if (!data) fail('not_found')
  const d = data as Doc
  const { data: c } = d.client_id ? await ctx.supabase.from('clients').select('name, email').eq('company_id', ctx.companyId).eq('id', d.client_id).maybeSingle() : { data: null }
  return { d, client: c as { name: string; email: string | null } | null }
}
const amount = (v: number | string) => centsToDecimal(numericToCents(v))

export const issue = def({
  name: 'propose_document_issue',
  description: 'PROPOSE issuing a DRAFT invoice or quote (it becomes "sent": numbered, locked and counted in receivables). Find the document with list_documents first. IMPORTANT action: the user reviews client, total and dates on a reinforced confirmation that only a tap on screen can confirm, within 10 minutes. Never say it was issued.',
  schema: z.object({ document_id: uuid }).strict(),
  minTier: 'P2',
  allowed: (a) => a.perms['documents.view'] && a.perms['documents.edit'] && a.features.assistantWrites === true,
  async run(ctx, input) {
    const { d, client } = await loadDoc(ctx, input.document_id)
    if (d.status !== 'draft' || !['invoice', 'quote'].includes(d.document_type)) fail('not_a_draft_invoice_or_quote')
    if (!d.client_id) fail('client_required')
    const review = { type: d.document_type, title: d.title, client: client?.name ?? null, subtotal: amount(d.subtotal), tax: amount(d.tax), total: amount(d.total),
      issue_date: d.issue_date, due_date: d.due_date, lines: Array.isArray(d.items) ? (d.items as unknown[]).length : 0 }
    const summary = `${ctx.locale === 'en' ? (d.document_type === 'quote' ? 'Issue quote' : 'Issue invoice') : (d.document_type === 'quote' ? 'Emitir cotización' : 'Emitir factura')} · ${client?.name ?? ''} · ${review.total}`
    const id = await propose(ctx, 'document_issue', summary, { document_id: d.id, expected: { status: 'draft', total: review.total, updated_at: d.updated_at }, review })
    return out({ action_id: id, status: 'awaiting_reinforced_confirmation', level: 'important', expires_in_minutes: 10, review },
      { action_id: 'text', total: 'money', subtotal: 'money', tax: 'money', issue_date: 'date', due_date: 'date', expires_in_minutes: 'count', lines: 'count', client: 'text', title: 'text' },
      { source: 'assistant_propose', complete: true, currency: ctx.currency, note: 'IMPORTANT: shown on a reinforced card; only a tap on screen confirms it within 10 minutes. Not issued yet.' })
  },
})

export const email = def({
  name: 'propose_document_email',
  description: 'PROPOSE e-mailing an ISSUED invoice or quote to the client (default: the client\'s e-mail on file) with an optional short message. IMPORTANT action: the user reviews recipient, subject, document and total on a reinforced confirmation that only a tap on screen confirms, within 10 minutes. Drafts must be issued first. Never say it was sent.',
  schema: z.object({ document_id: uuid, recipient: z.string().max(160).optional(), message: z.string().max(1000).optional() }).strict(),
  minTier: 'P2',
  allowed: (a) => a.perms['documents.view'] && a.perms['documents.edit'] && a.features.assistantWrites === true,
  async run(ctx, input) {
    const message = (input.message ?? '').replace(/[<>]/g, '').trim() || null
    // the review shows exactly the e-mail that will be sent (same builder as the send)
    const prep = await prepareDocumentEmail(ctx.supabase, { documentId: input.document_id, companyId: ctx.companyId, recipient: input.recipient?.trim() || null, message, locale: ctx.locale === 'en' ? 'en' : 'es' })
    if (!prep.ok) fail(prep.error === 'document_email_status' ? 'document_not_issued' : prep.error === 'document_not_found' ? 'not_found' : prep.error)
    const e = prep.email, to = e.recipient
    const review = { to, subject: e.subject, number: e.number, client: e.client, total: amount(e.total), message }
    const id = await propose(ctx, 'document_email', `${ctx.locale === 'en' ? 'E-mail' : 'Enviar por correo'} ${e.number ?? ''} → ${to}`,
      { document_id: input.document_id, recipient: to, message, review })
    return out({ action_id: id, status: 'awaiting_reinforced_confirmation', level: 'important', expires_in_minutes: 10, review },
      { action_id: 'text', to: 'text', subject: 'text', number: 'text', client: 'text', total: 'money', message: 'text', expires_in_minutes: 'count' },
      { source: 'assistant_propose', complete: true, currency: ctx.currency, note: 'IMPORTANT: shown on a reinforced card; only a tap on screen confirms it within 10 minutes. Not sent yet.' })
  },
})

// ------------------------------------------------------------- confirmed actions
const Money = z.string().regex(/^-?\d+\.\d{2}$/)
const IssuePayload = z.object({
  document_id: z.uuid(),
  expected: z.object({ status: z.literal('draft'), total: Money, updated_at: z.string().max(40) }).strict(),
  review: z.record(z.string(), z.unknown()),
}).strict()
const EmailPayload = z.object({
  document_id: z.uuid(), recipient: z.string().max(160), message: z.string().max(1000).nullable(),
  review: z.record(z.string(), z.unknown()),
}).strict()

export const actions = [
  defineAction({
    kind: 'document_issue', module: 'documents', level: 'important', permissions: ['documents.view', 'documents.edit'], payload: IssuePayload,
    async execute(ctx, p) {
      const { data, error } = await ctx.supabase.from('documents').select('id, status, total, updated_at, document_type').eq('company_id', ctx.companyId).eq('id', p.document_id).maybeSingle()
      if (error || !data) return { ok: false, error: 'not_found' }
      const d = data as { status: string; total: number | string; updated_at: string; document_type: string }
      if (d.status !== 'draft') return d.status === 'sent' && ctx.progress?.issued ? { ok: true, link: `/documents/${p.document_id}`, missing: [] } : { ok: false, error: 'changed_meanwhile' }
      // issued exactly as reviewed: same total and no edit since the proposal
      if (amount(d.total) !== p.expected.total || d.updated_at !== p.expected.updated_at) return { ok: false, error: 'changed_meanwhile' }
      const { data: upd, error: ue } = await ctx.supabase.from('documents').update({ status: 'sent' }).eq('company_id', ctx.companyId).eq('id', p.document_id).eq('status', 'draft').select('id')
      if (ue) return { ok: false, error: ue.code === '42501' ? 'forbidden' : 'issue_failed' }
      if (!upd?.length) return { ok: false, error: 'changed_meanwhile' }
      await ctx.saveProgress({ issued: true })
      return { ok: true, link: `/documents/${p.document_id}`, missing: [] }
    },
  }),
  defineAction({
    kind: 'document_email', module: 'documents', level: 'important', permissions: ['documents.view', 'documents.edit'], payload: EmailPayload,
    async execute(ctx, p) {
      // the action id is the idempotency key: a retried confirmation never e-mails the client twice
      const r = await sendDocumentEmail(ctx.supabase, { documentId: p.document_id, companyId: ctx.companyId, recipient: p.recipient, message: p.message, origin: 'assistant',
        idempotencyKey: ctx.actionId, locale: ctx.locale === 'en' ? 'en' : 'es' })
      return r.ok ? { ok: true, link: `/documents/${p.document_id}`, missing: [] } : { ok: false, error: r.error }
    },
  }),
]
