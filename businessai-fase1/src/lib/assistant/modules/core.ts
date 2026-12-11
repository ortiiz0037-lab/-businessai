/** Cross-module tools: exact calculations over results of this turn, and operations prepared for their screen. (SERVER ONLY; rules in src/lib/assistant/tools.ts.) */
import { z } from 'zod'
import { calculate } from '@/lib/intelligence/facts'
import { def, uuid, fail, out, type PermissionKey } from '@/lib/assistant/kit'

export const calc = def({
  name: 'calculate',
  description: 'Exact arithmetic over values ALREADY returned by tools in this turn, referenced by path (e.g. "T1.sum_balance", "T2.invoiced_this_month.total"). operation: sum, difference (a − b), percent_of (a as % of b), percent_change (from a to b). Operands must be all money (same currency) or all counts. Use it for every derived figure; never compute in your head.',
  schema: z.object({ operation: z.enum(['sum', 'difference', 'percent_of', 'percent_change']), operands: z.array(z.string().regex(/^T\d{1,3}(\.[A-Za-z0-9_]{1,40}){1,8}$/)).min(2).max(10) }).strict(),
  minTier: 'P1',
  allowed: () => true,
  async run(ctx, input) {
    try { return calculate(ctx.facts, input.operation, input.operands) } catch (e) { fail(String((e as Error).message).replace(/^calc:/, 'calc_').slice(0, 60)) }
  },
})


const OPERATIONS = {
  new_invoice: { perm: 'documents.create', level: 'execute', link: (i: { client_id?: string }) => `/documents/new?type=invoice${i.client_id ? `&client=${i.client_id}` : ''}` },
  new_quote: { perm: 'documents.create', level: 'execute', link: (i: { client_id?: string }) => `/documents/new?type=quote${i.client_id ? `&client=${i.client_id}` : ''}` },
  record_payment: { perm: 'payments.record', level: 'execute', link: (i: { document_id?: string }) => (i.document_id ? `/payments/new?document=${i.document_id}` : '/payments/new') },
  send_or_issue_invoice: { perm: 'documents.edit', level: 'issue', link: (i: { document_id?: string }) => (i.document_id ? `/documents/${i.document_id}` : '/documents') },
  new_client: { perm: 'clients.create', level: 'execute', link: () => '/clients' },
  new_bill: { perm: 'payables.create', level: 'execute', link: () => '/payables/new' },
  issue_studio_document: { perm: 'studio.issue', level: 'issue', link: (i: { studio_document_id?: string }) => (i.studio_document_id ? `/studio/${i.studio_document_id}` : '/studio') },
  record_vendor_payment: { perm: 'payables.pay', level: 'execute', link: (i: { bill_id?: string }) => (i.bill_id ? `/payables/${i.bill_id}` : '/payables') },
  new_catalog_item: { perm: 'catalog.manage', level: 'execute', link: () => '/catalog' },
  edit_catalog_item: { perm: 'catalog.manage', level: 'execute', link: (i: { catalog_item_id?: string }) => (i.catalog_item_id ? `/catalog/${i.catalog_item_id}` : '/catalog') },
} as const satisfies Record<string, { perm: PermissionKey; level: 'execute' | 'issue'; link: (i: Record<string, string | undefined>) => string }>


export const prepare = def({
  name: 'prepare_operation',
  description: 'Prepare an operation that the USER must complete and confirm on its own screen (create an invoice or quote, record a client payment, send/issue an invoice, add a client or a bill, issue a Studio document, record a vendor payment, add or edit a catalog item). Returns the link to that screen, prefilled where possible. It does not execute anything: never say it was done.',
  schema: z.object({ operation: z.enum(Object.keys(OPERATIONS) as [keyof typeof OPERATIONS, ...(keyof typeof OPERATIONS)[]]), client_id: uuid.optional(), document_id: uuid.optional(), studio_document_id: uuid.optional(),
    bill_id: uuid.optional(), catalog_item_id: uuid.optional() }).strict(),
  minTier: 'P1',
  allowed: () => true,
  async run(ctx, input) {
    const op = OPERATIONS[input.operation]
    if (!ctx.access.perms[op.perm]) fail('forbidden')
    return out({ operation: input.operation, level: op.level, link: op.link(input as Record<string, string | undefined>), executed: false, user_must_complete_and_confirm_on_screen: true }, {}, { source: 'prepare_operation', complete: true })
  },
})

