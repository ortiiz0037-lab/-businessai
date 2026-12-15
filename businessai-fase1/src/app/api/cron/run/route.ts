import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { runScheduler } from '@/lib/scheduler'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * One scheduler pass (draft 0048). Only the scheduler calls it: `Authorization: Bearer <CRON_SECRET>`
 * (≥ 32 characters, constant-time comparison; Vercel Cron sends it from the CRON_SECRET variable).
 * Without CRON_SECRET configured it refuses everything.
 */
async function handle(request: Request) {
  const secret = Buffer.from(process.env.CRON_SECRET?.trim() ?? '')
  const got = Buffer.from((request.headers.get('authorization') ?? '').replace(/^Bearer /, ''))
  // compared as bytes: a header with non-ASCII characters of the same length must be a 401, not a thrown RangeError
  if (secret.length < 32 || got.length !== secret.length || !timingSafeEqual(got, secret)) {
    return NextResponse.json({ ok: false }, { status: 401 })
  }
  let db
  try { db = createAdminClient() } catch { return NextResponse.json({ ok: false, error: 'not_configured' }, { status: 503 }) }
  const r = await runScheduler(db)
  return NextResponse.json(r, { status: r.ok ? 200 : 503 })
}

export const GET = handle
export const POST = handle
