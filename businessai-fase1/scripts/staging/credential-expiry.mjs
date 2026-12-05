#!/usr/bin/env node
/**
 * Warns before a credential expires, from DATES kept as repository variables (never from the secrets themselves):
 *   READ_EXPIRES, WRITE_EXPIRES, RESEND_EXPIRES = YYYY-MM-DD (empty = not recorded / no expiry).
 * Fails (exit 1) when a date is invalid, already past, or within WARN_DAYS (default 30); prints only names and dates.
 */
import { fileURLToPath } from 'node:url'

const NAMES = {
  READ_EXPIRES: 'STAGING_SUPABASE_CONFIG_READ_TOKEN',
  WRITE_EXPIRES: 'STAGING_SUPABASE_CONFIG_WRITE_TOKEN',
  RESEND_EXPIRES: 'STAGING_RESEND_SMTP_KEY',
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {Date} [now]
 */
export function judge(env, now = new Date()) {
  const warn = Number(env.WARN_DAYS ?? 30)
  const lines = []
  let ok = true
  for (const [v, name] of Object.entries(NAMES)) {
    const raw = (env[v] ?? '').trim()
    if (!raw) { lines.push(`INFO: ${name}: no expiry date recorded`); continue }
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw)
    const d = m ? new Date(`${raw}T00:00:00Z`) : null
    if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) { ok = false; lines.push(`FAIL: ${name}: expiry date is not YYYY-MM-DD`); continue }
    const days = Math.floor((d.getTime() - now.getTime()) / 86_400_000)
    if (days < 0) { ok = false; lines.push(`FAIL: ${name} expired on ${raw}`) }
    else if (days < warn) { ok = false; lines.push(`FAIL: ${name} expires on ${raw} (in ${days} days): rotate it now`) }
    else lines.push(`PASS: ${name} valid until ${raw} (${days} days)`)
  }
  return { ok, lines }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { ok, lines } = judge(process.env)
  for (const l of lines) console.log(l)
  if (!ok) process.exit(1)
}
