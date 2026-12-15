/**
 * Square, block 1 (fake Square API + fake database, no network, no account):
 *   1. an order that is not a sale (OPEN, or gone) closes its event as 'ignored' — never retried forever;
 *   2. amount refunds (no return lines) are allocated exactly over the sale's lines or go to review, never dropped;
 *      a sale with refunds is sent as two records so a refund needing review is not discarded with the sale creation;
 *   3. payouts become signed settlements (gross = net + fees, payment ids, pagination);
 *   4. catalog and locations are read for mapping from lists; suggestions by SKU / UPC;
 *   5. OAuth: state bound to user + company + expiry (HMAC), granted scopes checked, revocation, login_required;
 * The proration below is the one of ba_private.pos_refund_apply (0044), reimplemented to check the allocation.
 */
import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { allocateRefundAmount, normalizeSquareOrder, normalizeSquareReturn, squareAdapter, squarePayoutToSettlement, squareRevokeToken, squareScopeProblem, SQUARE_SCOPES,
  SquareClient } from '@/lib/pos/adapters/square'
import { readPosConfig } from '@/lib/pos/config'
import { decryptPosToken, encryptPosToken } from '@/lib/pos/crypto'
import { handlePosWebhook, notASale, PosSync, recoverDue, refundsLast } from '@/lib/pos/sync'
import { checkOAuthState, issueOAuthState } from '@/lib/pos/oauth-state'
import { suggestCatalogMatch, variationRows } from '@/lib/pos/square-mapping'
import { reviewReason } from '@/lib/pos/labels'
import { shaHex } from '@/lib/intelligence/server-auth'
import type { NormalizedLine } from '@/lib/pos/types'

const H = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null })
const SQ_KEY = 'sq-signature-key-test', SQ_URL = 'https://app.example.test/api/pos/webhooks/square'
const SERVER = Buffer.alloc(32, 1), TOKENS = [{ id: 't1', key: Buffer.alloc(32, 2) }]
const env = { APP_ENV: 'development', POS_SERVER_KEYS: `k1:${SERVER.toString('base64')}`, POS_TOKEN_KEYS: `t1:${Buffer.alloc(32, 2).toString('base64')}`,
  SQUARE_APPLICATION_ID: 'app-id', SQUARE_APPLICATION_SECRET: 'app-secret', SQUARE_BASE_URL: 'http://127.0.0.1:9', SQUARE_WEBHOOK_SIGNATURE_KEY: SQ_KEY, SQUARE_WEBHOOK_URL: SQ_URL }
const cfg = () => readPosConfig(env)

const line = (id: string, qty: string, unit: number, tax = 0, discount = 0) => ({ uid: id, catalog_object_id: `VAR-${id}`, name: `Item ${id}`, quantity: qty,
  base_price_money: { amount: unit, currency: 'USD' }, total_discount_money: { amount: discount, currency: 'USD' }, total_tax_money: { amount: tax, currency: 'USD' } })
const order = (over: Record<string, unknown> = {}) => ({ id: 'ORD-1', location_id: 'LOC-SJ', state: 'COMPLETED', version: 4, created_at: '2026-11-16T13:00:00Z', closed_at: '2026-11-16T13:01:00Z',
  line_items: [line('L1', '2', 1000, 230)], tenders: [{ id: 'T1', type: 'CARD', amount_money: { amount: 2230 }, payment_id: 'PAY-1' }], total_money: { amount: 2230, currency: 'USD' }, ...over })

/** the database's proration of one refund line (0044 pos_refund_apply, no earlier refunds) */
function dbAmount(lines: NormalizedLine[], alloc: { external_line_id: string; qty: string }[]) {
  const r = (x: number) => Math.round(x)   // positive values: same as PostgreSQL round()
  return alloc.reduce((s, a) => {
    const l = lines.find((x) => x.external_line_id === a.external_line_id)!
    const Q = Number(l.qty), q = Number(a.qty), g = r(Q * Number(l.unit_price_cents)), d = Number(l.discount_cents ?? 0), t = Number(l.tax_cents ?? 0)
    return s + (q === Q ? g - d + t : r(g * q / Q) - r(d * q / Q) + r(t * q / Q))
  }, 0)
}

