/**
 * E-mail of an issued invoice or quote (pure, shared by the document screen and the assistant's
 * level-4 action). Plain text: number, dates, lines, totals, payment instructions and notes exactly as
 * stored on the document; nothing is recalculated here. Sending goes through src/lib/email/resend.ts and
 * is logged by document_email_start / document_email_finish (draft 0047).
 */

export type EmailDoc = {
  document_type: string; document_number: string | null; title: string | null; issue_date: string | null; due_date: string | null
  subtotal: number | string | null; tax: number | string | null; total: number | string | null
  items: unknown; payment_info: string | null; notes: string | null; language?: string | null
}

const EMAIL = /^[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]+$/
export const validRecipient = (s: string | null | undefined): s is string => !!s && s.length <= 160 && EMAIL.test(s.trim())

/** documents.* amounts are numeric dollars (JSON number or text): exact cents, half away from zero. */
export function dollarsToCents(v: number | string | null | undefined): bigint {
  if (v === null || v === undefined || v === '') return 0n
  const s = typeof v === 'number' ? (Number.isFinite(v) ? v.toFixed(6) : '0') : String(v).trim()
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(s)
  if (!m) return 0n
  const frac = (m[3] ?? '').padEnd(3, '0')
  let c = BigInt(m[2]) * 100n + BigInt(frac.slice(0, 2))
  if (Number(frac[2]) >= 5) c += 1n
  return m[1] ? -c : c
}

const usd = (v: number | string | null | undefined) => {
  const c = dollarsToCents(v)
  const neg = c < 0n, a = neg ? -c : c
  const whole = (a / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${neg ? '-' : ''}$${whole}.${(a % 100n).toString().padStart(2, '0')}`
}
const clean = (s: unknown, max: number) => String(s ?? '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').slice(0, max).trim()

const T = {
  es: { invoice: 'Factura', quote: 'Cotización', issued: 'Fecha', due: 'Vence', valid: 'Válida hasta', lines: 'Detalle', subtotal: 'Subtotal', tax: 'Impuesto', total: 'Total',
    pay: 'Instrucciones de pago', notes: 'Notas', hello: (c: string) => `Saludos${c ? ` ${c}` : ''}:`, intro: (k: string, n: string) => `Le enviamos la ${k.toLowerCase()} ${n}.`,
    bye: 'Gracias.', qty: 'x' },
  en: { invoice: 'Invoice', quote: 'Quote', issued: 'Date', due: 'Due', valid: 'Valid until', lines: 'Details', subtotal: 'Subtotal', tax: 'Tax', total: 'Total',
    pay: 'Payment instructions', notes: 'Notes', hello: (c: string) => `Hello${c ? ` ${c}` : ''},`, intro: (k: string, n: string) => `Please find ${k.toLowerCase()} ${n} below.`,
    bye: 'Thank you.', qty: 'x' },
} as const

/** Subject and body; `message` is an optional note from the sender placed after the greeting. */
export function documentEmail(doc: EmailDoc, opts: { company: string; client: string | null; message?: string | null; locale?: 'es' | 'en' }): { subject: string; text: string } {
  const lang = opts.locale ?? (doc.language === 'en' ? 'en' : 'es')
  const t = T[lang]
  const kind = doc.document_type === 'quote' ? t.quote : t.invoice
  const number = clean(doc.document_number, 40) || '—'
  const company = clean(opts.company, 120)
  const subject = `${kind} ${number}${company ? ` · ${company}` : ''}`.slice(0, 200)
  const items = Array.isArray(doc.items) ? (doc.items as { description?: unknown; quantity?: unknown; unit_price?: unknown; total?: unknown }[]) : []
  const lines = items.slice(0, 100).map((i) => {
    const qty = Number(i.quantity ?? 1)
    const total = i.total !== undefined && i.total !== null ? i.total as number | string : Math.round(qty * Number(i.unit_price ?? 0) * 100) / 100
    return `- ${clean(i.description, 200) || '—'} · ${Number.isFinite(qty) ? qty : 1} ${t.qty} ${usd(i.unit_price as number | string | null)} = ${usd(total)}`
  })
  const parts = [
    t.hello(clean(opts.client, 120)), '',
    ...(opts.message ? [clean(opts.message, 2000), ''] : []),
    t.intro(kind, number), '',
    `${kind} ${number}${doc.title ? ` — ${clean(doc.title, 160)}` : ''}`,
    `${t.issued}: ${doc.issue_date ?? '—'}`,
    ...(doc.due_date ? [`${doc.document_type === 'quote' ? t.valid : t.due}: ${doc.due_date}`] : []),
    '', ...(lines.length ? [`${t.lines}:`, ...lines, ''] : []),
    `${t.subtotal}: ${usd(doc.subtotal)}`, `${t.tax}: ${usd(doc.tax)}`, `${t.total}: ${usd(doc.total)}`,
    ...(doc.payment_info ? ['', `${t.pay}:`, clean(doc.payment_info, 2000)] : []),
    ...(doc.notes ? ['', `${t.notes}:`, clean(doc.notes, 2000)] : []),
    '', t.bye, company,
  ]
  return { subject, text: parts.join('\n').slice(0, 10_000) }
}
