/**
 * Synchronization of external sales (SERVER ONLY, no user for webhooks / recovery):
 *   1. the route verifies the provider's signature on the RAW body (adapters/*.verifyWebhook);
 *   2. each event is recorded through the signed, idempotent pos_webhook_record (0044) — a retried
 *      delivery returns {already:true} and nothing else happens;
 *   3. the order is fetched from the provider when the webhook carries only ids (Square, Clover) or
 *      taken from the body (Shopify, Lightspeed), normalized and sent with its event id to the signed
 *      pos_ingest_batch, which validates it, ignores older versions (out of order), never duplicates
 *      a sale or an outflow, and records the outcome (applied / needs_review / failed + retry time).
 *   4. recovery: pos_sync_due lists failed events whose retry time has come; they are fetched again.
 * Square specifics: an order that is not a sale (still OPEN, or gone) is recorded as 'ignored' so it is never
 * retried forever; a sale's refunds are sent AFTER the sale (a second record), so a refund that cannot be applied
 * reaches the review queue instead of being dropped; payouts are recorded as settlements; a refresh token that
 * Square rejects marks the integration 'login_required' (reconnect) instead of failing silently — only for an answer
 * that means the authorization is gone (400/401/403), never for a network error, a timeout, 429 or 5xx (retried later).
 * Webhooks are never trusted to arrive exactly once: the database is idempotent, and the recovery
 * job plus a periodic search (Square) cover missed deliveries. Nothing from a body is logged.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { PosConfig } from '@/lib/pos/config'
import { decryptPosToken } from '@/lib/pos/crypto'
import { PosSigner } from '@/lib/pos/signer'
import { squareAdapter, normalizeSquareOrder, normalizeSquareReturn, SquareClient, SquareError, squareRefreshToken, squareRevokeToken, allocateRefundAmount, squareAmountRefund,
  squarePayoutToSettlement, cents, type SquareReturn, type SquareVariation } from '@/lib/pos/adapters/square'
import { obj, str } from '@/lib/pos/adapters/common'
import { encryptPosToken } from '@/lib/pos/crypto'
import { shopifyAdapter, normalizeShopifyOrder, shopifyBase, ShopifyClient, shopifyGqlToRest } from '@/lib/pos/adapters/shopify'
import { cloverAdapter, normalizeCloverOrder, CloverClient } from '@/lib/pos/adapters/clover'
import { lightspeedAdapter, lightspeedBase, LightspeedClient, normalizeLightspeedReturn, normalizeLightspeedSale } from '@/lib/pos/adapters/lightspeed'
import type { HeaderBag, PosAdapter } from '@/lib/pos/adapters/common'
import type { NormalizedSale, WebhookEvent } from '@/lib/pos/types'

/** the later of two instants (ISO text is not comparable as text: '…00.123Z' < '…00Z' alphabetically) */
export function laterIso(current: string, candidate: string | null | undefined): string {
  if (!candidate) return current
  const a = Date.parse(current), b = Date.parse(candidate)
  if (Number.isNaN(b)) return current
  return Number.isNaN(a) || b > a ? candidate : current   // the provider's own text (keeps its precision)
}

export const ADAPTERS: Record<string, PosAdapter> = { square: squareAdapter, shopify: shopifyAdapter, clover: cloverAdapter, lightspeed_x: lightspeedAdapter }
export type WebhookResult = { status: number; body: { ok: boolean; error?: string; events?: number } }
const MAX_BODY = 512 * 1024

type Ctx = { company_id: string; provider: string; status: string; external_account_id: string | null; token_ciphertext: string | null; settings: Record<string, unknown>
  cursor?: string | null; locations?: Record<string, string> }
type Tokens = { access: string; refresh: string | null; expiresAt: string | null }
/** what a Square event resolves to: a sale (with its refunds), something that is not a sale (recorded as ignored), or a provider error (retried) */
export type SquareFetch = NormalizedSale | { ignore: string } | { error: string }
type Rec = NormalizedSale & { event_id?: string }
/** a sale with refunds is sent as two records: the sale first, then the same sale with its refunds (carrying the event):
 *  pos_ingest_one discards the refund outcome when it creates a sale, so a refund needing review would otherwise vanish */