describe('2 · amount refunds: exact allocation or review, never lost', () => {
  const sale = normalizeSquareOrder(order({ line_items: [line('L1', '2', 1000, 230), line('L2', '1', 1599, 184, 100), line('L3', '3', 250, 0)],
    total_money: { amount: 4663 } }))!
  it('full amount → every line whole; partial amounts → the same fraction of every line, adding up to the cent', () => {
    expect(allocateRefundAmount(sale.lines, '4663')).toEqual([{ external_line_id: 'L1', qty: '2' }, { external_line_id: 'L2', qty: '1' }, { external_line_id: 'L3', qty: '3' }])
    for (const amount of [1, 7, 99, 500, 1234, 2000, 3333, 4662]) {
      const a = allocateRefundAmount(sale.lines, String(amount))
      expect(a, `amount ${amount}`).not.toBeNull()
      expect(dbAmount(sale.lines, a!), `amount ${amount}`).toBe(amount)
      for (const x of a!) expect(x.qty).toMatch(/^\d{1,7}(\.\d{1,3})?$/)
    }
  })
  it('impossible or invalid amounts → null (the refund goes to review instead of a wrong split)', () => {
    const big = normalizeSquareOrder(order({ line_items: [line('L1', '1', 1000000)], total_money: { amount: 1000000 } }))!
    expect(allocateRefundAmount(big.lines, '1')).toBeNull()          // 0.001 of a unit is already 10 ¢
    expect(allocateRefundAmount(sale.lines, '0')).toBeNull()
    expect(allocateRefundAmount(sale.lines, '4664')).toBeNull()      // more than the sale
  })
  it('a return order with only an amount (custom amount, no source line) is an amount refund keyed by the refund id', () => {
    const r = normalizeSquareReturn({ id: 'RET-9', state: 'COMPLETED', version: 3, returns: [{ source_order_id: 'ORD-1', return_line_items: [{ name: 'Importe', quantity: '1' }] }],
      return_amounts: { total_money: { amount: 500 } }, refunds: [{ id: 'RF-9', reason: 'Ajuste', amount_money: { amount: 500 } }], tenders: [{ type: 'CARD' }] })
    expect(r).toMatchObject({ sourceOrderId: 'ORD-1', amountCents: '500', refund: { external_id: 'RF-9', restock: false, lines: [], reason: 'Ajuste', method: 'card' } })
    // an itemized return is still per line, also keyed by the refund id (the same refund through a refund webhook is not applied twice)
    expect(normalizeSquareReturn({ id: 'RET-8', state: 'COMPLETED', returns: [{ source_order_id: 'ORD-1', return_line_items: [{ source_line_item_uid: 'L1', quantity: '1' }] }],
      refunds: [{ id: 'RF-8' }] })).toMatchObject({ amountCents: null, refund: { external_id: 'RF-8', restock: true, lines: [{ external_line_id: 'L1', qty: '1' }] } })
  })
  it('a sale with refunds is sent as two records (sale, then sale + refunds with the event); without refunds, one record', () => {
    const s = { ...sale, refunds: [{ external_id: 'RF-1', lines: [{ external_line_id: 'L1', qty: '1' }] }] }
    expect(refundsLast(s, '12').map((x) => [x.refunds?.length ?? 0, x.event_id])).toEqual([[0, undefined], [1, '12']])
    expect(refundsLast(sale, '12').map((x) => x.event_id)).toEqual(['12'])
  })
  it('the review queue explains a refund the database could not apply', () => {
    expect(reviewReason('POS_LINES_INVALID', 'es')).toMatch(/importe/)
    expect(reviewReason('POS_REFUND_EXCEEDS', 'en')).toMatch(/exceeds/)
  })
})

