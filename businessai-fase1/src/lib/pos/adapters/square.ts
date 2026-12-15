/**
 * Square adapter (SERVER ONLY), REST over fetch. Documented API (developer.squareup.com):
 *   OAuth      GET  {connect}/oauth2/authorize?client_id&scope&session=false&state
 *              POST {connect}/oauth2/token  (authorization_code / refresh_token) → access_token, refresh_token, expires_at, merchant_id
 *              POST {connect}/oauth2/token/status (Bearer) → scopes, merchant_id, expires_at   (granted permissions)
 *              POST {connect}/oauth2/revoke (Authorization: Client <secret>) {client_id, access_token}
 *   Orders     GET  /v2/orders/{order_id}            POST /v2/orders/search (location_ids, updated_at filter, cursor)
 *   Refunds    GET  /v2/refunds/{refund_id}          GET /v2/payments/{payment_id}
 *   Locations  GET  /v2/locations
 *   Catalog    GET  /v2/catalog/list?types=ITEM&cursor   (items with their variations: the ids sales refer to)
 *   Payouts    GET  /v2/payouts?location_id&begin_time&cursor   GET /v2/payouts/{id}/payout-entries?cursor
 *   Webhooks   header x-square-hmacsha256-signature = base64(HMAC-SHA256(signature key, notification URL + raw body));
 *              events order.created / order.updated / order.fulfillment.updated / refund.created / refund.updated / payment.updated
 * Amounts are integer cents (Money.amount). Returns are separate orders whose `returns[].source_order_id`
 * points to the original sale; normalizeReturn turns them into a refund of that sale: itemized (per line) or,
 * when Square only records an amount (unitemized / custom-amount return, or a refund through the Refunds API),
 * an AMOUNT refund that allocateRefundAmount spreads exactly over the sale's lines (no restock).
 * Verified against the local test double only (no Square account was used).
 */
import type { NormalizedLine, NormalizedPayment, NormalizedRefund, NormalizedSale, WebhookEvent } from '@/lib/pos/types'
import { arr, brand, hmacB64, last4, methodFromLabel, msOf, obj, safeEqual, str, type PosAdapter, providerFetch } from '@/lib/pos/adapters/common'
import { qtyText } from '@/lib/pos/money'

export const SQUARE_VERSION = '2025-01-23'
/** the least the integration needs: orders (sales), catalog (mapping), payments / refunds, payouts (settlements), merchant (locations) */
export const SQUARE_SCOPES = ['MERCHANT_PROFILE_READ', 'ORDERS_READ', 'ITEMS_READ', 'PAYMENTS_READ', 'PAYOUTS_READ'] as const
/** scopes that must never be requested or accepted: the integration only reads */
const WRITE_SCOPE = /_WRITE$|^PAYMENTS_WRITE|^BANK_ACCOUNTS|^CUSTOMERS_WRITE/

export const cents = (m: unknown): bigint => { const a = obj(m).amount; return typeof a === 'number' && Number.isSafeInteger(a) ? BigInt(a) : typeof a === 'string' && /^-?\d+$/.test(a) ? BigInt(a) : 0n }

function tenderMethod(t: Record<string, unknown>): NormalizedPayment['method'] {
  switch (t.type) {
    case 'CASH': return 'cash'
    case 'CARD': return 'card'
    case 'SQUARE_GIFT_CARD': return 'gift_card'
    case 'BANK_ACCOUNT': return 'transfer'
    default: return methodFromLabel(str(t.note) ?? str(t.type))   // OTHER / EXTERNAL tenders: e.g. "ATH Móvil"
  }
}

