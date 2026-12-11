/**
 * External integrations: what each one needs and whether this server has it — SERVER ONLY, presence and shape
 * only. Nothing here calls a provider, so "configured" never means "verified working": the first real call (or the
 * provider's own dashboard) is what confirms it. No value is ever returned, only the NAMES of missing variables.
 * Each check reuses the module's own reader, so this page cannot disagree with what the module itself will do.
 */
import { emailConfig } from '@/lib/email/resend'
import { isStripeConfigured } from '@/lib/env'
import { readAssistantConfig } from '@/lib/assistant/config'
import { readBankingConfig, readOcrConfig } from '@/lib/banking/config'
import { readPosConfig } from '@/lib/pos/config'

type Env = Record<string, string | undefined>
export type IntegrationState = 'configured' | 'sandbox' | 'test_double' | 'missing' | 'invalid' | 'disabled' | 'not_used'
export type Integration = {
  id: string
  area: 'platform' | 'billing' | 'assistant' | 'email' | 'banking' | 'pos' | 'scheduler'
  state: IntegrationState
  /** variable NAMES that are missing or invalid (never values) */
  needs: string[]
  /** what it turns on, and what the app does without it */
  unlocks: [string, string]
  without: [string, string]
  docs: string
}

const set = (env: Env, k: string) => (env[k]?.trim().length ?? 0) > 0
const missing = (env: Env, keys: string[]) => keys.filter((k) => !set(env, k))
const isLocal = (url: string | undefined) => !!url && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(url.trim())

