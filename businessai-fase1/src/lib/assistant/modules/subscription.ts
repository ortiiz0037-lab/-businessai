/**
 * Subscription (0010 / 0011 / 0016 / 0017): plan, status, period, usage and plan features — READ ONLY.
 * (SERVER ONLY; rules in src/lib/assistant/tools.ts.) The same functions as the billing screen: company_billing_state,
 * company_usage and company_feature. Changing the plan, paying or cancelling happens only on /billing (Stripe).
 */
import { z } from 'zod'
import { fetchBillingState } from '@/lib/billing/state'
import { fetchUsage } from '@/lib/billing/usage'
import { featureAccess, type PlanFeature } from '@/lib/billing/features'
import { def, fail, out } from '@/lib/assistant/kit'

const FEATURES: PlanFeature[] = ['branches', 'employees', 'time_clock', 'payroll']

export const subscriptionStatus = def({
  name: 'get_subscription_status',
  description: 'The company\'s BusinessAI subscription (the billing screen): status (none, trialing, active, past_due, canceled…), plan, whether records can be created, trial end, current period, cancellation at period end, last failed payment, usage of the plan limits (clients, documents this period, users: used / allowed / percent) and the plan features (branches, employees, time clock, payroll: available, used / allowed). Read only: plans and payments are changed only on /billing.',
  schema: z.object({}).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['billing.view'],
  async run(ctx) {
    const [st, usage, ...features] = await Promise.all([
      fetchBillingState(ctx.supabase, ctx.companyId), fetchUsage(ctx.supabase, ctx.companyId), ...FEATURES.map((f) => featureAccess(ctx.supabase, ctx.companyId, f)),
    ])
    if (!st) fail('data_unavailable')
    const d = (v: string | null) => (v ? v.slice(0, 10) : null)
    return out({
      status: st.state, plan: st.plan_name ?? st.plan, can_create_records: st.can_write, trial_eligible: st.trial_eligible, trial_ends: d(st.trial_ends_at),
      period_start: d(st.current_period_start), period_end: d(st.current_period_end), cancels_at_period_end: st.cancel_at_period_end === true,
      last_payment_failed: d(st.last_payment_failed_at),
      usage: usage.map((u) => ({ metric: u.metric, used: Number(u.used), allowed: u.max_allowed, percent: u.percent === null ? null : (Math.round(Number(u.percent) * 10) / 10).toFixed(1), level: u.level })),
      features: FEATURES.map((f, i) => ({ feature: f, available: features[i].available, feature_used: features[i].used, feature_allowed: features[i].maxAllowed })),
      link: '/billing',
    }, { status: 'text', plan: 'text', can_create_records: 'text', trial_eligible: 'text', trial_ends: 'date', period_start: 'date', period_end: 'date', cancels_at_period_end: 'text',
      last_payment_failed: 'date', metric: 'text', used: 'count', allowed: 'count', percent: 'percent', level: 'text', feature: 'text', available: 'text', feature_used: 'count', feature_allowed: 'count' },
    { source: 'company_billing_state + company_usage + company_feature', complete: true })
  },
})