export function normalizeSquareOrder(order: unknown): NormalizedSale | null {
  const o = obj(order)
  const id = str(o.id), loc = str(o.location_id)
  if (!id || !loc) return null
  const state = o.state === 'COMPLETED' ? 'completed' : o.state === 'CANCELED' ? 'voided' : 'open'
  if (state === 'open') return null
  if (arr(o.returns).length && !arr(o.line_items).length) return null   // a return order: see normalizeReturn
  const lines: NormalizedLine[] = []
  for (const li of arr(o.line_items).map(obj)) {
    const qty = qtyText(str(li.quantity))
    const uid = str(li.uid)
    if (!qty || !uid) return null
    const unit = cents(li.base_price_money)
    const name = [str(li.name, 120) ?? 'Artículo', str(li.variation_name, 60)].filter(Boolean).join(' · ')
    lines.push({ external_line_id: uid, item_ref: str(li.catalog_object_id), sku: null, name, qty, unit_price_cents: unit.toString(),
      discount_cents: cents(li.total_discount_money).toString(), tax_cents: cents(li.total_tax_money).toString(), catalog_required: !!str(li.catalog_object_id) })
  }
  const payments: NormalizedPayment[] = arr(o.tenders).map(obj).map((t) => {
    const card = obj(obj(t.card_details).card)
    return { method: tenderMethod(t), amount_cents: cents(t.amount_money).toString(), provider_payment_id: str(t.payment_id) ?? str(t.id),
      card_brand: brand(card.card_brand), card_last4: last4(card.last_4), status: 'captured' as const }
  })
  const refunds: NormalizedRefund[] = []   // refunds of a sale come from its return orders (normalizeReturn)
  const version = typeof o.version === 'number' ? String(o.version) : msOf(str(o.updated_at)) ?? '0'
  return { external_id: id, version, state, occurred_at: str(o.closed_at) ?? str(o.created_at) ?? new Date().toISOString(), location_id: loc,
    register_ref: str(obj(o.source).name), cashier_ref: null, currency: str(obj(o.total_money).currency) ?? 'USD', total_cents: cents(o.total_money).toString(),
    note: null, lines, payments, refunds }
}

/** a Square return order → the refund of its source order: itemized lines, or only an amount */
export type SquareReturn = { sourceOrderId: string; version: string; refund: NormalizedRefund; amountCents: string | null }
export function normalizeSquareReturn(order: unknown): SquareReturn | null {
  const o = obj(order)
  const ret = obj(arr(o.returns)[0])
  const src = str(ret.source_order_id), id = str(o.id)
  if (!src || !id || o.state !== 'COMPLETED') return null
  const rf = obj(arr(o.refunds)[0])
  // the refund id when Square gives one: the same refund reached through a refund webhook keeps the same key (never applied twice)
  const externalId = str(rf.id) ?? id
  const version = typeof o.version === 'number' ? String(o.version) : msOf(str(o.updated_at)) ?? '0'
  const tender = obj(arr(o.tenders)[0] ?? rf)
  const base = { external_id: externalId, method: tender.type ? tenderMethod(tender) : 'other' as const, reason: str(rf.reason, 300),
    occurred_at: str(o.closed_at) ?? str(o.created_at) }
  const items = arr(ret.return_line_items).map(obj)
  const lines = items.map((l) => ({ external_line_id: str(l.source_line_item_uid) ?? '', qty: qtyText(str(l.quantity)) ?? '' }))
  if (lines.length && lines.every((l) => l.external_line_id && l.qty)) return { sourceOrderId: src, version, amountCents: null, refund: { ...base, restock: true, lines } }
  // unitemized: only an amount (custom-amount return lines, return_amounts, or the refund itself)
  const amount = [cents(obj(o.return_amounts).total_money), cents(obj(ret.return_amounts).total_money), cents(rf.amount_money), cents(o.total_money)].find((x) => x > 0n) ?? 0n
  if (amount <= 0n) return null
  return { sourceOrderId: src, version, amountCents: amount.toString(), refund: { ...base, restock: false, lines: [] } }
}

