import { PageHeader } from '@/components/ui/page'
import { SubmitButton } from '@/components/submit-button'
import { Flash } from '@/components/accounting-nav'
import { NoStudioAccess, StudioNav } from '@/components/studio-nav'
import { BindingFields } from '@/components/studio/bindings'
import { studioFinanceReady, studioPage } from '@/lib/studio/page'
import { bindingOptions } from '@/lib/studio/options'
import { FINANCE_KINDS, systemTemplates, templatesFor } from '@/lib/studio/templates'
import { KINDS, kindLabel, studioMessage } from '@/lib/studio/model'
import { assistantDraft, createDocument } from '@/app/actions/studio'
import { assistantStatus } from '@/lib/assistant/service'

export const dynamic = 'force-dynamic'

/** New document: from a system or company template, or as a draft prepared by the assistant. */
export default async function NewStudioDocument({ searchParams }: { searchParams: Promise<{ template?: string; source?: string; error?: string }> }) {
  const sp = await searchParams
  const { locale, tr, supabase, companyId, access } = await studioPage()
  if (!access.view || !access.available) return <NoStudioAccess tr={tr} unavailable={!access.available} />
  if (!access.edit) return <NoStudioAccess tr={tr} unavailable={false} />
  const [options, { data: own }, financeReady, ai] = await Promise.all([
    bindingOptions(supabase, companyId, access),
    supabase.from('studio_templates').select('id, kind, name, description').eq('company_id', companyId).eq('status', 'active').order('name'),
    studioFinanceReady(supabase, companyId),
    assistantStatus().catch(() => null),
  ])
  // the language model writes the draft only through the central assistant (permissions, limits, audit, confirmation)
  const aiReady = Boolean(ai?.configured && ai.allowed)
  const system = templatesFor(systemTemplates(locale), financeReady)   // without 0038: no letter / voucher, no expense or ageing blocks
  const kinds = financeReady ? KINDS : KINDS.filter((k) => !FINANCE_KINDS.includes(k))
  const company = (own ?? []) as { id: string; kind: string; name: string; description: string | null }[]
  const chosen = sp.template ?? `sys:${system[0].key}`
  return (
    <div className="space-y-6">
      <PageHeader eyebrow="Document Studio" title={tr('Nuevo documento', 'New document')}
        description={tr('Elige una plantilla y, si corresponde, el cliente, la factura o el empleado: los datos se leen de BusinessAI.', 'Choose a template and, where it applies, the client, invoice or employee: the data is read from BusinessAI.')} />
      <StudioNav tr={tr} current="/studio/new" />
      <Flash error={studioMessage(sp.error, locale)} />
      <form action={createDocument} className="space-y-5">
        <fieldset className="card p-4">
          <legend className="px-1 font-display text-lg font-semibold text-fg">{tr('1. Plantilla', '1. Template')}</legend>
          <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
            <label className="flex cursor-pointer gap-3 rounded-xl border border-dashed border-line bg-card/60 p-3 has-[:checked]:border-electric/70 has-[:checked]:bg-brand/15">
              <input type="radio" name="template" value="blank" defaultChecked={chosen === 'blank'} className="mt-1" />
              <span className="min-w-0 flex-1"><span className="block font-semibold text-fg">{tr('Documento en blanco', 'Blank document')}</span>
                <span className="block text-xs text-muted">{tr('Desde cero, con el tipo que elijas:', 'From scratch, of the kind you choose:')}</span>
                <select name="blank_kind" defaultValue="letter" className="field mt-1 py-1 text-xs" aria-label={tr('Tipo del documento en blanco', 'Kind of the blank document')}>
                  {kinds.map((k) => <option key={k} value={k}>{kindLabel(k, locale)}</option>)}</select></span>
            </label>
            {[...company.map((t) => ({ ref: `tpl:${t.id}`, kind: t.kind, name: t.name, description: t.description ?? tr('Plantilla de la empresa', 'Company template'), own: true })),
              ...system.map((t) => ({ ref: `sys:${t.key}`, kind: t.kind, name: t.name, description: t.description, own: false }))].map((t) => (
              <label key={t.ref} className="flex cursor-pointer gap-3 rounded-xl border border-line bg-card/60 p-3 has-[:checked]:border-electric/70 has-[:checked]:bg-brand/15">
                <input type="radio" name="template" value={t.ref} defaultChecked={t.ref === chosen} className="mt-1" required />
                <span className="min-w-0"><span className="block font-semibold text-fg">{t.name}{t.own && <span className="badge-accent ml-2">{tr('Empresa', 'Company')}</span>}</span>
                  <span className="block text-xs text-muted">{kindLabel(t.kind, locale)} · {t.description}</span></span>
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset className="card space-y-3 p-4">
          <legend className="px-1 font-display text-lg font-semibold text-fg">{tr('2. Datos', '2. Data')}</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-sm"><span className="field-label">{tr('Título (opcional)', 'Title (optional)')}</span><input name="title" maxLength={160} className="field" /></label>
            <label className="text-sm"><span className="field-label">{tr('Carpeta (opcional)', 'Folder (optional)')}</span><input name="folder" maxLength={60} className="field" /></label>
          </div>
          <BindingFields tr={tr} options={options} value={{ source_document_id: /^[0-9a-f-]{36}$/i.test(sp.source ?? '') ? sp.source : null }} />
          <p className="text-xs text-muted">{tr('Facturas, cotizaciones y recibos se diseñan sobre el documento comercial existente: no se crea otra factura ni otros importes.',
            'Invoices, quotes and receipts are laid out on the existing business document: no second invoice and no other amounts are created.')}</p>
        </fieldset>
        <SubmitButton className="w-full sm:w-auto">{tr('Crear borrador', 'Create draft')}</SubmitButton>
      </form>

      <section aria-labelledby="assistant" className="card space-y-3 p-4">
        <h2 id="assistant" className="font-display text-lg font-semibold text-fg">BusinessAI Assistant</h2>
        {aiReady && (
          <form action="/assistant" method="get" className="space-y-3 rounded-xl border border-blue-400/30 bg-blue-500/5 p-3">
            <p className="text-sm text-muted">{tr('Redactar con BusinessAI: el asistente escribe el documento completo con los datos de la empresa que puedes ver, usa campos para nombres, fechas e importes y te propone el BORRADOR. Solo se crea cuando confirmas; nunca se emite ni se envía.',
              'Write with BusinessAI: the assistant writes the whole document with the company data you can see, uses fields for names, dates and amounts and PROPOSES the DRAFT. It is created only when you confirm; it is never issued or sent.')}</p>
            <label className="block text-sm"><span className="field-label">{tr('¿Qué documento necesitas?', 'What document do you need?')}</span>
              <textarea name="ask" required minLength={5} maxLength={3800} rows={3} className="field" defaultValue={tr('Prepara en Document Studio un borrador de ', 'In Document Studio, prepare a draft of ')} /></label>
            <SubmitButton className="w-full sm:w-auto">{tr('Redactar con BusinessAI', 'Write with BusinessAI')}</SubmitButton>
          </form>
        )}
        <p className="text-sm text-muted">{tr('Describe el documento. El asistente crea un BORRADOR con la plantilla adecuada y los datos autorizados de la empresa; no inventa datos (marca lo que falte) y nunca emite ni envía: tú lo revisas y confirmas.',
          'Describe the document. The assistant creates a DRAFT with the right template and the company data you are allowed to see; it invents nothing (missing data is marked) and never issues or sends: you review and confirm.')}</p>
        <form action={assistantDraft} className="space-y-3">
          <label className="block text-sm"><span className="field-label">{tr('Instrucción', 'Instruction')}</span>
            <textarea name="instruction" required minLength={5} maxLength={4000} rows={3} className="field" placeholder={tr('Ej.: Carta para agradecer a Cliente Uno la renovación del servicio anual.', 'E.g. Letter thanking Client One for renewing the yearly service.')} /></label>
          <label className="block text-sm sm:w-72"><span className="field-label">{tr('Tipo (opcional: se deduce de la instrucción)', 'Kind (optional: inferred from the instruction)')}</span>
            <select name="kind" className="field" defaultValue=""><option value="">{tr('Automático', 'Automatic')}</option>{kinds.map((k) => <option key={k} value={k}>{kindLabel(k, locale)}</option>)}</select></label>
          <BindingFields tr={tr} options={options} />
          <SubmitButton className="w-full sm:w-auto">{aiReady ? tr('Crear borrador con la plantilla (sin AI)', 'Create a template draft (no AI)') : tr('Crear borrador con el asistente', 'Create a draft with the assistant')}</SubmitButton>
        </form>
      </section>
    </div>
  )
}
