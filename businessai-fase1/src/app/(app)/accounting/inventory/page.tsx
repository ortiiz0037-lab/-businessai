import Link from 'next/link'
import { PageHeader } from '@/components/ui/page'
import { AccountingNav, Flash, NoAccountingAccess } from '@/components/accounting-nav'
import { accountingPage } from '@/lib/finance/page'
import { accountName, ledgerMessage, type LedgerAccount } from '@/lib/finance/ledger'
import { setInventoryLedger } from '@/app/actions/accounting'

export const dynamic = 'force-dynamic'

type Status = { enabled: boolean; method: string; activated_at: string | null; book_value_cents: number; ledger_balance_cents: number; difference_cents: number
  cost_of_sales_cents: number; adjustments_cents: number }

/** Perpetual inventory in the ledger (draft 0051): reconciliation and the on / off switch (owner / accountant decision). */
export default async function InventoryAccountingPage({ searchParams }: { searchParams: Promise<{ done?: string; error?: string }> }) {
  const p = await searchParams
  const { locale, tr, f, money, supabase, companyId, access } = await accountingPage()
  if (!access.view) return <NoAccountingAccess tr={tr} unavailable={!access.available} />
  const [st, { data: acc }] = await Promise.all([
    supabase.rpc('inventory_ledger_status', { target: companyId }),
    supabase.from('ledger_accounts').select('id, code, name, name_en, type, status, system_key').eq('company_id', companyId).eq('status', 'active')
      .in('type', ['equity', 'liability', 'asset']).order('code'),
  ])
  const header = (
    <>
      <PageHeader eyebrow={tr('Contabilidad', 'Accounting')} title={tr('Inventario contable', 'Inventory accounting')}
        description={tr('Lleva el inventario al libro mayor: cada venta registra su costo de ventas al costo promedio, cada recepción entra a Inventario y cada merma o revaluación queda en ajustes. Está apagado hasta que el propietario o su contador lo active.',
          'Brings inventory into the ledger: each sale records its cost of sales at average cost, each receipt goes into Inventory and each shrinkage or revaluation into adjustments. It stays off until the owner or their accountant turns it on.')} />
      <AccountingNav tr={tr} current="/accounting/inventory" />
    </>
  )
  const code = st.error ? (/FORBIDDEN/.test(st.error.message) ? 'forbidden' : /does not exist|PGRST202/i.test(`${st.error.message} ${st.error.code}`) ? 'unavailable' : 'save') : null
  if (code) {
    return (
      <div className="space-y-6">{header}
        <section className="card p-5 text-sm text-muted" data-testid="inventory-ledger-unavailable">
          {code === 'unavailable' ? tr('El inventario contable aún no está disponible en esta base de datos (requiere una migración pendiente). Nada se contabiliza desde el inventario.',
            'Inventory accounting is not available in this database yet (it needs a pending migration). Nothing is posted from inventory.')
            : code === 'forbidden' ? tr('Ver esta conciliación requiere ver la contabilidad y aprobar inventario (ve costos).', 'This reconciliation needs accounting view and inventory approval (it shows costs).')
            : tr('No se pudo leer el estado.', 'The status could not be read.')}
        </section>
      </div>
    )
  }
  const s = ((st.data ?? []) as Status[])[0]
  const accounts = ((acc ?? []) as (LedgerAccount & { system_key: string | null })[]).filter((a) => a.system_key !== 'inventory')
  const canSwitch = access.manage && access.post
  const done = p.done === 'inventory_on' ? tr('Inventario contable activado. El saldo inicial quedó registrado.', 'Inventory accounting turned on. The opening balance was recorded.')
    : p.done === 'inventory_off' ? tr('Inventario contable desactivado. Lo ya registrado no cambia.', 'Inventory accounting turned off. What was posted does not change.') : null
  const error = p.error === 'inventory_confirm' ? tr('Marque la casilla de confirmación para activarlo.', 'Tick the confirmation box to turn it on.') : ledgerMessage(p.error, locale)
  const row = (label: string, value: number, testid: string) => (
    <div className="flex items-baseline justify-between gap-4 py-2" data-testid={testid} data-cents={value}>
      <dt className="text-sm text-muted">{label}</dt><dd className="font-mono text-sm">{money(value)}</dd>
    </div>
  )

  return (
    <div className="space-y-6">
      {header}
      <Flash done={done} error={error} />

      <section className="card p-5" data-testid="inventory-ledger-status" data-enabled={s.enabled}>
        <p className="font-semibold">{s.enabled ? tr('Activado', 'On') : tr('Desactivado', 'Off')}
          {s.enabled && s.activated_at && <span className="ml-2 text-xs text-muted">{tr('desde', 'since')} {f.dateTime(s.activated_at)} · {tr('costo promedio ponderado', 'weighted average cost')}</span>}</p>
        <dl className="mt-3 divide-y divide-line/70">
          {row(tr('Valor en libros del inventario (existencias × costo promedio)', 'Inventory book value (on hand × average cost)'), Number(s.book_value_cents), 'inventory-book-value')}
          {row(tr('Saldo de la cuenta Inventario', 'Inventory account balance'), Number(s.ledger_balance_cents), 'inventory-ledger-balance')}
          {row(tr('Diferencia', 'Difference'), Number(s.difference_cents), 'inventory-difference')}
          {row(tr('Costo de ventas registrado', 'Cost of sales posted'), Number(s.cost_of_sales_cents), 'inventory-cogs')}
          {row(tr('Ajustes de inventario registrados', 'Inventory adjustments posted'), Number(s.adjustments_cents), 'inventory-adjustments')}
        </dl>
        {s.enabled && Number(s.difference_cents) !== 0 && <p className="mt-2 text-xs text-warning">{tr('Una diferencia pequeña puede venir del redondeo a centavos del costo promedio o de movimientos anteriores a la activación; desactivar y volver a activar la ajusta con un asiento.',
          'A small difference can come from rounding the average cost to cents or from movements before activation; turning it off and on again trues it up with one entry.')}</p>}
      </section>

      <section className="card space-y-3 p-5 text-sm">
        <h2 className="font-display text-lg font-semibold text-fg">{tr('Cómo se registra', 'How it is posted')}</h2>
        <ul className="list-disc space-y-1 pl-5 text-muted">
          <li>{tr('Venta (factura o punto de venta): Costo de ventas contra Inventario, al costo promedio de ese momento. Devolución de cliente: al revés.', 'Sale (invoice or point of sale): Cost of sales against Inventory, at that moment’s average cost. Customer return: the reverse.')}</li>
          <li>{tr('Recepción de compra: Inventario contra «Mercancía recibida por facturar». Para que la factura del suplidor cancele esa cuenta, asigne la categoría de gasto de mercancía a esa cuenta en Gastos → Categorías.', 'Purchase receipt: Inventory against “Goods received not invoiced”. For the vendor bill to clear it, map the merchandise expense category to that account in Expenses → Categories.')}</li>
          <li>{tr('Mermas, daños, pérdidas, conteos, revaluaciones y correcciones: contra «Ajustes de inventario» (una corrección de venta vuelve a Costo de ventas). Transferencias entre sucursales: nada.', 'Shrinkage, damage, losses, counts, revaluations and corrections: against “Inventory adjustments” (a sale correction goes back to Cost of sales). Transfers between branches: nothing.')}</li>
          <li>{tr('Un mes cerrado nunca se reabre: si el movimiento cae en él, el asiento lleva la fecha de hoy.', 'A closed month is never reopened: if the movement falls in it, the entry is dated today.')}</li>
          <li>{tr('BusinessAI no decide criterios fiscales ni el método de valoración por usted: se usa el costo promedio que el inventario ya calcula; FIFO no se ofrece para contabilizar porque su revaluación no queda registrada con exactitud.', 'BusinessAI does not decide tax criteria or the valuation method for you: it uses the average cost inventory already computes; FIFO is not offered for posting because its revaluation is not recorded exactly.')}</li>
        </ul>
      </section>

      {canSwitch ? (
        <form action={setInventoryLedger} className="card space-y-3 p-5" data-testid="inventory-ledger-form">
          <input type="hidden" name="enabled" value={s.enabled ? 'false' : 'true'} />
          {!s.enabled && (
            <>
              <label className="flex flex-col gap-1 text-sm">
                <span className="field-label">{tr('Cuenta contra la que se registra el saldo inicial (diferencia actual: ', 'Account the opening balance is recorded against (current difference: ')}{money(Number(s.difference_cents))})</span>
                <select name="opening_account" className="field" defaultValue={accounts.find((a) => a.system_key === 'owner_equity')?.id ?? ''} data-testid="inventory-opening-account">
                  <option value="">{tr('— Elegir —', '— Choose —')}</option>
                  {accounts.map((a) => <option key={a.id} value={a.id}>{a.code} · {accountName(a, locale)}</option>)}
                </select>
                <span className="text-xs text-muted">{tr('Consulte a su contador: normalmente capital del dueño, o la cuenta donde se registraron antes las compras de mercancía.', 'Ask your accountant: usually owner’s equity, or the account where merchandise purchases were recorded before.')}</span>
              </label>
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" name="confirm" value="yes" data-testid="inventory-ledger-confirm" />
                <span>{tr('Entiendo que desde ahora cada movimiento de inventario genera asientos contables y que lo registrado no se borra (se puede desactivar).', 'I understand that from now on every inventory movement creates ledger entries and that what is posted is not deleted (it can be turned off).')}</span>
              </label>
            </>
          )}
          <button type="submit" className={s.enabled ? 'btn-secondary' : 'btn-primary'} data-testid="inventory-ledger-submit">{s.enabled ? tr('Desactivar inventario contable', 'Turn inventory accounting off') : tr('Activar inventario contable', 'Turn inventory accounting on')}</button>
        </form>
      ) : (
        <p className="text-sm text-muted">{tr('Activar o desactivar requiere administrar el catálogo y registrar asientos.', 'Turning it on or off needs chart management and posting permissions.')}</p>
      )}
      <p className="text-xs"><Link href="/accounting/journal" className="underline">{tr('Ver los asientos en el libro diario', 'See the entries in the journal')}</Link></p>
    </div>
  )
}
