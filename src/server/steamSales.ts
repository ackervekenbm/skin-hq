// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// Steam sales the page asks about: Steam has no sales history SkinHQ can read, so
// a listing that is gone with its item (db.ts gone_listings) is only a guess, and
// nothing goes on the list until you say so.

import type { LedgerRow, SteamSale } from '../shared/ledger'
import { linker, linkSale, movedRow } from './csfloatSales'
import { hasFloat } from './purchaseCsv'
import {
  db,
  deleteGoneListing,
  dismissGoneListing,
  insertLedger,
  listGoneListings,
  listItems,
  listLedger,
  updateLedger,
  type GoneListingRow,
} from './db'

/** The row the sale goes on, if the list has one, and the sales already there that may be this one. */
function match(gone: GoneListingRow, rows: LedgerRow[], owned: ReadonlySet<string>) {
  const date = gone.gone_at.slice(0, 10)
  const base = rows.find((r) => r.assetid === gone.assetid) ?? movedRow(rows, { float: gone.float_value, name: gone.name, date })
  const row: LedgerRow = {
    ...(base ?? {
      id: 0,
      kind: 'item',
      name: gone.name,
      qty: 1,
      bought_cents: null,
      bought_usd_cents: null,
      bought_rate_source: null,
      bought_at: null,
      source: null,
      notes: null,
      origin: 'auto',
      import_key: null,
      created_at: gone.gone_at,
      updated_at: gone.gone_at,
    }),
    assetid: gone.assetid,
    float_value: base?.float_value ?? gone.float_value,
    sold_cents: gone.net_cents,
    sold_usd_cents: null,
    sold_at: date,
    sold_on: 'Steam',
    sold_ref: null,
    sold_state: 'done',
    used: 0,
  }
  // Asked the way an unconfirmed CSFloat sale is.
  const found = linker(rows, owned)({ ...row, sold_ref: 'steam', sold_state: 'probable' })
  // A sale on a row of another item is another sale (several copies often go at one
  // price), unless the float says it is this copy under an older asset id.
  const sameFloat = (r: LedgerRow) => hasFloat(r.float_value) && hasFloat(row.float_value) && Math.abs(r.float_value - row.float_value) <= 1e-6
  const elsewhere = (r: LedgerRow) => !!r.assetid && r.assetid !== gone.assetid && !sameFloat(r)
  return { base, row, same: found.targets.filter((r) => r.sold_cents != null && !elsewhere(r)), hints: found.hints.filter((r) => !elsewhere(r)) }
}

export function steamSales(rows: LedgerRow[], owned: ReadonlySet<string>): SteamSale[] {
  return listGoneListings().map((gone) => {
    const { row, same, hints } = match(gone, rows, owned)
    return {
      assetid: gone.assetid,
      name: gone.name,
      float_value: row.float_value,
      net_cents: gone.net_cents,
      sold_at: row.sold_at!,
      link_ids: same.map((r) => r.id),
      hint_ids: hints.map((r) => r.id),
    }
  })
}

/**
 * Your answer, in one transaction. `to`: the row this sale is the same as; null,
 * a sale of its own; left out, there was nothing on the list it could be.
 */
export function answerSteamSale(assetid: string, action: 'confirm' | 'dismiss', to?: number | null): { status: number; error?: string } {
  return db.transaction(() => {
    const gone = listGoneListings().find((g) => g.assetid === assetid)
    if (!gone) return { status: 404, error: 'this sale is no longer asked about' }
    if (action === 'dismiss') {
      dismissGoneListing(assetid)
      return { status: 200 }
    }
    const rows = listLedger()
    const { base, row, same, hints } = match(gone, rows, new Set(listItems().map((i) => i.assetid)))
    const target = to == null ? undefined : same.find((r) => r.id === to)
    // Never a second sale without you having seen the first.
    if (to === undefined ? same.length || hints.length : to !== null && !target) {
      return { status: 409, error: 'your list changed meanwhile: look at the question again' }
    }
    // A date you typed beats the day it was noticed.
    if (target) linkSale({ ...row, sold_at: target.sold_at ?? row.sold_at }, target)
    else if (base) updateLedger(base.id, row)
    else insertLedger(row)
    deleteGoneListing(assetid)
    return { status: 200 }
  })()
}
