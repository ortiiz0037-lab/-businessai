#!/usr/bin/env node
/**
 * Stripe LIVE for BusinessAI Production (https://mybusinessai.site). Same objects as scripts/stripe-setup-test.mjs
 * (verified end to end in TEST mode: 25/25), in LIVE mode, with the Production webhook.
 *
 *   (default)  PLAN — READ-ONLY: account status (charges_enabled), and per plan whether the product and the price
 *              (lookup key businessai_<plan>_monthly) exist, the default Customer Portal, the webhook endpoint for the
 *              Production URL and its missing events — and exactly what --apply would do. Writes nothing.
 *   --apply    refuses unless the account has charges_enabled. Then, idempotently:
 *              · product: reuses the active product with metadata businessai_plan=<plan>; creates it only if none
 *                exists; stops if there is more than one (ambiguous: resolve in the Dashboard);
 *              · price: reuses the active price with the lookup key, after checking it belongs to that plan's product
 *                and is USD and monthly (any mismatch STOPS before the Customer Portal; a different amount is only a
 *                warning); never changes an existing price (immutable);
 *              · Customer Portal: updates the default configuration (or creates it);
 *              · webhook https://mybusinessai.site/api/stripe/webhook: if it exists, ADDS the missing events to that
 *                same endpoint (never a second endpoint); creates it only if none exists; stops if there are several.
 *              Needs CONFIRM_STRIPE_LIVE=businessai-production. Creating these objects charges nobody.
 * The webhook signing secret is NEVER printed: reveal it in Stripe → Developers → Webhooks and store it as
 * STRIPE_WEBHOOK_SECRET in Vercel Production yourself.
 *
 * KEY PERMISSIONS (docs/LAUNCH_RUNBOOK.md §5): a secret key sk_live_… can do everything. A restricted key rk_live_…
 * works only with ALL of these, otherwise the script stops naming the resource that was refused:
 *   plan:   Account (read)*, Products (read), Prices (read), Customer portal (read), Webhook endpoints (read)
 *   apply:  Account (read)*, Products (write), Prices (write), Customer portal (write), Webhook endpoints (write)
 *   * Account read is needed to check charges_enabled.
 * Use this setup key only for this script, then revoke it; the app's runtime key in Vercel is a separate key.
 *
 * Env: STRIPE_SECRET_KEY (sk_live_… / rk_live_…), [CONFIRM_STRIPE_LIVE].
 * Flags: [--basic <cents>] [--pro <cents>] [--premium <cents>] (default: the list prices of src/lib/billing/catalog.ts)
 */
export const PRODUCTION_ORIGIN = 'https://mybusinessai.site'
export const WEBHOOK_URL = `${PRODUCTION_ORIGIN}/api/stripe/webhook`
/** Exactly the events handled by src/lib/billing/webhook.ts (docs/BILLING.md §2); a test keeps them equal. */
export const WEBHOOK_EVENTS = [
  'checkout.session.completed',
  'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted',
  'customer.subscription.paused', 'customer.subscription.resumed', 'customer.subscription.trial_will_end',
  'invoice.paid', 'invoice.payment_failed', 'invoice.payment_action_required',
]
/** Same plans, names and list prices (cents, USD / month) as PLAN_CATALOG; a test keeps them equal. */
export const PLANS = [
  { plan: 'basic', name: 'BusinessAI Básico', cents: 1999 },
  { plan: 'pro', name: 'BusinessAI Pro', cents: 3999 },
  { plan: 'premium', name: 'BusinessAI Premium', cents: 5999 },
]
export const lookupKey = (plan) => `businessai_${plan}_monthly`
export const PORTAL_FEATURES = (products) => ({
  customer_update: { enabled: true, allowed_updates: ['email', 'address', 'name'] },
  invoice_history: { enabled: true },
  payment_method_update: { enabled: true },
  subscription_cancel: { enabled: true, mode: 'at_period_end' },
  subscription_update: { enabled: true, default_allowed_updates: ['price'], proration_behavior: 'create_prorations', products },
})
/** The Stripe resource each step needs (for the permission message). */
export const RESOURCES = {
  account: 'Account', products: 'Products', prices: 'Prices', portal: 'Customer portal', webhooks: 'Webhook endpoints',
}

