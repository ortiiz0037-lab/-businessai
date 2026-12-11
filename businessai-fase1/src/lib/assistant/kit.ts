/**
 * Shared kit of the assistant's tools (SERVER ONLY): the access model, the tool definition helper and the typed
 * output helpers used by every module in src/lib/assistant/modules. The rules every tool follows are written at
 * the top of src/lib/assistant/tools.ts.
 */
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Locale } from '@/lib/i18n/app'
import { toCents } from '@/lib/finance/money'
import { centsToDecimal, type FactStore, type Kind, type ToolOutput } from '@/lib/intelligence/facts'
import type { Tier } from '@/lib/intelligence/types'

export const PERMISSION_KEYS = ['clients.view', 'clients.create', 'documents.view', 'documents.create', 'documents.edit', 'payments.view', 'payments.record',
  'receivables.view', 'payables.view', 'payables.create', 'accounting.view', 'bank.view', 'studio.view', 'studio.edit', 'studio.issue',
  'crm.view', 'crm.manage', 'catalog.view', 'catalog.manage', 'payables.pay',
  // Phase 2 (read tools): inventory, POS, payroll, team, subscription
  'inventory.view', 'inventory.approve', 'pos.view', 'payroll.view', 'members.view', 'members.invite', 'billing.view',
  // Phase 3 (level-3 writes)
  'clients.edit',
  // operations (draft 0049): inventory, workforce and payables actions
  'inventory.operate', 'workforce.manage', 'payables.manage'] as const
export type PermissionKey = (typeof PERMISSION_KEYS)[number]
export type Access = { perms: Record<PermissionKey, boolean>; workforce: { manages: boolean; supervisedDepartments: string[]; directReports?: number }; features: { employees: boolean; timeClock: boolean; payroll?: boolean; assistantWrites?: boolean; kinds?: string[] } }
/** Manages the workforce or supervises someone (a department or direct reports, 0033). */
export const supervises = (a: Access) => a.workforce.manages || a.workforce.supervisedDepartments.length > 0 || (a.workforce.directReports ?? 0) > 0

export type ToolContext = {
  supabase: SupabaseClient; companyId: string; userId: string; locale: Locale; today: string; turnId: string
  access: Access; currency: string; facts: FactStore
}
export type ToolDef = {
  name: string
  description: string
  schema: z.ZodObject
  minTier: Tier
  allowed: (a: Access) => boolean
  run: (ctx: ToolContext, input: never) => Promise<ToolOutput>
}
export const def = <S extends z.ZodObject>(d: { name: string; description: string; schema: S; minTier: Tier; allowed: (a: Access) => boolean; run: (ctx: ToolContext, input: z.infer<S>) => Promise<ToolOutput> }) => d as unknown as ToolDef

/** The caller's permissions, plan features and workforce scope in ONE call (0030 assistant_access). */
export async function loadAccess(supabase: SupabaseClient, companyId: string, userId?: string): Promise<Access> {
  const [{ data, error }, direct, payrollFeature, writes, kinds] = await Promise.all([
    supabase.rpc('assistant_access', { target: companyId, keys: [...PERMISSION_KEYS] }),
    // direct reports (0033): RLS returns only employees this user may see
    userId ? supabase.from('employees').select('id', { count: 'exact', head: true }).eq('company_id', companyId).eq('supervisor_user_id', userId) : Promise.resolve({ count: 0, error: null }),
    // payroll is a plan feature (0017 / 0034): the same answer the payroll screen uses
    supabase.rpc('company_feature', { target: companyId, feature: 'payroll' }),
    // levels 3 / 4 exist only where draft 0047 is applied (its e-mail log is the marker): elsewhere their tools are not offered
    supabase.from('document_emails').select('id', { head: true }).eq('company_id', companyId).limit(1),
    // the action kinds registered in the database (draft 0049): a proposing tool is offered only where its kind exists
    supabase.rpc('assistant_enabled_kinds'),
  ])
  const j = (error ? null : data) as { perms?: Record<string, boolean>; features?: { employees?: boolean; time_clock?: boolean }; workforce?: { manages?: boolean; supervised?: string[] } } | null
  return {
    perms: Object.fromEntries(PERMISSION_KEYS.map((k) => [k, j?.perms?.[k] === true])) as Access['perms'],
    workforce: { manages: j?.workforce?.manages === true, supervisedDepartments: Array.isArray(j?.workforce?.supervised) ? j!.workforce!.supervised! : [],
      directReports: direct.error ? 0 : direct.count ?? 0 },
    features: { employees: j?.features?.employees === true, timeClock: j?.features?.time_clock === true,
      payroll: !payrollFeature.error && ((Array.isArray(payrollFeature.data) ? payrollFeature.data[0] : payrollFeature.data) as { available?: boolean } | null)?.available === true,
      assistantWrites: !writes.error,
      kinds: !kinds.error && Array.isArray(kinds.data) ? (kinds.data as string[]) : [] },
  }
}

