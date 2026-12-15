import Link from 'next/link'
import { qtyText } from '@/lib/inventory/labels'
import type { InventoryValuation } from '@/lib/inventory/valuation'

/**
 * Negative stock, shown apart from the inventory value as an anomaly that needs attention (the official
 * value counts positive stock only: src/lib/inventory/valuation.ts). The same block on /inventory and
 * /inventory/reports.
 */
export function NegativeStockNotice({ v, tr, money }: { v: InventoryValuation; tr: (es: string, en: string) => string; money: (c: number | string | null | undefined) => string }) {
  if (v.negativePositions === 0) return null
  const atCost = v.negativeValueCents === null ? '' : tr(` (a costo promedio: ${money(String(v.negativeValueCents))}, no restado del valor)`, ` (at average cost: ${money(String(v.negativeValueCents))}, not subtracted from the value)`)
  return (
    <p role="status" className="rounded-lg bg-warning/10 px-3 py-2 text-sm text-amber-200 ring-1 ring-inset ring-warning/30" data-testid="inventory-negative">
      {tr(`Anomalía: ${v.negativePositions} posición(es) con existencia negativa, ${qtyText(v.negativeUnits)} unidades${atCost}. Requiere atención: `,
        `Anomaly: ${v.negativePositions} position(s) with negative stock, ${qtyText(v.negativeUnits)} units${atCost}. Needs attention: `)}
      <Link href="/inventory/counts" className="underline">{tr('revisar con un conteo', 'review with a count')}</Link>
    </p>
  )
}
