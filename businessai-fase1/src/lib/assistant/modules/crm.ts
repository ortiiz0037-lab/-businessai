/** CRM (0035): pipeline, opportunities, follow-ups; notes and tasks only as confirmed proposals. (SERVER ONLY; rules in src/lib/assistant/tools.ts.) */
import { z } from 'zod'
import { toCents } from '@/lib/finance/money'
import { def, DAY, uuid, limit, cap, money, PR, fail, dbFail, out, clientNames, propose } from '@/lib/assistant/kit'
import { defineAction, type ActionDef } from '@/lib/assistant/actions'

const bpPercent = (bp: number) => (Math.round(bp / 10) / 10).toFixed(1)

export const pipeline = def({
  name: 'get_crm_pipeline',
  description: 'Sales pipeline per stage: number of opportunities, total value and weighted value (value × probability), plus the open totals. Only the opportunities this user may see (members: their own; owner / admins: all).',
  schema: z.object({}).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['crm.view'],
  async run(ctx) {
    const { data, error } = await ctx.supabase.rpc('crm_pipeline_summary', { target: ctx.companyId, branch: null }); dbFail(error)
    const rows = (data ?? []) as { key: string; name_es: string; name_en: string; outcome: string; probability_bp: number; opportunities: number; amount_cents: string | number; weighted_cents: string | number }[]
    const open = rows.filter((r) => r.outcome === 'open')
    return out({
      as_of: ctx.today,
      open_opportunities: open.reduce((n, r) => n + Number(r.opportunities), 0),
      open_value: money(open.reduce((n, r) => n + toCents(r.amount_cents), 0n)),
      open_weighted_value: money(open.reduce((n, r) => n + toCents(r.weighted_cents), 0n)),
      stages: rows.map((r) => ({ stage: ctx.locale === 'en' ? r.name_en : r.name_es, outcome: r.outcome, probability: bpPercent(r.probability_bp), opportunities: Number(r.opportunities), value: money(r.amount_cents), weighted_value: money(r.weighted_cents) })),
      link: '/crm/pipeline',
    }, { as_of: 'date', open_opportunities: 'count', open_value: 'money', open_weighted_value: 'money', stage: 'text', outcome: 'text', probability: 'percent', opportunities: 'count', value: 'money', weighted_value: 'money' },
    { source: 'crm_pipeline_summary', complete: true, as_of: ctx.today, currency: ctx.currency })
  },
})


export const opportunities = def({
  name: 'list_opportunities',
  description: 'Opportunities the user may see, optionally for one client or status (open / won / lost), ordered by expected close date. Returns name, client, stage, value, probability, expected close and link.',
  schema: z.object({ client_id: uuid.optional(), status: z.enum(['open', 'won', 'lost']).optional(), limit }).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['crm.view'],
  async run(ctx, input) {
    let q = ctx.supabase.from('crm_opportunities').select('id, name, client_id, amount_cents, probability_bp, expected_close, status, stage_id', { count: 'exact' }).eq('company_id', ctx.companyId).is('archived_at', null)
    if (input.client_id) q = q.eq('client_id', input.client_id)
    q = q.eq('status', input.status ?? 'open')
    const [{ data, error, count }, { data: st, error: e2 }] = await Promise.all([q.order('expected_close', { ascending: true, nullsFirst: false }).limit(cap(input.limit)),
      ctx.supabase.from('crm_pipeline_stages').select('id, name_es, name_en').eq('company_id', ctx.companyId)]); dbFail(error); dbFail(e2)
    const rows = (data ?? []) as { id: string; name: string; client_id: string; amount_cents: string | number; probability_bp: number; expected_close: string | null; status: string; stage_id: string }[]
    const names = await clientNames(ctx.supabase, ctx.companyId, rows.map((r) => r.client_id))
    const sn = new Map(((st ?? []) as { id: string; name_es: string; name_en: string }[]).map((x) => [x.id, ctx.locale === 'en' ? x.name_en : x.name_es]))
    return out({ total_matching: count ?? rows.length, shown: rows.length, opportunities: rows.map((o) => ({ name: o.name, client: names.get(o.client_id) ?? null, client_id: o.client_id, stage: sn.get(o.stage_id) ?? null, status: o.status,
      value: money(o.amount_cents), probability: bpPercent(o.probability_bp), expected_close: o.expected_close, link: `/crm/opportunities/${o.id}` })) },
    { total_matching: 'count', shown: 'count', name: 'text', client: 'text', client_id: 'text', stage: 'text', status: 'text', value: 'money', probability: 'percent', expected_close: 'date' },
    { source: 'crm_opportunities', complete: (count ?? rows.length) <= rows.length, currency: ctx.currency })
  },
})


