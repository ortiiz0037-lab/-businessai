import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { PLAN_CATALOG } from '@/lib/billing/catalog'
import { PLANS, WEBHOOK_EVENTS, WEBHOOK_URL, amountsFrom, applyAllowed, checkLiveKey, checkPrice, explainStripeError, lookupKey, pickProduct, planWebhook, run } from '../scripts/production/stripe-live.mjs'

describe('Stripe LIVE preparation (scripts/production/stripe-live.mjs)', () => {
  it('uses the same plans, lookup keys and list prices as the app catalog', () => {
    expect(PLANS.map((p) => [p.plan, lookupKey(p.plan), p.cents])).toEqual(
      PLAN_CATALOG.map((p) => [p.plan, p.lookupKey, p.listPriceCents]),
    )
  })
  it('subscribes the webhook to exactly the events the app handles, on the Production origin', () => {
    const src = readFileSync(new URL('../src/lib/billing/webhook.ts', import.meta.url), 'utf8')
    const handled = [...new Set([...src.matchAll(/'((?:checkout|customer|invoice)\.[a-z_.]+)'/g)].map((m) => m[1]))].sort()
    expect([...WEBHOOK_EVENTS].sort()).toEqual(handled)
    expect(WEBHOOK_URL).toBe('https://mybusinessai.site/api/stripe/webhook')
  })
  it('accepts only LIVE keys and applies only with the typed confirmation', () => {
    expect(checkLiveKey('sk_test_x')).toMatch(/TEST key/)
    expect(checkLiveKey('')).toMatch(/LIVE key/)
    expect(checkLiveKey('sk_live_x')).toBeNull()
    expect(checkLiveKey('rk_live_x')).toBeNull()
    expect(applyAllowed(['--apply'], {})).toBe(false)
    expect(applyAllowed([], { CONFIRM_STRIPE_LIVE: 'businessai-production' })).toBe(false)
    expect(applyAllowed(['--apply'], { CONFIRM_STRIPE_LIVE: 'businessai-production' })).toBe(true)
  })
  it('defaults to the catalog prices and validates overrides', () => {
    expect(amountsFrom([])).toEqual({ basic: 1999, pro: 3999, premium: 5999 })
    expect(amountsFrom(['--pro', '4499'])).toMatchObject({ pro: 4499 })
    expect(() => amountsFrom(['--basic', '10'])).toThrow(/cents/)
  })
  it('never prints the webhook signing secret', () => {
    const src = readFileSync(new URL('../scripts/production/stripe-live.mjs', import.meta.url), 'utf8')
    expect(src).not.toMatch(/\.secret\b/)
  })
  it('reuses the existing product of a plan instead of creating a duplicate', () => {
    const prods = [
      { id: 'prod_a', active: true, metadata: { businessai_plan: 'basic' } },
      { id: 'prod_b', active: true, metadata: { businessai_plan: 'pro' } },
      { id: 'prod_x', active: true, metadata: {} },
    ]
    expect(pickProduct(prods, 'basic')).toMatchObject({ op: 'reuse', product: { id: 'prod_a' } })
    expect(pickProduct(prods, 'premium')).toEqual({ op: 'create' })
    expect(pickProduct([...prods, { id: 'prod_c', active: true, metadata: { businessai_plan: 'pro' } }], 'pro').op).toBe('blocked')
  })
  it('completes the existing webhook endpoint with the missing events and never creates a second one', () => {
    const other = { id: 'we_other', url: 'https://staging.mybusinessai.site/api/stripe/webhook', enabled_events: [] }
    expect(planWebhook([other])).toMatchObject({ op: 'create', events: WEBHOOK_EVENTS })
    const partial = { id: 'we_1', url: WEBHOOK_URL, status: 'enabled', enabled_events: ['checkout.session.completed', 'charge.refunded'] }
    const plan = planWebhook([other, partial])
    expect(plan).toMatchObject({ op: 'update', id: 'we_1' })
    expect(plan.missing).toHaveLength(WEBHOOK_EVENTS.length - 1)
    expect(plan.events).toEqual(expect.arrayContaining([...WEBHOOK_EVENTS, 'charge.refunded']))
    expect(planWebhook([{ ...partial, enabled_events: [...WEBHOOK_EVENTS] }]).op).toBe('none')
    expect(planWebhook([{ ...partial, enabled_events: ['*'] }]).op).toBe('none')
    expect(planWebhook([partial, { ...partial, id: 'we_2' }]).op).toBe('blocked')
  })
  it('explains a refused permission of a restricted key without leaking the key', () => {
    expect(explainStripeError({ type: 'StripePermissionError', message: 'rk_live_abc123 lacks rak_product_write' }, 'Products')).toMatch(/no permission for "Products"/)
    expect(explainStripeError({ statusCode: 403 }, 'Webhook endpoints')).toMatch(/no permission for "Webhook endpoints"/)
    expect(explainStripeError({ message: 'Invalid API Key provided: sk_live_abc123' }, 'Account')).not.toMatch(/sk_live_abc123/)
  })
  it('documents the permissions a restricted key needs', () => {
    const src = readFileSync(new URL('../scripts/production/stripe-live.mjs', import.meta.url), 'utf8')
    for (const r of ['Account (read)', 'Products (write)', 'Prices (write)', 'Customer portal (write)', 'Webhook endpoints (write)']) expect(src).toContain(r)
  })
})

