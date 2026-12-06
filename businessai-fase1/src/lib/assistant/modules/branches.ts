/** Branches. (SERVER ONLY; rules in src/lib/assistant/tools.ts.) */
import { z } from 'zod'
import { def, fail, out } from '@/lib/assistant/kit'

export const branchesTool = def({
  name: 'list_branches',
  description: 'Branches of the active company the user can see, whether the user belongs to each one, and whether CRM visibility is limited by branch. Use it to answer per-branch questions; never assume a branch the user does not belong to.',
  schema: z.object({ include_archived: z.boolean().optional() }).strict(),
  minTier: 'P1',
  allowed: () => true,
  async run(ctx, input) {
    let q = ctx.supabase.from('branches').select('id, name, code, address, archived_at').eq('company_id', ctx.companyId)
    if (!input.include_archived) q = q.is('archived_at', null)
    const [{ data, error }, { data: mine }, { data: st }] = await Promise.all([q.order('name').limit(50),
      ctx.supabase.from('branch_members').select('branch_id').eq('company_id', ctx.companyId).eq('user_id', ctx.userId),
      ctx.supabase.from('crm_settings').select('branch_scoping').eq('company_id', ctx.companyId).maybeSingle()])
    if (error) fail(/does not exist|schema cache/i.test(error.message) ? 'module_not_enabled' : 'data_unavailable')
    const own = new Set(((mine ?? []) as { branch_id: string }[]).map((m) => m.branch_id))
    const rows = (data ?? []) as { id: string; name: string; code: string; address: string | null; archived_at: string | null }[]
    return out({ branches_count: rows.length, crm_limited_by_branch: (st as { branch_scoping?: boolean } | null)?.branch_scoping === true,
      branches: rows.map((b) => ({ name: b.name, code: b.code, address: b.address, archived: !!b.archived_at, i_belong: own.has(b.id), id: b.id })) },
    { branches_count: 'count', name: 'text', code: 'text', address: 'text', id: 'text' }, { source: 'branches, branch_members, crm_settings', complete: rows.length < 50 })
  },
})

