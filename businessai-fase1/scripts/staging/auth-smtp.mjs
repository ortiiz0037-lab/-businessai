#!/usr/bin/env node
/**
 * Custom SMTP (Resend) for the STAGING Supabase project only — Management API.
 *
 *   --plan   (default) READ-ONLY: checks the sending domain's DNS records (public DNS, no key needed) and shows
 *            the staging project's current SMTP state (never the password) and exactly what --apply would set.
 *   --apply  writes ONLY the smtp_* fields of the staging project, then reads back to verify. Sends no email.
 *
 * Both modes also log in to smtp.resend.com:465 with the stored key exactly as Supabase does (AUTH PLAIN, then QUIT:
 * no message is ever sent): a revoked or wrong key — the usual reason Auth emails stop arriving — is reported, and
 * --apply refuses to write it. They also show the email rate limit and whether the recovery template still uses
 * token_hash.
 * Refuses unless: pinned staging ref, not production, Site URL is EXPECTED_SITE_URL, and the DNS records Resend
 * needs (DKIM, bounce MX, SPF) are published — sending from an unverified domain would break staging Auth email.
 * Env: SUPABASE_ACCESS_TOKEN, RESEND_SMTP_KEY (apply only), STAGING_PROJECT_REF, PINNED_STAGING_REF,
 *      PRODUCTION_PROJECT_REF, EXPECTED_SITE_URL, SENDER_DOMAIN, SENDER_NAME.
 */
import { resolveMx, resolveTxt } from 'node:dns/promises'
import { connect as tlsConnect } from 'node:tls'
import { checkTarget } from './auth-templates.mjs'

export const SMTP = { host: 'smtp.resend.com', port: '465', user: 'resend' }

/** The smtp_* fields to send (pure). The password is the Resend API key; it is never printed. */
export function smtpPatch({ domain, name, key }) {
  return {
    smtp_host: SMTP.host, smtp_port: SMTP.port, smtp_user: SMTP.user, smtp_pass: key,
    smtp_admin_email: `no-reply@${domain}`, smtp_sender_name: name,
  }
}

/** Sender domain sanity (pure): a subdomain of mybusinessai.site, never the bare domain. */
export function checkDomain(domain) {
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.mybusinessai\.site$/.test(domain ?? '')) return 'SENDER_DOMAIN must be a subdomain of mybusinessai.site'
  return null
}

/** What Resend needs to be published (pure check of DNS answers). The exact values are Resend's own (they changed
 *  over time: Amazon SES or Resend's MTA); Resend's "Verified" status is the authority on them, this only checks
 *  that a DKIM key, a bounce MX and an SPF record exist where Resend puts them. */
export function judgeDns({ dkim, mx, spf }) {
  return [
    { ok: dkim.some((t) => /p=[A-Za-z0-9+/=]{100,}/.test(t)), text: 'DKIM TXT resend._domainkey.<domain> published' },
    { ok: mx.some((m) => /^[a-z0-9.-]+\.[a-z]{2,}\.?$/i.test(m.exchange ?? '')), text: 'bounce MX send.<domain> published' },
    { ok: spf.some((t) => /^v=spf1 .*(include:|ip4:|ip6:)/.test(t)), text: 'SPF TXT send.<domain> published' },
  ]
}

/**
 * Logs in to the SMTP server with user/pass and quits WITHOUT sending anything. 'accepted' | 'rejected' | 'error: …'.
 * `open` is injectable for tests (default: implicit TLS, certificate verified).
 */
export function smtpLogin({ host = SMTP.host, port = Number(SMTP.port), user = SMTP.user, pass, open, timeoutMs = 20_000 }) {
  return new Promise((resolve) => {
    const sock = open ? open() : tlsConnect({ host, port, servername: host })
    let buf = '', step = 0, done = false
    const finish = (r) => { if (done) return; done = true; clearTimeout(t); try { sock.write('QUIT\r\n') } catch { /* closed */ } sock.end(); resolve(r) }
    const t = setTimeout(() => finish('error: timeout'), timeoutMs)
    sock.on('error', (e) => finish(`error: ${String(e.code ?? e.message).slice(0, 80)}`))
    sock.on('data', (d) => {
      buf += d.toString('utf8')
      // wait for a complete reply (last line "NNN " not "NNN-")
      const lines = buf.split('\r\n').filter(Boolean)
      const last = lines.at(-1) ?? ''
      if (!/^\d{3} /.test(last) || !buf.endsWith('\r\n')) return
      const code = Number(last.slice(0, 3)); buf = ''
      if (step === 0) { if (code !== 220) return finish(`error: greeting ${code}`); step = 1; sock.write('EHLO businessai-check\r\n') }
      else if (step === 1) { if (code !== 250) return finish(`error: EHLO ${code}`); step = 2; sock.write(`AUTH PLAIN ${Buffer.from(`\0${user}\0${pass}`).toString('base64')}\r\n`) }
      else if (step === 2) finish(code === 235 ? 'accepted' : code === 535 || code === 534 || code === 530 ? 'rejected' : `error: AUTH ${code}`)
    })
  })
}