export function refundsLast(sale: NormalizedSale, eventId?: string | null): Rec[] {
  const ev = eventId ? { event_id: eventId } : {}
  return sale.refunds?.length ? [{ ...sale, refunds: [] }, { ...sale, ...ev }] : [{ ...sale, ...ev }]
}
/** the record that closes an event that is not a sale (state 'open' → outcome 'ignored'; an existing sale is left as it is) */
export const notASale = (externalId: string, eventId: string): Rec =>
  ({ external_id: externalId.slice(0, 200), version: '0', state: 'open', occurred_at: '', location_id: '', lines: [], payments: [], event_id: eventId })
const DAY = 24 * 3600 * 1000
/** why Square needs to be connected again (proposal 0055: pos_integration_reconnect_required) */
export type ReconnectReason = 'refresh_missing' | 'refresh_rejected' | 'access_revoked'
/** Square's OAuth refused the refresh token (invalid_grant / unauthorized / forbidden): the grant is gone. Anything
 *  else — no answer (0), a timeout (408), rate limiting (429), a server error (5xx) — is temporary. */
export const squareAuthRejected = (status: number) => status === 400 || status === 401 || status === 403
/** the outcome of one Square token renewal: the new access token, or why it failed (auth → reconnect, with its reason) */
type Renewal = { token: string } | { failure: 'transient' } | { failure: 'auth'; reason: ReconnectReason }

export class PosSync {
  private readonly signer: PosSigner
  constructor(private readonly supabase: SupabaseClient, private readonly cfg: PosConfig, private readonly fetcher: typeof fetch = fetch) {
    if (!cfg.core) throw new Error('POS_NOT_CONFIGURED')
    this.signer = new PosSigner(cfg.core.serverKeys[0])
  }

  async context(integration: string): Promise<Ctx | null> {
    const s = this.signer.context(integration)
    const { data, error } = await this.supabase.rpc('pos_integration_context', { integration, key: s.key, ts: s.ts, nonce: s.nonce, mac: s.mac })
    return error ? null : (data as Ctx)
  }
  private tokens(ctx: Ctx): Tokens | null {
    if (!ctx.token_ciphertext || !this.cfg.core) return null
    try {
      const plain = decryptPosToken(ctx.token_ciphertext, this.cfg.core.tokenKeys)
      // OAuth connections keep {access_token, refresh_token, expires_at}; manual tokens are the bare string
      if (!plain.startsWith('{')) return { access: plain, refresh: null, expiresAt: null }
      const j = JSON.parse(plain) as { access_token?: string; refresh_token?: string | null; expires_at?: string | null }
      return j.access_token ? { access: j.access_token, refresh: j.refresh_token ?? null, expiresAt: j.expires_at ?? null } : null
    } catch { return null }
  }
  private token(ctx: Ctx): string | null { return this.tokens(ctx)?.access ?? null }

  /**
   * Renewals and reconnect marks in flight, per integration. Parallel Square calls of one integration (the mapping
   * screen reads locations and catalog at the same time) share ONE renewal — one refresh at Square, one stored
   * token, one outcome with its own reason, never overwritten by the other call — and ONE reconnect mark, so no
   * duplicate failed sync run is recorded. A renewal is forgotten once it settles (a later one may try again).
   */
  private readonly renewals = new Map<string, Promise<Renewal>>()
  private readonly marks = new Map<string, Promise<void>>()

