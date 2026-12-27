// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// Euro amounts as people type them ("12,50", "€ 1.234,56"), for the sell box
// and the purchase-price import.

/** "0", "0,00", "€ 0": a price of nothing, which eurosToCents (a sell ask) refuses. */
export const isZeroAmount = (input: string): boolean => /^\s*€?\s*0+([.,]0*)?\s*€?\s*$/.test(input)

// "12", "12,5", "12.50", or thousands groups with the other separator before the cents: "1.234,56", "1,234.56".
const EUROS = /^(?:(\d+)|(\d{1,3}(?:([.,])\d{3})(?:\3\d{3})*)(?!\3)(?=[.,]))(?:[.,](\d{1,2}))?$/

/**
 * A typed euro amount in cents; null when it isn't one above zero, or when it
 * is ambiguous: "1,234" and "1.234" could be thousands or decimals, and a sell
 * must never guess.
 */
export function eurosToCents(input: string): number | null {
  const m = EUROS.exec(input.replace(/[€\s]/g, '').replace(/^(?=[.,]\d)/, '0'))
  if (!m) return null
  const cents = Number((m[1] ?? m[2]).replace(/[.,]/g, '')) * 100 + Number((m[4] ?? '').padEnd(2, '0'))
  return cents > 0 ? cents : null
}

/** A typed US dollar amount ("12.34", "$12"), dot-decimal only: commas, exponents and a third decimal are refused (null). */
export function usdToCents(input: string): number | null {
  const m = /^\s*\$?\s*(\d{1,9})(?:\.(\d{1,2}))?\s*$/.exec(input)
  if (!m) return null
  const cents = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'))
  return cents > 0 ? cents : null
}