async function main() {
  const env = process.env
  const apply = process.argv.includes('--apply')
  const domain = env.SENDER_DOMAIN
  const name = env.SENDER_NAME || 'BusinessAI (Staging)'
  if (!env.SUPABASE_ACCESS_TOKEN) throw new Error('secret SUPABASE_ACCESS_TOKEN is not set')
  const bad = checkTarget(env) ?? checkDomain(domain); if (bad) throw new Error(bad)

  const txt = async (h) => (await resolveTxt(h).catch(() => [])).map((r) => r.join(''))
  const mx = await resolveMx(`send.${domain}`).catch(() => [])
  const dns = judgeDns({ dkim: await txt(`resend._domainkey.${domain}`), mx, spf: await txt(`send.${domain}`) })
  for (const d of dns) console.log(`${d.ok ? 'PASS' : 'FAIL'}: ${d.text.replaceAll('<domain>', domain)}`)
  if (dns.some((d) => !d.ok)) {
    // where the bounce/SPF records were actually published (public records only, read-only)
    const root = domain.split('.').slice(-2).join('.')
    for (const h of [...new Set([`send.${domain}`, `send.${root}`, domain, `send.mail.${domain}`])]) {
      const m = (await resolveMx(h).catch(() => [])).map((r) => `MX ${r.priority} ${r.exchange}`)
      const t = (await txt(h)).filter((v) => v.startsWith('v=spf1')).map((v) => `TXT ${v}`)
      console.log(`  ${h}: ${[...m, ...t].join(' · ') || 'no MX / SPF'}`)
    }
  } else {
    const shown = [...mx.map((r) => `MX ${r.priority} ${r.exchange}`), ...(await txt(`send.${domain}`)).filter((v) => v.startsWith('v=spf1')).map((v) => `TXT ${v}`)]
    console.log(`  send.${domain}: ${shown.join(' · ')}`)
  }

  // the Resend key first: its result does not depend on the Supabase token
  let keyState = 'absent'
  if (env.RESEND_SMTP_KEY) keyState = await smtpLogin({ pass: env.RESEND_SMTP_KEY })
  console.log(`${keyState === 'accepted' ? 'PASS' : 'FAIL'}: the stored Resend key ${keyState === 'accepted' ? 'logs in to' : `does not log in to (${keyState})`} ${SMTP.host}:${SMTP.port} — no email sent`)
  const url = `https://api.supabase.com/v1/projects/${env.STAGING_PROJECT_REF}/config/auth`
  const call = async (method, body) => {
    const res = await fetch(url, { method, headers: { Authorization: `Bearer ${env.SUPABASE_ACCESS_TOKEN}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    const json = await res.json().catch(() => ({}))
    const why = String(json?.message ?? json?.msg ?? json?.error ?? '').replace(/(sbp|re)_[A-Za-z0-9_]+/g, '[key]').slice(0, 300)
    if (!res.ok) throw new Error(`Management API ${method} config/auth: HTTP ${res.status}${why ? ` — ${why}` : ''}`)
    return json
  }
  const cfg = await call('GET')
  const site = checkTarget(env, cfg.site_url)
  console.log(`Project: ${env.STAGING_PROJECT_REF} (staging). ${site ? `FAIL: ${site}` : `PASS: Site URL is ${env.EXPECTED_SITE_URL}`}`)
  console.log(`Current SMTP: ${cfg.smtp_host ? `${cfg.smtp_host}:${cfg.smtp_port} as ${cfg.smtp_user}, from ${cfg.smtp_sender_name ?? ''} <${cfg.smtp_admin_email ?? ''}>` : 'Supabase default email service'}`)
  const rec = String(cfg.mailer_templates_recovery_content ?? '')
  console.log(`Email rate limit: ${cfg.rate_limit_email_sent ?? 'unknown'} per hour · recovery template uses token_hash: ${rec ? /token_hash=\{\{ *\.TokenHash *\}\}/.test(rec) : 'default template'}`)
  const target = smtpPatch({ domain, name, key: '[secret]' })
  console.log(`Would set: ${target.smtp_host}:${target.smtp_port}, user ${target.smtp_user}, password = the Resend key (secret), from ${name} <${target.smtp_admin_email}>`)
  if (site || dns.some((d) => !d.ok)) { console.log('STOP — nothing written (see FAIL lines).'); process.exit(1) }
  if (process.argv.includes('--check')) {
    // scheduled health check (read-only): Staging must send through Resend, from the expected sender, with a key
    // Resend accepts; anything else is drift that stops recovery / confirmation emails
    const live = cfg.smtp_host === SMTP.host && String(cfg.smtp_port) === SMTP.port && cfg.smtp_user === SMTP.user && cfg.smtp_admin_email === target.smtp_admin_email
    console.log(`${live ? 'PASS' : 'FAIL'}: Staging Auth sends through ${SMTP.host} from ${target.smtp_admin_email}`)
    if (!live || keyState !== 'accepted') process.exit(1)
    return
  }
  if (!apply) { console.log('PLAN ONLY — nothing was written.'); return }
  if (!env.RESEND_SMTP_KEY?.startsWith('re_')) throw new Error('secret STAGING_RESEND_SMTP_KEY is not set or is not a Resend API key')
  if (keyState !== 'accepted') { console.log('STOP — the stored Resend key is not accepted by Resend: create a new Sending-access key in Resend, replace the Staging Resend key secret in GitHub, run again. Nothing written.'); process.exit(1) }
  await call('PATCH', smtpPatch({ domain, name, key: env.RESEND_SMTP_KEY }))
  const after = await call('GET')
  const ok = after.smtp_host === SMTP.host && String(after.smtp_port) === SMTP.port && after.smtp_user === SMTP.user &&
    after.smtp_admin_email === target.smtp_admin_email && after.smtp_sender_name === name && !checkTarget(env, after.site_url)
  console.log(`${ok ? 'PASS' : 'FAIL'}: staging now sends Auth email through ${SMTP.host} from ${name} <${target.smtp_admin_email}>; Site URL unchanged`)
  if (!ok) process.exit(1)
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(`ERROR: ${e.message}`); process.exit(1) })