  /** Square: renew the access token with the refresh token and store it (signed, 0045); shared by concurrent callers */
  renewSquare(integration: string, ctx: Ctx): Promise<Renewal> {
    const running = this.renewals.get(integration)
    if (running) return running
    const p = this.renewOnce(integration, ctx).finally(() => this.renewals.delete(integration))
    this.renewals.set(integration, p)
    return p
  }
  private async renewOnce(integration: string, ctx: Ctx): Promise<Renewal> {
    try {
      const t = this.tokens(ctx)
      if (this.cfg.square.configured !== true || !this.cfg.core) return { failure: 'transient' }
      if (!t?.refresh) return { failure: 'auth', reason: 'refresh_missing' }
      let fresh
      try { fresh = await squareRefreshToken(this.cfg.square.oauthURL, this.cfg.square.appId, this.cfg.square.secret, t.refresh, this.fetcher) }
      catch (e) {
        // only Square's own refusal of the refresh token means "connect again"; no answer, a timeout, 429 or 5xx is retried later
        return e instanceof SquareError && squareAuthRejected(e.status) ? { failure: 'auth', reason: 'refresh_rejected' } : { failure: 'transient' }
      }
      const enc = encryptPosToken(JSON.stringify({ access_token: fresh.accessToken, refresh_token: fresh.refreshToken, expires_at: fresh.expiresAt }), this.cfg.core.tokenKeys)
      const payload = JSON.stringify({ token_ciphertext: enc.ciphertext, key_version: enc.keyVersion, expires_at: fresh.expiresAt })
      const s = this.signer.token(integration, payload)
      const { error } = await this.supabase.rpc('pos_integration_token_update', { integration, payload, key: s.key, ts: s.ts, nonce: s.nonce, mac: s.mac })
      if (error) return { failure: 'transient' }
      ctx.token_ciphertext = enc.ciphertext
      if (ctx.status === 'error' || ctx.status === 'login_required') ctx.status = 'active'
      return { token: fresh.accessToken }
    } catch { return { failure: 'transient' } }
  }
  /**
   * The merchant must connect again (refresh token missing, rejected or revoked): the integration shows
   * 'login_required' with its reason, through the signed pos_integration_reconnect_required (proposal 0055).
   * Where that function does not exist yet (0055 not applied) or the call fails, the previous mechanism: an empty
   * failed sync run with error_code 'login_required' (pos_ingest_batch, 0044), which sets the same status.
   * Concurrent callers share one mark (the first reason wins, as in the database); a mark that could not be recorded
   * at all is forgotten so a later call tries again.
   */
  private loginRequired(integration: string, ctx: Ctx, reason: ReconnectReason): Promise<void> {
    ctx.status = 'login_required'
    const running = this.marks.get(integration)
    if (running) return running
    const p = this.markOnce(integration, reason).then((ok) => { if (!ok) this.marks.delete(integration) })
    this.marks.set(integration, p)
    return p
  }
  private async markOnce(integration: string, reason: ReconnectReason): Promise<boolean> {
    try {
      const payload = JSON.stringify({ reason })
      const s = this.signer.reconnect(integration, payload)
      const { error } = await this.supabase.rpc('pos_integration_reconnect_required', { integration, payload, key: s.key, ts: s.ts, nonce: s.nonce, mac: s.mac })
      if (!error) return true   // otherwise (function absent: 0055 not applied, or the call failed) the previous mechanism
    } catch { /* fall back below */ }
    try { await this.ingest(integration, [], 'scheduled', 'login_required'); return true } catch { return false }
  }

  /**
   * A Square call. The token is renewed first when it expires within a day (Square tokens last 30 days), and
   * once on 401; when Square rejects the refresh token the integration becomes 'login_required' and nothing is
   * called until the merchant reconnects.
   */
  private async withSquare<T>(integration: string | null, ctx: Ctx, call: (c: SquareClient) => Promise<T>): Promise<T> {
    if (this.cfg.square.configured !== true) throw new SquareError('not_configured', 0)
    if (ctx.status === 'login_required' || ctx.status === 'disconnected') throw new SquareError('login_required', 401)
    const t = this.tokens(ctx)
    if (!t) throw new SquareError('token', 0)
    let token = t.access
    const left = t.expiresAt ? Date.parse(t.expiresAt) - Date.now() : Infinity
    if (integration && left < DAY) {
      const r = await this.renewSquare(integration, ctx)
      if ('token' in r) token = r.token
      else if (left <= 0) {
        if (r.failure === 'auth') { await this.loginRequired(integration, ctx, r.reason); throw new SquareError('login_required', 401) }
        throw new SquareError('renew_failed', 401)
      }
    }
    try { return await call(new SquareClient(this.cfg.square.baseURL, token, this.fetcher)) }
    catch (e) {
      if (!(e instanceof SquareError) || e.status !== 401 || !integration) throw e
      // another call of this integration already renewed the token meanwhile: use it instead of renewing again
      const current = this.tokens(ctx)?.access
      let renewed: string | null = current && current !== token ? current : null
      if (!renewed) {
        const r = await this.renewSquare(integration, ctx)
        if ('failure' in r) {
          if (r.failure === 'auth') { await this.loginRequired(integration, ctx, r.reason); throw new SquareError('login_required', 401) }
          throw e
        }
        renewed = r.token
      }
      try { return await call(new SquareClient(this.cfg.square.baseURL, renewed, this.fetcher)) }
      // a token Square has just issued and still refuses: the grant itself was revoked
      catch (e2) { if (e2 instanceof SquareError && e2.status === 401) { await this.loginRequired(integration, ctx, 'access_revoked'); throw new SquareError('login_required', 401) } throw e2 }
    }
  }