export const followups = def({
  name: 'list_crm_followups',
  description: 'Pending CRM follow-ups (calls, logged emails, meetings, tasks, reminders) the user may see: the OVERDUE ones and those due in the next `days` days (default 7), with counts. Nothing is sent by BusinessAI: an "email" activity is only a log.',
  schema: z.object({ days: z.number().int().min(1).max(60).optional(), only_mine: z.boolean().optional(), client_id: uuid.optional() }).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['crm.view'],
  async run(ctx, input) {
    const now = new Date()
    const until = new Date(now.getTime() + (input.days ?? 7) * 86_400_000).toISOString()
    let q = ctx.supabase.from('crm_activities').select('id, kind, subject, due_at, client_id, opportunity_id, assigned_to', { count: 'exact' }).eq('company_id', ctx.companyId).eq('status', 'pending')
      .not('due_at', 'is', null).lte('due_at', until)
    if (input.only_mine) q = q.eq('assigned_to', ctx.userId)
    if (input.client_id) q = q.eq('client_id', input.client_id)
    const { data, error, count } = await q.order('due_at').limit(50); dbFail(error)
    const rows = (data ?? []) as { id: string; kind: string; subject: string; due_at: string; client_id: string | null; opportunity_id: string | null; assigned_to: string | null }[]
    const names = await clientNames(ctx.supabase, ctx.companyId, rows.map((r) => r.client_id))
    const item = (a: (typeof rows)[number]) => ({ kind: a.kind, subject: a.subject, due: a.due_at.slice(0, 10), client: a.client_id ? names.get(a.client_id) ?? null : null, mine: a.assigned_to === ctx.userId,
      link: a.opportunity_id ? `/crm/opportunities/${a.opportunity_id}` : a.client_id ? `/clients/${a.client_id}` : '/crm/activities' })
    const overdue = rows.filter((a) => Date.parse(a.due_at) < now.getTime())
    const upcoming = rows.filter((a) => Date.parse(a.due_at) >= now.getTime())
    return out({ as_of: ctx.today, overdue_count: overdue.length, upcoming_count: upcoming.length, overdue: overdue.map(item), upcoming: upcoming.map(item), link: '/crm/activities?view=overdue' },
      { as_of: 'date', overdue_count: 'count', upcoming_count: 'count', kind: 'text', subject: 'text', due: 'date', client: 'text' },
      { source: 'crm_activities', complete: (count ?? rows.length) <= 50, as_of: ctx.today })
  },
})