/**
 * An amount refund spread over the sale's lines so that the database's own proration
 * (pos_refund_apply: round(gross·q/Q) − round(discount·q/Q) + round(tax·q/Q) per line) adds up to EXACTLY the amount.
 * The same fraction of every line (revenue and tax back in proportion), then the last cents are matched by
 * moving thousandths of a unit on one line. null when no exact split exists (the refund then goes to review,
 * never silently lost). Assumes no earlier refund on the lines; if there was one, the database rejects an
 * excess and the refund goes to review as well.
 */
export function allocateRefundAmount(lines: NormalizedLine[], amountCents: string | bigint): { external_line_id: string; qty: string }[] | null {
  const A = BigInt(amountCents)
  const L = lines.map((l) => {
    const Q = milli(l.qty), g = Q === null ? 0n : (Q * BigInt(l.unit_price_cents) + 500n) / 1000n
    const d = BigInt(l.discount_cents ?? '0'), t = BigInt(l.tax_cents ?? '0')
    return { id: l.external_line_id, Q: Q ?? 0n, g, d, t, total: g - d + t }
  }).filter((l) => l.Q > 0n && l.total > 0n)
  const T = L.reduce((s, l) => s + l.total, 0n)
  if (A <= 0n || !L.length || A > T) return null
  const half = (n: bigint, q: bigint, Q: bigint) => (2n * n * q + Q) / (2n * Q)             // round half up, n·q/Q ≥ 0
  const amt = (l: (typeof L)[number], q: bigint) => (q >= l.Q ? l.total : half(l.g, q, l.Q) - half(l.d, q, l.Q) + half(l.t, q, l.Q))
  if (A === T) return L.map((l) => ({ external_line_id: l.id, qty: fmtMilli(l.Q) }))
  const q = L.map((l) => (l.Q * A) / T)                                                        // the same fraction, floored to 0.001
  const sum = () => L.reduce((s, l, i) => s + amt(l, q[i]), 0n)
  for (let j = 0; j < L.length; j++) {                                                         // one line absorbs the rounding
    const rest = sum() - amt(L[j], q[j]), want = A - rest
    if (want < 0n) continue
    const est = (L[j].Q * want) / L[j].total
    for (let k = est > 50n ? est - 50n : 0n; k <= L[j].Q && k <= est + 50n; k++) {
      if (amt(L[j], k) === want) { q[j] = k; return L.map((l, i) => ({ external_line_id: l.id, qty: fmtMilli(q[i]) })).filter((x) => x.qty !== '0') }
    }
  }
  return null
}
const milli = (qty: string): bigint | null => { const m = /^(\d{1,7})(?:\.(\d{1,3}))?$/.exec(qty); return m ? BigInt(m[1]) * 1000n + BigInt((m[2] ?? '').padEnd(3, '0') || '0') : null }
const fmtMilli = (q: bigint) => { const i = q / 1000n, f = q % 1000n; return f === 0n ? i.toString() : `${i}.${f.toString().padStart(3, '0').replace(/0+$/, '')}` }

/** an amount refund of a sale (refund webhook without a return order): the refund, with its lines allocated */
export function squareAmountRefund(sale: NormalizedSale, refund: { id: string; amountCents: string; reason?: string | null; occurredAt?: string | null; paymentId?: string | null }): NormalizedRefund {
  const pay = sale.payments.find((p) => p.provider_payment_id && p.provider_payment_id === refund.paymentId)
  return { external_id: refund.id, method: pay?.method ?? 'card', reason: refund.reason ?? null, occurred_at: refund.occurredAt ?? null, restock: false,
    lines: allocateRefundAmount(sale.lines, refund.amountCents) ?? [] }
}