export function integrationReadiness(env: Env = process.env): Integration[] {
  const out: Integration[] = []

  out.push({ id: 'supabase_service', area: 'platform', docs: 'docs/ENVIRONMENTS.md',
    state: set(env, 'SUPABASE_SERVICE_ROLE_KEY') && set(env, 'NEXT_PUBLIC_SUPABASE_URL') ? 'configured' : 'missing',
    needs: missing(env, ['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']),
    unlocks: ['Webhooks de Stripe, programador y tareas de servidor', 'Stripe webhooks, scheduler and server jobs'],
    without: ['Los webhooks y el programador responden «no configurado»; la app con sesión funciona igual', 'Webhooks and the scheduler answer “not configured”; the signed-in app works the same'] })

  const stripeOk = isStripeConfigured(env)
  out.push({ id: 'stripe', area: 'billing', docs: 'docs/BILLING.md',
    state: stripeOk ? (set(env, 'STRIPE_WEBHOOK_SECRET') ? 'configured' : 'invalid') : set(env, 'STRIPE_SECRET_KEY') ? 'invalid' : 'missing',
    needs: stripeOk ? missing(env, ['STRIPE_WEBHOOK_SECRET']) : set(env, 'STRIPE_SECRET_KEY') ? ['STRIPE_SECRET_KEY', 'NEXT_PUBLIC_APP_URL'] : missing(env, ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'NEXT_PUBLIC_APP_URL']),
    unlocks: ['Suscripciones, cambio de plan y portal de facturación', 'Subscriptions, plan changes and the billing portal'],
    without: ['Los planes no se pueden comprar ni cambiar; nada se cobra', 'Plans cannot be bought or changed; nothing is charged'] })

  const ai = readAssistantConfig(env)
  out.push({ id: 'anthropic', area: 'assistant', docs: 'docs/ASSISTANT.md',
    state: ai.configured ? (ai.testDouble ? 'test_double' : 'configured') : ai.reason === 'disabled' ? 'disabled' : ai.reason === 'missing_key' || ai.reason === 'missing_server_key' || ai.reason === 'spend_guard_unavailable' ? 'missing' : 'invalid',
    needs: ai.configured ? [] : ai.reason === 'missing_key' ? ['ANTHROPIC_API_KEY', ...missing(env, ['ASSISTANT_SERVER_KEYS'])] : ai.reason === 'missing_server_key' ? ['ASSISTANT_SERVER_KEYS']
      : ai.reason === 'invalid_model' ? ['ASSISTANT_MODEL'] : ai.reason === 'invalid_base_url' ? ['ANTHROPIC_BASE_URL'] : ai.reason === 'spend_guard_unavailable' ? missing(env, ['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']) : [],
    unlocks: ['El asistente central (lecturas, propuestas y voz)', 'The central assistant (reads, proposals and voice)'],
    without: ['El asistente se muestra como no disponible; el resto de la app funciona', 'The assistant shows as unavailable; the rest of the app works'] })

  const mail = emailConfig(env)
  out.push({ id: 'resend', area: 'email', docs: 'docs/SCHEDULER.md',
    state: mail ? (isLocal(env.RESEND_BASE_URL) ? 'test_double' : 'configured') : set(env, 'RESEND_API_KEY') || set(env, 'EMAIL_FROM') ? 'invalid' : 'missing',
    needs: mail ? [] : set(env, 'RESEND_API_KEY') || set(env, 'EMAIL_FROM') ? ['RESEND_API_KEY', 'EMAIL_FROM'].filter((k) => !set(env, k) || k === 'RESEND_API_KEY') : ['RESEND_API_KEY', 'EMAIL_FROM'],
    unlocks: ['Envío de documentos y recordatorios de cobro por correo', 'Sending documents and collection reminders by e-mail'],
    without: ['Nada se envía ni se marca enviado; los recordatorios quedan preparados para enviar a mano', 'Nothing is sent or marked sent; reminders stay prepared to send by hand'] })

  out.push({ id: 'scheduler', area: 'scheduler', docs: 'docs/SCHEDULER.md',
    state: (env.CRON_SECRET?.trim().length ?? 0) >= 32 ? 'configured' : set(env, 'CRON_SECRET') ? 'invalid' : 'missing',
    needs: (env.CRON_SECRET?.trim().length ?? 0) >= 32 ? [] : ['CRON_SECRET'],
    unlocks: ['Tareas automáticas: gastos recurrentes, cobros, facturas vencidas', 'Automatic tasks: recurring expenses, collections, overdue invoices'],
    without: ['/api/cron/run rechaza toda llamada; las tareas se pueden ejecutar a mano', '/api/cron/run refuses every call; tasks can be run by hand'] })

  const bank = readBankingConfig(env)
  out.push({ id: 'plaid', area: 'banking', docs: 'docs/BANKING.md',
    state: bank.configured ? (isLocal(env.PLAID_BASE_URL) ? 'test_double' : bank.environment === 'sandbox' ? 'sandbox' : 'configured') : bank.reason === 'disabled' ? 'disabled'
      : bank.reason === 'invalid_base_url' || bank.reason === 'sandbox_in_production' ? 'invalid' : 'missing',
    needs: bank.configured ? [] : bank.reason === 'missing_credentials' ? missing(env, ['PLAID_CLIENT_ID', 'PLAID_SECRET', 'BANK_SERVER_KEYS', 'BANK_TOKEN_KEYS'])
      : bank.reason === 'missing_server_key' ? missing(env, ['BANK_SERVER_KEYS', 'BANK_TOKEN_KEYS']) : bank.reason === 'missing_token_key' ? ['BANK_TOKEN_KEYS'] : bank.reason === 'invalid_base_url' ? ['PLAID_BASE_URL']
      : bank.reason === 'sandbox_in_production' ? ['PLAID_ENV'] : [],
    unlocks: ['Conectar cuentas bancarias y traer movimientos', 'Connecting bank accounts and pulling transactions'],
    without: ['Los estados de cuenta se importan por archivo (CSV / OFX); la conciliación funciona igual', 'Statements are imported by file (CSV / OFX); reconciliation works the same'] })

  const ocr = readOcrConfig(env)
  out.push({ id: 'azure_ocr', area: 'banking', docs: 'docs/BANKING.md',
    state: ocr.configured ? (ocr.testDouble ? 'test_double' : 'configured') : ocr.reason === 'none' ? 'not_used' : ocr.reason === 'invalid_endpoint' ? 'invalid' : 'missing',
    needs: ocr.configured || ocr.reason === 'none' ? [] : missing(env, ['AZURE_DOCINTEL_ENDPOINT', 'AZURE_DOCINTEL_KEY']).concat(ocr.reason === 'invalid_endpoint' ? ['AZURE_DOCINTEL_ENDPOINT'] : []),
    unlocks: ['Lectura automática de recibos', 'Automatic receipt reading'],
    without: ['Los recibos se guardan y se capturan a mano', 'Receipts are stored and entered by hand'] })

  const pos = readPosConfig(env)
  const core = pos.core ? [] : missing(env, ['POS_SERVER_KEYS', 'POS_TOKEN_KEYS']).length ? missing(env, ['POS_SERVER_KEYS', 'POS_TOKEN_KEYS']) : ['POS_SERVER_KEYS', 'POS_TOKEN_KEYS']
  const posItem = (id: string, ok: boolean, keys: string[], double: boolean, name: [string, string], extra: Partial<Pick<Integration, 'state' | 'needs'>> = {}): Integration => ({ id, area: 'pos', docs: 'docs/POS.md',
    state: ok ? (double ? 'test_double' : 'configured') : 'missing', needs: ok ? [] : [...core, ...missing(env, keys)], ...extra,
    unlocks: [`Ventas y devoluciones de ${name[0]} al inventario y la contabilidad`, `${name[1]} sales and refunds into inventory and accounting`],
    without: ['La caja propia de BusinessAI y la importación CSV funcionan igual', 'BusinessAI’s own register and CSV import work the same'] })
  const sq = pos.square
  out.push(posItem('square', sq.configured, ['SQUARE_APPLICATION_ID', 'SQUARE_APPLICATION_SECRET', 'SQUARE_WEBHOOK_SIGNATURE_KEY'], sq.configured && sq.environment === 'test_double', ['Square', 'Square'],
    sq.configured && sq.environment === 'sandbox' ? { state: 'sandbox' } : !sq.configured && sq.reason === 'sandbox_in_production' ? { state: 'invalid', needs: ['SQUARE_ENV'] } : {}))
  out.push(posItem('shopify', !!pos.shopifySecret, ['SHOPIFY_API_SECRET'], !!pos.shopifyBase && isLocal(pos.shopifyBase), ['Shopify', 'Shopify']))
  out.push(posItem('clover', !!pos.clover, ['CLOVER_WEBHOOK_AUTH_CODE'], !!pos.clover?.testDouble, ['Clover', 'Clover']))
  out.push(posItem('lightspeed', !!pos.lightspeedSecret, ['LIGHTSPEED_CLIENT_SECRET'], !!pos.lightspeedBase && isLocal(pos.lightspeedBase), ['Lightspeed', 'Lightspeed']))
  for (const x of out) x.needs = [...new Set(x.needs)]
  return out
}

export const INTEGRATION_NAMES: Record<string, string> = {
  supabase_service: 'Supabase (service role)', stripe: 'Stripe', anthropic: 'Anthropic (Claude)', resend: 'Resend', scheduler: 'Cron',
  plaid: 'Plaid', azure_ocr: 'Azure Document Intelligence', square: 'Square', shopify: 'Shopify', clover: 'Clover', lightspeed: 'Lightspeed',
}