export const proposeActivity = def({
  name: 'propose_crm_activity',
  description: 'PROPOSE a CRM NOTE or TASK for a client (and optionally one of its opportunities). Nothing is saved until the user presses Confirm; tell the user to review and confirm it. A task needs a due date (YYYY-MM-DD, Puerto Rico time 09:00). It never sends emails or messages.',
  schema: z.object({ kind: z.enum(['note', 'task']), subject: z.string().min(1).max(160), body: z.string().max(2000).optional(), client_id: uuid, opportunity_id: uuid.optional(),
    due_date: z.string().regex(DAY).optional() }).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['crm.manage'],
  async run(ctx, input) {
    if (input.kind === 'task' && !input.due_date) fail('due_date_required')
    const { data: c, error: ce } = await ctx.supabase.from('clients').select('id, name').eq('company_id', ctx.companyId).eq('id', input.client_id).maybeSingle(); dbFail(ce)
    if (!c) fail('not_found')
    const payload = { kind: input.kind, subject: input.subject.replace(/[<>]/g, ''), body: (input.body ?? '').replace(/[<>]/g, '') || null, client_id: input.client_id,
      opportunity_id: input.opportunity_id ?? null, due_at: input.kind === 'task' && input.due_date ? `${input.due_date}T09:00:00${PR}` : null }
    const summary = `${input.kind === 'task' ? (ctx.locale === 'en' ? 'CRM task' : 'Tarea CRM') : (ctx.locale === 'en' ? 'CRM note' : 'Nota CRM')} · ${(c as { name: string }).name}: ${payload.subject}`.slice(0, 400)
    const { data, error } = await ctx.supabase.rpc('assistant_propose', { turn: ctx.turnId, act_kind: input.kind === 'task' ? 'crm_task' : 'crm_note', act_summary: summary, act_payload: payload })
    if (error) fail(/FORBIDDEN/.test(error.message) ? 'forbidden' : /too_many_pending/.test(`${error.hint ?? ''}${error.message}`) ? 'too_many_pending_actions' : 'proposal_failed')
    return out({ action_id: data as string, status: 'awaiting_user_confirmation', level: 'draft', subject: payload.subject, due: input.due_date ?? null }, { action_id: 'text', subject: 'text', due: 'date' },
      { source: 'assistant_propose', complete: true, note: 'Shown to the user with Confirm / Cancel buttons. Not saved yet.' })
  },
})


// ------------------------------------------------------------- confirmed actions (registry, Phase 1)
const CrmPayload = z.object({
  kind: z.enum(['note', 'task']), subject: z.string().min(1).max(160), body: z.string().max(2000).nullable(), client_id: z.uuid(), opportunity_id: z.uuid().nullable(),
  due_at: z.string().regex(/^\d{4}-\d{2}-\d{2}T09:00:00-04:00$/).nullable(),
}).strict()

// CRM note / task (0035): saved by crm_save_activity with the action id as the idempotency key,
// so a retried confirmation never creates a second activity.
const crmActivity = (kind: 'crm_note' | 'crm_task'): ActionDef => defineAction({
  kind, module: 'crm', level: 'draft', permissions: ['crm.manage'], payload: CrmPayload,
  async execute(ctx, p) {
    if ((ctx.kind === 'crm_task') !== (p.kind === 'task')) return { ok: false, error: 'invalid_payload' }
    const { error } = await ctx.supabase.rpc('crm_save_activity', { target: ctx.companyId, act: null, p_kind: p.kind, p_subject: p.subject, p_body: p.body, p_direction: null,
      client: p.client_id, contact: null, opp: p.opportunity_id, p_due_at: p.due_at, assignee: null, expected_version: null, idem: ctx.actionId, p_origin: 'assistant' })
    return error ? { ok: false, error: /FORBIDDEN|NOT_FOUND/.test(error.message) ? 'forbidden' : 'save_failed' }
      : { ok: true, link: p.opportunity_id ? `/crm/opportunities/${p.opportunity_id}` : `/clients/${p.client_id}`, missing: [] }
  },
})


