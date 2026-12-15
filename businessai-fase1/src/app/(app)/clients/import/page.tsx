import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getActiveMembership } from '@/lib/active-company'
import { getLocale } from '@/lib/i18n/server'
import { translator } from '@/lib/i18n/t'
import { ImportForm } from './import-form'

export default async function ClientsImportPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')
  const member = await getActiveMembership(supabase, user.id)
  if (!member) redirect('/onboarding')
  const locale = (await getLocale()) === 'en' ? 'en' : 'es'
  const tr = translator(locale)
  const { data: can } = await supabase.rpc('has_permission', { target: member.companyId, permission: 'clients.create' })
  return (
    <div className="space-y-6">
      <section className="card-hero px-6 py-8 sm:px-10">
        <p className="text-sm font-medium text-muted"><Link href="/clients" className="underline">{tr('Clientes', 'Clients')}</Link></p>
        <h1 className="mt-3 font-display text-3xl font-semibold tracking-tight">{tr('Importar clientes desde CSV', 'Import clients from CSV')}</h1>
      </section>
      {can !== true ? (
        <div role="alert" className="alert-danger" data-testid="clients-import-denied">{tr('Sin acceso: necesitas permiso para crear clientes.', 'No access: you need permission to create clients.')}</div>
      ) : (
        <section className="card space-y-4 p-6">
          <div className="space-y-2 text-sm text-muted">
            <p>{tr('La primera fila debe tener los nombres de columna. Solo «Nombre» es obligatoria; las demás son opcionales:',
              'The first row must hold the column names. Only “Name” is required; the rest are optional:')}</p>
            <p className="font-mono text-xs">{tr('Nombre, Negocio, Correo, Teléfono, Dirección, Ciudad, Estado, Código postal, Notas, Tipo, Razón social, Identificación fiscal, Etapa, Origen',
              'Name, Business name, Email, Phone, Address, City, State, Postal code, Notes, Kind, Legal name, Tax ID, Lifecycle, Source')}</p>
            <p>{tr('Cada fila se valida igual que el formulario. Las filas con errores y los clientes que ya existen (mismo correo, teléfono, identificación fiscal o nombre) no se importan. «Revisar archivo» no guarda nada. Máximo 1,000 filas y 1 MB. El archivo exportado desde esta app se puede volver a importar.',
              'Each row is validated like the form. Rows with errors and clients that already exist (same e-mail, phone, tax ID or name) are not imported. “Check file” saves nothing. Up to 1,000 rows and 1 MB. A file exported from this app can be imported back.')}</p>
          </div>
          <ImportForm locale={locale} />
        </section>
      )}
    </div>
  )
}
