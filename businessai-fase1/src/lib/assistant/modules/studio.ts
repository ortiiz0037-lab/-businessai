/** Document Studio: documents, drafts and edits (always proposals the user confirms), Finance drafts (0040). (SERVER ONLY; rules in src/lib/assistant/tools.ts.) */
import { z } from 'zod'
import { KINDS, parseContent, parsePage, studioErrorCode, type Block, type Kind as StudioKind } from '@/lib/studio/model'
import { applyEdits, describeEdits, EditOps } from '@/lib/studio/edit-ops'
import { blockText } from '@/lib/studio/diff'
import { plainText } from '@/lib/studio/layout'
import { BODY_LIMITS, assertDraftIsSafe, mergeFieldList, ruleAssistant, sanitizeBody } from '@/lib/studio/assistant'
import { def, uuid, limit, cap, money, fail, dbFail, term, out, clientNames, type ToolContext } from '@/lib/assistant/kit'
import { loadDoc } from '@/lib/studio/server'
import { createFinanceDraft } from '@/lib/studio/finance-draft'
import { createAssistantDraft } from '@/lib/studio/draft'
import { defineAction, type ActionContext } from '@/lib/assistant/actions'

export const studioDocs = def({
  name: 'list_studio_documents',
  description: 'Document Studio documents (letters, contracts, reports, certificates…): title, kind, status (draft, final, archived), number.',
  schema: z.object({ query: z.string().max(60).optional(), status: z.enum(['draft', 'final', 'archived']).optional(), limit }).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['studio.view'],
  async run(ctx, input) {
    let q = ctx.supabase.from('studio_documents').select('id, kind, title, status, number, origin, updated_at', { count: 'exact' }).eq('company_id', ctx.companyId)
    if (input.status) q = q.eq('status', input.status)
    const t = term(input.query)
    if (t) q = q.ilike('title', `%${t}%`)
    const { data, error, count } = await q.order('updated_at', { ascending: false }).limit(cap(input.limit)); dbFail(error)
    const rows = (data ?? []) as { id: string; kind: string; title: string; status: string; number: string | null; origin: string; updated_at: string }[]
    return out({ total_matching: count ?? rows.length, shown: rows.length, documents: rows.map((d) => ({ title: d.title, kind: d.kind, status: d.status, number: d.number, created_by_assistant: d.origin === 'assistant', updated: d.updated_at.slice(0, 10), link: `/studio/${d.id}` })) },
      { total_matching: 'count', shown: 'count', number: 'text', title: 'text', updated: 'date' }, { source: 'studio_documents', complete: true })
  },
})


export const readStudioDoc = def({
  name: 'read_studio_document',
  description: 'Read one Document Studio document: kind, status, version, page typeface and its blocks with their NUMBER (0-based, used by propose_studio_edit), type and plain text (formatting marks removed, long texts cut). Data blocks (items, totals, payments, statement, bill, ageing) are filled from the records and cannot be edited.',
  schema: z.object({ document_id: uuid }).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['studio.view'],
  async run(ctx, input) {
    const { data, error } = await ctx.supabase.from('studio_documents').select('id, kind, title, status, version, content, page').eq('company_id', ctx.companyId).eq('id', input.document_id).maybeSingle(); dbFail(error)
    if (!data) fail('not_found')
    const d = data as { id: string; kind: string; title: string; status: string; version: number; content: { blocks?: Block[] }; page: { font?: string } }
    const blocks = (d.content?.blocks ?? []).slice(0, 120)
    return out({ title: d.title, kind: d.kind, status: d.status, version: d.version, editable: d.status === 'draft', page_font: d.page?.font ?? 'sans',
      blocks: blocks.map((b, i) => ({ number: i, type: b.type, text: plainText(blockText(b)).slice(0, 600) })), link: `/studio/${d.id}` },
    { title: 'text', kind: 'text', status: 'text', version: 'count', page_font: 'text', number: 'count', type: 'text', text: 'text' },
    { source: 'studio_documents', complete: (d.content?.blocks ?? []).length <= 120 })
  },
})