// ---------------------------------------------------------------- fakes
type Call = { fn: string; args: Record<string, unknown> }
function fakeDb(opts: { status?: string; token?: Record<string, unknown> | string; due?: unknown[]; active?: unknown[] } = {}) {
  const calls: Call[] = []
  let cipher = encryptPosToken(typeof opts.token === 'string' ? opts.token : JSON.stringify(opts.token ?? { access_token: 'tok', refresh_token: 'refresh-1' }), TOKENS).ciphertext
  let status = opts.status ?? 'active'
  let n = 0
  return { calls, get status() { return status }, get cipher() { return cipher },
    batches: () => calls.filter((c) => c.fn === 'pos_ingest_batch').map((c) => JSON.parse(String(c.args.payload))),
    rpc: async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args })
      if (fn === 'pos_webhook_record') return { data: { already: false, event_id: ++n, integration_id: 'int-1', status: 'received' }, error: null }
      if (fn === 'pos_integration_context') return { data: { company_id: 'co', provider: 'square', status, external_account_id: 'M1', token_ciphertext: cipher, settings: {}, cursor: null, locations: { 'LOC-SJ': 'b1' } }, error: null }
      if (fn === 'pos_integration_token_update') { cipher = JSON.parse(String(args.payload)).token_ciphertext; status = 'active'; return { data: null, error: null } }
      if (fn === 'pos_ingest_batch') { const p = JSON.parse(String(args.payload)); if (p.error_code === 'login_required') status = 'login_required'; return { data: { run: 'r', counts: {}, results: [] }, error: null } }
      if (fn === 'pos_sync_due') return { data: opts.due ?? [], error: null }
      if (fn === 'pos_integrations_active') return { data: args.provider === 'square' ? opts.active ?? [] : [], error: null }
      if (fn === 'pos_settlement_record') return { data: { settlement: 's1', payments_linked: 1 }, error: null }
      return { data: null, error: { message: 'unknown' } }
    } }
}
type Route = (u: URL, init: RequestInit | undefined) => Response | null
function fakeSquare(routes: Record<string, unknown>, extra: Route = () => null, token = 'tok') {
  const seen: string[] = []
  const f: typeof fetch = async (url, init) => {
    const u = new URL(String(url)); seen.push(`${init?.method ?? 'GET'} ${u.pathname}${u.search}`)
    const x = extra(u, init); if (x) return x
    if (new Headers(init?.headers).get('authorization') !== `Bearer ${token}`) return new Response(JSON.stringify({ errors: [{ code: 'UNAUTHORIZED' }] }), { status: 401 })
    const hit = routes[u.pathname]
    return hit === undefined ? new Response(JSON.stringify({ errors: [{ code: 'NOT_FOUND' }] }), { status: 404 }) : new Response(JSON.stringify(hit), { status: 200 })
  }
  return { f, seen }
}
const hook = (b: Record<string, unknown>) => { const raw = JSON.stringify(b); return { rawBody: raw, headers: H({ 'x-square-hmacsha256-signature': createHmac('sha256', SQ_KEY).update(SQ_URL + raw).digest('base64') }) } }
const orderEvent = (id: string, ev = 'ev-1') => hook({ merchant_id: 'M1', type: 'order.updated', event_id: ev, data: { type: 'order', id, object: { order_updated: { order_id: id, version: 5 } } } })
const refundEvent = (id: string, ev = 'ev-r') => hook({ merchant_id: 'M1', type: 'refund.updated', event_id: ev, data: { type: 'refund', id, object: { refund: { id, order_id: 'ORD-1', status: 'COMPLETED' } } } })

describe('1 · orders that are not sales close their event (no endless retries)', () => {
  it('an OPEN order: recorded as ignored with its event id (state open), nothing retried', async () => {
    const d = fakeDb(), sq = fakeSquare({ '/v2/orders/ORD-OPEN': { order: order({ id: 'ORD-OPEN', state: 'OPEN' }) } })
    const r = await handlePosWebhook({ provider: 'square', ...orderEvent('ORD-OPEN'), url: SQ_URL, cfg: cfg(), supabase: d as never, fetcher: sq.f })
    expect(r.status).toBe(200)
    expect(d.batches()).toEqual([{ trigger: 'webhook', status: 'succeeded', error_code: null, sales: [notASale('ORD-OPEN', '1')] }])
    expect(d.batches()[0].sales[0]).toMatchObject({ state: 'open', event_id: '1' })
  })
  it('an order Square no longer has (404) is ignored as well; a provider outage is left for the recovery job', async () => {
    const d = fakeDb(), sq = fakeSquare({})
    await handlePosWebhook({ provider: 'square', ...orderEvent('ORD-GONE'), url: SQ_URL, cfg: cfg(), supabase: d as never, fetcher: sq.f })
    expect(d.batches()[0].sales[0]).toMatchObject({ external_id: 'ORD-GONE', state: 'open' })
    const d2 = fakeDb(), down = fakeSquare({}, () => new Response('{}', { status: 500 }))
    await handlePosWebhook({ provider: 'square', ...orderEvent('ORD-1'), url: SQ_URL, cfg: cfg(), supabase: d2 as never, fetcher: down.f })
    expect(d2.batches()).toEqual([])
  })
  it('the recovery job closes a due OPEN order instead of skipping it every run', async () => {
    const d = fakeDb({ due: [{ event_id: 44, integration_id: 'int-1', provider: 'square', object_id: 'ORD-OPEN' }] })
    const sq = fakeSquare({ '/v2/orders/ORD-OPEN': { order: order({ id: 'ORD-OPEN', state: 'OPEN' }) } })
    const r = await recoverDue(d as never, cfg(), sq.f)
    expect(r).toMatchObject({ ok: true, due: 1, applied: 1, skipped: 0 })
    expect(d.batches()[0]).toMatchObject({ trigger: 'recovery', sales: [{ external_id: 'ORD-OPEN', state: 'open', event_id: '44' }] })
  })
})