// ---- behaviour against a simulated Stripe (no network, no key): every write is recorded
type Price = { id: string; product: string; currency: string; type: string; unit_amount: number; recurring: { interval: string; interval_count: number } | null }
function fakeStripe(opts: { charges?: boolean; products?: { id: string; metadata: Record<string, string> }[]; prices?: Record<string, Price>; portal?: boolean; hooks?: { id: string; url: string; status: string; enabled_events: string[] }[] }) {
  const writes: string[] = []
  const iter = <T,>(items: T[]) => ({ async *[Symbol.asyncIterator]() { yield* items } })
  const products = (opts.products ?? []).map((p) => ({ active: true, ...p }))
  const prices: Record<string, Price> = { ...(opts.prices ?? {}) }
  let n = 0
  const stripe = {
    accounts: { retrieve: async () => ({ charges_enabled: opts.charges ?? true, payouts_enabled: true, country: 'US' }) },
    products: {
      list: () => iter(products),
      create: async (b: { metadata: Record<string, string> }) => { writes.push(`products.create:${b.metadata.businessai_plan}`); const p = { id: `prod_new_${++n}`, active: true, ...b }; products.push(p); return p },
    },
    prices: {
      list: async (q: { lookup_keys: string[] }) => ({ data: prices[q.lookup_keys[0]] ? [prices[q.lookup_keys[0]]] : [] }),
      create: async (b: Price & { lookup_key: string }) => { writes.push(`prices.create:${b.lookup_key}`); const pr = { ...b, id: `price_new_${++n}`, type: 'recurring' }; prices[b.lookup_key] = pr; return pr },
    },
    billingPortal: { configurations: {
      list: async () => ({ data: opts.portal ? [{ id: 'bpc_1' }] : [] }),
      update: async () => { writes.push('portal.update'); return {} },
      create: async () => { writes.push('portal.create'); return {} },
    } },
    webhookEndpoints: {
      list: () => iter(opts.hooks ?? []),
      update: async (id: string) => { writes.push(`webhook.update:${id}`); return {} },
      create: async () => { writes.push('webhook.create'); return {} },
    },
  }
  return { stripe, writes }
}
const APPLY = { argv: ['--apply'], env: { CONFIRM_STRIPE_LIVE: 'businessai-production' } }
const mk = (plan: string, product: string, extra: Partial<Price> = {}): Price => ({
  id: `price_${plan}`, product, currency: 'usd', type: 'recurring', unit_amount: PLANS.find((p) => p.plan === plan)!.cents,
  recurring: { interval: 'month', interval_count: 1 }, ...extra,
})
const tagged = [
  { id: 'prod_basic', metadata: { businessai_plan: 'basic' } },
  { id: 'prod_pro', metadata: { businessai_plan: 'pro' } },
  { id: 'prod_premium', metadata: { businessai_plan: 'premium' } },
]
const allPrices = () => ({ businessai_basic_monthly: mk('basic', 'prod_basic'), businessai_pro_monthly: mk('pro', 'prod_pro'), businessai_premium_monthly: mk('premium', 'prod_premium') })