export const proposeDraft = def({
  name: 'propose_studio_draft',
  description: `PROPOSE creating a Document Studio DRAFT (letter, report, contract, certificate, quote layout…). Nothing is created until the user presses Confirm in the interface; tell the user to review and confirm it. Write the document in \`body\`: its sections in order (type "heading" for a section title, "paragraph" for text; **bold** and __italic__ allowed), in the user's language, complete and ready to review. Never write names, dates, addresses or amounts you were not given: use merge fields, filled from the bound records when the draft is created (a missing one is marked and blocks issuing). Merge fields: ${mergeFieldList()}. Optional fields end in "?" ({{client.email?}}). Invoices, quotes, receipts and statements: no amounts in text, the template shows lines and totals. \`instruction\` is a one-line summary of what the user asked. Bind a client, a business document, an employee or a vendor by id so the merge fields have data (the database checks the user may read them). The draft is never issued or sent.`,
  schema: z.object({ kind: z.enum(KINDS as unknown as [StudioKind, ...StudioKind[]]), title: z.string().min(1).max(160), instruction: z.string().min(5).max(4000),
    body: z.array(z.object({ type: z.enum(['heading', 'paragraph']), text: z.string().min(1).max(BODY_LIMITS.chars) }).strict()).max(BODY_LIMITS.sections).optional(),
    client_id: uuid.optional(), document_id: uuid.optional(), employee_id: uuid.optional(), vendor_id: uuid.optional() }).strict(),
  minTier: 'P2',
  allowed: (a) => a.perms['studio.edit'],
  async run(ctx, input) {
    const body = sanitizeBody(input.body)
    const draft = await ruleAssistant.draft({ instruction: input.instruction, kind: input.kind, locale: ctx.locale, body }, {})
    const safe = assertDraftIsSafe(draft)
    if (!safe.ok) fail(safe.error === 'amounts_in_text' ? 'amounts_not_allowed_in_text' : 'invalid_content')
    const payload = { kind: input.kind, title: input.title.replace(/[<>]/g, ''), instruction: input.instruction.replace(/[<>]/g, ''), ...(body.length ? { body } : {}),
      refs: { client: input.client_id ?? null, source_document: input.document_id ?? null, employee: input.employee_id ?? null, vendor: input.vendor_id ?? null } }
    const summary = `${ctx.locale === 'en' ? 'Create draft' : 'Crear borrador'}: ${payload.title}`.slice(0, 400)
    const { data, error } = await ctx.supabase.rpc('assistant_propose', { turn: ctx.turnId, act_kind: 'studio_draft', act_summary: summary, act_payload: payload })
    if (error) fail(/FORBIDDEN/.test(error.message) ? 'forbidden' : /too_many_pending/.test(`${error.hint ?? ''}${error.message}`) ? 'too_many_pending_actions' : 'proposal_failed')
    return out({ action_id: data as string, status: 'awaiting_user_confirmation', level: 'draft', title: payload.title }, { action_id: 'text', title: 'text' },
      { source: 'assistant_propose', complete: true, note: 'Shown to the user with Confirm / Cancel buttons. Not created yet.' })
  },
})


