// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

// Euro amounts as people type them ("12,50", "€ 1.234,56"), for the sell box
// and the purchase-price import.

/** "0", "0,00", "€ 0": a price of nothing, which eurosToCents (a sell ask) refuses. */
export const isZeroAmount = (input: string): boolean => /^\s*€?\s*0+([.,]0*)?\s*€?\s*$/.test(input)

function eurosFromNumber(cleaned: string): number | null {
  const amount = Number(cleaned)
  if (!Number.isFinite(amount) || amount <= 0) return null
  const cents = Math.round(amount * 100)
  return cents > 0 ? cents : null
}

export function eurosToCents(input: string): number | null {
  const text = input.trim().replace(/[€\s]/g, '')
  if (!text) return null
  const commaCount = (text.match(/,/g) ?? []).length
  const dotCount = (text.match(/\./g) ?? []).length
  if (commaCount + dotCount > 1) {
    // Multiple separators (e.g. "1.234,56" or "12.345,678"): the LAST one is
    // the decimal separator, the rest are thousands groups.
    const lastIdx = Math.max(text.lastIndexOf('.'), text.lastIndexOf(','))
    const cleaned = text.slice(0, lastIdx).replace(/[.,]/g, '') + text.slice(lastIdx).replace(',', '.')
    return eurosFromNumber(cleaned)
  }
  if (commaCount === 1) {
    // "12,50" is decimal euro notation.
    return eurosFromNumber(text.replace(',', '.'))
  }
  if (dotCount === 1) {
    // A lone dot is ambiguous: "12.50" is a decimal point, but exactly
    // three fraction digits normally means a thousands group ("1.234" = 1234).
    const [intPart, fracPart] = text.split('.')
    if (fracPart && fracPart.length === 3 && intPart && intPart !== '0') {
      return eurosFromNumber(intPart + fracPart)
    }
    return eurosFromNumber(text)
  }
  return eurosFromNumber(text)
}

/** A typed US dollar amount ("12.34", "$12"), dot-decimal only: commas, exponents and a third decimal are refused (null). */
export function usdToCents(input: string): number | null {
  const m = /^\s*\$?\s*(\d{1,9})(?:\.(\d{1,2}))?\s*$/.exec(input)
  if (!m) return null
  const cents = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'))
  return cents > 0 ? cents : null
}