// ------------------------------------------------------------- level 3: move an opportunity to another stage (Phase 3)
export const proposeOpportunityMove = def({
  name: 'propose_opportunity_move',
  description: 'PROPOSE moving a CRM opportunity to another pipeline stage (find the opportunity with list_opportunities and the stage by its name or key). Moving to a LOST stage needs a reason (3–300 characters). The user sees BEFORE and AFTER and must press Confirm; refused if the opportunity changed meanwhile.',
  schema: z.object({ opportunity_id: uuid, stage: z.string().min(1).max(80), reason: z.string().max(300).optional() }).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['crm.manage'] && a.features.assistantWrites === true,
  async run(ctx, input) {
    const [{ data: o, error: oe }, { data: st, error: se }] = await Promise.all([
      ctx.supabase.from('crm_opportunities').select('id, name, stage_id, version, archived_at, client_id').eq('company_id', ctx.companyId).eq('id', input.opportunity_id).maybeSingle(),
      ctx.supabase.from('crm_pipeline_stages').select('id, key, name_es, name_en, outcome, active').eq('company_id', ctx.companyId).order('position'),
    ]); dbFail(oe); dbFail(se)
    if (!o) fail('not_found')
    const opp = o as { id: string; name: string; stage_id: string; version: number; archived_at: string | null; client_id: string }
    if (opp.archived_at) fail('opportunity_closed')
    const stages = (st ?? []) as { id: string; key: string; name_es: string; name_en: string; outcome: string | null; active: boolean }[]
    const want = input.stage.trim().toLowerCase()
    const target = stages.find((s) => s.active && (s.id === input.stage || s.key.toLowerCase() === want || s.name_es.toLowerCase() === want || s.name_en.toLowerCase() === want))
    if (!target) fail('stage_not_found')
    const current = stages.find((s) => s.id === opp.stage_id)
    if (target.id === opp.stage_id) fail('nothing_to_change')
    const reason = (input.reason ?? '').replace(/[<>]/g, '').trim()
    if (target.outcome === 'lost' && (reason.length < 3 || reason.length > 300)) fail('lost_reason_required')
    const name = (s: typeof target | undefined) => (s ? (ctx.locale === 'en' ? s.name_en : s.name_es) : '—')
    const before = { stage: name(current) }, after = { stage: name(target), ...(reason ? { reason } : {}) }
    const id = await propose(ctx, 'crm_opportunity_move', `${ctx.locale === 'en' ? 'Move opportunity' : 'Mover oportunidad'} · ${opp.name}: ${before.stage} → ${after.stage}`,
      { target: { opportunity_id: opp.id, name: opp.name, version: opp.version, stage_id: target.id }, before, after })
    return out({ action_id: id, status: 'awaiting_user_confirmation', level: 'write', opportunity: opp.name, before, after }, { action_id: 'text', opportunity: 'text' },
      { source: 'assistant_propose', complete: true, note: 'Shown to the user with BEFORE / AFTER and Confirm / Cancel. Not changed yet.' })
  },
})

const MovePayload = z.object({
  target: z.object({ opportunity_id: z.uuid(), name: z.string().max(160), version: z.number().int().min(0), stage_id: z.uuid() }).strict(),
  before: z.object({ stage: z.string().max(80) }).strict(),
  after: z.object({ stage: z.string().max(80), reason: z.string().min(3).max(300).optional() }).strict(),
}).strict()

const opportunityMove = defineAction({
  kind: 'crm_opportunity_move', module: 'crm', level: 'write', permissions: ['crm.manage'], payload: MovePayload,
  async execute(ctx, p) {
    // crm_move_opportunity checks crm.manage, visibility, the version the user saw and the lost reason
    const { error } = await ctx.supabase.rpc('crm_move_opportunity', { opp: p.target.opportunity_id, stage: p.target.stage_id, expected_version: p.target.version, reason: p.after.reason ?? null })
    if (error) return { ok: false, error: /CRM_STALE/.test(error.message) ? 'changed_meanwhile' : /NOT_FOUND|FORBIDDEN/.test(error.message) ? 'forbidden' : /LOST_REASON/.test(error.message) ? 'lost_reason_required' : /CLOSED/.test(error.message) ? 'opportunity_closed' : 'save_failed' }
    return { ok: true, link: `/crm/opportunities/${p.target.opportunity_id}`, missing: [] }
  },
})

export const actions = [crmActivity('crm_note'), crmActivity('crm_task'), opportunityMove]