describe('2 · refunds through webhooks', () => {
  it('a refund event is fetched by the refund id; without a return order it is an amount refund of its order, sent after the sale', async () => {
    expect(squareAdapter.parseWebhook(refundEvent('RF-1').rawBody, H({}))[0]).toMatchObject({ objectId: 'refund:RF-1', eventType: 'refund.updated' })
    const d = fakeDb(), sq = fakeSquare({ '/v2/refunds/RF-1': { refund: { id: 'RF-1', status: 'COMPLETED', amount_money: { amount: 500 }, order_id: 'ORD-1', payment_id: 'PAY-1', reason: 'Cliente' } },
      '/v2/orders/ORD-1': { order: order() } })
    await handlePosWebhook({ provider: 'square', ...refundEvent('RF-1'), url: SQ_URL, cfg: cfg(), supabase: d as never, fetcher: sq.f })
    const [b] = d.batches()
    expect(b.sales).toHaveLength(2)
    expect(b.sales[0]).toMatchObject({ external_id: 'ORD-1', refunds: [] }); expect(b.sales[0].event_id).toBeUndefined()
    expect(b.sales[1]).toMatchObject({ external_id: 'ORD-1', event_id: '1', refunds: [{ external_id: 'RF-1', method: 'card', restock: false, reason: 'Cliente' }] })
    const s = normalizeSquareOrder(order())!
    expect(dbAmount(s.lines, b.sales[1].refunds[0].lines)).toBe(500)
  })
  it('a refund still PENDING applies nothing yet (its refund.updated brings it); an itemized return order is per line', async () => {
    const d = fakeDb(), sq = fakeSquare({ '/v2/refunds/RF-2': { refund: { id: 'RF-2', status: 'PENDING', amount_money: { amount: 500 }, order_id: 'ORD-1' } }, '/v2/orders/ORD-1': { order: order() } })
    await handlePosWebhook({ provider: 'square', ...refundEvent('RF-2'), url: SQ_URL, cfg: cfg(), supabase: d as never, fetcher: sq.f })
    expect(d.batches()[0].sales).toEqual([expect.objectContaining({ external_id: 'ORD-1', refunds: [], event_id: '1' })])
    const d2 = fakeDb(), sq2 = fakeSquare({ '/v2/refunds/RF-3': { refund: { id: 'RF-3', status: 'COMPLETED', amount_money: { amount: 1115 }, order_id: 'RET-3' } },
      '/v2/orders/RET-3': { order: { id: 'RET-3', state: 'COMPLETED', version: 9, returns: [{ source_order_id: 'ORD-1', return_line_items: [{ source_line_item_uid: 'L1', quantity: '1' }] }], refunds: [{ id: 'RF-3' }] } },
      '/v2/orders/ORD-1': { order: order() } })
    await handlePosWebhook({ provider: 'square', ...refundEvent('RF-3'), url: SQ_URL, cfg: cfg(), supabase: d2 as never, fetcher: sq2.f })
    expect(d2.batches()[0].sales[1]).toMatchObject({ version: '9', refunds: [{ external_id: 'RF-3', restock: true, lines: [{ external_line_id: 'L1', qty: '1' }] }] })
  })
  it('an amount that cannot be split exactly is still sent (no lines): the database answers needs_review, the event is not lost', async () => {
    const d = fakeDb(), sq = fakeSquare({ '/v2/refunds/RF-4': { refund: { id: 'RF-4', status: 'COMPLETED', amount_money: { amount: 1 }, order_id: 'ORD-9' } },
      '/v2/orders/ORD-9': { order: order({ id: 'ORD-9', line_items: [line('L1', '1', 1000000)], tenders: [], total_money: { amount: 1000000 } }) } })
    await handlePosWebhook({ provider: 'square', ...refundEvent('RF-4'), url: SQ_URL, cfg: cfg(), supabase: d as never, fetcher: sq.f })
    expect(d.batches()[0].sales[1].refunds).toEqual([expect.objectContaining({ external_id: 'RF-4', lines: [] })])
  })
  it('polling: a return order found by the search is applied to its original sale (amount returns allocated)', async () => {
    const d = fakeDb({ active: [{ integration_id: 'int-1', cursor: '2026-11-16T00:00:00Z', locations: ['LOC-SJ'] }] })
    const ret = { id: 'RET-5', state: 'COMPLETED', version: 6, updated_at: '2026-11-17T03:00:00Z', returns: [{ source_order_id: 'ORD-1', return_line_items: [{ name: 'Importe', quantity: '1' }] }],
      return_amounts: { total_money: { amount: 2230 } }, refunds: [{ id: 'RF-5' }] }
    const sq = fakeSquare({ '/v2/orders/search': { orders: [ret] }, '/v2/orders/ORD-1': { order: order() }, '/v2/payouts': { payouts: [] } })
    const r = await recoverDue(d as never, cfg(), sq.f)
    expect(r.polled).toBe(2)
    expect(d.batches()[0].sales[1].refunds[0]).toMatchObject({ external_id: 'RF-5', restock: false, lines: [{ external_line_id: 'L1', qty: '2' }] })
  })
})

