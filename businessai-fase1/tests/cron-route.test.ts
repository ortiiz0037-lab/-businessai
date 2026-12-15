import { afterEach, describe, expect, it, vi } from 'vitest'

const run = vi.fn()
const admin = vi.fn()
vi.mock('@/lib/scheduler', () => ({ runScheduler: (...a: unknown[]) => run(...a) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => admin() }))

describe('/api/cron/run', () => {
  const SECRET = 'a'.repeat(40)
  const req = (auth?: string) => new Request('http://localhost/api/cron/run', { headers: auth ? { authorization: auth } : {} })
  afterEach(() => { vi.unstubAllEnvs(); run.mockReset(); admin.mockReset() })

  it('refuses without CRON_SECRET, with a short one, or with a wrong / missing bearer, and runs nothing', async () => {
    const { GET, POST } = await import('@/app/api/cron/run/route')
    vi.stubEnv('CRON_SECRET', '')
    expect((await GET(req(`Bearer ${SECRET}`))).status).toBe(401)
    vi.stubEnv('CRON_SECRET', 'short')
    expect((await GET(req('Bearer short'))).status).toBe(401)
    vi.stubEnv('CRON_SECRET', SECRET)
    for (const a of [undefined, 'Bearer ', `Bearer ${'b'.repeat(40)}`, `Bearer ${SECRET}x`, SECRET.slice(1), `Bearer ${'é'.repeat(40)}`, `bearer ${SECRET}`])
      expect((await POST(req(a))).status).toBe(401)
    expect(admin).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

  it('answers 503 without the service role, and the pass result with the right secret', async () => {
    const { GET } = await import('@/app/api/cron/run/route')
    vi.stubEnv('CRON_SECRET', SECRET)
    admin.mockImplementationOnce(() => { throw new Error('missing service role') })
    let res = await GET(req(`Bearer ${SECRET}`))
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ ok: false, error: 'not_configured' })
    admin.mockReturnValue({})
    run.mockResolvedValueOnce({ ok: true, jobs: [], reminders: { claimed: 0, sent: 0, failed: 0, skipped: 'email_not_configured' } })
    res = await GET(req(`Bearer ${SECRET}`))
    expect(res.status).toBe(200)
    expect((await res.json()).ok).toBe(true)
    run.mockResolvedValueOnce({ ok: false, jobs: [], reminders: {}, error: 'scheduler_unavailable' })
    expect((await GET(req(`Bearer ${SECRET}`))).status).toBe(503)
  })
})