/** Only a LIVE secret or restricted key (pure). */
export function checkLiveKey(key) {
  if (/^(sk|rk)_test_/.test(key ?? '')) return 'STRIPE_SECRET_KEY is a TEST key: use scripts/stripe-setup-test.mjs for test mode'
  if (!/^(sk|rk)_live_/.test(key ?? '')) return 'STRIPE_SECRET_KEY must be a LIVE key (sk_live_… / rk_live_…)'
  return null
}
/** Apply needs the flag AND the typed confirmation (pure). */
export function applyAllowed(argv, env) {
  return argv.includes('--apply') && env.CONFIRM_STRIPE_LIVE === 'businessai-production'
}
/** Amounts from flags, defaulting to the catalog list prices (pure). */
export function amountsFrom(argv) {
  const arg = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined }
  const out = {}
  for (const p of PLANS) {
    const raw = arg(p.plan) ?? String(p.cents)
    if (!/^\d+$/.test(raw) || Number(raw) < 50) throw new Error(`--${p.plan} must be an amount in cents (>= 50)`)
    out[p.plan] = Number(raw)
  }
  return out
}
/** The one active product of a plan: { op: 'reuse', product } | { op: 'create' } | { op: 'blocked', reason } (pure). */
export function pickProduct(products, plan) {
  const mine = products.filter((p) => p.active !== false && p.metadata?.businessai_plan === plan)
  if (mine.length > 1) return { op: 'blocked', reason: `${mine.length} active products have metadata businessai_plan=${plan}: keep one in the Dashboard` }
  return mine.length ? { op: 'reuse', product: mine[0] } : { op: 'create' }
}
/** What to do with the Production webhook endpoint(s) (pure). */
export function planWebhook(endpoints) {
  const mine = endpoints.filter((h) => h.url === WEBHOOK_URL)
  if (mine.length > 1) return { op: 'blocked', reason: `${mine.length} webhook endpoints point to ${WEBHOOK_URL}: keep one in the Dashboard` }
  if (!mine.length) return { op: 'create', events: [...WEBHOOK_EVENTS] }
  const h = mine[0]
  if ((h.enabled_events ?? []).includes('*')) return { op: 'none', id: h.id, status: h.status }
  const missing = WEBHOOK_EVENTS.filter((e) => !(h.enabled_events ?? []).includes(e))
  if (!missing.length) return { op: 'none', id: h.id, status: h.status }
  // keep every event already enabled (the owner may have added more) and add the missing ones
  return { op: 'update', id: h.id, status: h.status, missing, events: [...new Set([...(h.enabled_events ?? []), ...WEBHOOK_EVENTS])] }
}
/** Readable message for a refused permission or another Stripe error; never contains the key (pure). */
export function explainStripeError(err, resource) {
  const code = err?.type ?? err?.code ?? ''
  const status = err?.statusCode ?? err?.raw?.statusCode
  const redact = (s) => String(s ?? '').replace(/(sk|rk)_(live|test)_[A-Za-z0-9]+/g, '[key]')
  if (code === 'StripePermissionError' || status === 403) {
    return `the key has no permission for "${resource}" (restricted key?). Give it the permissions listed in docs/LAUNCH_RUNBOOK.md §5 or use the account's secret key. Nothing else was attempted.`
  }
  return `${resource}: ${redact(err?.message) || 'Stripe error'}`
}

/** Is an existing price (found by lookup key) the right one for the plan? (pure)
 *  { ok: true, warning? } | { ok: false, reason } — productId is the plan's product (metadata businessai_plan). */
export function checkPrice(price, plan, productId, expectedCents) {
  const priceProduct = typeof price.product === 'string' ? price.product : price.product?.id
  if (!productId) return { ok: false, reason: `${plan}: price ${lookupKey(plan)} exists but no active product has metadata businessai_plan=${plan}` }
  if (priceProduct !== productId) return { ok: false, reason: `${plan}: price ${lookupKey(plan)} belongs to another product (${priceProduct}), not the ${plan} product (${productId})` }
  if (price.currency !== 'usd') return { ok: false, reason: `${plan}: price ${lookupKey(plan)} is in ${String(price.currency).toUpperCase()}, expected USD` }
  if (price.type !== 'recurring' || price.recurring?.interval !== 'month' || (price.recurring?.interval_count ?? 1) !== 1) {
    return { ok: false, reason: `${plan}: price ${lookupKey(plan)} is not monthly recurring (${price.recurring ? `every ${price.recurring.interval_count ?? 1} ${price.recurring.interval}` : price.type})` }
  }
  return price.unit_amount !== expectedCents
    ? { ok: true, warning: `${plan}: price amount ${price.unit_amount} differs from the catalog ${expectedCents}; left unchanged (prices are immutable)` }
    : { ok: true }
}