  /** a return order → its source sale carrying the refund (an amount refund is allocated over the sale's lines) */
  private async squareReturnSale(integration: string | null, ctx: Ctx, ret: SquareReturn): Promise<SquareFetch> {
    const src = normalizeSquareOrder(await this.withSquare(integration, ctx, (c) => c.order(ret.sourceOrderId)))
    if (!src) return { ignore: 'return_of_unknown_sale' }
    const refund = ret.amountCents ? { ...ret.refund, lines: allocateRefundAmount(src.lines, ret.amountCents) ?? [] } : ret.refund
    return { ...src, version: String(Math.max(Number(src.version), Number(ret.version))), refunds: [...(src.refunds ?? []), refund] }
  }

  /**
   * One Square object of an event: an order id, or `refund:<id>` (refund events). Refunds through a return order
   * become per-line refunds; a refund without one (an amount refunded through the Refunds API) becomes an amount
   * refund of its order. A refund that is not COMPLETED yet is not applied (its refund.updated event brings it).
   */
  async fetchSquare(ctx: Ctx, objectId: string, integration: string | null): Promise<SquareFetch> {
    if (this.cfg.square.configured !== true) return { error: 'not_configured' }
    try {
      if (objectId.startsWith('refund:')) {
        const rf = await this.withSquare(integration, ctx, (c) => c.refund(objectId.slice(7)))
        let orderId = str(rf.order_id)
        const paymentId = str(rf.payment_id)
        if (!orderId && paymentId) orderId = str((await this.withSquare(integration, ctx, (c) => c.payment(paymentId))).order_id)
        if (!orderId) return { ignore: 'refund_without_order' }
        const order = await this.withSquare(integration, ctx, (c) => c.order(orderId!))
        const ret = normalizeSquareReturn(order)
        if (ret) return this.squareReturnSale(integration, ctx, ret)
        const sale = normalizeSquareOrder(order)
        if (!sale) return { ignore: 'not_a_sale' }
        if (rf.status !== 'COMPLETED' || cents(rf.amount_money) <= 0n) return sale
        return { ...sale, refunds: [...(sale.refunds ?? []), squareAmountRefund(sale, { id: str(rf.id) ?? objectId.slice(7), amountCents: cents(rf.amount_money).toString(),
          reason: str(rf.reason, 300), occurredAt: str(rf.updated_at) ?? str(rf.created_at), paymentId })] }
      }
      const order = await this.withSquare(integration, ctx, (c) => c.order(objectId))
      const ret = normalizeSquareReturn(order)
      if (ret) return this.squareReturnSale(integration, ctx, ret)
      const sale = normalizeSquareOrder(order)
      return sale ?? { ignore: obj(order).state === 'OPEN' ? 'open' : 'not_a_sale' }
    } catch (e) {
      if (e instanceof SquareError && e.status === 404) return { ignore: 'not_found' }
      return { error: (e as Error).message.slice(0, 80) }
    }
  }
  /** fetch + ingest one Square event; 'retry' leaves it for the recovery job (provider unreachable, reconnect needed) */
  async processSquareEvent(integration: string, ctx: Ctx, objectId: string, eventId: string, trigger: 'webhook' | 'recovery'): Promise<'done' | 'retry'> {
    if (ctx.status === 'login_required' || ctx.status === 'disconnected') return 'retry'
    const r = await this.fetchSquare(ctx, objectId, integration)
    if ('error' in r) return 'retry'
    await this.ingest(integration, 'ignore' in r ? [notASale(objectId, eventId)] : refundsLast(r, eventId), trigger)
    return 'done'
  }

  /**
   * Square payouts → settlements (signed pos_settlement_record, idempotent per payout id; a later status — sent →
   * paid — updates it until it is reconciled with the bank). Looks back `days` days on every mapped location.
   */
  async syncSquarePayouts(integration: string, locations: string[], days = 35, maxPages = 10): Promise<{ recorded: number; skipped: number }> {
    const ctx = await this.context(integration)
    if (!ctx || !locations.length) return { recorded: 0, skipped: 0 }
    const begin = new Date(Date.now() - days * DAY).toISOString()
    let recorded = 0, skipped = 0
    for (const loc of locations.slice(0, 20)) {
      let cursor: string | null = null
      for (let i = 0; i < maxPages; i++) {
        const page: { payouts?: unknown[]; cursor?: string } = await this.withSquare(integration, ctx, (c) => c.payouts(loc, begin, cursor))
        for (const p of page.payouts ?? []) {
          const id = str(obj(p).id)
          if (!id) { skipped++; continue }
          const entries = await this.withSquare(integration, ctx, (c) => c.payoutEntries(id))
          const st = squarePayoutToSettlement(p, entries)
          if (!st) { skipped++; continue }
          const { consistent: _c, ...body } = st
          void _c
          const payload = JSON.stringify(body)
          const s = this.signer.settle(integration, payload)
          const { error } = await this.supabase.rpc('pos_settlement_record', { integration, payload, key: s.key, ts: s.ts, nonce: s.nonce, mac: s.mac })
          if (error) throw new Error('DB')
          recorded++
        }
        if (!page.cursor) break
        cursor = page.cursor
      }
    }
    return { recorded, skipped }
  }