// ------------------------------------------------------------- helpers
export const DAY = /^\d{4}-\d{2}-\d{2}$/
export const uuid = z.uuid()
export const limit = z.number().int().min(1).max(50).optional()
export const cap = (n: number | undefined, d = 20) => Math.min(Math.max(n ?? d, 1), 50)
export const money = (c: bigint | number | string | null | undefined) => centsToDecimal(toCents(c ?? 0))
/** documents.total / payments.amount are numeric(12,2): read as text → exact cents */
export const numericToCents = (v: number | string | null | undefined): bigint => {
  const s = typeof v === 'number' ? v.toFixed(2) : String(v ?? '0')
  const m = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(s.trim())
  if (!m) throw new ToolError('bad_amount')
  const c = BigInt(m[2]) * 100n + BigInt((m[3] ?? '').padEnd(2, '0') || '0')
  return m[1] ? -c : c
}
export const monthStart = (d: string) => `${d.slice(0, 7)}-01`
export const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000)
/** Puerto Rico has no daylight saving time: the offset is fixed at UTC−4. */
export const PR = '-04:00'
export class ToolError extends Error { constructor(readonly code: string) { super(code) } }
export function fail(code: string): never { throw new ToolError(code) }
export const dbFail = (error: { code?: string; message?: string } | null) => { if (error) fail(/FORBIDDEN|permission denied/i.test(error.message ?? '') ? 'forbidden' : 'data_unavailable') }
/** A stock quantity (numeric in SQL) as an exact decimal string with at most 3 decimals ('quantity' kind). */
export const qty = (v: number | string | null | undefined) => {
  const n = Number(v ?? 0)
  if (!Number.isFinite(n)) return '0'
  return (Math.round(n * 1000) / 1000).toFixed(3).replace(/\.?0+$/, '') || '0'
}
export const term = (s: string | undefined) => (s ?? '').replace(/[%_,()\\*.:]/g, ' ').trim()
/** Proposes a confirmed action of any level (the database enforces level, permissions, before / after, review). */
export async function propose(ctx: ToolContext, kind: string, summary: string, payload: Record<string, unknown>): Promise<string> {
  const { data, error } = await ctx.supabase.rpc('assistant_propose', { turn: ctx.turnId, act_kind: kind, act_summary: summary.slice(0, 400), act_payload: payload })
  if (error) {
    const m = `${error.message} ${error.hint ?? ''}`
    fail(/FORBIDDEN/.test(m) ? 'forbidden' : /too_many_pending/.test(m) ? 'too_many_pending_actions' : /level_not_enabled|kind/.test(m) ? 'action_not_enabled' : 'proposal_failed')
  }
  return data as string
}
/** The kind is registered and enabled in this database (draft 0049 lists them; without it, no 0049 kind exists). */
export const kindEnabled = (a: Access, kind: string) => a.features.assistantWrites === true && (a.features.kinds ?? []).includes(kind)
export const out = (data: Record<string, unknown>, kinds: Record<string, Kind>, meta: ToolOutput['meta']): ToolOutput => ({ data, kinds, meta })

export async function clientNames(supabase: SupabaseClient, companyId: string, ids: (string | null)[]) {
  const unique = [...new Set(ids.filter((x): x is string => !!x))]
  if (!unique.length) return new Map<string, string>()
  const { data } = await supabase.from('clients').select('id, name').eq('company_id', companyId).in('id', unique.slice(0, 100))
  return new Map(((data ?? []) as { id: string; name: string }[]).map((c) => [c.id, c.name]))
}