export const proposeEdit = def({
  name: 'propose_studio_edit',
  description: 'PROPOSE edits of an existing Document Studio DRAFT: add / insert / rewrite paragraphs and headings, format specific words (colour, size, underline, strike-through, highlight, typeface, bold), add a table or rows, change the page typeface. Read the document first (read_studio_document) to know the block numbers. Nothing changes until the user presses Confirm; if the document changes meanwhile the edit is refused. Write no amounts: use merge fields such as {{document.balance}}. Never issues or sends.',
  schema: z.object({ document_id: uuid, ops: EditOps }).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['studio.edit'],
  async run(ctx, input) {
    const { data, error } = await ctx.supabase.from('studio_documents').select('id, title, status, version, content, page').eq('company_id', ctx.companyId).eq('id', input.document_id).maybeSingle(); dbFail(error)
    if (!data) fail('not_found')
    const d = data as { id: string; title: string; status: string; version: number; content: unknown; page: unknown }
    if (d.status !== 'draft') fail('document_not_a_draft')
    const parsed = parseContent(d.content)
    if (!parsed.ok) fail('invalid_content')
    const dry = applyEdits(parsed.content, parsePage(d.page), input.ops)      // checked now, applied only after the confirmation
    if (!dry.ok) fail(dry.error.slice(0, 60))
    const summary = `${ctx.locale === 'en' ? 'Edit' : 'Editar'} «${d.title}»: ${describeEdits(input.ops, ctx.locale)}`.slice(0, 400)
    const { data: id, error: pe } = await ctx.supabase.rpc('assistant_propose', { turn: ctx.turnId, act_kind: 'studio_edit', act_summary: summary, act_payload: { document_id: d.id, version: d.version, ops: input.ops } })
    if (pe) fail(/FORBIDDEN/.test(pe.message) ? 'forbidden' : /too_many_pending/.test(`${pe.hint ?? ''}${pe.message}`) ? 'too_many_pending_actions' : /kind/.test(`${pe.hint ?? ''}`) ? 'module_not_enabled' : 'proposal_failed')
    return out({ action_id: id as string, status: 'awaiting_user_confirmation', level: 'draft', document: d.title, on_version: d.version, changes: describeEdits(input.ops, ctx.locale) },
      { action_id: 'text', document: 'text', on_version: 'count', changes: 'text' },
      { source: 'assistant_propose', complete: true, note: 'Shown to the user with Confirm / Cancel buttons. Nothing changed yet.' })
  },
})


async function proposeFinance(ctx: ToolContext, kind: 'studio_collection_letter' | 'studio_payment_voucher', summary: string, payload: Record<string, unknown>) {
  const { data, error } = await ctx.supabase.rpc('assistant_propose', { turn: ctx.turnId, act_kind: kind, act_summary: summary.slice(0, 400), act_payload: payload })
  if (error) fail(/FORBIDDEN/.test(error.message) ? 'forbidden' : /too_many_pending/.test(`${error.hint ?? ''}${error.message}`) ? 'too_many_pending_actions'
    : /kind/.test(`${error.hint ?? ''}`) ? 'module_not_enabled' : 'proposal_failed')
  return data as string
}


export const proposeLetter = def({
  name: 'propose_collection_letter',
  description: 'PROPOSE a Document Studio COLLECTION LETTER draft about one invoice of the company (balance, days past due, ageing and promise are read from Receivables by Studio). Nothing is created until the user presses Confirm; the draft is never issued or sent. Use list_invoices / get_receivables_aging to find the invoice id.',
  schema: z.object({ invoice_id: uuid }).strict(),
  minTier: 'P2',
  allowed: (a) => a.perms['studio.edit'] && a.perms['documents.view'],
  async run(ctx, input) {
    const { data, error } = await ctx.supabase.from('documents').select('id, document_number, document_type, status, client_id').eq('company_id', ctx.companyId).eq('id', input.invoice_id).maybeSingle(); dbFail(error)
    const d = data as { id: string; document_number: string | null; document_type: string; status: string; client_id: string | null } | null
    if (!d || d.document_type !== 'invoice') fail('not_found')
    if (d!.status === 'draft' || d!.status === 'cancelled') fail('invoice_not_issued')
    const names = await clientNames(ctx.supabase, ctx.companyId, [d!.client_id])
    const client = d!.client_id ? names.get(d!.client_id) ?? '' : ''
    const id = await proposeFinance(ctx, 'studio_collection_letter', `${ctx.locale === 'en' ? 'Collection letter' : 'Carta de cobro'} · ${d!.document_number ?? ''} ${client}`.trim(), { invoice_id: d!.id })
    return out({ action_id: id, status: 'awaiting_user_confirmation', level: 'draft', invoice: d!.document_number, client }, { action_id: 'text', invoice: 'text', client: 'text' },
      { source: 'assistant_propose', complete: true, note: 'Shown to the user with Confirm / Cancel buttons. Not created yet; never issued or sent.' })
  },
})