  /** what the merchant has in Square, for mapping from lists (read only; nothing is written to Square) */
  async squareDirectory(integration: string): Promise<{ locations: { id: string; name: string; status?: string }[]; variations: SquareVariation[] } | { error: string }> {
    const ctx = await this.context(integration)
    if (!ctx || ctx.provider !== 'square') return { error: 'not_found' }
    try {
      const [locations, variations] = await Promise.all([this.withSquare(integration, ctx, (c) => c.locations()), this.withSquare(integration, ctx, (c) => c.catalogVariations())])
      return { locations, variations }
    } catch (e) { return { error: e instanceof SquareError && e.code === 'login_required' ? 'login_required' : 'provider_unreachable' } }
  }

  /** revokes the merchant's grant at Square before the connection is deleted; true when nothing is left to revoke */
  async revokeSquare(integration: string): Promise<boolean> {
    const ctx = await this.context(integration)
    if (!ctx || ctx.provider !== 'square' || this.cfg.square.configured !== true) return false
    const t = this.tokens(ctx)
    if (!t) return !ctx.token_ciphertext   // no token stored: nothing to revoke
    return squareRevokeToken(this.cfg.square.oauthURL, this.cfg.square.appId, this.cfg.square.secret, t.access, this.fetcher)
  }

  /**
   * Polling (webhooks are not guaranteed): completed / canceled orders of the mapped locations updated since
   * the cursor, page by page; each page is ingested (idempotent, out-of-order safe) and the cursor advances to
   * the latest update seen. Returns the number of orders sent.
   */
  async pollSquare(integration: string, locations: string[], cursor: string | null, maxPages = 20): Promise<{ sent: number; cursor: string | null }> {
    const ctx = await this.context(integration)
    if (!ctx || !locations.length) return { sent: 0, cursor }
    const since = cursor && !Number.isNaN(Date.parse(cursor)) ? cursor : new Date(Date.now() - 24 * 3600 * 1000).toISOString()
    let page: string | null = null, sent = 0, latest = since
    for (let i = 0; i < maxPages; i++) {
      const r: { orders?: unknown[]; cursor?: string } = await this.withSquare(integration, ctx, (c) => c.searchOrders(locations, since, page))
      const sales: Rec[] = []
      for (const o of r.orders ?? []) {
        latest = laterIso(latest, (o as { updated_at?: string }).updated_at)
        const ret = normalizeSquareReturn(o)   // a return: its refund is applied to the original sale
        const sale = ret ? await this.squareReturnSale(integration, ctx, ret) : normalizeSquareOrder(o)
        if (sale && !('ignore' in sale) && !('error' in sale)) sales.push(...refundsLast(sale))
      }
      if (sales.length) { await this.ingestWithCursor(integration, sales, latest); sent += sales.length }
      if (!r.cursor) break
      page = r.cursor
    }
    if (!sent) await this.ingestWithCursor(integration, [], latest)
    return { sent, cursor: latest }
  }
  /** Clover polling: orders modified since the cursor (epoch ms), 100 per page; the cursor advances to the latest modifiedTime */
  async pollClover(integration: string, cursor: string | null, maxPages = 20): Promise<{ sent: number; cursor: string | null }> {
    const ctx = await this.context(integration)
    const token = ctx ? this.token(ctx) : null
    if (!ctx || !token || !this.cfg.clover || !ctx.external_account_id) return { sent: 0, cursor }
    const since = cursor && /^\d{10,16}$/.test(cursor) ? Number(cursor) : Date.now() - 24 * 3600 * 1000
    const client = new CloverClient(this.cfg.clover.baseURL, token, this.fetcher)
    let sent = 0, latest = since
    for (let i = 0; i < maxPages; i++) {
      const page = await client.ordersSince(ctx.external_account_id, since, i * 100)
      const sales = page.map((o) => normalizeCloverOrder(o, ctx.external_account_id!)).filter((x): x is NormalizedSale => !!x)
      for (const o of page) { const m = (o as { modifiedTime?: number }).modifiedTime; if (typeof m === 'number' && m > latest) latest = m }
      if (sales.length) { await this.ingestWithCursor(integration, sales, String(latest)); sent += sales.length }
      if (page.length < 100) break
    }
    if (!sent) await this.ingestWithCursor(integration, [], String(latest))
    return { sent, cursor: String(latest) }
  }
  /** Lightspeed X polling by version: sales above the cursor; returns (negative quantities) are applied to their sale */
  async pollLightspeed(integration: string, cursor: string | null, maxPages = 20): Promise<{ sent: number; cursor: string | null }> {
    const ctx = await this.context(integration)
    const token = ctx ? this.token(ctx) : null
    if (!ctx || !token || !ctx.external_account_id) return { sent: 0, cursor }
    const client = new LightspeedClient(lightspeedBase(ctx.external_account_id, this.cfg.lightspeedBase), token, this.fetcher)
    let after = cursor && /^\d{1,18}$/.test(cursor) ? Number(cursor) : 0, sent = 0
    for (let i = 0; i < maxPages; i++) {
      const page = await client.salesAfter(after)
      const sales = page.sales.map((x) => normalizeLightspeedSale(x)).filter((x): x is NormalizedSale => !!x)
      const next = page.max ?? after
      if (sales.length) { await this.ingestWithCursor(integration, sales, String(next)); sent += sales.length }
      if (!page.sales.length || next <= after) break
      after = next
    }
    if (!sent) await this.ingestWithCursor(integration, [], String(after))
    return { sent, cursor: String(after) }
  }
  /** Shopify polling through GraphQL: POS orders updated since the cursor (ISO), 50 per page */
  async pollShopify(integration: string, cursor: string | null, maxPages = 20): Promise<{ sent: number; cursor: string | null }> {
    const ctx = await this.context(integration)
    const token = ctx ? this.token(ctx) : null
    if (!ctx || !token || !ctx.external_account_id) return { sent: 0, cursor }
    const since = cursor && !Number.isNaN(Date.parse(cursor)) ? cursor : new Date(Date.now() - 24 * 3600 * 1000).toISOString()
    const client = new ShopifyClient(shopifyBase(ctx.external_account_id, this.cfg.shopifyBase), token, this.fetcher)
    let after: string | null = null, sent = 0, latest = since
    for (let i = 0; i < maxPages; i++) {
      const page = await client.ordersSince(since, after)
      const rest = page.orders.map(shopifyGqlToRest)
      for (const o of rest) latest = laterIso(latest, o.updated_at as string | undefined)
      const sales = rest.map((o) => normalizeShopifyOrder(o)).filter((x): x is NormalizedSale => !!x)
      if (sales.length) { await this.ingestWithCursor(integration, sales, latest); sent += sales.length }
      if (!page.next) break
      after = page.next
    }
    if (!sent) await this.ingestWithCursor(integration, [], latest)
    return { sent, cursor: latest }
  }
  private async ingestWithCursor(integration: string, sales: Rec[], cursor: string) {
    const payload = JSON.stringify({ trigger: 'scheduled', status: 'succeeded', cursor, sales })
    const s = this.signer.ingest(integration, payload)
    const { error } = await this.supabase.rpc('pos_ingest_batch', { integration, payload, key: s.key, ts: s.ts, nonce: s.nonce, mac: s.mac })
    if (error) throw new Error('DB')
  }

