/**
 * Global assistant, Phases 3 and 4 (draft 0047): level-3 writes with BEFORE / AFTER and level-4 important
 * actions with a reinforced confirmation. Unit level: what each tool proposes, what each action applies and
 * when it refuses (a change made meanwhile, a send that may already have happened). The database side
 * (levels, digest, expiry, permissions, isolation) is tested in supabase/tests/local/130 and end to end in
 * e2e/assistant-writes.auth.e2e.mjs against the local stack.
 */
import { describe, expect, it } from 'vitest'
import { FactStore } from '@/lib/intelligence/facts'
import { findTool, findAction, toolsFor, PERMISSION_KEYS, type Access, type ToolContext } from '@/lib/assistant/tools'
import type { ActionContext } from '@/lib/assistant/actions'
import { documentEmail, dollarsToCents, validRecipient } from '@/lib/documents/email'
import { sendDocumentEmail } from '@/lib/documents/send-email'
import { systemPrompt } from '@/lib/assistant/prompt'

const CO = '00000000-0000-4000-8000-0000000000aa'
const C1 = '11111111-1111-4111-8111-111111111111'
const D1 = '22222222-2222-4222-8222-222222222222'
const I1 = '33333333-3333-4333-8333-333333333333'
const O1 = '44444444-4444-4444-8444-444444444444'
const S1 = '55555555-5555-4555-8555-555555555551', S2 = '55555555-5555-4555-8555-555555555552', S3 = '55555555-5555-4555-8555-555555555553'
const ACT = '66666666-6666-4666-8666-666666666666'

type Row = Record<string, unknown>
/** A small in-memory PostgREST stand-in: select / eq / is / order / limit / maybeSingle / update(...).select, and rpc. */
function fakeDb(tables: Record<string, Row[]>, rpc: (name: string, args: Record<string, unknown>) => { data?: unknown; error?: { message: string; code?: string; hint?: string } | null } = () => ({ data: null })) {
  const calls: { name: string; args: Record<string, unknown> }[] = []
  const updates: { table: string; patch: Row; filters: [string, string, unknown][] }[] = []
  const from = (table: string) => {
    const filters: [string, string, unknown][] = []
    let patch: Row | null = null
    const rows = () => (tables[table] ?? []).filter((r) => filters.every(([op, k, v]) => (op === 'eq' ? r[k] === v : op === 'is' ? (r[k] ?? null) === v : true)))
    const result = () => {
      if (patch) {
        const hit = rows()
        updates.push({ table, patch, filters: [...filters] })
        for (const r of hit) Object.assign(r, patch)
        return { data: hit.map((r) => ({ id: r.id })), error: null }
      }
      return { data: rows(), error: null, count: rows().length }
    }
    const b: Record<string, unknown> = {
      select: () => b, eq: (k: string, v: unknown) => { filters.push(['eq', k, v]); return b }, is: (k: string, v: unknown) => { filters.push(['is', k, v]); return b },
      order: () => b, limit: () => b, or: () => b, in: () => b,
      update: (p: Row) => { patch = p; return b },
      maybeSingle: async () => { const r = result(); return { data: (r.data as Row[])[0] ?? null, error: null } },
      then: (res: (v: unknown) => unknown) => Promise.resolve(result()).then(res),
    }
    return b
  }
  const supabase = { from, rpc: async (name: string, args: Record<string, unknown>) => { calls.push({ name, args }); const r = rpc(name, args); return { data: r.data ?? null, error: r.error ?? null } } }
  return { supabase: supabase as unknown as ToolContext['supabase'], calls, updates }
}

const allPerms = Object.fromEntries(PERMISSION_KEYS.map((k) => [k, true])) as Access['perms']
const OWNER: Access = { perms: allPerms, workforce: { manages: true, supervisedDepartments: [] }, features: { employees: true, timeClock: true, payroll: true, assistantWrites: true } }
const tctx = (supabase: ToolContext['supabase'], access = OWNER): ToolContext => ({ supabase, companyId: CO, userId: 'u', locale: 'es', today: '2026-12-07', turnId: 'tttttttt-tttt-4ttt-8ttt-tttttttttttt', access, currency: 'USD', facts: new FactStore() })
const actx = (supabase: ToolContext['supabase'], kind: string, progress: Record<string, unknown> | null = null): ActionContext & { saved: Record<string, unknown>[] } => {
  const saved: Record<string, unknown>[] = []
  return { supabase, companyId: CO, actionId: ACT, kind, locale: 'es', today: '2026-12-07', progress, saveProgress: async (p) => { saved.push(p) }, saved }
}
const run = (name: string, ctx: ToolContext, input: unknown) => findTool(name)!.run(ctx, input as never)
const proposed = (calls: { name: string; args: Record<string, unknown> }[]) => calls.find((c) => c.name === 'assistant_propose')!.args

