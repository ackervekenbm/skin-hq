// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Deposits } from '../src/client/Deposits'
import { LedgerForm } from '../src/client/LedgerForm'
import { LedgerPage, LedgerTable, Totals } from '../src/client/LedgerPage'
import type { ViewRow } from '../src/client/ledgerView'
import { PurchaseEditor } from '../src/client/PurchaseEditor'

const noop = () => {}
const row = (over: Partial<ViewRow>): ViewRow => ({
  id: 1,
  kind: 'item',
  name: 'Invented Knife',
  assetid: null,
  float_value: null,
  qty: 1,
  bought_cents: null,
  bought_usd_cents: null,
  bought_rate_source: null,
  bought_at: null,
  source: null,
  sold_cents: null,
  sold_usd_cents: null,
  sold_at: null,
  sold_on: null,
  sold_ref: null,
  sold_state: null,
  used: 0,
  notes: null,
  origin: 'manual',
  import_key: null,
  created_at: '2026-03-01T00:00:00Z',
  updated_at: '2026-03-01T00:00:00Z',
  status: 'check',
  ...over,
})
const table = (rows: ViewRow[]) =>
  renderToStaticMarkup(createElement(LedgerTable, { rows, sort: { key: 'date', desc: true }, onSort: noop, onEdit: noop }))

describe('Buys & sales page', () => {
  it('starts loading, with nothing to add to yet', () => {
    const html = renderToStaticMarkup(createElement(LedgerPage, { rev: 0, onChanged: noop }))
    expect(html).toContain('Loading…')
    expect(html).toContain('disabled=""')
  })

  it('shows an unknown price as a dash and the dollars under the euros', () => {
    const unknown = table([row({})])
    expect(unknown).toContain('data-label="Bought">–')
    expect(unknown).not.toContain('€0.00')
    expect(unknown).toContain('aria-sort="descending"')
    const sold = table([
      row({ bought_cents: 900, bought_usd_cents: 1000, bought_rate_source: 'deposit', sold_cents: 800, sold_usd_cents: 990, bought_at: '2026-03-01', sold_at: '2026-03-05', source: 'Shop', sold_on: 'Market', sold_state: 'open', status: 'sold', qty: 2, float_value: 0.25 }),
    ])
    for (const text of ['$10.00 · deposit rate', '$9.90', '-€1.00', 'pnl-neg', 'awaiting delivery', 'from Shop', '0.2500', 'Sold · 2×']) {
      expect(sold).toContain(text)
    }
    expect(table([row({ sold_cents: 1, sold_state: 'probable' })])).toContain('not counted yet')
  })

  it('signs the totals', () => {
    const t = { spent_cents: 500, received_cents: 100, net_cents: -400, profit_cents: 50, unpriced_received_cents: 0, consumables_cents: 0, used_cents: 0 }
    const html = renderToStaticMarkup(createElement(Totals, { t }))
    expect(html).toContain('-€4.00')
    expect(html).toContain('+€0.50')
  })

  it('opens a dollar row in dollars, with euros only when they were typed', () => {
    const form = (r: ViewRow | null) => renderToStaticMarkup(createElement(LedgerForm, { row: r, deposits: [], eurUsd: 2, onDone: noop, onClose: noop }))
    const converted = form(row({ bought_cents: 900, bought_usd_cents: 1000, bought_rate_source: 'deposit' }))
    expect(converted).toContain('Total paid in $')
    expect(converted).toContain('value="10.00"')
    expect(converted).toContain('About €5.00')
    expect(converted).not.toContain('value="9.00"')
    expect(form(row({ bought_cents: 900, bought_usd_cents: 1000, bought_rate_source: 'manual' }))).toContain('value="9.00"')
    expect(form(null)).not.toContain('Delete')
    expect(form(row({ sold_cents: 1, sold_ref: 'T1' }))).not.toContain('Delete')
  })

  it('lists deposits with their rate', () => {
    const html = renderToStaticMarkup(createElement(Deposits, { deposits: [{ id: 1, deposited_at: '2026-03-01', eur_cents: 900, usd_cents: 1000 }], onChanged: noop }))
    expect(html).toContain('€0.9000 per $')
  })

  it('shows the dollars of a purchase in the detail view', () => {
    const item = { assetid: '1', prices: {}, purchase: { paid_cents: 900, paid_usd_cents: 1000, paid_at: null, source: null, notes: null } }
    expect(renderToStaticMarkup(createElement(PurchaseEditor, { item, onSaved: noop }))).toContain('Paid €9.00 ($10.00)')
  })
})