  async record(provider: string, ev: WebhookEvent) {
    const payload = JSON.stringify({ account_id: ev.accountId, event_type: ev.eventType, object_type: ev.objectType, object_id: ev.objectId, version: ev.version })
    const s = this.signer.webhook(provider, ev.eventKey.slice(0, 200), payload)
    const { data, error } = await this.supabase.rpc('pos_webhook_record', { provider, event_key: ev.eventKey.slice(0, 200), payload, key: s.key, ts: s.ts, nonce: s.nonce, mac: s.mac })
    if (error) throw new Error('DB')
    return data as { already: boolean; event_id?: number; integration_id?: string | null; status?: string }
  }

  async ingest(integration: string, sales: (NormalizedSale & { event_id?: string })[], trigger: 'webhook' | 'manual' | 'scheduled' | 'recovery' | 'bridge', failure?: string) {
    const payload = JSON.stringify({ trigger, status: failure ? 'failed' : 'succeeded', error_code: failure ?? null, sales })
    const s = this.signer.ingest(integration, payload)
    const { data, error } = await this.supabase.rpc('pos_ingest_batch', { integration, payload, key: s.key, ts: s.ts, nonce: s.nonce, mac: s.mac })
    if (error) throw new Error('DB')
    return data as { run: string; counts: Record<string, number>; results: { external_id: string; outcome: string; error: string | null; sale_id: string | null }[] }
  }

