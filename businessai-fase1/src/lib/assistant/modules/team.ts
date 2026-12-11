/**
 * Team (0018): members of the company and pending invitations — READ ONLY. (SERVER ONLY; rules in src/lib/assistant/tools.ts.)
 * company_members (members.view) is the function of the team screen; invitations are read under RLS (members.invite).
 * Changing roles or removing people is level 5 (screen only): this tool never does it.
 */
import { z } from 'zod'
import { def, dbFail, out } from '@/lib/assistant/kit'

/** people and invitations listed at most (counts are always exact) */
export const LIST_CAP = 50

export const teamMembers = def({
  name: 'list_team_members',
  description: 'People of the company (0018 company_members, the team screen): email, role (owner, admin, member), status and the date they joined, counts per role and status, and — for users who may invite — the pending invitations (email, role, expiry). Read only: roles, invitations and removals are changed only on the team screen.',
  schema: z.object({}).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['members.view'],
  async run(ctx) {
    const [{ data, error }, inv] = await Promise.all([
      ctx.supabase.rpc('company_members', { target: ctx.companyId }),
      ctx.access.perms['members.invite']
        ? ctx.supabase.from('invitations').select('email, role, expires_at', { count: 'exact' }).eq('company_id', ctx.companyId).is('accepted_at', null).is('revoked_at', null)
          .gt('expires_at', new Date().toISOString()).order('created_at', { ascending: false }).order('id').limit(LIST_CAP)
        : Promise.resolve({ data: null, error: null, count: null }),
    ])
    dbFail(error); dbFail(inv.error)
    const rows = (data ?? []) as { user_id: string; email: string | null; role: string; status: string; joined_at: string }[]
    const count = (f: (r: (typeof rows)[number]) => boolean) => rows.filter(f).length
    const invites = inv.data as { email: string; role: string; expires_at: string }[] | null
    // pending invitations: the exact count from the database, even when only the newest LIST_CAP are listed
    const pending = invites === null ? null : Math.max(inv.count ?? invites.length, invites.length)
    const membersPartial = rows.length > LIST_CAP, invitationsPartial = pending !== null && invites !== null && pending > invites.length
    return out({
      members: rows.length, owners: count((r) => r.role === 'owner'), admins: count((r) => r.role === 'admin'), regular_members: count((r) => r.role === 'member'),
      active: count((r) => r.status === 'active'), not_active: count((r) => r.status !== 'active'),
      people: rows.slice(0, LIST_CAP).map((r) => ({ email: r.email, role: r.role, status: r.status, joined: r.joined_at.slice(0, 10), is_you: r.user_id === ctx.userId })),
      people_shown: Math.min(rows.length, LIST_CAP),
      pending_invitations: pending,
      invitations_shown: invites === null ? null : invites.length,
      invitations_partial: invitationsPartial,
      invitations: invites === null ? null : invites.map((i) => ({ email: i.email, role: i.role, expires: i.expires_at.slice(0, 10) })),
      link: '/settings/team',
    }, { members: 'count', owners: 'count', admins: 'count', regular_members: 'count', active: 'count', not_active: 'count', email: 'text', role: 'text', status: 'text', joined: 'date',
      is_you: 'text', people_shown: 'count', pending_invitations: 'count', invitations_shown: 'count', invitations_partial: 'text', expires: 'date' },
    { source: 'company_members + invitations (0018)', complete: !membersPartial && !invitationsPartial,
      note: [invites === null ? 'pending invitations need the invite permission' : null,
        invitationsPartial ? `${pending} invitations are pending; only the newest ${invites?.length} are listed (the full list is on the team screen)` : null,
        membersPartial ? `the company has ${rows.length} people; only the first ${LIST_CAP} are listed` : null].filter(Boolean).join('; ') || undefined })
  },
})
