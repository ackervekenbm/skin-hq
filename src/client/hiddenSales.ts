// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CsfloatTodo } from '../server/csfloatSelling'

type Sale = Pick<CsfloatTodo, 'assetid' | 'sold_at' | 'conflict'>

// One sale: the same item sold again later shows again.
const saleOf = (t: Sale): string => `${t.assetid} ${t.sold_at}`

export function parseHidden(stored: string | null): string[] {
  try {
    const v: unknown = JSON.parse(stored ?? '[]')
    return Array.isArray(v) ? v.filter((s) => typeof s === 'string') : []
  } catch {
    return []
  }
}

/** The lines to show. A conflict always shows: it needs an answer. */
export const shownSales = <T extends Sale>(all: T[], hidden: string[]): T[] => all.filter((t) => t.conflict || !hidden.includes(saleOf(t)))

/** Hides one more sale, and forgets those that are no longer open, so the list doesn't grow. */
export const hideSale = (all: Sale[], hidden: string[], sale: Sale): string[] => [
  ...hidden.filter((h) => all.some((o) => saleOf(o) === h)),
  saleOf(sale),
]