export const squareAdapter: PosAdapter = {
  info: { id: 'square', name: 'Square', status: 'implemented', verifiedWith: 'test_double', webhookHeader: 'x-square-hmacsha256-signature' },
  verifyWebhook({ headers, rawBody, secret, url }) {
    const sig = headers.get('x-square-hmacsha256-signature')
    if (!sig || !url) return false
    return safeEqual(hmacB64(secret, url + rawBody), sig)
  },
  parseWebhook(rawBody): WebhookEvent[] {
    let b: Record<string, unknown>
    try { b = obj(JSON.parse(rawBody)) } catch { return [] }
    const data = obj(b.data), inner = obj(data.object)
    const type = str(b.type, 80) ?? ''
    const ev = str(b.event_id), merchant = str(b.merchant_id)
    if (!ev || !merchant) return []
    // order events carry the order id and version; refund / payment events point to their order
    const order = obj(inner.order_created ?? inner.order_updated ?? inner.order_fulfillment_updated)
    const refund = obj(inner.refund), payment = obj(inner.payment)
    // a refund is fetched by its own id (it may have no return order: an amount refund); its order is read from it
    const refundId = /^refund\./.test(type) ? str(refund.id) ?? (data.type === 'refund' ? str(data.id) : null) : null
    const objectId = refundId ? `refund:${refundId}` : str(order.order_id) ?? str(refund.order_id) ?? str(payment.order_id) ?? str(data.id)
    if (!objectId) return []
    return [{ eventKey: `sq:${ev}`, accountId: merchant, eventType: type, objectType: 'order', objectId,
      version: typeof order.version === 'number' ? String(order.version) : null }]
  },
  normalize: normalizeSquareOrder,
}

export class SquareError extends Error { constructor(readonly code: string, readonly status: number) { super(code) } }

export class SquareClient {
  constructor(private readonly baseURL: string, private readonly token: string, private readonly fetcher: typeof fetch = fetch) {}
  private async call<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    let res: Response
    try {
      res = await providerFetch(this.fetcher, `${this.baseURL}${path}`, { method: init.method ?? 'GET', signal: AbortSignal.timeout(30000),
        headers: { authorization: `Bearer ${this.token}`, 'square-version': SQUARE_VERSION, 'content-type': 'application/json' },
        body: init.body === undefined ? undefined : JSON.stringify(init.body) })
    } catch { throw new SquareError('PROVIDER_UNREACHABLE', 0) }
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null
    if (!res.ok || !data) {
      const code = str(obj(arr(data?.errors)[0]).code, 80)
      throw new SquareError(code && /^[A-Z0-9_]+$/.test(code) ? code : `HTTP_${res.status}`, res.status)
    }
    return data as T
  }
  order(id: string) { return this.call<{ order: unknown }>(`/v2/orders/${encodeURIComponent(id)}`).then((r) => r.order) }
  refund(id: string) { return this.call<{ refund: unknown }>(`/v2/refunds/${encodeURIComponent(id)}`).then((r) => obj(r.refund)) }
  payment(id: string) { return this.call<{ payment: unknown }>(`/v2/payments/${encodeURIComponent(id)}`).then((r) => obj(r.payment)) }
  locations() { return this.call<{ locations?: { id: string; name: string; status?: string }[] }>('/v2/locations').then((r) => r.locations ?? []) }
  /** the catalog's sellable variations (what an order line's catalog_object_id points to), at most `maxPages` pages */
  async catalogVariations(maxPages = 10): Promise<SquareVariation[]> {
    const out: SquareVariation[] = []
    let cursor: string | null = null
    for (let i = 0; i < maxPages; i++) {
      const r: { objects?: unknown[]; cursor?: string } = await this.call(`/v2/catalog/list?types=ITEM${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
      for (const it of (r.objects ?? []).map(obj)) {
        if (it.type !== 'ITEM' || it.is_deleted === true) continue
        const d = obj(it.item_data), itemName = str(d.name, 120) ?? 'Artículo'
        for (const v of arr(d.variations).map(obj)) {
          const vd = obj(v.item_variation_data), id = str(v.id)
          if (!id || v.is_deleted === true) continue
          out.push({ id, itemName, variationName: str(vd.name, 80), sku: str(vd.sku, 60), upc: str(vd.upc, 40),
            priceCents: obj(vd.price_money).amount === undefined ? null : cents(vd.price_money).toString() })
        }
      }
      if (!r.cursor) break
      cursor = r.cursor
    }
    return out
  }
  /** completed / canceled orders updated since `since`, newest last, one page */
  searchOrders(locationIds: string[], since: string, cursor: string | null) {
    return this.call<{ orders?: unknown[]; cursor?: string }>('/v2/orders/search', { method: 'POST', body: {
      location_ids: locationIds.slice(0, 10), cursor: cursor ?? undefined, limit: 100,
      query: { filter: { state_filter: { states: ['COMPLETED', 'CANCELED'] }, date_time_filter: { updated_at: { start_at: since } } }, sort: { sort_field: 'UPDATED_AT', sort_order: 'ASC' } } } })
  }
  payouts(locationId: string, beginTime: string | null, cursor: string | null) {
    const q = new URLSearchParams({ location_id: locationId, sort_order: 'ASC' })
    if (beginTime) q.set('begin_time', beginTime)
    if (cursor) q.set('cursor', cursor)
    return this.call<{ payouts?: unknown[]; cursor?: string }>(`/v2/payouts?${q.toString()}`)
  }
  /** every entry of a payout (paginated) */
  async payoutEntries(id: string, maxPages = 20): Promise<unknown[]> {
    const out: unknown[] = []
    let cursor: string | null = null
    for (let i = 0; i < maxPages; i++) {
      const r: { payout_entries?: unknown[]; cursor?: string } = await this.call(`/v2/payouts/${encodeURIComponent(id)}/payout-entries${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)
      out.push(...(r.payout_entries ?? []))
      if (!r.cursor) return out
      cursor = r.cursor
    }
    throw new SquareError('PAYOUT_ENTRIES_TOO_MANY', 0)
  }
}
export type SquareVariation = { id: string; itemName: string; variationName: string | null; sku: string | null; upc: string | null; priceCents: string | null }

