/** Names of branches and products for stock positions (shared by the assistant and the bell). */
import type { SupabaseClient } from '@supabase/supabase-js'

const NO_VARIANT = '00000000-0000-0000-0000-000000000000'

/** Names of the branches and products in the rows (RLS applies: only what the user may read). */
export async function inventoryNames(supabase: SupabaseClient, companyId: string, rows: { branch_id: string; item_id: string; variant_key: string }[]) {
  const items = [...new Set(rows.map((r) => r.item_id))].slice(0, 100)
  const variants = [...new Set(rows.map((r) => r.variant_key).filter((v) => v !== NO_VARIANT))].slice(0, 100)
  const [b, i, v] = await Promise.all([
    supabase.from('branches').select('id, name').eq('company_id', companyId),
    items.length ? supabase.from('catalog_items').select('id, code, name, unit').eq('company_id', companyId).in('id', items) : Promise.resolve({ data: [] }),
    variants.length ? supabase.from('catalog_variants').select('id, sku').eq('company_id', companyId).in('id', variants) : Promise.resolve({ data: [] }),
  ])
  const branch = new Map(((b.data ?? []) as { id: string; name: string }[]).map((x) => [x.id, x.name]))
  const item = new Map(((i.data ?? []) as { id: string; code: string; name: string; unit: string }[]).map((x) => [x.id, x]))
  const sku = new Map(((v.data ?? []) as { id: string; sku: string }[]).map((x) => [x.id, x.sku]))
  return {
    branch: (id: string) => branch.get(id) ?? null,
    product: (id: string, variant: string) => {
      const it = item.get(id)
      return { product: it ? it.name : null, code: variant !== NO_VARIANT ? sku.get(variant) ?? it?.code ?? null : it?.code ?? null, unit: it?.unit ?? null }
    },
  }
}
