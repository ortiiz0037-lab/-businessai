/**
 * Mapping Square to BusinessAI from lists (pure helpers, no I/O): which catalog product a Square variation most
 * likely is (same SKU / UPC as a product code or barcode), and which variations still need a product.
 */
import type { SquareVariation } from '@/lib/pos/adapters/square'

export type CatalogRef = { id: string; code: string; name: string }
export type BarcodeRef = { item_id: string; code: string }

const norm = (s: string | null | undefined) => (s ?? '').trim().toUpperCase()

/** the product whose code or barcode equals the variation's SKU or UPC (null when none or ambiguous) */
export function suggestCatalogMatch(v: Pick<SquareVariation, 'sku' | 'upc'>, items: CatalogRef[], barcodes: BarcodeRef[]): string | null {
  const keys = [norm(v.sku), norm(v.upc)].filter(Boolean)
  if (!keys.length) return null
  const hits = new Set<string>()
  for (const it of items) if (keys.includes(norm(it.code))) hits.add(it.id)
  for (const b of barcodes) if (keys.includes(norm(b.code)) && items.some((i) => i.id === b.item_id)) hits.add(b.item_id)
  return hits.size === 1 ? [...hits][0] : null
}

/** variations with their current mapping and suggestion; unmapped ones first, then by name */
export function variationRows(vars: SquareVariation[], maps: { external_ref: string; item_id: string }[], items: CatalogRef[], barcodes: BarcodeRef[]) {
  const mapped = new Map(maps.map((m) => [m.external_ref, m.item_id]))
  return vars.map((v) => ({ ...v, label: [v.itemName, v.variationName].filter(Boolean).join(' · '), mappedTo: mapped.get(v.id) ?? null,
    suggestion: mapped.has(v.id) ? null : suggestCatalogMatch(v, items, barcodes) }))
    .sort((a, b) => Number(!!a.mappedTo) - Number(!!b.mappedTo) || a.label.localeCompare(b.label))
}