/**
 * A Square payout + its entries → the settlement payload of pos_settlement_record (null: not a deposit to record).
 * net = what reaches the bank (the payout amount); fees = the processing fees withheld (fee entries arrive negative);
 * gross = net + fees — what leaves "POS funds to deposit" (charges minus refunds and adjustments in the payout), so
 * the reconciliation entry (Dr bank net, Dr fees, Cr POS funds gross) always balances.
 */
export function squarePayoutToSettlement(payout: unknown, entries: unknown[]) {
  const p = obj(payout)
  const id = str(p.id), net = cents(p.amount_money)
  const fees = entries.map(obj).reduce((s, e) => s - cents(e.fee_amount_money), 0n)
  const entriesGross = entries.map(obj).reduce((s, e) => s + cents(e.gross_amount_money), 0n)
  const date = (str(p.arrival_date) ?? str(p.created_at) ?? '').slice(0, 10)
  if (!id || net <= 0n || fees < 0n || !/^\d{4}-\d{2}-\d{2}$/.test(date) || (obj(p.amount_money).currency !== undefined && obj(p.amount_money).currency !== 'USD')) return null
  const status = p.status === 'PAID' ? 'paid' : p.status === 'FAILED' ? 'failed' : p.status === 'SENT' ? 'in_transit' : 'pending'
  const paymentIds = [...new Set(entries.map(obj).map((e) => str(obj(e.type_charge_details).payment_id)).filter((x): x is string => !!x))]
  return { payout_id: id, payout_date: date, gross_cents: (net + fees).toString(), fees_cents: fees.toString(), net_cents: net.toString(), status, payment_ids: paymentIds,
    consistent: entriesGross - fees === net }
}