  /** fetch + normalize one order of an event (null: not a sale to import, or the provider failed) */
  async fetchSale(ctx: Ctx, provider: string, objectId: string, body?: unknown, integration: string | null = null): Promise<NormalizedSale | { error: string } | null> {
    if (provider === 'shopify') return body ? normalizeShopifyOrder(body) : { error: 'no_body' }
    if (provider === 'lightspeed_x') {
      if (!body) return { error: 'no_body' }
      const ret = normalizeLightspeedReturn(body)
      if (ret) return { error: `return_of:${ret.sourceSaleId}` }   // applied with the original sale when it is next synced
      return normalizeLightspeedSale(body)
    }
    const token = this.token(ctx)
    if (!token) return { error: 'token' }
    if (provider === 'square') {
      const r = await this.fetchSquare(ctx, objectId, integration)
      return 'ignore' in r ? null : r
    }
    if (provider === 'clover') {
      if (!this.cfg.clover || !ctx.external_account_id) return { error: 'not_configured' }
      try { return normalizeCloverOrder(await new CloverClient(this.cfg.clover.baseURL, token, this.fetcher).order(ctx.external_account_id, objectId), ctx.external_account_id) }
      catch (e) { return { error: (e as Error).message.slice(0, 80) } }
    }
    return { error: 'unsupported' }
  }
}

/** the whole webhook path for one provider */
export async function handlePosWebhook(input: { provider: string; rawBody: string; headers: HeaderBag; url: string; cfg: PosConfig; supabase: SupabaseClient; fetcher?: typeof fetch }): Promise<WebhookResult> {
  const { provider, cfg } = input
  const adapter = ADAPTERS[provider]
  if (!adapter) return { status: 404, body: { ok: false, error: 'unknown_provider' } }
  if (!cfg.core) return { status: 503, body: { ok: false, error: 'not_configured' } }
  if (input.rawBody.length > MAX_BODY) return { status: 413, body: { ok: false, error: 'too_large' } }
  const secret = provider === 'square' ? (cfg.square.configured ? cfg.square.webhookKey : null) : provider === 'shopify' ? cfg.shopifySecret
    : provider === 'clover' ? cfg.clover?.authCode ?? null : cfg.lightspeedSecret
  if (!secret) return { status: 503, body: { ok: false, error: 'not_configured' } }
  const url = provider === 'square' && cfg.square.configured ? cfg.square.webhookURL ?? input.url : input.url
  if (!adapter.verifyWebhook({ headers: input.headers, rawBody: input.rawBody, secret, url })) return { status: 401, body: { ok: false, error: 'invalid_signature' } }
  const events = adapter.parseWebhook(input.rawBody, input.headers)
  if (!events.length) return { status: 200, body: { ok: true, events: 0 } }   // verified but nothing to do (e.g. a test ping)
  const sync = new PosSync(input.supabase, cfg, input.fetcher)
  let body: unknown = undefined
  try { body = provider === 'lightspeed_x' ? JSON.parse(new URLSearchParams(input.rawBody).get('payload') ?? 'null') : provider === 'shopify' ? JSON.parse(input.rawBody) : undefined } catch { body = undefined }
  for (const ev of events) {
    let rec
    try { rec = await sync.record(provider, ev) } catch { return { status: 500, body: { ok: false, error: 'database_error' } } }
    if (rec.already || !rec.integration_id || rec.status !== 'received') continue
    const ctx = await sync.context(rec.integration_id)
    if (!ctx) continue
    if (provider === 'square') {   // stays 'received' when it must be retried (the recovery job fetches it again)
      try { await sync.processSquareEvent(rec.integration_id, ctx, ev.objectId, String(rec.event_id), 'webhook') } catch { return { status: 500, body: { ok: false, error: 'database_error' } } }
      continue
    }
    const sale = await sync.fetchSale(ctx, provider, ev.objectId, body, rec.integration_id)
    if (sale && 'error' in sale) continue   // stays 'received': the recovery job fetches it again
    if (!sale) continue
    try { await sync.ingest(rec.integration_id, [{ ...sale, event_id: String(rec.event_id) }], 'webhook') } catch { return { status: 500, body: { ok: false, error: 'database_error' } } }
  }
  // 200 once recorded: the provider must not retry what the database already holds
  return { status: 200, body: { ok: true, events: events.length } }
}