describe('3 · payouts → settlements', () => {
  it('gross = net + fees (refunds inside the payout included), payment ids de-duplicated, invalid payouts skipped', () => {
    const st = squarePayoutToSettlement({ id: 'PO-1', status: 'SENT', arrival_date: '2026-11-18', amount_money: { amount: 1600, currency: 'USD' } }, [
      { type: 'CHARGE', gross_amount_money: { amount: 2230 }, fee_amount_money: { amount: -65 }, type_charge_details: { payment_id: 'PAY-1' } },
      { type: 'REFUND', gross_amount_money: { amount: -500 }, fee_amount_money: { amount: -65 } },
      { type: 'CHARGE', gross_amount_money: { amount: 0 }, fee_amount_money: { amount: 0 }, type_charge_details: { payment_id: 'PAY-1' } }])
    expect(st).toMatchObject({ payout_id: 'PO-1', gross_cents: '1730', fees_cents: '130', net_cents: '1600', status: 'in_transit', payment_ids: ['PAY-1'] })
    expect(BigInt(st!.gross_cents) - BigInt(st!.fees_cents)).toBe(BigInt(st!.net_cents))
    expect(squarePayoutToSettlement({ id: 'PO-2', amount_money: { amount: -10 }, arrival_date: '2026-11-18' }, [])).toBeNull()     // a debit, not a deposit
    expect(squarePayoutToSettlement({ id: 'PO-3', amount_money: { amount: 10, currency: 'CAD' }, arrival_date: '2026-11-18' }, [])).toBeNull()
  })
  it('every payout of every mapped location, entries paginated, recorded through the signed pos_settlement_record', async () => {
    const d = fakeDb()
    const sq = fakeSquare({}, (u, init) => {
      if (new Headers(init?.headers).get('authorization') !== 'Bearer tok') return null
      if (u.pathname === '/v2/payouts') return new Response(JSON.stringify(u.searchParams.get('cursor') ? { payouts: [{ id: 'PO-B', status: 'PAID', arrival_date: '2026-11-19', amount_money: { amount: 935 } }] }
        : { payouts: [{ id: 'PO-A', status: 'PAID', arrival_date: '2026-11-18', amount_money: { amount: 2165 } }], cursor: 'p2' }), { status: 200 })
      if (u.pathname === '/v2/payouts/PO-A/payout-entries') return new Response(JSON.stringify(u.searchParams.get('cursor') ? { payout_entries: [{ fee_amount_money: { amount: -30 }, type_charge_details: { payment_id: 'PAY-2' } }] }
        : { payout_entries: [{ fee_amount_money: { amount: -35 }, type_charge_details: { payment_id: 'PAY-1' } }], cursor: 'e2' }), { status: 200 })
      if (u.pathname === '/v2/payouts/PO-B/payout-entries') return new Response(JSON.stringify({ payout_entries: [] }), { status: 200 })
      return null
    })
    const r = await new PosSync(d as never, cfg(), sq.f).syncSquarePayouts('int-1', ['LOC-SJ'])
    expect(r).toEqual({ recorded: 2, skipped: 0 })
    const rec = d.calls.filter((c) => c.fn === 'pos_settlement_record')
    expect(rec.map((c) => JSON.parse(String(c.args.payload)))).toEqual([
      { payout_id: 'PO-A', payout_date: '2026-11-18', gross_cents: '2230', fees_cents: '65', net_cents: '2165', status: 'paid', payment_ids: ['PAY-1', 'PAY-2'] },
      { payout_id: 'PO-B', payout_date: '2026-11-19', gross_cents: '935', fees_cents: '0', net_cents: '935', status: 'paid', payment_ids: [] }])
    // the MAC is the 0044 message: pos_settle|v1|key|integration|ts|nonce|sha(payload)
    const a = rec[0].args
    const msg = ['pos_settle', 'v1', 'k1', 'int-1', String(a.ts), String(a.nonce), shaHex(String(a.payload))].join('|')
    expect(a.mac).toBe(createHmac('sha256', SERVER).update(msg).digest('hex'))
    expect(sq.seen.find((s) => s.startsWith('GET /v2/payouts?'))).toMatch(/location_id=LOC-SJ.*begin_time=/)
  })
  it('the recovery job records payouts after polling each active Square integration', async () => {
    const d = fakeDb({ active: [{ integration_id: 'int-1', cursor: null, locations: ['LOC-SJ'] }] })
    const sq = fakeSquare({ '/v2/orders/search': { orders: [] }, '/v2/payouts': { payouts: [{ id: 'PO-C', status: 'PAID', arrival_date: '2026-11-20', amount_money: { amount: 100 } }] },
      '/v2/payouts/PO-C/payout-entries': { payout_entries: [] } })
    expect(await recoverDue(d as never, cfg(), sq.f)).toMatchObject({ ok: true, settled: 1 })
  })
})

