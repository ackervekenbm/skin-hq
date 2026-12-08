// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

/** The wear in a market hash name ("Field-Tested"), or '' without one. */
export function wearOf(hash: string): string {
  const m = hash.match(/\(([^)]+)\)$/)
  return m ? m[1] : ''
}

const WEAR_BANDS: Record<string, readonly [min: number, max: number]> = {
  'Factory New': [0, 0.07],
  'Minimal Wear': [0.07, 0.15],
  'Field-Tested': [0.15, 0.38],
  'Well-Worn': [0.38, 0.45],
  'Battle-Scarred': [0.45, 1],
}

/** The float range of the hash's wear band; null for items without wear (charms, vanilla knives, cases). */
export function wearBand(hash: string): readonly [min: number, max: number] | null {
  return WEAR_BANDS[wearOf(hash)] ?? null
}

export type Confidence = 'low' | 'medium' | 'high'

/** What an item sold for recently on one venue, in EUR cents. */
export interface SoldReference {
  source: 'csfloat' | 'steam'
  /** per-sale: CSFloat's individual sales, weighted by float and age; aggregate: Steam's daily medians over all floats. */
  kind: 'per-sale' | 'aggregate'
  reference_cents: number
  /** Sales counted (Steam: summed daily volume). */
  n: number
  /** Comparable-sale equivalents: the sum of the weights, each at most 1 (Steam: = n). */
  n_eff: number
  confidence: Confidence
  window_days: 7 | 90
  /** Newest sale (Steam: newest day). */
  newest_at: string | null
  float_matched: boolean
}

export interface SoldView {
  steam: SoldReference | null
  csfloat: SoldReference | null
  /** The card's pick: CSFloat unless it is low-confidence and Steam isn't. #15 reads steam/csfloat for the venue it lists on. */
  primary: SoldReference | null
  /** CSFloat's newest sales, newest first. */
  recent: Array<{ sold_at: string; price_cents: number; float_value: number | null; paint_seed: number | null }>
}