export const proposeVoucher = def({
  name: 'propose_payment_voucher',
  description: 'PROPOSE a Document Studio PAYMENT VOUCHER draft about a payment ALREADY recorded on an expense (vendor, amount, date, method and the expense lines are read from Payables). Nothing is created until the user presses Confirm; it records no payment. Use list_bills to find the bill; the payment must not be voided.',
  schema: z.object({ bill_id: uuid, payment_id: uuid.optional() }).strict(),
  minTier: 'P2',
  allowed: (a) => a.perms['studio.edit'] && a.perms['payables.view'],
  async run(ctx, input) {
    const [{ data: b, error: be }, { data: ps, error: pe }] = await Promise.all([
      ctx.supabase.from('bills').select('id, vendor_invoice_number, description, vendor_id').eq('company_id', ctx.companyId).eq('id', input.bill_id).maybeSingle(),
      ctx.supabase.from('bill_payments').select('id, paid_on, amount_cents').eq('company_id', ctx.companyId).eq('bill_id', input.bill_id).is('voided_at', null).order('paid_on', { ascending: false }).limit(20)])
    dbFail(be); dbFail(pe)
    if (!b) fail('not_found')
    const pays = (ps ?? []) as { id: string; paid_on: string; amount_cents: number }[]
    const p = input.payment_id ? pays.find((x) => x.id === input.payment_id) : pays.length === 1 ? pays[0] : undefined
    if (!pays.length) fail('no_recorded_payment')
    if (!p) return out({ needs_payment_choice: true, payments: pays.map((x) => ({ payment_id: x.id, date: x.paid_on, amount: money(x.amount_cents) })) },
      { payment_id: 'text', date: 'date', amount: 'money' }, { source: 'bill_payments', complete: true, currency: ctx.currency, note: 'Ask the user which payment, then call again with payment_id.' })
    const bill = b as { id: string; vendor_invoice_number: string | null; description: string }
    const id = await proposeFinance(ctx, 'studio_payment_voucher', `${ctx.locale === 'en' ? 'Payment voucher' : 'Comprobante de pago'} · ${bill.vendor_invoice_number ?? bill.description}`, { bill_id: bill.id, payment_id: p.id })
    return out({ action_id: id, status: 'awaiting_user_confirmation', level: 'draft', bill: bill.vendor_invoice_number ?? bill.description, payment_date: p.paid_on, payment_amount: money(p.amount_cents) },
      { action_id: 'text', bill: 'text', payment_date: 'date', payment_amount: 'money' },
      { source: 'assistant_propose', complete: true, currency: ctx.currency, note: 'Shown to the user with Confirm / Cancel buttons. Not created yet; records no payment.' })
  },
})


// ------------------------------------------------------------- confirmed actions (registry, Phase 1)
// Executed only after the user confirmed on screen and the server claimed the action with its signature.

const DraftPayload = z.object({
  kind: z.enum(KINDS as unknown as [StudioKind, ...StudioKind[]]), title: z.string().min(1).max(160), instruction: z.string().min(5).max(4000),
  body: z.array(z.object({ type: z.enum(['heading', 'paragraph']), text: z.string().min(1).max(BODY_LIMITS.chars) }).strict()).max(BODY_LIMITS.sections).optional(),
  refs: z.object({ client: z.uuid().nullable(), source_document: z.uuid().nullable(), employee: z.uuid().nullable(), vendor: z.uuid().nullable() }).strict(),
}).strict()
const EditPayload = z.object({ document_id: z.uuid(), version: z.number().int().min(1), ops: EditOps }).strict()
const FinancePayload = z.object({ invoice_id: z.uuid().optional(), bill_id: z.uuid().optional(), payment_id: z.uuid().optional() }).strict()

/** The created document is recorded at once, so a retried confirmation continues it instead of creating a second one. */
const docProgress = (ctx: ActionContext) => ({
  docId: (ctx.progress?.doc_id as string | undefined) ?? null,
  onCreated: async (id: string, version: number) => { await ctx.saveProgress({ doc_id: id, version }) },
})

