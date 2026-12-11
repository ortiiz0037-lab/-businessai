/** Workforce: employees, attendance and live status (supervision scope from 0033). (SERVER ONLY; rules in src/lib/assistant/tools.ts.) */
import { z } from 'zod'
import { workforceRules } from '@/lib/workforce/context'
import { buildReport } from '@/lib/workforce/report'
import { minutesToHours } from '@/lib/intelligence/facts'
import { supervises, def, DAY, uuid, limit, cap, daysBetween, fail, dbFail, term, out } from '@/lib/assistant/kit'

export const employees = def({
  name: 'list_employees',
  description: 'Employees the user manages or supervises: name, number, position, department, status, hire date. No pay data.',
  schema: z.object({ query: z.string().max(60).optional(), include_inactive: z.boolean().optional(), limit }).strict(),
  minTier: 'P1',
  allowed: (a) => a.features.employees && supervises(a),
  async run(ctx, input) {
    let q = ctx.supabase.from('employees').select('id, first_name, last_name, employee_number, position, status, hire_date, department_id', { count: 'exact' }).eq('company_id', ctx.companyId)
    if (!input.include_inactive) q = q.eq('status', 'active')
    const t = term(input.query)
    if (t) q = q.or(`first_name.ilike.%${t}%,last_name.ilike.%${t}%,employee_number.ilike.%${t}%`)
    const [{ data, error, count }, { data: depts }] = await Promise.all([q.order('first_name').limit(cap(input.limit, 30)), ctx.supabase.from('departments').select('id, name').eq('company_id', ctx.companyId)]); dbFail(error)
    const dn = new Map(((depts ?? []) as { id: string; name: string }[]).map((d) => [d.id, d.name]))
    const rows = (data ?? []) as { id: string; first_name: string; last_name: string; employee_number: string | null; position: string | null; status: string; hire_date: string | null; department_id: string | null }[]
    return out({ total_matching: count ?? rows.length, shown: rows.length, employees: rows.map((e) => ({ id: e.id, name: `${e.first_name} ${e.last_name}`, number: e.employee_number, position: e.position, department: e.department_id ? dn.get(e.department_id) ?? null : null, status: e.status, hire_date: e.hire_date, link: `/workforce/employees/${e.id}` })) },
      { total_matching: 'count', shown: 'count', number: 'text', hire_date: 'date', name: 'text', id: 'text', position: 'text' }, { source: 'employees', complete: true })
  },
})


export const attendance = def({
  name: 'get_attendance_report',
  description: 'Attendance per employee between two dates (YYYY-MM-DD, at most 62 days): worked, regular and overtime hours, late days, absences, leave days, days to review. Computed with the company rules from the time clock punches.',
  schema: z.object({ from: z.string().regex(DAY), to: z.string().regex(DAY), employee_id: uuid.optional() }).strict(),
  minTier: 'P2',
  allowed: (a) => a.features.timeClock && supervises(a),
  async run(ctx, input) {
    if (input.from > input.to || daysBetween(input.from, input.to) > 62) fail('invalid_range')
    const rules = await workforceRules(ctx.supabase, ctx.companyId)
    const rows = await buildReport(ctx.supabase, { companyId: ctx.companyId, from: input.from, to: input.to, rules, employee: input.employee_id ?? null })
    // buildReport reads at most 500 employees: say so when the cap is reached
    const complete = rows.length < 500
    return out({ from: input.from, to: input.to, employees: rows.length, shown: Math.min(rows.length, 50), rows: rows.slice(0, 50).map((r) => ({ name: r.name, number: r.number, department: r.department,
      worked_hours: minutesToHours(r.totals.workedMinutes), regular_hours: minutesToHours(r.totals.regularMinutes), overtime_hours: minutesToHours(r.totals.overtimeMinutes), scheduled_hours: minutesToHours(r.totals.scheduledMinutes),
      late_days: r.totals.lateDays, absences: r.totals.absences, leave_days: r.totals.leaveDays, open_sessions: r.totals.openSessions, days_to_review: r.totals.reviewDays })),
      link: `/workforce/reports?from=${input.from}&to=${input.to}` },
    { from: 'date', to: 'date', employees: 'count', shown: 'count', worked_hours: 'hours', regular_hours: 'hours', overtime_hours: 'hours', scheduled_hours: 'hours', late_days: 'count', absences: 'count',
      leave_days: 'count', open_sessions: 'count', days_to_review: 'count', number: 'text', name: 'text' }, { source: 'workforce buildReport', complete, from: input.from, to: input.to })
  },
})


export const workforceStatus = def({
  name: 'get_workforce_status',
  description: 'Workforce status now for the employees the user manages or supervises: active employees, working and on break right now, pending approvals (punch corrections, leave, shift changes), unhandled meal/break alerts and missing punches in the last 7 days (forgotten clock-outs, shifts without a clock-in). Counts only, no names or pay.',
  schema: z.object({}).strict(),
  minTier: 'P2',
  allowed: (a) => a.features.timeClock && supervises(a),
  async run(ctx) {
    const from = new Date(Date.parse(`${ctx.today}T00:00:00Z`) - 7 * 86_400_000).toISOString().slice(0, 10)
    const head = { count: 'exact' as const, head: true }
    const [now, active, corr, leave, shiftReq, alerts, missing] = await Promise.all([
      ctx.supabase.rpc('workforce_now', { target: ctx.companyId }),
      ctx.supabase.from('employees').select('id', head).eq('company_id', ctx.companyId).eq('status', 'active'),
      ctx.supabase.from('punch_corrections').select('id', head).eq('company_id', ctx.companyId).eq('status', 'pending'),
      ctx.supabase.from('leave_requests').select('id', head).eq('company_id', ctx.companyId).eq('status', 'pending'),
      ctx.supabase.from('shift_change_requests').select('id', head).eq('company_id', ctx.companyId).eq('status', 'pending'),
      ctx.supabase.from('meal_alerts').select('id', head).eq('company_id', ctx.companyId).is('acknowledged_at', null),
      ctx.supabase.rpc('wf_missing_punches', { target: ctx.companyId, from_day: from, to_day: ctx.today }),
    ])
    dbFail(now.error ?? active.error ?? corr.error ?? leave.error)
    const states = ((now.data ?? []) as { state: string }[])
    const miss = (missing.error ? [] : (missing.data ?? [])) as { kind: string }[]
    return out({
      as_of: ctx.today, active_employees: active.count ?? 0,
      working_now: states.filter((x) => x.state === 'in' || x.state === 'break_end').length, on_break_now: states.filter((x) => x.state === 'break_start').length,
      pending_corrections: corr.count ?? 0, pending_leave: leave.count ?? 0, pending_shift_changes: shiftReq.error ? 0 : shiftReq.count ?? 0,
      unhandled_meal_alerts: alerts.error ? 0 : alerts.count ?? 0,
      missing_clock_outs: miss.filter((m) => m.kind === 'no_clock_out').length, shifts_without_clock_in: miss.filter((m) => m.kind === 'no_clock_in').length,
      link: '/workforce',
    }, { as_of: 'date', active_employees: 'count', working_now: 'count', on_break_now: 'count', pending_corrections: 'count', pending_leave: 'count', pending_shift_changes: 'count',
      unhandled_meal_alerts: 'count', missing_clock_outs: 'count', shifts_without_clock_in: 'count' },
    { source: 'workforce_now, requests, meal_alerts, wf_missing_punches', complete: true, as_of: ctx.today })
  },
})

