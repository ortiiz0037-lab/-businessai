/**
 * The assistant's tools (SERVER ONLY). Each tool:
 *   - is offered to the model only when the user holds its permissions (and
 *     the plan includes the module), and checks them again when it runs;
 *   - runs with the USER'S session: PostgreSQL RLS and the module functions
 *     apply exactly as on the screens (no service role, no SQL text);
 *   - takes the company from the session, never from the model;
 *   - validates its input with zod (strict JSON schema for the model);
 *   - returns TYPED data (every field has a declared kind, money as exact
 *     decimal strings built from integer cents) with metadata: company
 *     currency, period / as_of, source and whether the result is complete.
 *     Totals come from SQL over every row (0030), never from a page of rows.
 *   - never issues, sends, pays or deletes. The only write is a PROPOSAL
 *     tied to the server's open turn, confirmed later by the user.
 *
 * Layout (global assistant, Phase 1): each module of BusinessAI declares its tools in
 * src/lib/assistant/modules/<module>.ts on the shared kit (src/lib/assistant/kit.ts); this file
 * assembles them in a FIXED order (the order is part of the model's prompt and of its cache).
 * Confirmed actions are registered the same way (src/lib/assistant/actions.ts) and collected in ACTIONS.
 */
import { z } from 'zod'
import type { ToolSpec } from '@/lib/intelligence/types'
import type { Access, ToolDef } from '@/lib/assistant/kit'
import { overview, recommendations } from '@/lib/assistant/modules/dashboard'
import { clients, client, proposeClientUpdate, actions as clientActions } from '@/lib/assistant/modules/clients'
import { invoices, payments, documents, aging } from '@/lib/assistant/modules/sales'
import { bills, budget } from '@/lib/assistant/modules/payables'
import { income, bank } from '@/lib/assistant/modules/finance'
import { employees, attendance, workforceStatus } from '@/lib/assistant/modules/workforce'
import { pipeline, opportunities, followups, proposeActivity, proposeOpportunityMove, actions as crmActions } from '@/lib/assistant/modules/crm'
import { catalogSearch, proposeCatalogUpdate, actions as catalogActions } from '@/lib/assistant/modules/catalog'
import { branchesTool } from '@/lib/assistant/modules/branches'
import { studioDocs, readStudioDoc, proposeDraft, proposeEdit, proposeLetter, proposeVoucher, actions as studioActions } from '@/lib/assistant/modules/studio'
import type { ActionDef } from '@/lib/assistant/actions'
import { calc, prepare } from '@/lib/assistant/modules/core'
import { inventoryStatus, stockLevels } from '@/lib/assistant/modules/inventory'
import { posSales, posShifts } from '@/lib/assistant/modules/pos'
import { balanceSheet, trialBalance } from '@/lib/assistant/modules/accounting'
import { payrollRuns, payrollRun } from '@/lib/assistant/modules/payroll'
import { teamMembers } from '@/lib/assistant/modules/team'
import { subscriptionStatus } from '@/lib/assistant/modules/subscription'
import { vendorsTool, proposePoDraft, proposeAdjustment, proposeReorder, proposeShift, proposeEmployeeUpdate, proposeBillDraft, proposeVendor, actions as operationActions } from '@/lib/assistant/modules/operations'
import { issue as proposeDocumentIssue, email as proposeDocumentEmail, actions as documentActions } from '@/lib/assistant/modules/documents'

export { PERMISSION_KEYS, loadAccess, ToolError, type PermissionKey, type Access, type ToolContext, type ToolDef } from '@/lib/assistant/kit'
export { rankSignals, type Signal } from '@/lib/assistant/modules/dashboard'

export const TOOLS: ToolDef[] = [overview, invoices, payments, bills, budget, clients, client, documents, employees, attendance, workforceStatus, income, bank, studioDocs, pipeline, opportunities, followups,
  catalogSearch, branchesTool, aging, recommendations, readStudioDoc, calc, proposeDraft, proposeActivity, proposeLetter, proposeVoucher, proposeEdit, prepare,
  // Phase 2 — read tools of inventory, POS, accounting, payroll, team and subscription (appended: the order above is unchanged)
  inventoryStatus, stockLevels, posSales, posShifts, balanceSheet, trialBalance, payrollRuns, payrollRun, teamMembers, subscriptionStatus,
  // Phases 3 and 4 — level 3 writes (before / after) and level 4 important actions (reinforced confirmation); offered only where draft 0047 exists
  proposeClientUpdate, proposeCatalogUpdate, proposeOpportunityMove, proposeDocumentIssue, proposeDocumentEmail,
  // operations (draft 0049): vendors read tool; inventory, workforce and payables proposals — offered only where their kind is registered
  vendorsTool, proposePoDraft, proposeAdjustment, proposeReorder, proposeShift, proposeEmployeeUpdate, proposeBillDraft, proposeVendor]
export const TOOL_NAMES = TOOLS.map((t) => t.name)
export const findTool = (name: string) => TOOLS.find((t) => t.name === name)

/** Every confirmed action of every module (central registry; executed by service.ts after the user's confirmation). */
export const ACTIONS: readonly ActionDef[] = [...studioActions, ...crmActions, ...clientActions, ...catalogActions, ...documentActions, ...operationActions]
export const findAction = (kind: string) => ACTIONS.find((a) => a.kind === kind)

/** JSON schema for strict tool use: numeric / length / pattern keywords are validated here with zod instead. */
export function strictSchema(schema: z.ZodObject): Record<string, unknown> {
  const raw = z.toJSONSchema(schema, { target: 'draft-7' }) as Record<string, unknown>
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip)
    if (!v || typeof v !== 'object') return v
    const o: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) {
      if (['$schema', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'pattern', 'minItems', 'maxItems', 'multipleOf'].includes(k)) continue
      // strict tool use supports anyOf (not oneOf): a discriminated union is exclusive by its "op" const anyway
      o[k === 'oneOf' ? 'anyOf' : k] = strip(x)
    }
    if (o.type === 'object') o.additionalProperties = false
    return o
  }
  return strip(raw) as Record<string, unknown>
}

/** The tools this user may use now, as sent to the model (provider-neutral). */
export function toolsFor(access: Access): ToolSpec[] {
  return TOOLS.filter((t) => t.allowed(access)).map((t) => ({ name: t.name, description: t.description, inputSchema: strictSchema(t.schema) }))
}