export const studioDraftAction = defineAction({
  kind: 'studio_draft', module: 'studio', level: 'draft', permissions: ['studio.edit'], payload: DraftPayload,
  async execute(ctx, p) {
    const r = await createAssistantDraft(ctx.supabase, ctx.companyId, { instruction: p.instruction, body: p.body, kind: p.kind, title: p.title, refs: p.refs, locale: ctx.locale, today: ctx.today }, docProgress(ctx))
    return r.ok ? { ok: true, link: `/studio/${r.id}`, missing: r.missing.slice(0, 12) } : { ok: false, error: r.error }
  },
})

// S4 (0040): the same function as the invoice / expense screens; Studio reads the figures from Finance.
export const collectionLetterAction = defineAction({
  kind: 'studio_collection_letter', module: 'studio', level: 'draft', permissions: ['studio.edit', 'documents.view'], payload: FinancePayload,
  async execute(ctx, p) {
    if (!p.invoice_id) return { ok: false, error: 'invalid_payload' }
    const r = await createFinanceDraft(ctx.supabase, ctx.companyId, { kind: 'collection_letter', documentId: p.invoice_id, locale: ctx.locale, origin: 'assistant' }, docProgress(ctx))
    return r.ok ? { ok: true, link: `/studio/${r.id}`, missing: [] } : { ok: false, error: r.error }
  },
})

export const paymentVoucherAction = defineAction({
  kind: 'studio_payment_voucher', module: 'studio', level: 'draft', permissions: ['studio.edit', 'payables.view'], payload: FinancePayload,
  async execute(ctx, p) {
    if (!p.bill_id || !p.payment_id) return { ok: false, error: 'invalid_payload' }
    const r = await createFinanceDraft(ctx.supabase, ctx.companyId, { kind: 'payment_voucher', billId: p.bill_id, paymentId: p.payment_id, locale: ctx.locale, origin: 'assistant' }, docProgress(ctx))
    return r.ok ? { ok: true, link: `/studio/${r.id}`, missing: [] } : { ok: false, error: r.error }
  },
})

// S5 (0041): edits of a Studio DRAFT, applied on the exact version they were proposed for (optimistic lock)
export const studioEditAction = defineAction({
  kind: 'studio_edit', module: 'studio', level: 'draft', permissions: ['studio.edit'], payload: EditPayload,
  async execute(ctx, { document_id, version, ops }) {
    const doc = await loadDoc(ctx.supabase, ctx.companyId, document_id)
    const saved = ctx.progress?.saved_version as number | undefined
    if (!doc) return { ok: false, error: 'studio_not_found' }
    if (saved && doc.version === saved) return { ok: true, link: `/studio/${doc.id}/compare?from=${version}&to=${saved}`, missing: [] }   // an earlier attempt already saved it
    if (doc.status !== 'draft') return { ok: false, error: 'studio_locked' }
    if (doc.version !== version) return { ok: false, error: 'studio_conflict' }
    const applied = applyEdits(doc.content, doc.page, ops)
    if (!applied.ok) return { ok: false, error: applied.error.slice(0, 60) }
    const { data, error } = await ctx.supabase.rpc('studio_save_document', {
      target: ctx.companyId, doc: doc.id, doc_kind: doc.kind, doc_title: doc.title, doc_folder: doc.folder, doc_content: applied.content, doc_page: applied.page,
      client: doc.client_id, source_document: doc.source_document_id, employee: doc.employee_id, vendor: doc.vendor_id, template: doc.template_id, base: doc.base_key,
      expected_version: version, doc_origin: doc.origin,
    })
    const row = ((data ?? []) as { id: string; version: number }[])[0]
    if (error || !row) return { ok: false, error: studioErrorCode(error) }
    await ctx.saveProgress({ saved_version: row.version })
    return { ok: true, link: `/studio/${doc.id}/compare?from=${version}&to=${row.version}`, missing: [] }
  },
})

export const actions = [studioDraftAction, collectionLetterAction, paymentVoucherAction, studioEditAction]
