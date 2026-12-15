import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { approvableBills, buildNotices, businessToday, fetchOperationalNotices } from '@/lib/notifications'
import { ACTIVITY_SOURCES, fetchActivity, mergeActivity, type ActivityRow } from '@/lib/activity'

/** A chainable fake of the query builder that records every filter and answers from `answer(table, filters)`. */
function fakeSupabase(opts: { perms: string[]; rpc?: Record<string, unknown>; answer: (table: string, f: string[]) => { count?: number; data?: unknown[] | null; error?: unknown } }) {
  const log: { table: string; filters: string[] }[] = []
  const rpcs: string[] = []
  const builder = (table: string) => {
    const filters: string[] = []
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'in', 'lt', 'gt', 'gte', 'order', 'limit', 'maybeSingle']) b[m] = (...a: unknown[]) => { filters.push(`${m}:${JSON.stringify(a)}`); return b }
    b.then = (res: (v: unknown) => void) => { log.push({ table, filters }); const a = opts.answer(table, filters); res({ count: a.count ?? null, data: a.data ?? null, error: a.error ?? null }) }
    return b
  }
  const db = {
    from: builder,
    rpc: async (fn: string, args: { permission?: string }) => { rpcs.push(`${fn}:${args.permission ?? ''}`); return fn === 'has_permission' ? { data: opts.perms.includes(args.permission!), error: null } : { data: opts.rpc?.[fn] ?? null, error: null } },
  }
  return { db: db as unknown as SupabaseClient, log, rpcs }
}

describe('operational notices', () => {
  it('builds nothing for zero or unknown counts, and orders the rest by urgency', () => {
    expect(buildNotices({}, 'es')).toEqual([])
    expect(buildNotices({ bills_approval: 0, invoices_overdue: null, assistant_actions: Number.NaN }, 'es')).toEqual([])
    const n = buildNotices({ assistant_actions: 1, bills_approval: 3, invoices_overdue: 2, scheduler_errors: 1 }, 'es')
    expect(n.map((x) => x.key)).toEqual(['invoices_overdue', 'scheduler_errors', 'bills_approval', 'assistant_actions'])
    expect(n[0]).toMatchObject({ tone: 'danger', href: '/receivables', text: '2 facturas de clientes están vencidas', count: 2 })
    expect(n[3].text).toBe('BusinessAI tiene 1 acción preparada esperando su confirmación')
    expect(buildNotices({ bills_approval: 1 }, 'en')[0].text).toBe('1 vendor bill is waiting for your approval')
  })

  it('uses the Puerto Rico business day', () => {
    expect(businessToday(new Date('2026-12-08T02:30:00Z'))).toBe('2026-12-07')   // 22:30 in San Juan
    expect(businessToday(new Date('2026-12-08T05:00:00Z'))).toBe('2026-12-08')
  })

  it('only queries the queues the user may act on, always scoped to the company', async () => {
    const bill = (total: number, by: string | null = 'someone') => ({ total_cents: total, submitted_by: by, created_by: by })
    const { db, log } = fakeSupabase({ perms: ['payables.approve'], rpc: { payables_approval_limit: 100000, payables_role: 'admin' },
      answer: (t) => (t === 'bills' ? { data: [bill(5000), bill(90000), bill(150000), bill(100, 'user-1')] } : t === 'payables_settings' ? { data: null } : { count: 0 }) })
    const n = await fetchOperationalNotices(db, 'co-1', 'user-1', 'es', new Date('2026-12-07T15:00:00Z'))
    expect(n.map((x) => [x.key, x.count])).toEqual([['bills_approval', 2]])   // over the limit and their own bill are not theirs to approve
    expect(new Set(log.map((l) => l.table))).toEqual(new Set(['bills', 'payables_settings', 'assistant_actions']))
    for (const l of log) expect(l.filters).toContain('eq:["company_id","co-1"]')
    const own = log.find((l) => l.table === 'assistant_actions')!
    expect(own.filters).toContain('eq:["user_id","user-1"]')
    expect(own.filters).toContain('eq:["status","proposed"]')
  })

  it('adds up the inventory and staff queues, and skips a failing source instead of breaking', async () => {
    const { db } = fakeSupabase({ perms: ['inventory.approve', 'workforce.manage', 'receivables.view', 'company.settings.manage'],
      answer: (t) => (t === 'scheduler_runs' ? { error: { message: 'relation does not exist' } }
        : t === 'documents' ? { count: 2, data: [] }
        : { count: ({ purchase_orders: 1, inventory_adjustments: 2, inventory_counts: 0, leave_requests: 1, punch_corrections: 0, shift_change_requests: 1 } as Record<string, number>)[t] ?? 0 }) })
    const n = await fetchOperationalNotices(db, 'co-1', 'u', 'en', new Date('2026-12-07T15:00:00Z'))
    expect(Object.fromEntries(n.map((x) => [x.key, x.count]))).toEqual({ invoices_overdue: 2, inventory_approval: 3, workforce_requests: 2 })
  })

  it('overdue means an open invoice (sent / overdue) due before today', async () => {
    const { db, log } = fakeSupabase({ perms: ['receivables.view'], answer: () => ({ count: 0 }) })
    await fetchOperationalNotices(db, 'co-1', 'u', 'es', new Date('2026-12-07T15:00:00Z'))
    const q = log.find((l) => l.table === 'documents')!.filters
    expect(q).toEqual(expect.arrayContaining(['eq:["document_type","invoice"]', 'in:["status",["sent","overdue"]]', 'lt:["due_date","2026-12-07"]']))
  })
})