describe('offer', () => {
  const names = ['propose_client_update', 'propose_catalog_item_update', 'propose_opportunity_move', 'propose_document_issue', 'propose_document_email']
  it('the five tools exist and are offered only with draft 0047 and their permissions', () => {
    for (const n of names) expect(findTool(n), n).toBeDefined()
    expect(toolsFor(OWNER).map((t) => t.name)).toEqual(expect.arrayContaining(names))
    expect(toolsFor({ ...OWNER, features: { ...OWNER.features, assistantWrites: false } }).map((t) => t.name).filter((n) => names.includes(n))).toEqual([])
    const noEdit = { ...OWNER, perms: { ...allPerms, 'clients.edit': false, 'catalog.manage': false, 'crm.manage': false, 'documents.edit': false } }
    expect(toolsFor(noEdit).map((t) => t.name).filter((n) => names.includes(n))).toEqual([])
  })
  it('the prompt states the confirmation rules only when those tools are offered, and level 5 stays screen-only', () => {
    const base = { locale: 'es' as const, today: '2026-12-07', companyName: 'X', role: 'owner', screen: null, currency: 'USD' }
    const withWrites = systemPrompt({ ...base, tools: ['propose_client_update'] })
    expect(withWrites).toMatch(/BEFORE and AFTER/)
    expect(withWrites).toMatch(/spoken "yes" never confirms/)
    expect(withWrites).toMatch(/cannot pay, record or void payments, transfer money, close payroll, change roles or delete/)
    expect(systemPrompt({ ...base, tools: ['search_clients'] })).toMatch(/cannot execute, issue, send, pay, void or delete anything/)
  })
})

describe('level 3 — client update', () => {
  const client = () => ({ id: C1, company_id: CO, name: 'Cliente Uno', business_name: null, email: 'old@x.test', phone: '787-000-0000', address: null, city: 'Ponce', state: null, postal_code: null })
  it('proposes only the fields that change, with before and after', async () => {
    const db = fakeDb({ clients: [client()] }, () => ({ data: ACT }))
    const r = await run('propose_client_update', tctx(db.supabase), { client_id: C1, changes: { email: 'new@x.test', city: 'Ponce', phone: null } })
    expect(r.data).toMatchObject({ status: 'awaiting_user_confirmation', level: 'write' })
    const a = proposed(db.calls)
    expect(a.act_kind).toBe('client_update')
    expect(a.act_payload).toEqual({ target: { client_id: C1, name: 'Cliente Uno' }, before: { email: 'old@x.test', phone: '787-000-0000' }, after: { email: 'new@x.test', phone: null } })
    // the proposed payload (only the changed fields) is accepted by the executor's schema
    expect(findAction('client_update')!.payload.safeParse(a.act_payload).success).toBe(true)
  })
  it('refuses an invalid e-mail and a change that changes nothing', async () => {
    const db = fakeDb({ clients: [client()] })
    await expect(run('propose_client_update', tctx(db.supabase), { client_id: C1, changes: { email: 'nope' } })).rejects.toMatchObject({ code: 'email_invalid' })
    await expect(run('propose_client_update', tctx(db.supabase), { client_id: C1, changes: { city: 'Ponce' } })).rejects.toMatchObject({ code: 'nothing_to_change' })
    expect(db.calls).toHaveLength(0)
  })
  it('applies only over the values the user saw', async () => {
    const payload = { target: { client_id: C1, name: 'Cliente Uno' }, before: { email: 'old@x.test' }, after: { email: 'new@x.test' } }
    const db = fakeDb({ clients: [client()] })
    expect(await findAction('client_update')!.execute(actx(db.supabase, 'client_update'), payload)).toEqual({ ok: true, link: `/clients/${C1}`, missing: [] })
    expect(db.updates[0].patch).toMatchObject({ email: 'new@x.test' })
    expect(db.updates[0].filters).toContainEqual(['eq', 'email', 'old@x.test'])
    // edited meanwhile: refused, nothing written
    const db2 = fakeDb({ clients: [{ ...client(), email: 'other@x.test' }] })
    expect(await findAction('client_update')!.execute(actx(db2.supabase, 'client_update'), payload)).toEqual({ ok: false, error: 'changed_meanwhile' })
    expect(db2.updates).toHaveLength(0)
  })
})

