/**
 * Central action registry of the global assistant (Phase 1): every kind a tool can propose is
 * registered once, with the level and permissions the database registry (0046) declares, and the
 * generic executor keeps the exact behaviour and error codes of the executor it replaced.
 */
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ACTIONS, findAction } from '@/lib/assistant/tools'
import { ACTION_LEVELS, runAction, type ActionContext } from '@/lib/assistant/actions'

const src = new URL('../src/', import.meta.url).pathname
const modulesDir = join(src, 'lib/assistant/modules')
const moduleSources = readdirSync(modulesDir).map((f) => readFileSync(join(modulesDir, f), 'utf8')).join('\n')
const migration = readFileSync(new URL('../supabase/drafts/0046_assistant_action_kinds.sql', import.meta.url), 'utf8')

/** (kind, module, level, permissions) seeded by 0046 */
const seeded = [...migration.matchAll(/\('([a-z_]+)',\s+'([a-z]+)',\s+'([a-z]+)',\s+array\[([^\]]+)\]\)/g)]
  .map((m) => ({ kind: m[1], module: m[2], level: m[3], permissions: [...m[4].matchAll(/'([a-z_.]+)'/g)].map((x) => x[1]) }))

describe('action registry', () => {
  it('holds the six kinds of 0041, once each, all at level draft (Phase 1)', () => {
    const kinds = ACTIONS.map((a) => a.kind)
    expect(new Set(kinds).size).toBe(kinds.length)
    expect([...kinds].sort()).toEqual(['crm_note', 'crm_task', 'studio_collection_letter', 'studio_draft', 'studio_edit', 'studio_payment_voucher'])
    for (const a of ACTIONS) {
      expect(ACTION_LEVELS).toContain(a.level)
      expect(a.level).toBe('draft')
    }
  })
  it('every kind a tool proposes is registered (no proposal without an executor)', () => {
    const literal = [...moduleSources.matchAll(/act_kind:\s*'([a-z_]+)'/g)].map((m) => m[1])
    const ternary = [...moduleSources.matchAll(/act_kind:[^,]*\?\s*'([a-z_]+)'\s*:\s*'([a-z_]+)'/g)].flatMap((m) => [m[1], m[2]])
    const finance = [...moduleSources.matchAll(/proposeFinance\(ctx,\s*'([a-z_]+)'/g)].map((m) => m[1])
    const proposed = new Set([...literal, ...ternary, ...finance])
    expect(proposed.size).toBeGreaterThanOrEqual(6)
    for (const k of proposed) expect(findAction(k), k).toBeDefined()
  })
  it('declares exactly the level, module and permissions of the database registry (0046)', () => {
    expect(seeded).toHaveLength(ACTIONS.length)
    for (const s of seeded) {
      const a = findAction(s.kind)!
      expect(a, s.kind).toBeDefined()
      expect({ module: a.module, level: a.level, permissions: [...a.permissions].sort() }).toEqual({ module: s.module, level: s.level, permissions: [...s.permissions].sort() })
    }
  })
  it('level 5 (money, collections, payroll, roles, deletions) cannot be an action', () => {
    expect(ACTION_LEVELS).toEqual(['draft', 'write', 'important'])
    expect(migration).toMatch(/level text not null check \(level in \('draft', 'write', 'important'\)\)/)
    // drafts of letters / vouchers are documents; nothing here moves money, records a payment, closes payroll, changes roles or deletes
    for (const a of ACTIONS) expect(a.kind).not.toMatch(/transfer|record|pay_|payroll|role|delete|remove/)
    expect(moduleSources).not.toMatch(/rpc\('(record_payment|bill_record_payment|payroll_close|bank_transfer|set_member_role|delete_[a-z_]+)'/)
  })
})

// ------------------------------------------------------------- generic executor
const UUID = '6f1c2a4e-1111-4222-8333-944455556666'
const UUID2 = '6f1c2a4e-1111-4222-8333-944455557777'
function ctx(kind: string, rpc: (name: string, args: Record<string, unknown>) => { error: { message: string } | null } = () => ({ error: null })) {
  const calls: { name: string; args: Record<string, unknown> }[] = []
  const saved: Record<string, unknown>[] = []
  const c: ActionContext = {
    supabase: { rpc: async (name: string, args: Record<string, unknown>) => { calls.push({ name, args }); return rpc(name, args) } } as unknown as ActionContext['supabase'],
    companyId: UUID2, actionId: UUID, kind, locale: 'es', today: '2026-12-05', progress: null,
    saveProgress: async (p) => { saved.push(p) },
  }
  return { c, calls, saved }
}
const crm = { kind: 'task', subject: 'Llamar', body: null, client_id: UUID, opportunity_id: null, due_at: '2026-12-10T09:00:00-04:00' }

describe('generic executor (same codes as before Phase 1)', () => {
  it('an unknown kind → unknown_kind; nothing is called', async () => {
    const { c, calls } = ctx('pay_bill')
    expect(await runAction(ACTIONS, c, {})).toEqual({ ok: false, error: 'unknown_kind' })
    expect(calls).toHaveLength(0)
  })
  it('a payload that does not match the kind → invalid_payload; nothing is called', async () => {
    for (const [kind, payload] of [['studio_draft', { kind: 'letter' }], ['studio_edit', { document_id: 'x' }], ['crm_note', { ...crm, extra: 1 }],
      ['studio_collection_letter', {}], ['studio_payment_voucher', { bill_id: UUID }], ['crm_task', { ...crm, kind: 'note' }], ['crm_note', crm]] as const) {
      const { c, calls } = ctx(kind)
      expect(await runAction(ACTIONS, c, payload), kind).toEqual({ ok: false, error: 'invalid_payload' })
      expect(calls, kind).toHaveLength(0)
    }
  })
  it('a CRM task is saved once by crm_save_activity with the action id as idempotency key', async () => {
    const { c, calls } = ctx('crm_task')
    expect(await runAction(ACTIONS, c, crm)).toEqual({ ok: true, link: `/clients/${UUID}`, missing: [] })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ name: 'crm_save_activity', args: { target: UUID2, idem: UUID, p_kind: 'task', p_origin: 'assistant' } })
  })
  it('CRM errors keep their codes', async () => {
    expect(await runAction(ACTIONS, ctx('crm_task', () => ({ error: { message: 'FORBIDDEN' } })).c, crm)).toEqual({ ok: false, error: 'forbidden' })
    expect(await runAction(ACTIONS, ctx('crm_task', () => ({ error: { message: 'boom' } })).c, crm)).toEqual({ ok: false, error: 'save_failed' })
  })
})