describe('bills the user could approve (bill_approve rules)', () => {
  const b = (t: number, by: string | null) => ({ total_cents: String(t), submitted_by: by, created_by: by })
  const bills = [b(1000, 'a'), b(50000, 'a'), b(2000, 'me')]
  it('applies the limit, the -1 prohibition and the self-approval rule', () => {
    expect(approvableBills(bills, { userId: 'me', limit: null, role: 'owner', selfOk: false })).toBe(3)
    expect(approvableBills(bills, { userId: 'me', limit: null, role: 'admin', selfOk: false })).toBe(2)
    expect(approvableBills(bills, { userId: 'me', limit: null, role: 'admin', selfOk: true })).toBe(3)
    expect(approvableBills(bills, { userId: 'me', limit: 10000, role: 'member', selfOk: false })).toBe(1)
    expect(approvableBills(bills, { userId: 'me', limit: -1, role: 'member', selfOk: true })).toBe(0)
  })
})

describe('activity log', () => {
  const row = (module: string, id: number, at: string): ActivityRow => ({ id: `${module}:${id}`, module, at, entity: 'e', action: 'a', ref: null, actor: null, href: '/' })

  it('merges sources newest first and gives a cursor only when there is more', () => {
    const a = [row('a', 2, '2026-12-07T10:00:00.000Z'), row('a', 1, '2026-12-05T10:00:00.000Z')]
    const b = [row('b', 9, '2026-12-06T10:00:00.000Z')]
    expect(mergeActivity([a, b], 5)).toEqual({ rows: [a[0], b[0], a[1]], next: null })
    expect(mergeActivity([a, b], 2)).toEqual({ rows: [a[0], b[0]], next: '2026-12-06T10:00:00.000Z' })
  })

  it('every source is a company-scoped audit table and never selects detail payloads', () => {
    for (const s of ACTIVITY_SOURCES) {
      expect(s.table).toMatch(/_events$|^scheduler_runs$/)
      expect(s.select).not.toMatch(/details|detail|changes|result|payload/)
      expect(s.href.startsWith('/')).toBe(true)
    }
  })

  it('reads each source with the company filter and the cursor; an unreadable source yields nothing', async () => {
    const { db, log } = fakeSupabase({ perms: [], answer: (t) => (t === 'payroll_events' ? { error: { code: '42501' } }
      : t === 'document_events' ? { data: [{ id: 7, document_number: 'F-7', document_type: 'invoice', event: 'status', to_status: 'sent', actor: 'u1', created_at: '2026-12-01T00:00:00Z' }] }
      : { data: [] }) })
    const r = await fetchActivity(db, 'co-1', { before: '2026-12-02T00:00:00Z', limit: 10 })
    expect(r.rows).toEqual([{ id: 'documents:7', module: 'documents', href: '/documents', at: '2026-12-01T00:00:00.000Z', entity: 'invoice', action: 'status → sent', ref: 'F-7', actor: 'u1' }])
    expect(r.readable).toEqual(['documents'])
    for (const l of log) {
      expect(l.filters).toContain('eq:["company_id","co-1"]')
      expect(l.filters).toContain('lt:["created_at","2026-12-02T00:00:00.000Z"]')
    }
    const one = fakeSupabase({ perms: [], answer: () => ({ data: [] }) })
    await fetchActivity(one.db, 'co-1', { module: 'payroll', before: 'not-a-date' })
    expect(one.log.map((l) => l.table)).toEqual(['payroll_events'])
    expect(one.log[0].filters.some((f) => f.startsWith('lt:'))).toBe(false)
  })
})