describe('4 · catalog and locations for mapping from lists', () => {
  it('catalog variations across pages, deleted ones left out', async () => {
    const sq = fakeSquare({}, (u) => u.pathname === '/v2/catalog/list' ? new Response(JSON.stringify(u.searchParams.get('cursor')
      ? { objects: [{ type: 'ITEM', id: 'IT-2', item_data: { name: 'Té', variations: [{ id: 'V-3', item_variation_data: { name: 'Caja', upc: '0123456789012' } }] } }] }
      : { objects: [{ type: 'ITEM', id: 'IT-1', item_data: { name: 'Café', variations: [{ id: 'V-1', item_variation_data: { name: 'Regular', sku: 'CAF-1', price_money: { amount: 1000 } } },
        { id: 'V-2', is_deleted: true, item_variation_data: { name: 'Viejo' } }] } }, { type: 'ITEM', id: 'IT-X', is_deleted: true, item_data: { name: 'Borrado', variations: [] } }], cursor: 'c2' }), { status: 200 }) : null)
    const v = await new SquareClient('http://127.0.0.1:9', 'tok', sq.f).catalogVariations()
    expect(v).toEqual([{ id: 'V-1', itemName: 'Café', variationName: 'Regular', sku: 'CAF-1', upc: null, priceCents: '1000' },
      { id: 'V-3', itemName: 'Té', variationName: 'Caja', sku: null, upc: '0123456789012', priceCents: null }])
  })
  it('suggestions by SKU or UPC equal to a product code or barcode; ambiguous matches are not suggested', () => {
    const items = [{ id: 'i1', code: 'CAF-1', name: 'Café' }, { id: 'i2', code: 'TE-1', name: 'Té' }, { id: 'i3', code: 'X', name: 'X' }]
    const codes = [{ item_id: 'i2', code: '0123456789012' }, { item_id: 'i3', code: 'DUP' }, { item_id: 'i1', code: 'DUP' }]
    expect(suggestCatalogMatch({ sku: 'caf-1', upc: null }, items, codes)).toBe('i1')
    expect(suggestCatalogMatch({ sku: null, upc: '0123456789012' }, items, codes)).toBe('i2')
    expect(suggestCatalogMatch({ sku: 'DUP', upc: null }, items, codes)).toBeNull()
    const rows = variationRows([{ id: 'V-1', itemName: 'Café', variationName: 'Regular', sku: 'CAF-1', upc: null, priceCents: null },
      { id: 'V-0', itemName: 'Azúcar', variationName: null, sku: null, upc: null, priceCents: null }], [{ external_ref: 'V-1', item_id: 'i1' }], items, codes)
    expect(rows.map((r) => [r.id, r.mappedTo, r.suggestion])).toEqual([['V-0', null, null], ['V-1', 'i1', null]])
  })
  it('the directory needs the integration context (pos.manage for a signed-in user) and reports Square being unreachable', async () => {
    const d = fakeDb(), sq = fakeSquare({ '/v2/locations': { locations: [{ id: 'LOC-SJ', name: 'San Juan' }] }, '/v2/catalog/list': { objects: [] } })
    expect(await new PosSync(d as never, cfg(), sq.f).squareDirectory('int-1')).toEqual({ locations: [{ id: 'LOC-SJ', name: 'San Juan' }], variations: [] })
    const down = fakeSquare({}, () => new Response('{}', { status: 500 }))
    expect(await new PosSync(fakeDb() as never, cfg(), down.f).squareDirectory('int-1')).toEqual({ error: 'provider_unreachable' })
    const noCtx = { rpc: async () => ({ data: null, error: { message: 'FORBIDDEN' } }) }
    expect(await new PosSync(noCtx as never, cfg(), sq.f).squareDirectory('int-1')).toEqual({ error: 'not_found' })
  })
})

