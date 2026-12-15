'use client'
import { useActionState } from 'react'
import { importClients, type ImportSummary } from '@/app/actions/client-import'

const ERR: Record<string, [string, string]> = {
  empty: ['El archivo está vacío o no tiene filas.', 'The file is empty or has no rows.'],
  too_large: ['El archivo pasa de 1 MB.', 'The file is larger than 1 MB.'],
  too_many_rows: ['El archivo tiene más de 1,000 filas; divídelo en varios.', 'The file has more than 1,000 rows; split it.'],
  no_name_column: ['Falta la columna «Nombre» en la primera fila.', 'The first row has no “Name” column.'],
  auth: ['Tu sesión expiró. Vuelve a entrar.', 'Your session expired. Sign in again.'],
  forbidden: ['No tienes permiso para crear clientes.', 'You are not allowed to create clients.'],
  duplicates_unchecked: ['No se pudieron revisar los duplicados; no se importó nada más. Intenta de nuevo.', 'Duplicates could not be checked; nothing more was imported. Try again.'],
}
const PROBLEM: Record<string, [string, string]> = {
  missing_name: ['falta el nombre', 'name missing'], email: ['correo no válido', 'invalid e-mail'], too_long: ['un campo es demasiado largo', 'a field is too long'],
  kind: ['tipo no válido (persona / empresa)', 'invalid kind (individual / company)'], lifecycle: ['etapa no válida', 'invalid lifecycle'],
  forbidden: ['sin permiso', 'not allowed'], save: ['no se pudo guardar', 'could not be saved'],
  limit_clients: ['límite de clientes del plan alcanzado', 'plan client limit reached'], subscription_inactive: ['suscripción inactiva', 'subscription inactive'],
}
function problem(code: string, en: boolean): string {
  const twin = /^same_as_line_(\d+)$/.exec(code)
  if (twin) return en ? `same as line ${twin[1]}` : `igual que la línea ${twin[1]}`
  const exists = /^exists:(.+)$/.exec(code)
  if (exists) return en ? `already a client (${exists[1].replace(/\+/g, ', ')})` : `ya es cliente (${exists[1].replace(/\+/g, ', ')})`
  return PROBLEM[code]?.[en ? 1 : 0] ?? code
}

export function ImportForm({ locale }: { locale: 'es' | 'en' }) {
  const en = locale === 'en'
  const tr = (es: string, e: string) => (en ? e : es)
  const [state, action, pending] = useActionState<ImportSummary | null, FormData>(importClients, null)
  const list = (title: string, items: { line: number; problem: string }[], id: string) => items.length > 0 && (
    <div data-testid={id}>
      <p className="font-medium">{title} ({items.length})</p>
      <ul className="mt-1 max-h-48 list-disc overflow-auto pl-5 text-sm text-muted">
        {items.slice(0, 200).map((i) => <li key={`${id}-${i.line}`}>{tr('Línea', 'Line')} {i.line}: {problem(i.problem, en)}</li>)}
      </ul>
    </div>
  )
  return (
    <form action={action} className="space-y-4" data-testid="clients-import-form">
      <label className="block text-sm font-medium">
        {tr('Archivo CSV', 'CSV file')}
        <input type="file" name="file" accept=".csv,text/csv" required className="field mt-2" data-testid="clients-import-file" />
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="submit" name="mode" value="preview" disabled={pending} className="btn-secondary" data-testid="clients-import-preview">{tr('Revisar archivo', 'Check file')}</button>
        <button type="submit" name="mode" value="import" disabled={pending} className="btn-primary" data-testid="clients-import-submit">{tr('Importar', 'Import')}</button>
      </div>
      {pending && <p role="status" className="text-sm text-muted">{tr('Procesando…', 'Processing…')}</p>}
      {state?.error && <p role="alert" className="alert-danger" data-testid="clients-import-error">{ERR[state.error]?.[en ? 1 : 0] ?? state.error}</p>}
      {state && !state.error && (
        <div role="status" className="card space-y-3 p-4" data-testid="clients-import-result" data-mode={state.mode} data-created={state.created} data-valid={state.valid}
          data-duplicates={state.duplicates.length} data-invalid={state.invalid.length}>
          <p className="font-medium">
            {state.mode === 'preview'
              ? tr(`Revisión: ${state.valid} de ${state.total} filas se pueden importar. No se guardó nada.`, `Check: ${state.valid} of ${state.total} rows can be imported. Nothing was saved.`)
              : tr(`Importados: ${state.created} de ${state.total}.`, `Imported: ${state.created} of ${state.total}.`)}
          </p>
          {state.stopped && <p className="alert-warning">{tr('Se detuvo la importación: ', 'The import stopped: ')}{problem(state.stopped, en)}</p>}
          {list(tr('Filas con errores (no se importan)', 'Rows with errors (not imported)'), state.invalid, 'clients-import-invalid')}
          {list(tr('Duplicados (no se importan)', 'Duplicates (not imported)'), state.duplicates, 'clients-import-duplicates')}
          {list(tr('No guardados', 'Not saved'), state.failed, 'clients-import-failed')}
        </div>
      )}
    </form>
  )
}
