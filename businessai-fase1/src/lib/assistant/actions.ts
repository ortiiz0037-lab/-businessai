/**
 * Central registry of the assistant's CONFIRMED ACTIONS (SERVER ONLY) — global assistant, Phase 1.
 *
 * A tool never writes: it calls assistant_propose(kind, summary, payload). The user confirms on screen,
 * the server claims the action with its signature and runs the action registered here for that kind.
 * Every module declares its actions next to its tools (src/lib/assistant/modules/<module>.ts).
 *
 * Levels (approved architecture):
 *   0 consult · 1 recommend      — tools only, no action
 *   2 draft                      — creates a draft the user reviews (confirm)
 *   3 write                      — changes business data (confirm with before / after)          [Phase 3, draft 0047]
 *   4 important                  — sends emails / documents, issues invoices (reinforced, tap-only
 *                                  confirmation with recipients and amounts, 10-minute expiry)  [Phase 4, draft 0047]
 *   5 screen-only                — money movements, collections, payroll close, roles, deletions:
 *                                  NEVER an action; only prepare_operation (a link to the screen).
 * Level 5 therefore has no ActionLevel on purpose: it cannot be registered.
 *
 * The database is the authority (draft 0046, supabase/migrations/, gated by STAGING-GATE: public.assistant_action_kinds gives each kind its
 * level and the permissions assistant_propose requires; until it is applied, 0041 enforces the same values with
 * its fixed list); this registry must declare the same values — tests/assistant-actions.test.ts checks it.
 */
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Locale } from '@/lib/i18n/app'
import type { PermissionKey } from '@/lib/assistant/kit'

export type ActionLevel = 'draft' | 'write' | 'important'
export const ACTION_LEVELS: readonly ActionLevel[] = ['draft', 'write', 'important']
export const ACTION_MODULES = ['studio', 'crm', 'clients', 'catalog', 'documents', 'inventory', 'workforce', 'payables'] as const
export type ActionModule = (typeof ACTION_MODULES)[number]

export type ActionResult = { ok: true; link: string; missing: string[] } | { ok: false; error: string }

/** What an action receives: the user's session (RLS applies) and the claimed row. Progress is saved signed by the server. */
export type ActionContext = {
  supabase: SupabaseClient
  companyId: string
  actionId: string
  kind: string
  locale: Locale
  today: string
  /** progress saved by an earlier attempt of this same action (retries are idempotent) */
  progress: Record<string, unknown> | null
  saveProgress: (progress: Record<string, unknown>) => Promise<void>
}

export type ActionDef<S extends z.ZodType = z.ZodType> = {
  kind: string
  module: ActionModule
  level: ActionLevel
  /** every one is required to PROPOSE it (assistant_propose, 0046) */
  permissions: readonly PermissionKey[]
  payload: S
  execute: (ctx: ActionContext, payload: z.infer<S>) => Promise<ActionResult>
}

export const defineAction = <S extends z.ZodType>(a: ActionDef<S>): ActionDef => a as unknown as ActionDef

/** Runs a registered action: validates the stored payload, then executes. Same error codes as before Phase 1. */
export async function runAction(registry: readonly ActionDef[], ctx: ActionContext, rawPayload: unknown): Promise<ActionResult> {
  const action = registry.find((a) => a.kind === ctx.kind)
  if (!action) return { ok: false, error: 'unknown_kind' }
  const payload = action.payload.safeParse(rawPayload)
  if (!payload.success) return { ok: false, error: 'invalid_payload' }
  return action.execute(ctx, payload.data)
}

/**
 * Permissions are checked when the action is PROPOSED (assistant_propose, 0046). They are checked AGAIN right before it
 * runs: a role narrowed (or a membership suspended) between the proposal and the Confirm tap must not still execute it.
 * Defence in depth — every module function / RLS policy the action calls keeps its own check as well.
 */
export async function stillAllowed(supabase: Pick<SupabaseClient, 'rpc'>, companyId: string, action: Pick<ActionDef, 'permissions'> | undefined): Promise<boolean> {
  if (!action) return false
  const checks = await Promise.all(action.permissions.map((permission) => supabase.rpc('has_permission', { target: companyId, permission })))
  return checks.every((c) => !c.error && c.data === true)
}
