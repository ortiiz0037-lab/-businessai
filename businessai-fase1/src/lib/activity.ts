/**
 * Central activity log: one time-ordered view over the audit tables every module already writes
 * (<module>_events). Read with the user's own session — each table's RLS decides what this user may see
 * (e.g. payroll events need payroll.view, team events members.invite), so the viewer never widens access.
 * Read-only: nothing here writes, and event details are not rendered (they can hold amounts or personal data
 * whose screens apply their own rules); the row links to the module instead.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { noteMissing, tableSkipped } from './optional-tables'

export type ActivityRow = { id: string; at: string; module: string; entity: string; action: string; ref: string | null; actor: string | null; href: string }

type Source = { module: string; table: string; select: string; href: string; map: (r: Record<string, unknown>) => Omit<ActivityRow, 'id' | 'module' | 'href' | 'at'> }
const s = (v: unknown) => (v === null || v === undefined || v === '' ? null : String(v))
const generic = (r: Record<string, unknown>) => ({ entity: s(r.entity) ?? '-', action: s(r.action) ?? '-', ref: s(r.entity_id), actor: s(r.actor) })
const GEN = 'id, entity, entity_id, action, actor, created_at'

export const ACTIVITY_SOURCES: Source[] = [
  { module: 'clients', table: 'client_events', select: 'id, client_id, event, actor, created_at', href: '/clients',
    map: (r) => ({ entity: 'client', action: s(r.event) ?? '-', ref: s(r.client_id), actor: s(r.actor) }) },
  { module: 'crm', table: 'crm_events', select: 'id, entity, entity_id, action, actor, created_at', href: '/crm', map: generic },
  { module: 'documents', table: 'document_events', select: 'id, document_number, document_type, event, to_status, actor, created_at', href: '/documents',
    map: (r) => ({ entity: s(r.document_type) ?? 'document', action: r.event === 'status' && r.to_status ? `status → ${r.to_status}` : s(r.event) ?? '-', ref: s(r.document_number), actor: s(r.actor) }) },
  { module: 'studio', table: 'studio_events', select: GEN, href: '/studio', map: generic },
  { module: 'catalog', table: 'catalog_events', select: 'id, item_id, action, actor, created_at', href: '/catalog',
    map: (r) => ({ entity: 'item', action: s(r.action) ?? '-', ref: s(r.item_id), actor: s(r.actor) }) },
  { module: 'inventory', table: 'inventory_events', select: GEN, href: '/inventory', map: generic },
  { module: 'pos', table: 'pos_events', select: GEN, href: '/pos', map: generic },
  { module: 'receivables', table: 'receivables_events', select: GEN, href: '/receivables', map: generic },
  { module: 'payables', table: 'payables_events', select: GEN, href: '/payables', map: generic },
  { module: 'bank', table: 'bank_events', select: GEN, href: '/bank', map: generic },
  { module: 'accounting', table: 'ledger_events', select: GEN, href: '/accounting', map: generic },
  { module: 'budgets', table: 'budget_events', select: 'id, budget_id, action, actor, created_at', href: '/finance',
    map: (r) => ({ entity: 'budget', action: s(r.action) ?? '-', ref: s(r.budget_id), actor: s(r.actor) }) },
  { module: 'workforce', table: 'workforce_events', select: GEN, href: '/workforce', map: generic },
  { module: 'payroll', table: 'payroll_events', select: 'id, run_id, employee_id, action, actor, created_at', href: '/payroll',
    map: (r) => ({ entity: r.run_id ? 'run' : 'employee', action: s(r.action) ?? '-', ref: s(r.run_id ?? r.employee_id), actor: s(r.actor) }) },
  { module: 'team', table: 'team_events', select: 'id, action, target_email, actor, created_at', href: '/settings/team',
    map: (r) => ({ entity: 'member', action: s(r.action) ?? '-', ref: s(r.target_email), actor: s(r.actor) }) },
  { module: 'assistant', table: 'assistant_events', select: 'id, event, user_id, created_at', href: '/assistant',
    map: (r) => ({ entity: 'assistant', action: s(r.event) ?? '-', ref: null, actor: s(r.user_id) }) },
  { module: 'scheduler', table: 'scheduler_runs', select: 'id, job, status, created_at', href: '/settings/automation',
    map: (r) => ({ entity: s(r.job) ?? '-', action: s(r.status) ?? '-', ref: null, actor: null }) },
]
export const ACTIVITY_MODULES = ACTIVITY_SOURCES.map((x) => x.module)

/** Pure: merge rows already ordered per source into one page, newest first; returns the cursor for the next page. */
export function mergeActivity(perSource: ActivityRow[][], limit: number): { rows: ActivityRow[]; next: string | null } {
  const all = perSource.flat().sort((a, b) => (a.at === b.at ? b.id.localeCompare(a.id) : b.at.localeCompare(a.at)))
  const rows = all.slice(0, limit)
  return { rows, next: all.length > limit ? rows[rows.length - 1]?.at ?? null : null }
}

export type ActivityQuery = { module?: string | null; before?: string | null; limit?: number }

/** Reads each visible source (RLS) for the active company; a source the user cannot read, or that does not exist, yields nothing. */
export async function fetchActivity(supabase: SupabaseClient, companyId: string, q: ActivityQuery = {}): Promise<{ rows: ActivityRow[]; next: string | null; readable: string[] }> {
  const limit = Math.min(Math.max(q.limit ?? 50, 1), 200)
  const before = q.before && !Number.isNaN(Date.parse(q.before)) ? new Date(q.before).toISOString() : null
  const sources = ACTIVITY_SOURCES.filter((x) => (!q.module || x.module === q.module) && !tableSkipped(x.table))
  const readable: string[] = []
  const per = await Promise.all(sources.map(async (src) => {
    try {
      let query = supabase.from(src.table).select(src.select).eq('company_id', companyId)
      if (before) query = query.lt('created_at', before)
      const { data, error } = await query.order('created_at', { ascending: false }).order('id', { ascending: false }).limit(limit + 1)
      if (error) { noteMissing(src.table, error); return [] }
      const list = (data ?? []) as unknown as Record<string, unknown>[]
      if (list.length) readable.push(src.module)
      return list.map((r) => ({ id: `${src.module}:${String(r.id)}`, module: src.module, href: src.href, at: new Date(String(r.created_at)).toISOString(), ...src.map(r) }))
    } catch { return [] }
  }))
  return { ...mergeActivity(per, limit), readable }
}
