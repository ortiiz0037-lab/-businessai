/**
 * OFFICIAL inventory value (owner decision): Σ over the stock positions of max(0, on hand) × average cost —
 * the definition of /inventory/reports. Negative positions are NOT netted against the value: they are
 * reported separately as an anomaly that needs attention (positions, units and what they would subtract
 * at average cost). /inventory, /inventory/reports and the assistant all use this one function.
 *
 * Exact arithmetic: on_hand is numeric(14,3) and avg_cost_cents numeric(16,4) (0043), so each product is
 * summed in 10⁻⁷ cents as a bigint and rounded half away from zero to the cent ONCE, at the end.
 */
export type ValuedLevel = { on_hand: number | string; avg_cost_cents: number | string | null }

export type InventoryValuation = {
  /** official value in cents; null when the average cost is hidden (the user may not approve inventory) */
  valueCents: bigint | null
  /** negative positions: an anomaly, shown apart and never subtracted from the value */
  negativePositions: number
  /** total units below zero (a negative number with up to 3 decimals) */
  negativeUnits: number
  /** what the negative positions amount to at average cost (≤ 0); null when the cost is hidden */
  negativeValueCents: bigint | null
}

const scaled = (v: number | string | null, decimals: number) => BigInt(Math.round(Number(v ?? 0) * 10 ** decimals))
const roundScaled = (x: bigint) => (x >= 0n ? (x + 5_000_000n) / 10_000_000n : -((-x + 5_000_000n) / 10_000_000n))

export function inventoryValuation(levels: ValuedLevel[]): InventoryValuation {
  let positive = 0n, negative = 0n, negUnits = 0n, negPositions = 0, costHidden = false
  for (const l of levels) {
    if (l.avg_cost_cents === null) costHidden = true
    const units = scaled(l.on_hand, 3), cost = scaled(l.avg_cost_cents, 4)
    if (units > 0n) positive += units * cost
    else if (units < 0n) { negPositions++; negUnits += units; negative += units * cost }
  }
  return {
    valueCents: costHidden ? null : roundScaled(positive),
    negativePositions: negPositions,
    negativeUnits: Number(negUnits) / 1000,
    negativeValueCents: costHidden ? null : roundScaled(negative),
  }
}