describe('level 3 — catalog item and opportunity', () => {
  const item = { id: I1, company_id: CO, code: 'SRV-1', name: 'Auditoría', description: null, kind: 'service', unit: 'hora', price_cents: 10000, tax_rate: null, track_inventory: false, version: 4, status: 'active' }
  it('proposes a price change as exact decimal strings with the version', async () => {
    const db = fakeDb({ catalog_items: [{ ...item }] }, () => ({ data: ACT }))
    await run('propose_catalog_item_update', tctx(db.supabase), { item_id: I1, price: '125.5' })
    expect(proposed(db.calls).act_payload).toEqual({ target: { item_id: I1, code: 'SRV-1', version: 4 }, before: { price: '100.00' }, after: { price: '125.50' } })
    expect(findAction('catalog_item_update')!.payload.safeParse(proposed(db.calls).act_payload).success).toBe(true)
  })
  it('saves through catalog_save with the version the user saw; a newer version is refused', async () => {
    const payload = { target: { item_id: I1, code: 'SRV-1', version: 4 }, before: { price: '100.00' }, after: { price: '125.50' } }
    const db = fakeDb({ catalog_items: [{ ...item }] })
    expect((await findAction('catalog_item_update')!.execute(actx(db.supabase, 'catalog_item_update'), payload)).ok).toBe(true)
    expect(db.calls[0]).toMatchObject({ name: 'catalog_save', args: { item: I1, p_price_cents: 12550, p_name: 'Auditoría', expected_version: 4, p_kind: 'service' } })
    const db2 = fakeDb({ catalog_items: [{ ...item, version: 5 }] })
    expect(await findAction('catalog_item_update')!.execute(actx(db2.supabase, 'catalog_item_update'), payload)).toEqual({ ok: false, error: 'changed_meanwhile' })
    expect(db2.calls).toHaveLength(0)
    const db3 = fakeDb({ catalog_items: [{ ...item }] }, () => ({ error: { message: 'CATALOG_CONFLICT' } }))
    expect(await findAction('catalog_item_update')!.execute(actx(db3.supabase, 'catalog_item_update'), payload)).toEqual({ ok: false, error: 'changed_meanwhile' })
  })
  it('an opportunity moves by stage name; a lost stage needs a reason', async () => {
    const stages = [{ id: S1, company_id: CO, key: 'new', name_es: 'Nueva', name_en: 'New', outcome: null, active: true }, { id: S2, company_id: CO, key: 'won', name_es: 'Ganada', name_en: 'Won', outcome: 'won', active: true },
      { id: S3, company_id: CO, key: 'lost', name_es: 'Perdida', name_en: 'Lost', outcome: 'lost', active: true }]
    const opp = { id: O1, company_id: CO, name: 'Contrato anual', stage_id: S1, version: 2, archived_at: null, client_id: C1 }
    const db = fakeDb({ crm_opportunities: [opp], crm_pipeline_stages: stages }, () => ({ data: ACT }))
    await run('propose_opportunity_move', tctx(db.supabase), { opportunity_id: O1, stage: 'ganada' })
    expect(proposed(db.calls).act_payload).toEqual({ target: { opportunity_id: O1, name: 'Contrato anual', version: 2, stage_id: S2 }, before: { stage: 'Nueva' }, after: { stage: 'Ganada' } })
    expect(findAction('crm_opportunity_move')!.payload.safeParse(proposed(db.calls).act_payload).success).toBe(true)
    await expect(run('propose_opportunity_move', tctx(db.supabase), { opportunity_id: O1, stage: 'lost' })).rejects.toMatchObject({ code: 'lost_reason_required' })
    await expect(run('propose_opportunity_move', tctx(db.supabase), { opportunity_id: O1, stage: 'Nueva' })).rejects.toMatchObject({ code: 'nothing_to_change' })
    const ex = fakeDb({}, () => ({ error: { message: 'CRM_STALE' } }))
    expect(await findAction('crm_opportunity_move')!.execute(actx(ex.supabase, 'crm_opportunity_move'), { target: { opportunity_id: O1, name: 'x', version: 2, stage_id: S2 }, before: { stage: 'Nueva' }, after: { stage: 'Ganada' } }))
      .toEqual({ ok: false, error: 'changed_meanwhile' })
    expect(ex.calls[0]).toMatchObject({ name: 'crm_move_opportunity', args: { opp: O1, stage: S2, expected_version: 2 } })
  })
})

