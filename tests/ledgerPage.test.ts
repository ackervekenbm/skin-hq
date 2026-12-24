// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Deposits } from '../src/client/Deposits'
import { LedgerForm } from '../src/client/LedgerForm'
import { LedgerPage, LedgerTable, SteamSales, Totals } from '../src/client/LedgerPage'
import type { ViewRow } from '../src/client/ledgerView'
import { PurchaseEditor } from '../src/client/PurchaseEditor'
import { ImportPreview } from '../src/client/PurchaseImport'
import { acceptAll, choiceOf, refreshedMessage, type Picks } from '../src/client/ledgerView'
import type { ImportPreviewData, PendingRow } from '../src/shared/ledger'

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
  renderToStaticMarkup(createElement(LedgerTable, { rows, sort: { key: 'date', desc: true }, onSort: noop, onEdit: noop, onLink: noop }))

describe('Buys & sales page', () => {
  it('starts loading, with nothing to add to yet', () => {
    const html = renderToStaticMarkup(createElement(LedgerPage, { onChanged: noop }))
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

  it('asks which sale an unconfirmed one is, and offers to add a missing buy', () => {
    const rows = [
      row({ id: 1, sold_cents: 490, sold_state: 'probable', sold_ref: 'T1', status: 'sold', link_ids: [2] }),
      row({ id: 2, sold_cents: 500, sold_at: '2026-03-05', status: 'sold' }),
      row({ id: 3, sold_cents: 100, sold_state: 'done', sold_ref: 'T2', status: 'sold', link_ids: [4] }),
      row({ id: 4, bought_cents: 50 }),
    ]
    const html = table(rows)
    for (const text of ['Is this the same sale as …?', 'Yes: sold €5.00', 'No, a separate sale', 'Add or link buy', 'Add buy price']) {
      expect(html).toContain(text)
    }
    const alone = table([
      row({ id: 1, sold_cents: 490, sold_state: 'probable', sold_ref: 'T1', status: 'sold', link_ids: [], hint_ids: [5, 6] }),
      row({ id: 5, qty: 7, sold_cents: 3430, status: 'sold' }),
      row({ id: 6, sold_cents: 480, status: 'sold' }),
    ])
    expect(alone).toContain('Yes, count it')
    expect(alone).toContain('There is a 7× row of this item')
    expect(alone).toContain('This looks like the sale of €4.80 on your list, but the two rows have different details')
    const twin = (id: number) => row({ id, sold_cents: 500, status: 'sold' })
    const twins = table([row({ id: 1, sold_cents: 490, sold_state: 'probable', sold_ref: 'T1', status: 'sold', link_ids: [2, 3] }), twin(2), twin(3)])
    expect(twins).toContain('(1 of 2)')
    expect(twins).toContain('(2 of 2)')
    const form = renderToStaticMarkup(
      createElement(LedgerForm, { row: rows[2], buys: [rows[3]], deposits: [], eurUsd: 2, onDone: noop, onClose: noop }),
    )
    expect(form).toContain('Move the sale to that buy')
    expect(form).toContain('bought €0.50')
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

describe('import preview', () => {
  const preview: ImportPreviewData = {
    summary: { new: 1, update: 0, override: 0, unchanged: 0, ambiguous: 2, unmatched: 0, invalid: 0 },
    rows: [
      { line: 2, name: 'Invented Knife', status: 'ambiguous', spent_cents: 500 },
      { line: 3, name: 'Invented Knife', status: 'ambiguous', spent_cents: 600 },
      { line: 4, name: 'Invented Pass', status: 'new', kind: 'consumable', spent_cents: 700 },
    ],
    choices: [2, 3].map((line) => ({
      line,
      name: 'Invented Knife',
      copies: 1,
      options: [{ assetid: '1234567', name: 'Invented Knife (Field-Tested)', float_value: 0.25, paid_cents: 300 }],
      suggest: line === 2 ? { assetid: '1234567' } : 'check',
    })),
    totals: { rows: 3, spent_cents: 1800, received_cents: 0 },
    missing: [],
    synced: false,
    links: 0,
    check: 'x',
  }
  const render = (picks: Picks) =>
    renderToStaticMarkup(
      createElement(ImportPreview, { preview, picks, busy: false, onPick: noop, onAcceptAll: noop, onImport: noop, onCancel: noop }),
    )

  it('labels each choice, says how many are left and holds Import until then', () => {
    const html = render({})
    for (const text of ['<label class="field">', 'Has €3.00 · Field-Tested, float 0.2500', 'Sync first', '2 rows still need a choice.']) {
      expect(html).toContain(text)
    }
    expect(html).toMatch(/disabled="">Import 1 row</)
  })

  it('takes a copy off the other rows once chosen, and accepts all suggestions', () => {
    const picks = acceptAll(preview, {})
    expect(picks).toEqual({ 2: 'a:1234567', 3: 'check' })
    const html = render(picks)
    expect(html.match(/disabled="">Has €3.00/g)).toHaveLength(1)
    expect(html).toContain('class="btn btn-primary btn-sm">Import 3 rows')
  })
})

describe('import choices', () => {
  const choice = (line: number, over: Partial<PendingRow>): PendingRow => ({ line, name: 'Invented Knife', copies: 1, options: [], ...over })
  const copy = (assetid: string) => ({ assetid, name: 'Invented Knife', float_value: null })
  const preview: ImportPreviewData = {
    summary: { new: 0, update: 0, override: 0, unchanged: 0, ambiguous: 4, unmatched: 0, invalid: 1 },
    rows: [2, 3, 4, 5].map((line) => ({ line, name: 'Invented Knife', status: 'ambiguous' as const })),
    choices: [
      choice(2, { options: [copy('1'), copy('2')], suggest: { assetid: '1' } }),
      choice(3, { options: [copy('1'), copy('2')], suggest: { assetid: '2' } }),
      choice(4, { options: [copy('1'), copy('2')] }),
      choice(5, {
        same: [
          { id: 7, name: 'Invented Knife', float_value: null, bought_cents: 500, bought_at: '2026-03-01', sold_cents: null, sold_at: null, status: 'check' },
          { id: 8, name: 'Invented Knife', float_value: null, bought_cents: 500, bought_at: null, sold_cents: null, sold_at: null, status: 'owned' },
        ],
        suggest: { row: 7 },
      }),
    ],
    totals: { rows: 4, spent_cents: 0, received_cents: 0 },
    missing: [],
    synced: true,
    links: 0,
    check: 'x',
  }

  it('accepts suggestions without replacing your pick, repeating a copy or filling a guess', () => {
    expect(acceptAll(preview, { 2: 'a:2' })).toEqual({ 2: 'a:2', 5: 'r:7' })
    expect(acceptAll(preview, {})).toEqual({ 2: 'a:1', 3: 'a:2', 5: 'r:7' })
    expect(choiceOf('r:7')).toEqual({ row: 7 })
  })

  it('offers the rows on your list, or a new one, and counts the rows read', () => {
    const html = renderToStaticMarkup(
      createElement(ImportPreview, { preview, picks: { 5: 'r:7' }, busy: false, onPick: noop, onAcceptAll: noop, onImport: noop, onCancel: noop }),
    )
    expect(html).toContain('Same as: To check · bought €5.00 on')
    expect(html).toContain('Add as a new row')
    expect(refreshedMessage('Changed.')).toBe('Changed. The preview was refreshed: check it and import again.')
    expect(html).toContain('5 rows read, 1 invalid')
    expect(html).toContain('Same as: still in your inventory')
    // The pick is repeated under the select, where nothing is cut off.
    expect(html.match(/Same as: To check/g)).toHaveLength(2)
  })
})

describe('linking a row to your inventory', () => {
  const form = (over: Partial<ViewRow>) =>
    renderToStaticMarkup(
      createElement(LedgerForm, { row: row(over), deposits: [], eurUsd: 2, onDone: noop, onClose: noop }),
    )

  it('offers the free copies, not linked by default', () => {
    const html = form({ link_options: [{ assetid: '41', name: 'Invented Knife', float_value: 0.5 }] })
    expect(html).toContain('Item in your inventory')
    expect(html).toContain('<option value="" selected="">Not linked</option>')
    expect(html).toContain('float 0.5000 · Invented Knife')
    expect(form({})).not.toContain('Item in your inventory')
    expect(form({ qty: 3 })).toContain('lower the quantity to 1 and the total to the price of one')
  })
})

describe('possible Steam sales', () => {
  const sale = { assetid: '100', name: 'Invented Knife', float_value: 0.25, net_cents: 1234, sold_at: '2026-03-05', link_ids: [] as number[], hint_ids: [] as number[] }
  const ask = (over: Partial<typeof sale>, all: ViewRow[] = []) =>
    renderToStaticMarkup(createElement(SteamSales, { sales: [{ ...sale, ...over }], all, busy: false, onAnswer: noop }))

  it('asks with the name, float, amount and date', () => {
    const html = ask({})
    expect(html).toContain('Sold on Steam for €12.34?')
    expect(html).toContain('Invented Knife · float 0.25')
    expect(html).toContain('2026')
    expect(html).toContain('data-ask="steam-100"')
    expect(html).toContain('Yes, add it')
    expect(html).toContain('No, dismiss')
  })

  it('offers the sales already on the list it may be', () => {
    const html = ask({ link_ids: [1] }, [row({ sold_cents: 1200 })])
    expect(html).toContain('Same as sold €12.00')
    expect(html).toContain('No, a separate sale')
    expect(html).not.toContain('Yes, add it')
    expect(ask({ hint_ids: [1] }, [row({ sold_cents: 2400, qty: 2 })])).toContain('There is a 2× row')
  })
})