describe('stripe-live.mjs behaviour (simulated Stripe)', () => {
  it('charges_enabled=false: --apply stops with zero create/update calls', async () => {
    const { stripe, writes } = fakeStripe({ charges: false })
    const log: string[] = []
    expect(await run({ stripe, ...APPLY, log: (m: string) => log.push(m) })).toBe(1)
    expect(writes).toEqual([])
    expect(log.join('\n')).toMatch(/charges_enabled=false[\s\S]*Nothing was written/)
  })
  it('charges_enabled=true on an empty account: creates 3 products, 3 prices, the portal and one webhook', async () => {
    const { stripe, writes } = fakeStripe({})
    expect(await run({ stripe, ...APPLY, log: () => {} })).toBe(0)
    expect(writes).toEqual([
      'products.create:basic', 'prices.create:businessai_basic_monthly',
      'products.create:pro', 'prices.create:businessai_pro_monthly',
      'products.create:premium', 'prices.create:businessai_premium_monthly',
      'portal.create', 'webhook.create',
    ])
  })
  it('charges_enabled=true with everything in place: reuses all, only updates the portal and completes the same webhook', async () => {
    const hook = { id: 'we_1', url: WEBHOOK_URL, status: 'enabled', enabled_events: ['checkout.session.completed'] }
    const { stripe, writes } = fakeStripe({ products: tagged, prices: allPrices(), portal: true, hooks: [hook] })
    expect(await run({ stripe, ...APPLY, log: () => {} })).toBe(0)
    expect(writes).toEqual(['portal.update', 'webhook.update:we_1'])
  })
  it('plan mode never writes', async () => {
    const { stripe, writes } = fakeStripe({})
    expect(await run({ stripe, argv: [], env: {}, log: () => {} })).toBe(0)
    expect(writes).toEqual([])
  })
  it('a price that belongs to another product stops before the Customer Portal (nothing written)', async () => {
    const prices = { ...allPrices(), businessai_pro_monthly: mk('pro', 'prod_basic') }
    const { stripe, writes } = fakeStripe({ products: tagged, prices, portal: true })
    const log: string[] = []
    expect(await run({ stripe, ...APPLY, log: (m: string) => log.push(m) })).toBe(1)
    expect(writes).toEqual([])
    expect(log.join('\n')).toMatch(/belongs to another product[\s\S]*Customer Portal and webhook were not touched/)
  })
  it('a price in another currency or with another interval stops (nothing written)', async () => {
    for (const bad of [{ currency: 'eur' }, { recurring: { interval: 'year', interval_count: 1 } }, { recurring: { interval: 'month', interval_count: 3 } }, { type: 'one_time', recurring: null }]) {
      const prices = { ...allPrices(), businessai_basic_monthly: mk('basic', 'prod_basic', bad) }
      const { stripe, writes } = fakeStripe({ products: tagged, prices, portal: true })
      expect(await run({ stripe, ...APPLY, log: () => {} }), JSON.stringify(bad)).toBe(1)
      expect(writes, JSON.stringify(bad)).toEqual([])
    }
  })
  it('a different amount is only a warning', () => {
    expect(checkPrice(mk('pro', 'prod_pro', { unit_amount: 4499 }), 'pro', 'prod_pro', 3999)).toMatchObject({ ok: true, warning: expect.stringMatching(/differs from the catalog/) })
    expect(checkPrice(mk('pro', 'prod_pro'), 'pro', null, 3999)).toMatchObject({ ok: false })
  })
})