describe('level 4 — issue and e-mail a document', () => {
  const doc = (over: Row = {}) => ({ id: D1, company_id: CO, client_id: C1, document_type: 'invoice', document_number: 'F-0007', title: 'Servicios', status: 'draft', issue_date: '2026-12-07', due_date: '2027-01-06',
    subtotal: '250.00', tax: '28.75', total: '278.75', items: [{ description: 'Auditoría', quantity: 2, unit_price: 125, amount: 250 }], payment_info: 'ATH Móvil 787-000-0000', notes: null, language: 'es', updated_at: '2026-12-07T10:00:00Z', ...over })
  const clients = [{ id: C1, company_id: CO, name: 'Cliente Uno', email: 'uno@cliente.test' }]
  it('proposes issuing a draft with the review the card shows', async () => {
    const db = fakeDb({ documents: [doc()], clients }, () => ({ data: ACT }))
    const r = await run('propose_document_issue', tctx(db.supabase), { document_id: D1 })
    expect(r.data).toMatchObject({ level: 'important', expires_in_minutes: 10 })
    const a = proposed(db.calls)
    expect(a.act_kind).toBe('document_issue')
    expect(a.act_payload).toMatchObject({ document_id: D1, expected: { status: 'draft', total: '278.75', updated_at: '2026-12-07T10:00:00Z' }, review: { client: 'Cliente Uno', total: '278.75', due_date: '2027-01-06', lines: 1 } })
    expect(findAction('document_issue')!.payload.safeParse(a.act_payload).success).toBe(true)
    const sent = fakeDb({ documents: [doc({ status: 'sent' })], clients })
    await expect(run('propose_document_issue', tctx(sent.supabase), { document_id: D1 })).rejects.toMatchObject({ code: 'not_a_draft_invoice_or_quote' })
  })
  it('issues only the draft exactly as reviewed', async () => {
    const payload = { document_id: D1, expected: { status: 'draft' as const, total: '278.75', updated_at: '2026-12-07T10:00:00Z' }, review: {} }
    const db = fakeDb({ documents: [doc()] })
    const c = actx(db.supabase, 'document_issue')
    expect(await findAction('document_issue')!.execute(c, payload)).toEqual({ ok: true, link: `/documents/${D1}`, missing: [] })
    expect(db.updates[0]).toMatchObject({ table: 'documents', patch: { status: 'sent' } })
    expect(db.updates[0].filters).toContainEqual(['eq', 'status', 'draft'])
    expect(c.saved).toEqual([{ issued: true }])
    // a retry after it was issued by this action reports success without writing again
    expect(await findAction('document_issue')!.execute(actx(db.supabase, 'document_issue', { issued: true }), payload)).toMatchObject({ ok: true })
    // edited after the proposal (total or time changed): refused
    const db2 = fakeDb({ documents: [doc({ total: '300.00' })] })
    expect(await findAction('document_issue')!.execute(actx(db2.supabase, 'document_issue'), payload)).toEqual({ ok: false, error: 'changed_meanwhile' })
    const db3 = fakeDb({ documents: [doc({ updated_at: '2026-12-07T10:05:00Z' })] })
    expect(await findAction('document_issue')!.execute(actx(db3.supabase, 'document_issue'), payload)).toEqual({ ok: false, error: 'changed_meanwhile' })
  })
  it('e-mail: preview equals what is sent; never twice for the same key; not configured is reported', async () => {
    const tables = () => ({ documents: [doc({ status: 'sent' })], clients, companies: [{ id: CO, name: 'Mi Negocio' }], collection_settings: [] })
    const db = fakeDb(tables(), () => ({ data: ACT }))
    const r = await run('propose_document_email', tctx(db.supabase), { document_id: D1, message: 'Gracias por su compra' })
    const review = (proposed(db.calls).act_payload as { review: Row }).review
    expect(findAction('document_email')!.payload.safeParse(proposed(db.calls).act_payload).success).toBe(true)
    expect(review).toMatchObject({ to: 'uno@cliente.test', subject: 'Factura F-0007 · Mi Negocio', total: '278.75', message: 'Gracias por su compra' })
    expect(r.data).toMatchObject({ level: 'important' })

    const sent: { to: string; subject: string; text: string }[] = []
    const send = async (m: { to: string; subject: string; text: string }) => { sent.push(m); return { ok: true as const, id: 'msg_1' } }
    const started = fakeDb(tables(), (n) => (n === 'document_email_start' ? { data: [{ email_id: 'e1', existing_status: null }] } : { data: null }))
    const res = await sendDocumentEmail(started.supabase, { documentId: D1, companyId: CO, message: 'Gracias por su compra', origin: 'assistant', idempotencyKey: ACT, send, configured: () => true })
    expect(res).toEqual({ ok: true, status: 'sent', recipient: 'uno@cliente.test' })
    expect(sent[0].subject).toBe(review.subject)
    expect(sent[0].text).toContain('Total: $278.75')
    expect(started.calls.map((c) => c.name)).toEqual(['document_email_start', 'document_email_finish'])
    expect(started.calls[0].args).toMatchObject({ idem: ACT, p_origin: 'assistant', p_recipient: 'uno@cliente.test' })

    for (const [existing, expected] of [['sent', { ok: true, status: 'already_sent', recipient: 'uno@cliente.test' }], ['pending', { ok: false, error: 'email_state_unknown' }]] as const) {
      const again = fakeDb(tables(), () => ({ data: [{ email_id: 'e1', existing_status: existing }] }))
      sent.length = 0
      expect(await sendDocumentEmail(again.supabase, { documentId: D1, companyId: CO, origin: 'assistant', idempotencyKey: ACT, send, configured: () => true })).toEqual(expected)
      expect(sent).toHaveLength(0)
    }
    const off = fakeDb(tables())
    expect(await sendDocumentEmail(off.supabase, { documentId: D1, companyId: CO, origin: 'screen', idempotencyKey: ACT, send, configured: () => false })).toEqual({ ok: false, error: 'email_not_configured' })
    expect(off.calls).toHaveLength(0)
    const draft = fakeDb({ ...tables(), documents: [doc()] })
    await expect(run('propose_document_email', tctx(draft.supabase), { document_id: D1 })).rejects.toMatchObject({ code: 'document_not_issued' })
  })
})

describe('document e-mail text', () => {
  it('exact amounts from numeric dollars, lines, payment instructions', () => {
    expect(dollarsToCents('278.75')).toBe(27875n)
    expect(dollarsToCents(0.1 + 0.2)).toBe(30n)
    expect(dollarsToCents('1234.565')).toBe(123457n)
    const e = documentEmail({ document_type: 'quote', document_number: 'C-0002', title: null, issue_date: '2026-12-07', due_date: '2026-12-31', subtotal: 1000, tax: 115, total: '1115.00',
      items: [{ description: 'Instalación', quantity: 1, unit_price: 1000, amount: 1000 }], payment_info: null, notes: 'Válida 30 días', language: 'en' }, { company: 'Acme', client: 'Ana' })
    expect(e.subject).toBe('Quote C-0002 · Acme')
    expect(e.text).toContain('Valid until: 2026-12-31')
    expect(e.text).toContain('- Instalación · 1 x $1,000.00 = $1,000.00')
    expect(e.text).toContain('Total: $1,115.00')
    expect(e.text).toContain('Válida 30 días')
    expect(validRecipient('a@b.co')).toBe(true)
    expect(validRecipient('a b@c.d')).toBe(false)
  })
})
