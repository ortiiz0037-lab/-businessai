/**
 * Payroll (0034): payroll runs and their totals — READ ONLY. (SERVER ONLY; rules in src/lib/assistant/tools.ts.)
 * Offered only with payroll.view AND the payroll plan feature (the conditions of the payroll screens); rows are
 * read under RLS (payroll.view). The run totals are the ones the database stored when the run was prepared
 * (gross = earnings, net = gross − deductions − taxes, enforced by CHECK constraints on every line).
 */
import { z } from 'zod'
import { def, uuid, limit, cap, money, fail, dbFail, out } from '@/lib/assistant/kit'

type Cents = number | string
type Run = { id: string; run_type: string; pay_frequency: string; period_start: string; period_end: string; pay_date: string; status: string; gross_cents: Cents; deductions_cents: Cents;
  taxes_cents: Cents; net_cents: Cents; employees: number; blocking_issues: number; prepared_at: string | null; prepared_version: number | null; version: number }
const RUN_COLS = 'id, run_type, pay_frequency, period_start, period_end, pay_date, status, gross_cents, deductions_cents, taxes_cents, net_cents, employees, blocking_issues, prepared_at, prepared_version, version'
const runKinds = { period_start: 'date', period_end: 'date', pay_date: 'date', status: 'text', run_type: 'text', frequency: 'text', gross: 'money', deductions: 'money', taxes: 'money', net: 'money',
  employees: 'count', blocking_issues: 'count', totals_current: 'text' } as const
const runView = (r: Run) => ({ period_start: r.period_start, period_end: r.period_end, pay_date: r.pay_date, status: r.status, run_type: r.run_type, frequency: r.pay_frequency,
  gross: money(r.gross_cents), deductions: money(r.deductions_cents), taxes: money(r.taxes_cents), net: money(r.net_cents), employees: Number(r.employees), blocking_issues: Number(r.blocking_issues),
  // a draft whose adjustments changed after it was prepared shows stale totals until it is prepared again
  totals_current: r.prepared_version !== null && r.prepared_version === r.version, link: `/payroll/runs/${r.id}`, run_id: r.id })

const allowed = (a: { perms: Record<string, boolean>; features: { payroll?: boolean } }) => a.perms['payroll.view'] && a.features.payroll === true

export const payrollRuns = def({
  name: 'list_payroll_runs',
  description: 'Payroll runs (0034), newest pay date first: period, pay date, status (draft, approved, paid, reversed, discarded), frequency, employees, gross, deductions, taxes, net and blocking issues, plus the totals of the paid runs of the year. Optional status and year. Read only: it never prepares, approves, pays or reverses a payroll.',
  schema: z.object({ status: z.enum(['draft', 'approved', 'paid', 'reversed', 'discarded']).optional(), year: z.number().int().min(2000).max(2100).optional(), limit }).strict(),
  minTier: 'P2',
  allowed,
  async run(ctx, input) {
    const year = input.year ?? Number(ctx.today.slice(0, 4))
    let q = ctx.supabase.from('payroll_runs').select(RUN_COLS, { count: 'exact' }).eq('company_id', ctx.companyId).gte('pay_date', `${year}-01-01`).lte('pay_date', `${year}-12-31`)
    if (input.status) q = q.eq('status', input.status)
    const [{ data, error, count }, paid] = await Promise.all([
      q.order('pay_date', { ascending: false }).order('id').limit(cap(input.limit)),
      // year totals over EVERY paid run of the year (a year has at most 53 regular runs plus corrections)
      ctx.supabase.from('payroll_runs').select('gross_cents, net_cents, taxes_cents, deductions_cents').eq('company_id', ctx.companyId).eq('status', 'paid')
        .gte('pay_date', `${year}-01-01`).lte('pay_date', `${year}-12-31`).limit(1000),
    ])
    dbFail(error); dbFail(paid.error)
    const rows = (data ?? []) as Run[]
    const p = (paid.data ?? []) as { gross_cents: Cents; net_cents: Cents; taxes_cents: Cents; deductions_cents: Cents }[]
    const sum = (k: keyof (typeof p)[number]) => money(p.reduce((s, r) => s + BigInt(String(r[k])), 0n))
    return out({
      year, total_matching: count ?? rows.length, shown: rows.length,
      paid_runs: p.length, paid_gross: sum('gross_cents'), paid_deductions: sum('deductions_cents'), paid_taxes: sum('taxes_cents'), paid_net: sum('net_cents'),
      runs: rows.map(runView), link: '/payroll/runs',
    }, { year: 'text', total_matching: 'count', shown: 'count', paid_runs: 'count', paid_gross: 'money', paid_deductions: 'money', paid_taxes: 'money', paid_net: 'money', run_id: 'text', ...runKinds },
    { source: 'payroll_runs (0034)', complete: (count ?? rows.length) === rows.length && p.length < 1000, currency: ctx.currency })
  },
})

export const payrollRun = def({
  name: 'get_payroll_run',
  description: 'One payroll run (0034) with its totals and its lines per employee: hours (regular, overtime, paid leave), gross, deductions, taxes, net and the issues found when it was prepared. run_id comes from list_payroll_runs. Read only.',
  schema: z.object({ run_id: uuid, limit }).strict(),
  minTier: 'P2',
  allowed,
  async run(ctx, input) {
    const { data: run, error } = await ctx.supabase.from('payroll_runs').select(RUN_COLS).eq('company_id', ctx.companyId).eq('id', input.run_id).maybeSingle(); dbFail(error)
    if (!run) fail('not_found')
    const { data, error: le, count } = await ctx.supabase.from('payroll_lines')
      .select('employee_name, employee_number, regular_minutes, overtime_minutes, leave_paid_minutes, gross_cents, deductions_cents, taxes_cents, net_cents, issues, blocking', { count: 'exact' })
      .eq('company_id', ctx.companyId).eq('run_id', input.run_id).order('employee_name').limit(cap(input.limit, 50)); dbFail(le)
    const lines = (data ?? []) as { employee_name: string; employee_number: string | null; regular_minutes: number; overtime_minutes: number; leave_paid_minutes: number; gross_cents: Cents;
      deductions_cents: Cents; taxes_cents: Cents; net_cents: Cents; issues: string[]; blocking: boolean }[]
    const h = (min: number) => (Math.round(Number(min) / 6) / 10).toFixed(1)
    return out({
      ...runView(run as Run),
      lines_total: count ?? lines.length, shown: lines.length,
      lines: lines.map((l) => ({ employee: l.employee_name, number: l.employee_number, regular_hours: h(l.regular_minutes), overtime_hours: h(l.overtime_minutes), paid_leave_hours: h(l.leave_paid_minutes),
        line_gross: money(l.gross_cents), line_deductions: money(l.deductions_cents), line_taxes: money(l.taxes_cents), line_net: money(l.net_cents), issues: l.issues.join(', ') || null, blocking: l.blocking })),
    }, { ...runKinds, run_id: 'text', lines_total: 'count', shown: 'count', employee: 'text', number: 'text', regular_hours: 'hours', overtime_hours: 'hours', paid_leave_hours: 'hours',
      line_gross: 'money', line_deductions: 'money', line_taxes: 'money', line_net: 'money', issues: 'text', blocking: 'text' },
    { source: 'payroll_runs + payroll_lines (0034)', complete: (count ?? lines.length) === lines.length, currency: ctx.currency })
  },
})
