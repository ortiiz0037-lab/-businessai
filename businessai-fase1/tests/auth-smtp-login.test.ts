import { createServer, connect, type AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { smtpLogin } from '../scripts/staging/auth-smtp.mjs'

const seen: string[] = []
const server = createServer((s) => {
  s.write('220 fake ESMTP\r\n')
  s.on('data', (d) => {
    for (const line of d.toString().split('\r\n').filter(Boolean)) {
      seen.push(line.split(' ')[0])
      if (line.startsWith('EHLO')) s.write('250-fake\r\n250 AUTH PLAIN\r\n')
      else if (line.startsWith('AUTH PLAIN ')) {
        const [, user, pass] = Buffer.from(line.slice(11), 'base64').toString().split('\0')
        s.write(user === 'resend' && pass === 're_good' ? '235 ok\r\n' : '535 invalid credentials\r\n')
      } else if (line === 'QUIT') { s.write('221 bye\r\n'); s.end() }
    }
  })
})
let port = 0
beforeAll(() => new Promise<void>((r) => server.listen(0, '127.0.0.1', () => { port = (server.address() as AddressInfo).port; r() })))
afterAll(() => new Promise<void>((r) => server.close(() => r())))
const open = () => connect(port, '127.0.0.1')

describe('auth-smtp.mjs smtpLogin (checks the stored Resend key without sending)', () => {
  it('accepts a valid key and rejects a revoked one', async () => {
    expect(await smtpLogin({ pass: 're_good', open })).toBe('accepted')
    expect(await smtpLogin({ pass: 're_revoked', open })).toBe('rejected')
  })
  it('never sends a message: only EHLO, AUTH and QUIT', async () => {
    await smtpLogin({ pass: 're_good', open })
    expect([...new Set(seen)].sort()).toEqual(['AUTH', 'EHLO', 'QUIT'])
  })
  it('reports an unreachable server as an error, not as a valid key', async () => {
    const r = await smtpLogin({ pass: 're_good', open: () => connect(1, '127.0.0.1') })
    expect(r.startsWith('error:')).toBe(true)
  })
})
