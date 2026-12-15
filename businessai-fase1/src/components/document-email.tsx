/**
 * "Send by e-mail" panel of an issued invoice or quote (server component). Shown only where the e-mail log of
 * draft 0047 exists; the form needs the review box ticked; the send is logged once per idempotency key.
 * Without RESEND_API_KEY / EMAIL_FROM on the server it explains that sending is not configured.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { randomUUID } from 'node:crypto'
import { emailConfigured } from '@/lib/email/resend'
import { sendDocumentByEmail } from '@/app/actions/documents'
import { SubmitButton } from '@/components/submit-button'
import { intlTag, type Locale } from '@/lib/i18n/app'
import type { Tr } from '@/lib/i18n/t'

type Sent = { id: string; recipient: string; status: string; origin: string; created_at: string; error: string | null }

export async function DocumentEmailPanel({ supabase, doc, clientEmail, canSend, tr, locale }: {
  supabase: SupabaseClient; doc: { id: string; company_id: string; document_type: string | null; status: string | null }
  clientEmail: string | null; canSend: boolean; tr: Tr; locale: Locale
}) {
  if (!['invoice', 'quote'].includes(doc.document_type ?? '') || doc.status === 'draft' || doc.status === 'cancelled') return null
  const { data, error } = await supabase.from('document_emails').select('id, recipient, status, origin, created_at, error')
    .eq('company_id', doc.company_id).eq('document_id', doc.id).order('created_at', { ascending: false }).limit(10)
  if (error) return null   // the e-mail log (draft 0047) is not in this database yet
  const sent = (data ?? []) as Sent[]
  const configured = emailConfigured()
  const when = (iso: string) => new Intl.DateTimeFormat(intlTag(locale), { dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Puerto_Rico' }).format(new Date(iso))
  const statusText: Record<string, string> = { sent: tr('Enviado', 'Sent'), failed: tr('Falló', 'Failed'), pending: tr('En curso', 'In progress') }
  return (
    <section className="card mb-6 p-5 sm:p-6 print:hidden" data-testid="document-email">
      <h2 className="text-base font-semibold text-fg">{tr('Enviar por correo', 'Send by e-mail')}</h2>
      {!configured && <p className="mt-2 text-sm text-muted">{tr('El envío de correos no está configurado en este entorno. El propietario debe configurar el proveedor de correo (Resend).', 'E-mail sending is not configured in this environment. The owner must set up the e-mail provider (Resend).')}</p>}
      {configured && !canSend && <p className="mt-2 text-sm text-muted" data-testid="document-email-no-permission">{tr('Su rol no permite enviar documentos por correo.', 'Your role does not allow sending documents by e-mail.')}</p>}
      {configured && canSend && (
        <form action={sendDocumentByEmail} className="mt-3 space-y-3">
          <input type="hidden" name="id" value={doc.id} />
          <input type="hidden" name="idem" value={randomUUID()} />
          <label className="field-label">{tr('Para', 'To')}
            <input name="recipient" type="email" required maxLength={160} defaultValue={clientEmail ?? ''} className="field mt-2" />
          </label>
          <label className="field-label">{tr('Mensaje (opcional)', 'Message (optional)')}
            <textarea name="message" maxLength={1000} rows={3} className="field mt-2" />
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" name="reviewed" value="yes" required className="h-4 w-4" />
            {tr('Revisé el destinatario y el documento', 'I reviewed the recipient and the document')}
          </label>
          <SubmitButton variant="gold" className="w-full sm:w-auto" pendingLabel={tr('Enviando…', 'Sending…')}>{tr('Enviar por correo', 'Send by e-mail')}</SubmitButton>
        </form>
      )}
      {sent.length > 0 && (
        <ul className="mt-4 space-y-1 border-t border-line pt-3 text-xs text-muted" data-testid="document-email-log">
          {sent.map((s) => (
            <li key={s.id}>{when(s.created_at)} · {s.recipient} · {statusText[s.status] ?? s.status}{s.origin === 'assistant' ? ` · ${tr('desde el asistente', 'from the assistant')}` : ''}</li>
          ))}
        </ul>
      )}
    </section>
  )
}