/** recovery job: failed / stuck events whose time has come are fetched again (Square, Clover) */
export async function recoverDue(supabase: SupabaseClient, cfg: PosConfig, fetcher?: typeof fetch) {
  if (!cfg.core) return { ok: false as const, reason: 'not_configured' }
  const signer = new PosSigner(cfg.core.serverKeys[0])
  const s = signer.due()
  const { data, error } = await supabase.rpc('pos_sync_due', { key: s.key, ts: s.ts, nonce: s.nonce, mac: s.mac, max_rows: 100 })
  if (error) return { ok: false as const, reason: 'database_error' }
  const due = (data ?? []) as { event_id: number; integration_id: string; provider: string; object_id: string }[]
  const sync = new PosSync(supabase, cfg, fetcher)
  let applied = 0, skipped = 0
  for (const d of due) {
    if (d.provider !== 'square' && d.provider !== 'clover') { skipped++; continue }   // body-only providers: their own retries / polling
    if (d.provider === 'square') {
      const ctx = await sync.context(d.integration_id)
      let r: 'done' | 'retry' = 'retry'
      try { r = ctx ? await sync.processSquareEvent(d.integration_id, ctx, d.object_id, String(d.event_id), 'recovery') : 'retry' } catch { r = 'retry' }
      if (r === 'done') applied++; else skipped++
      continue
    }
    const ctx = await sync.context(d.integration_id)
    const sale = ctx ? await sync.fetchSale(ctx, d.provider, d.object_id, undefined, d.integration_id) : null
    if (!sale || 'error' in sale) { skipped++; continue }
    await sync.ingest(d.integration_id, [{ ...sale, event_id: String(d.event_id) }], 'recovery')
    applied++
  }
  // periodic polling of Square (missed webhooks): every active integration from its cursor
  let polled = 0, settled = 0
  if (cfg.square.configured === true) {
    const a = signer.active('square')
    const { data: active } = await supabase.rpc('pos_integrations_active', { provider: 'square', key: a.key, ts: a.ts, nonce: a.nonce, mac: a.mac })
    for (const it of (active ?? []) as { integration_id: string; cursor: string | null; locations: string[] }[]) {
      try { polled += (await sync.pollSquare(it.integration_id, it.locations, it.cursor)).sent } catch { /* the integration stays as it was; next run retries */ }
      try { settled += (await sync.syncSquarePayouts(it.integration_id, it.locations)).recorded } catch { /* next run */ }
    }
  }
  if (cfg.clover) {
    const a = signer.active('clover')
    const { data: active } = await supabase.rpc('pos_integrations_active', { provider: 'clover', key: a.key, ts: a.ts, nonce: a.nonce, mac: a.mac })
    for (const it of (active ?? []) as { integration_id: string; cursor: string | null }[]) {
      try { polled += (await sync.pollClover(it.integration_id, it.cursor)).sent } catch { /* retried on the next run */ }
    }
  }
  if (cfg.shopifySecret) {
    const a = signer.active('shopify')
    const { data: active } = await supabase.rpc('pos_integrations_active', { provider: 'shopify', key: a.key, ts: a.ts, nonce: a.nonce, mac: a.mac })
    for (const it of (active ?? []) as { integration_id: string; cursor: string | null }[]) {
      try { polled += (await sync.pollShopify(it.integration_id, it.cursor)).sent } catch { /* retried on the next run */ }
    }
  }
  if (cfg.lightspeedSecret) {
    const a = signer.active('lightspeed_x')
    const { data: active } = await supabase.rpc('pos_integrations_active', { provider: 'lightspeed_x', key: a.key, ts: a.ts, nonce: a.nonce, mac: a.mac })
    for (const it of (active ?? []) as { integration_id: string; cursor: string | null }[]) {
      try { polled += (await sync.pollLightspeed(it.integration_id, it.cursor)).sent } catch { /* retried on the next run */ }
    }
  }
  return { ok: true as const, due: due.length, applied, skipped, polled, settled }
}