describe('5 · OAuth: permissions, binding, renewal, revocation', () => {
  const key = { id: 'k1', secret: SERVER }
  const U = 'e1000000-0000-4000-8000-000000000002', C = 'e2000000-0000-4000-8000-000000000001', C2 = 'e2000000-0000-4000-8000-000000000002'
  it('the state cookie binds the flow to the user, the company and 10 minutes; any change is refused', () => {
    const t0 = 1_800_000_000
    const { state, cookie } = issueOAuthState(key, 'square', U, C, t0)
    expect(checkOAuthState([key], 'square', cookie, state, U, C, t0 + 5)).toEqual({ ok: true, companyId: C })
    expect(checkOAuthState([{ id: 'k0', secret: Buffer.alloc(32, 9) }, key], 'square', cookie, state, U, C, t0)).toMatchObject({ ok: true })   // key rotation
    expect(checkOAuthState([key], 'square', cookie, 'other-state', U, C, t0)).toEqual({ ok: false, reason: 'state' })
    expect(checkOAuthState([key], 'square', cookie, state, 'e1000000-0000-4000-8000-000000000001', C, t0)).toEqual({ ok: false, reason: 'user' })
    expect(checkOAuthState([key], 'square', cookie, state, U, C2, t0)).toEqual({ ok: false, reason: 'company' })
    expect(checkOAuthState([key], 'square', cookie, state, U, C, t0 + 601)).toEqual({ ok: false, reason: 'expired' })
    expect(checkOAuthState([key], 'clover', cookie, state, U, C, t0)).toEqual({ ok: false, reason: 'tampered' })
    expect(checkOAuthState([key], 'square', cookie.replace(C, C2), state, U, C2, t0)).toEqual({ ok: false, reason: 'tampered' })
    expect(checkOAuthState([key], 'square', undefined, state, U, C, t0)).toEqual({ ok: false, reason: 'missing' })
  })
  it('scopes: only reads, including payouts; a grant without them or with write scopes is refused', () => {
    expect([...SQUARE_SCOPES]).toEqual(['MERCHANT_PROFILE_READ', 'ORDERS_READ', 'ITEMS_READ', 'PAYMENTS_READ', 'PAYOUTS_READ'])
    expect(squareScopeProblem([...SQUARE_SCOPES])).toBeNull()
    expect(squareScopeProblem(['ORDERS_READ'])).toBe('missing')
    expect(squareScopeProblem([...SQUARE_SCOPES, 'PAYMENTS_WRITE'])).toBe('excess')
  })
  it('revocation: Authorization: Client <secret>, the app id and the token; only a confirmed success counts', async () => {
    const seen: { url: string; auth: string | null; body: unknown }[] = []
    const ok: typeof fetch = async (u, init) => { seen.push({ url: String(u), auth: new Headers(init?.headers).get('authorization'), body: JSON.parse(String(init?.body)) }); return new Response(JSON.stringify({ success: true }), { status: 200 }) }
    expect(await squareRevokeToken('http://127.0.0.1:9', 'app-id', 'app-secret', 'tok', ok)).toBe(true)
    expect(seen[0]).toEqual({ url: 'http://127.0.0.1:9/oauth2/revoke', auth: 'Client app-secret', body: { client_id: 'app-id', access_token: 'tok' } })
    expect(await squareRevokeToken('http://127.0.0.1:9', 'app-id', 'bad', 'tok', async () => new Response('{}', { status: 401 }))).toBe(false)
    expect(await squareRevokeToken('http://127.0.0.1:9', 'app-id', 'app-secret', 'tok', async () => { throw new Error('down') })).toBe(false)
    const d = fakeDb()
    expect(await new PosSync(d as never, cfg(), ok).revokeSquare('int-1')).toBe(true)
    expect(seen.at(-1)!.body).toEqual({ client_id: 'app-id', access_token: 'tok' })
  })
  it('a token expiring within a day is renewed before the call (stored encrypted with its new expiry)', async () => {
    const soon = new Date(Date.now() + 3600_000).toISOString(), later = new Date(Date.now() + 30 * 86400_000).toISOString()
    const d = fakeDb({ token: { access_token: 'old', refresh_token: 'refresh-1', expires_at: soon } })
    const sq = fakeSquare({ '/v2/orders/ORD-1': { order: order() } }, (u, init) => u.pathname === '/oauth2/token'
      ? new Response(JSON.stringify({ access_token: 'tok', refresh_token: 'refresh-2', expires_at: later }), { status: JSON.parse(String(init?.body)).refresh_token === 'refresh-1' ? 200 : 401 }) : null)
    await handlePosWebhook({ provider: 'square', ...orderEvent('ORD-1'), url: SQ_URL, cfg: cfg(), supabase: d as never, fetcher: sq.f })
    expect(sq.seen.slice(0, 2)).toEqual(['POST /oauth2/token', 'GET /v2/orders/ORD-1'])
    expect(JSON.parse(decryptPosToken(d.cipher, TOKENS))).toEqual({ access_token: 'tok', refresh_token: 'refresh-2', expires_at: later })
  })
  it('refresh rejected → login_required; afterwards nothing calls Square until the merchant reconnects (events wait)', async () => {
    const d = fakeDb({ token: { access_token: 'expired', refresh_token: 'revoked' } })
    const sq = fakeSquare({ '/v2/orders/ORD-1': { order: order() } }, (u) => u.pathname === '/oauth2/token' ? new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }) : null)
    await handlePosWebhook({ provider: 'square', ...orderEvent('ORD-1'), url: SQ_URL, cfg: cfg(), supabase: d as never, fetcher: sq.f })
    expect(d.status).toBe('login_required')
    expect(d.batches()).toEqual([{ trigger: 'scheduled', status: 'failed', error_code: 'login_required', sales: [] }])
    const before = sq.seen.length
    await handlePosWebhook({ provider: 'square', ...orderEvent('ORD-1', 'ev-2'), url: SQ_URL, cfg: cfg(), supabase: d as never, fetcher: sq.f })
    expect(sq.seen.length).toBe(before)
    expect(d.batches()).toHaveLength(1)
  })
  it('a renewal that fails for a network reason does NOT ask to reconnect (the event is retried later)', async () => {
    const d = fakeDb({ token: { access_token: 'expired', refresh_token: 'refresh-1' } })
    const sq = fakeSquare({}, (u) => (u.pathname === '/oauth2/token' ? new Response('{}', { status: 503 }) : null))
    await handlePosWebhook({ provider: 'square', ...orderEvent('ORD-1'), url: SQ_URL, cfg: cfg(), supabase: d as never, fetcher: sq.f })
    expect(d.status).toBe('active'); expect(d.batches()).toEqual([])
  })
})