/** OAuth: the authorize URL (state bound to the user's session cookie) and the code exchange */
export function squareAuthorizeUrl(oauthURL: string, appId: string, state: string) {
  const u = new URL(`${oauthURL}/oauth2/authorize`)
  u.searchParams.set('client_id', appId); u.searchParams.set('scope', SQUARE_SCOPES.join(' ')); u.searchParams.set('session', 'false'); u.searchParams.set('state', state)
  return u.toString()
}
export async function squareExchangeCode(oauthURL: string, appId: string, secret: string, code: string, fetcher: typeof fetch = fetch) {
  const res = await fetcher(`${oauthURL}/oauth2/token`, { method: 'POST', signal: AbortSignal.timeout(30000), headers: { 'content-type': 'application/json', 'square-version': SQUARE_VERSION },
    body: JSON.stringify({ client_id: appId, client_secret: secret, code, grant_type: 'authorization_code' }) }).catch(() => null)
  const data = res ? obj(await res.json().catch(() => null)) : {}
  if (!res?.ok || !str(data.access_token) || !str(data.merchant_id)) throw new SquareError(str(data.error, 80) ?? 'OAUTH_FAILED', res?.status ?? 0)
  return { accessToken: str(data.access_token, 2000)!, refreshToken: str(data.refresh_token, 2000), expiresAt: str(data.expires_at), merchantId: str(data.merchant_id)! }
}

/** OAuth refresh (Square access tokens expire; the refresh token is long-lived) */
export async function squareRefreshToken(oauthURL: string, appId: string, secret: string, refreshToken: string, fetcher: typeof fetch = fetch) {
  const res = await fetcher(`${oauthURL}/oauth2/token`, { method: 'POST', signal: AbortSignal.timeout(30000), headers: { 'content-type': 'application/json', 'square-version': SQUARE_VERSION },
    body: JSON.stringify({ client_id: appId, client_secret: secret, refresh_token: refreshToken, grant_type: 'refresh_token' }) }).catch(() => null)
  const data = res ? obj(await res.json().catch(() => null)) : {}
  if (!res?.ok || !str(data.access_token)) throw new SquareError(str(data.error, 80) ?? 'OAUTH_REFRESH_FAILED', res?.status ?? 0)
  return { accessToken: str(data.access_token, 2000)!, refreshToken: str(data.refresh_token, 2000) ?? refreshToken, expiresAt: str(data.expires_at) }
}

/** the permissions really granted to a token (the merchant may have changed them on the consent screen) */
export async function squareTokenStatus(oauthURL: string, accessToken: string, fetcher: typeof fetch = fetch) {
  const res = await fetcher(`${oauthURL}/oauth2/token/status`, { method: 'POST', signal: AbortSignal.timeout(30000),
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', 'square-version': SQUARE_VERSION }, body: '{}' }).catch(() => null)
  const data = res ? obj(await res.json().catch(() => null)) : {}
  if (!res?.ok) throw new SquareError('OAUTH_STATUS_FAILED', res?.status ?? 0)
  return { scopes: arr(data.scopes).map((x) => str(x, 80)).filter((x): x is string => !!x), merchantId: str(data.merchant_id), expiresAt: str(data.expires_at) }
}
/** the scopes a connection must have, and must not exceed (read-only) */
export function squareScopeProblem(granted: string[]): 'missing' | 'excess' | null {
  if (SQUARE_SCOPES.some((s) => !granted.includes(s))) return 'missing'
  if (granted.some((s) => WRITE_SCOPE.test(s))) return 'excess'
  return null
}
/** revokes the merchant's grant for this app (access and refresh tokens). true when Square confirms it */
export async function squareRevokeToken(oauthURL: string, appId: string, secret: string, accessToken: string, fetcher: typeof fetch = fetch): Promise<boolean> {
  const res = await fetcher(`${oauthURL}/oauth2/revoke`, { method: 'POST', signal: AbortSignal.timeout(30000),
    headers: { authorization: `Client ${secret}`, 'content-type': 'application/json', 'square-version': SQUARE_VERSION },
    body: JSON.stringify({ client_id: appId, access_token: accessToken }) }).catch(() => null)
  if (!res) return false
  const data = obj(await res.json().catch(() => null))
  return res.ok && data.success === true   // anything else (wrong app secret, Square down): NOT revoked — the caller says so
}
