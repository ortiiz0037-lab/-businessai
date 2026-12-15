import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { getActiveMembership } from '@/lib/active-company'
import { getLocale } from '@/lib/i18n/server'
import { clientsCsv, type ClientExportRow } from '@/lib/crm/client-csv'
import { fetchAllPages } from '@/lib/supabase/paged'

/** CSV export of the clients the user can see (RLS: clients.view and branch scope). Formula injection guarded. */
export async function GET() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'auth_required' }, { status: 401 })
  const member = await getActiveMembership(supabase, user.id)
  if (!member) return NextResponse.json({ error: 'forbidden' }, { status: 403 })
  const { data: can } = await supabase.rpc('has_permission', { target: member.companyId, permission: 'clients.view' })
  if (can !== true) return NextResponse.json({ error: 'forbidden' }, { status: 403 })
  const res = await fetchAllPages<ClientExportRow>((from, to) => supabase.from('clients')
    .select('name, business_name, email, phone, address, city, state, postal_code, notes, kind, legal_name, tax_id, lifecycle, source')
    .eq('company_id', member.companyId).order('name').order('id').range(from, to))
  if (res.error || res.truncated) return NextResponse.json({ error: res.truncated ? 'too_many_rows' : 'export_failed' }, { status: res.truncated ? 413 : 500 })
  const csv = clientsCsv(res.rows, (await getLocale()) === 'en' ? 'en' : 'es')
  return new NextResponse(csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="clientes-${new Date().toISOString().slice(0, 10)}.csv"`, 'Cache-Control': 'no-store' } })
}
