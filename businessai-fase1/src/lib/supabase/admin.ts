import { createClient } from '@supabase/supabase-js'
import { getServiceRoleConfig } from '@/lib/env'

/**
 * Service-role client: bypasses RLS. SERVER ONLY, and only for writes users must not make: billing
 * (company_subscriptions, stripe_events) and the scheduler pass (/api/cron/run, CRON_SECRET; its functions
 * refuse any signed-in user).
 */
export function createAdminClient() {
  const { url, key } = getServiceRoleConfig()
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
}
