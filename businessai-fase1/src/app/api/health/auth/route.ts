import { NextResponse } from 'next/server'
import { authHealth } from '@/lib/auth-health'

/** Read-only: which Supabase project sign-in uses and whether Auth accepts its key. No secrets, no personal data. */
export const dynamic = 'force-dynamic'

export async function GET() {
  const health = await authHealth(process.env)
  return NextResponse.json(health, { status: health.ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } })
}
