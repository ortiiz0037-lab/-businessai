import { describe, expect, it } from 'vitest'
import { emailConfigured, resendEndpoint, sendEmail } from '@/lib/email/resend'

const KEY = 're_test_1234567890'   // fictitious, format only

describe('Resend endpoint', () => {
  it('is the real API unless a LOOPBACK test double is configured', () => {
    expect(resendEndpoint({})).toBe('https://api.resend.com/emails')
    expect(resendEndpoint({ RESEND_BASE_URL: 'http://127.0.0.1:3911' })).toBe('http://127.0.0.1:3911/emails')
    expect(resendEndpoint({ RESEND_BASE_URL: 'http://localhost:3911/' })).toBe('http://localhost:3911/emails')
  })
  it('never sends the key to another host', () => {
    for (const bad of ['https://evil.example', 'http://10.0.0.5:80', 'http://127.0.0.1.evil.example', 'http://localhost@evil.example', 'file:///etc/passwd', 'http://127.0.0.1:80/x'])
      expect(resendEndpoint({ RESEND_BASE_URL: bad })).toBe('https://api.resend.com/emails')
  })
})

describe('sendEmail', () => {
  it('sends nothing without a key and a sender', async () => {
    let called = false
    const r = await sendEmail({ to: 'a@b.co', subject: 's', text: 't' }, { source: {}, fetchImpl: (async () => { called = true; return new Response('{}') }) as typeof fetch })
    expect(r).toEqual({ ok: false, error: 'email_not_configured', notConfigured: true })
    expect(called).toBe(false)
    expect(emailConfigured({ RESEND_API_KEY: 'not-a-key', EMAIL_FROM: 'x@y.co' })).toBe(false)
  })
  it('posts one sanitized message and returns the provider id', async () => {
    const seen: { url: string; body: Record<string, unknown> }[] = []
    const fetchImpl = (async (url: string, init: RequestInit) => { seen.push({ url, body: JSON.parse(String(init.body)) }); return new Response(JSON.stringify({ id: 'em_1' })) }) as unknown as typeof fetch
    const r = await sendEmail({ to: 'cliente@ejemplo.com', subject: 'Factura\r\nBcc: x@y.co', text: 'Hola', fromName: 'Mi <Empresa>', replyTo: 'cobros@ejemplo.com' },
      { source: { RESEND_API_KEY: KEY, EMAIL_FROM: 'Facturas <facturas@ejemplo.com>' }, fetchImpl })
    expect(r).toEqual({ ok: true, id: 'em_1' })
    expect(seen).toHaveLength(1)
    expect(seen[0].url).toBe('https://api.resend.com/emails')
    expect(seen[0].body).toEqual({ from: 'Mi Empresa <facturas@ejemplo.com>', to: ['cliente@ejemplo.com'], subject: 'Factura Bcc: x@y.co', text: 'Hola', reply_to: 'cobros@ejemplo.com' })
  })
  it('reports a provider error without marking anything sent', async () => {
    const r = await sendEmail({ to: 'a@b.co', subject: 's', text: 't' }, { source: { RESEND_API_KEY: KEY, EMAIL_FROM: 'x@y.co' }, fetchImpl: (async () => new Response('no', { status: 422 })) as typeof fetch })
    expect(r).toEqual({ ok: false, error: 'http_422' })
  })
})