/** The whole procedure against a Stripe client (real or simulated). Returns the exit code; never exits itself. */
export async function run({ stripe, argv, env, log = console.log }) {
  const apply = argv.includes('--apply')
  if (apply && !applyAllowed(argv, env)) throw new Error('--apply also needs CONFIRM_STRIPE_LIVE=businessai-production')
  const amounts = amountsFrom(argv)
  const step = async (resource, fn) => {
    try { return await fn() } catch (e) { throw new Error(explainStripeError(e, resource)) }
  }

  // 1. account: charges must be enabled before anything is created
  const account = await step(RESOURCES.account, () => stripe.accounts.retrieve())
  log(`Account: charges_enabled=${account.charges_enabled} · payouts_enabled=${account.payouts_enabled} · country=${account.country}`)
  if (!account.charges_enabled) {
    log('STOP — this LIVE account cannot charge yet (charges_enabled=false): finish the activation in Stripe → Settings → Account details.')
    if (apply) { log('Nothing was written.'); return 1 }
  }

  // 2. one product + one monthly price per plan, reused when they exist
  const allProducts = await step(RESOURCES.products, async () => {
    const out = []; for await (const p of stripe.products.list({ active: true, limit: 100 })) out.push(p); return out
  })
  const linked = []
  const blocked = []
  for (const p of PLANS) {
    const prod = pickProduct(allProducts, p.plan)
    if (prod.op === 'blocked') throw new Error(prod.reason)
    let price = (await step(RESOURCES.prices, () => stripe.prices.list({ lookup_keys: [lookupKey(p.plan)], active: true, limit: 1 }))).data[0]
    const prodLine = prod.op === 'reuse' ? 'product exists' : 'product missing'
    if (price) {
      const verdict = checkPrice(price, p.plan, prod.op === 'reuse' ? prod.product.id : null, amounts[p.plan])
      if (!verdict.ok) { blocked.push(verdict.reason); log(`STOP — ${verdict.reason}`); continue }
      log(`= ${p.plan}: ${prodLine}; price exists (${price.unit_amount} ${price.currency}/month)`)
      if (verdict.warning) log(`WARNING — ${verdict.warning}`)
    } else if (!apply) {
      log(`+ ${p.plan}: ${prod.op === 'reuse' ? 'would reuse the existing product' : `would create product "${p.name}"`} and a ${amounts[p.plan]} usd / month price (${lookupKey(p.plan)})`)
      continue
    } else {
      const product = prod.op === 'reuse' ? prod.product
        : await step(RESOURCES.products, () => stripe.products.create({ name: p.name, metadata: { businessai_plan: p.plan } }))
      price = await step(RESOURCES.prices, () => stripe.prices.create({ product: product.id, currency: 'usd', unit_amount: amounts[p.plan], recurring: { interval: 'month' }, lookup_key: lookupKey(p.plan), metadata: { businessai_plan: p.plan } }))
      log(`+ ${p.plan}: ${prod.op === 'reuse' ? 'reused product' : 'created product'}; created price (${price.unit_amount} usd / month)`)
    }
    linked.push({ product: typeof price.product === 'string' ? price.product : price.product.id, prices: [price.id] })
  }

  if (blocked.length) {
    log(`STOPPED — ${blocked.length} existing price(s) do not match their plan: fix them in the Dashboard (archive the wrong price, then run again). Customer Portal and webhook were not touched.`)
    return 1
  }

  // 3. Customer Portal (default configuration)
  const portal = (await step(RESOURCES.portal, () => stripe.billingPortal.configurations.list({ is_default: true, limit: 1 }))).data[0]
  if (!apply) log(portal ? '= portal: default configuration exists (would be updated with the plan switch list)' : '+ portal: would be created (card, plan switch, invoices, cancel at period end)')
  else if (linked.length === PLANS.length) {
    await step(RESOURCES.portal, () => portal
      ? stripe.billingPortal.configurations.update(portal.id, { features: PORTAL_FEATURES(linked) })
      : stripe.billingPortal.configurations.create({ features: PORTAL_FEATURES(linked) }))
    log(`${portal ? '=' : '+'} portal: default configuration ${portal ? 'updated' : 'created'}`)
  }

  // 4. webhook: one endpoint for the Production URL, completed with the missing events
  const endpoints = await step(RESOURCES.webhooks, async () => {
    const out = []; for await (const h of stripe.webhookEndpoints.list({ limit: 100 })) out.push(h); return out
  })
  const hook = planWebhook(endpoints)
  if (hook.op === 'blocked') throw new Error(hook.reason)
  if (hook.op === 'none') log(`= webhook ${WEBHOOK_URL}: exists (${hook.status}) with every event`)
  else if (hook.op === 'update' && !apply) log(`~ webhook ${WEBHOOK_URL}: exists (${hook.status}); would ADD to it: ${hook.missing.join(', ')}`)
  else if (hook.op === 'create' && !apply) log(`+ webhook: would create ${WEBHOOK_URL} with ${WEBHOOK_EVENTS.length} events`)
  else if (hook.op === 'update') {
    await step(RESOURCES.webhooks, () => stripe.webhookEndpoints.update(hook.id, { enabled_events: hook.events }))
    log(`~ webhook ${WEBHOOK_URL}: added ${hook.missing.join(', ')} (same endpoint, same signing secret)`)
  } else {
    await step(RESOURCES.webhooks, () => stripe.webhookEndpoints.create({ url: WEBHOOK_URL, enabled_events: hook.events, description: 'BusinessAI Production' }))
    log(`+ webhook: created ${WEBHOOK_URL}. Reveal its signing secret in Stripe → Developers → Webhooks and store it as STRIPE_WEBHOOK_SECRET in Vercel Production (never printed here).`)
  }
  log(apply ? 'Done (LIVE mode). No customer was charged.' : 'PLAN ONLY — nothing was written.')
  return 0
}

async function main() {
  const env = process.env
  const bad = checkLiveKey(env.STRIPE_SECRET_KEY); if (bad) throw new Error(bad)
  const { default: Stripe } = await import('stripe')
  process.exitCode = await run({ stripe: new Stripe(env.STRIPE_SECRET_KEY), argv: process.argv.slice(2), env })
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(`ERROR: ${String(e.message).replace(/(sk|rk)_(live|test)_[A-Za-z0-9]+/g, '[key]')}`); process.exit(1) })
