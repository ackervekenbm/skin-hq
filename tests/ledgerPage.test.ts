// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Deposits } from '../src/client/Deposits'
import { LedgerForm } from '../src/client/LedgerForm'
import { LedgerPage, Totals } from '../src/client/LedgerPage'
import { LedgerTable } from '../src/client/LedgerTable'
import { SalesToConfirm } from '../src/client/SalesToConfirm'
import type { ViewRow } from '../src/client/ledgerView'
import { PurchaseEditor, type Purchase } from '../src/client/PurchaseEditor'
import { ImportPreview } from '../src/client/ImportPreview'
import { acceptAll, choiceOf, linkLabel, questionsOf, refreshedMessage, type Picks } from '../src/client/ledgerView'
import { MATCHED_BY_PRICE, type ImportPreviewData, type PendingRow, type SteamSale } from '../src/shared/ledger'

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
  renderToStaticMarkup(createElement(LedgerTable, { rows, sort: { key: 'date', desc: true }, onSort: noop, onEdit: noop, onConfirm: noop }))
const asks = (rows: ViewRow[], sales: SteamSale[] = [], showAll = false) =>
  renderToStaticMarkup(
    createElement(SalesToConfirm, { questions: questionsOf(rows, sales), showAll, busy: false, onShowAll: noop, onAnswer: noop }),
  )
const sale = (over: Partial<SteamSale> = {}): SteamSale => ({ assetid: '100', name: 'Invented Knife', float_value: 0.25, net_cents: 1234, sold_at: '2026-03-05', link_ids: [], hint_ids: [], ...over })

describe('Buys & sales page', () => {
  it('starts loading, with nothing to add to yet', () => {
    const html = renderToStaticMarkup(createElement(LedgerPage, { onChanged: noop }))
    expect(html).toContain('Loading your list…')
    expect(html).toContain('role="status"')
    expect(html).toContain('disabled=""')
  })

  it('shows an unknown price as a dash and the dollars under the euros', () => {
    const unknown = table([row({})])
    expect(unknown).toContain('data-label="Bought" class="num ledger-empty">–')
    expect(unknown).not.toContain('€0.00')
    expect(unknown).toContain('aria-sort="descending"')
    expect(unknown.match(/role="columnheader"/g)).toHaveLength(8)
    expect(unknown).toContain('ledger-sub todo">To check')
    expect(unknown).toContain('aria-label="Edit Invented Knife"')
    const sold = table([
      row({ bought_cents: 900, bought_usd_cents: 1000, bought_rate_source: 'deposit', sold_cents: 800, sold_usd_cents: 990, bought_at: '2026-03-01', sold_at: '2026-03-05', source: 'Shop', sold_on: 'Market', sold_state: 'open', status: 'sold', qty: 2, float_value: 0.25, notes: 'x' }),
    ])
    for (const text of ['$10.00, deposit rate', '$9.90', '-€1.00', 'pnl-neg', 'awaiting delivery', 'from Shop', '0.2500', 'Sold, 2×', 'bought 1 Mar 2026']) {
      expect(sold).toContain(text)
    }
    expect(table([row({ sold_cents: 1, sold_on: 'Shop', source: 'Shop' })])).not.toContain('from Shop')
  })

  it('shows an item that cost nothing as not bought, with where it came from', () => {
    const free = table([row({ bought_cents: 0, source: 'Armory Pass', sold_cents: 500, status: 'sold' })])
    expect(free).toContain('>Not bought</td>')
    expect(free.match(/>Armory Pass</g)).toHaveLength(1)
    expect(free).toContain('+€5.00')
    expect(free).not.toContain('€0.00')
    const resold = table([row({ bought_cents: 0, source: 'Armory Pass', sold_cents: 500, sold_on: 'Steam', status: 'sold' })])
    expect(resold).toContain('from Armory Pass')
    expect(resold.match(/Armory Pass/g)).toHaveLength(1)
    expect(linkLabel(row({ bought_cents: 0, source: 'Case', sold_cents: 500 }))).toBe('sold €5.00 · not bought · Invented Knife · from Case')
    expect(table([row({ kind: 'consumable', bought_cents: 0 })])).toContain('€0.00')
    const item = { assetid: '1', prices: {}, purchase: { paid_cents: 0, paid_at: null, source: 'Case', notes: null } }
    expect(renderToStaticMarkup(createElement(PurchaseEditor, { item, onSaved: noop }))).toContain('Not bought, from Case')
  })

  it('offers to add a missing buy, and sends an unconfirmed sale to its question', () => {
    const rows = [
      row({ id: 1, sold_cents: 490, sold_state: 'probable', sold_ref: 'T1', status: 'sold' }),
      row({ id: 3, sold_cents: 100, sold_state: 'done', sold_ref: 'T2', status: 'sold', link_ids: [4] }),
      row({ id: 4, bought_cents: 50 }),
      row({ id: 5, sold_cents: 100, status: 'sold' }),
    ]
    const html = table(rows)
    for (const text of ['To confirm', 'aria-label="To confirm: Invented Knife"', 'Add or link buy', 'Add buy price']) {
      expect(html).toContain(text)
    }
    const form = renderToStaticMarkup(
      createElement(LedgerForm, { row: rows[1], buys: [rows[2]], deposits: [], eurUsd: 2, onDone: noop, onClose: noop }),
    )
    expect(form).toContain('Move the sale to it')
    expect(form).toContain('bought €0.50')
  })

  it('opens a price of 0 as not bought, and an empty price as unknown', () => {
    const form = (r: ViewRow) => renderToStaticMarkup(createElement(LedgerForm, { row: r, deposits: [], eurUsd: 2, onDone: noop, onClose: noop }))
    const free = form(row({ bought_cents: 0, source: 'Case', bought_at: '2026-05-12' }))
    expect(free).toContain('aria-pressed="true">Didn&#x27;t buy it')
    expect(free).toContain('aria-pressed="true">Case')
    expect(free).toContain('aria-label="Date you got it"')
    expect(free).not.toContain('Total paid')
    expect(free).not.toContain('type="date"')
    expect(form(row({ bought_cents: null }))).toContain('aria-pressed="true">Bought it')
    // A consumable at 0 is a price like any other.
    const used = form(row({ kind: 'consumable', bought_cents: 0 }))
    expect(used).not.toContain('How you got it')
    expect(used).toContain('value="0.00"')
  })

  it('shows the price in the item detail, a 0 as not bought', () => {
    const box = (purchase: Purchase | null) =>
      renderToStaticMarkup(createElement(PurchaseEditor, { item: { assetid: '1', prices: {}, purchase }, onSaved: noop }))
    const paid = { paid_cents: 4218, paid_usd_cents: 4820, paid_at: '2026-05-12', source: 'CSFloat', notes: null }
    expect(box(paid)).toContain('Paid €42.18 ($48.20)')
    expect(box(paid)).toContain('12 May 2026, from CSFloat')
    expect(box({ ...paid, paid_cents: 0, paid_usd_cents: undefined, source: 'Armory Pass' })).toContain('Not bought, from Armory Pass')
    expect(box(null)).toContain('Add buy price')
  })

  it('keeps all seven totals, signed', () => {
    const t = { spent_cents: 500, received_cents: 100, net_cents: -400, profit_cents: 50, unpriced_received_cents: 1, consumables_cents: 2, used_cents: 3 }
    const html = renderToStaticMarkup(createElement(Totals, { t }))
    for (const text of ['€5.00', '€1.00', '-€4.00', '+€0.50', '€0.01 without a buy price', '€0.02 on consumables', '€0.03 used up']) {
      expect(html).toContain(text)
    }
  })

  it('opens a dollar row in dollars, with euros only when they were typed', () => {
    const form = (r: ViewRow | null) => renderToStaticMarkup(createElement(LedgerForm, { row: r, deposits: [], eurUsd: 2, onDone: noop, onClose: noop }))
    const converted = form(row({ bought_cents: 900, bought_usd_cents: 1000, bought_rate_source: 'deposit' }))
    expect(converted).toContain('aria-label="Total paid, in dollars"')
    expect(converted).toContain('value="10.00"')
    expect(converted).toContain('About €5.00')
    expect(converted).not.toContain('value="9.00"')
    expect(form(row({ bought_cents: 900, bought_usd_cents: 1000, bought_rate_source: 'manual' }))).toContain('value="9.00"')
    expect(form(null)).not.toContain('Delete')
    expect(form(row({ sold_cents: 1, sold_ref: 'T1' }))).not.toContain('Delete')
  })

  it('lists deposits with their rate', () => {
    const html = renderToStaticMarkup(createElement(Deposits, { deposits: [{ id: 1, deposited_at: '2026-03-01', eur_cents: 900, usd_cents: 1000 }], onChanged: noop, onClose: noop }))
    for (const text of ['€0.9000 per $', '1 Mar 2026', 'Total of 1', 'Edit the deposit of 1 Mar 2026', 'aria-label="Sent, in euros"', 'placeholder="dd/mm/yyyy"']) {
      expect(html).toContain(text)
    }
    const none = renderToStaticMarkup(createElement(Deposits, { deposits: [], onChanged: noop, onClose: noop }))
    expect(none).toContain('No deposits yet.')
    expect(none).not.toContain('<table')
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

  it('shows each answer as a radio button, says how many are left and holds Import until then', () => {
    const html = render({})
    for (const text of ['aria-label="Line 2, Invented Knife, €5.00"', '0.2500', 'has €3.00', 'Field-Tested', 'has not been read since SkinHQ started', '2 lines left to decide', 'Accept 2 suggestions', 'With a suggestion', '>suggested</small>']) {
      expect(html).toContain(text)
    }
    expect(html.match(/type="radio"/g)).toHaveLength(8)
    expect(html).toMatch(/disabled="">Import 1 row</)
    expect(html).not.toContain('StatTrak')
    expect(html).not.toContain('<select')
  })

  it('takes a copy off the other lines once chosen, and accepts all suggestions', () => {
    const picks = acceptAll(preview, {})
    expect(picks).toEqual({ 2: 'a:1234567', 3: 'check' })
    const html = render(picks)
    const copies = html.match(/<input[^>]*value="a:1234567"[^>]*>/g)!
    expect(copies.filter((input) => input.includes('disabled=""'))).toHaveLength(1)
    expect(html).toContain('title="Chosen on line 2"')
    expect(html).toContain('chosen on line 2</small>')
    expect(html).toContain('Clear the choice for line 3')
    expect(html).toContain('class="btn btn-primary">Import 3 rows')
    expect(html).not.toContain('Next open line')
  })

  it('says which copies are StatTrak only when the versions differ, and suggests none', () => {
    const options = [
      { assetid: '1', name: 'StatTrak™ Invented Knife (Field-Tested)', float_value: 0.2 },
      { assetid: '2', name: 'Invented Knife (Field-Tested)', float_value: 0.3 },
    ]
    const html = renderToStaticMarkup(
      createElement(ImportPreview, {
        preview: { ...preview, choices: [{ line: 2, name: 'Invented Knife (Field-Tested)', copies: 1, options }] },
        picks: {},
        busy: false,
        onPick: noop,
        onAcceptAll: noop,
        onImport: noop,
        onCancel: noop,
      }),
    )
    expect(html).toContain('>StatTrak™</span>')
    expect(html).toContain('>Not StatTrak™</span>')
    expect(html).not.toContain('>suggested<')
  })

  it('offers only Skip for a line with an asset id and no name', () => {
    const html = renderToStaticMarkup(
      createElement(ImportPreview, {
        preview: { ...preview, choices: [{ line: 2, name: '1234567', nameless: true, copies: 1, options: [] }] },
        picks: {},
        busy: false,
        onPick: noop,
        onAcceptAll: noop,
        onImport: noop,
        onCancel: noop,
      }),
    )
    expect(html.match(/type="radio"/g)).toHaveLength(1)
    expect(html).toContain('value="skip"')
  })

  it('lists copies by float, those without one last, and says how many lines it can not read', () => {
    const copy = (assetid: string, float_value: number | null) => ({ assetid, name: 'Invented Knife', float_value })
    const html = renderToStaticMarkup(
      createElement(ImportPreview, {
        preview: {
          ...preview,
          rows: [...preview.rows, { line: 9, name: 'Broken', status: 'invalid', reason: 'bad' }],
          choices: [{ line: 2, name: 'Invented Knife', copies: 1, options: [copy('1111', null), copy('2', 0.4), copy('3', 0.1)] }],
        },
        picks: {},
        busy: false,
        onPick: noop,
        onAcceptAll: noop,
        onImport: noop,
        onCancel: noop,
      }),
    )
    expect(html.match(/value="a:\d+"/g)).toEqual(['value="a:3"', 'value="a:2"', 'value="a:1111"'])
    expect(html).toContain('so far, 1 can&#x27;t be read')
  })

  it('lists the lines matched by price and float apart, with the float', () => {
    const html = renderToStaticMarkup(
      createElement(ImportPreview, {
        preview: {
          ...preview,
          choices: [],
          rows: [
            { line: 2, name: 'Invented Knife', status: 'new', reason: MATCHED_BY_PRICE, spent_cents: 500, float_value: 0.125 },
            { line: 3, name: 'Invented Pass', status: 'unchanged' },
          ],
        },
        picks: {},
        busy: false,
        onPick: noop,
        onAcceptAll: noop,
        onImport: noop,
        onCancel: noop,
      }),
    )
    expect(html).toContain('Matched by price and float <span class="ledger-count">1</span>')
    expect(html).toContain('the highest price went to the lowest float')
    expect(html).toContain('<td>0.1250</td>')
    expect(html).toContain('Already on your list, nothing changes')
    expect(html).not.toContain('Added or updated')
    expect(html).not.toContain('Decide')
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

  it('offers the rows on your list, or a new one, and keeps every view a tab away', () => {
    const html = renderToStaticMarkup(
      createElement(ImportPreview, { preview, picks: { 5: 'r:7' }, busy: false, onPick: noop, onAcceptAll: noop, onImport: noop, onCancel: noop }),
    )
    for (const text of ['Bought €5.00', '1 Mar 2026, to check', 'still owned', 'Add as new', 'Left out <span class="ledger-count">0</span>', 'Next open line']) {
      expect(html).toContain(text)
    }
    expect(refreshedMessage('Changed.')).toBe('Changed. The preview was refreshed: check it and import again.')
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

describe('sales to confirm', () => {
  const probable = (over: Partial<ViewRow>) => row({ id: 1, sold_cents: 490, sold_at: '2026-03-05', sold_state: 'probable', sold_ref: 'T1', status: 'sold', ...over })
  const listed = row({ id: 2, sold_cents: 500, sold_at: '2026-03-04', sold_on: 'Market', status: 'sold' })
  const sent = (q: ReturnType<typeof questionsOf>[number]) => [...q.buttons, ...q.same].map((a) => [a.label, a.url, a.body])

  it('asks a CSFloat sale that may be on the list: a separate sale, or that one', () => {
    const [q] = questionsOf([probable({ link_ids: [2] }), listed], [])
    expect(sent(q)).toEqual([
      ['No, a separate sale', '/api/ledger/link', { from: 1, to: null }],
      ['sold €5.00 on 4 Mar 2026 · Invented Knife · on Market', '/api/ledger/link', { from: 1, to: 2 }],
    ])
    expect(q.title).toBe('Which sale is Invented Knife, sold 5 Mar 2026?')
    expect(q.id).toBe('1')
  })

  it('asks to count a CSFloat sale that is like nothing', () => {
    expect(sent(questionsOf([probable({ link_ids: [] })], [])[0])).toEqual([['Yes, count it', '/api/ledger/link', { from: 1, to: null }]])
  })

  it('asks a Steam sale that is like nothing: dismiss, or add it', () => {
    const [q] = questionsOf([], [sale()])
    expect(sent(q)).toEqual([
      ['No, dismiss', '/api/ledger/steam-sale', { assetid: '100', action: 'dismiss' }],
      ['Yes, add it', '/api/ledger/steam-sale', { assetid: '100', action: 'confirm' }],
    ])
    // "to" is left out of the request, not null.
    expect(JSON.stringify(q.buttons[1].body)).toBe('{"assetid":"100","action":"confirm"}')
  })

  it('asks a Steam sale that may be on the list, or looks like one there', () => {
    const [q] = questionsOf([listed], [sale({ link_ids: [2] })])
    expect(sent(q)).toEqual([
      ['Dismiss', '/api/ledger/steam-sale', { assetid: '100', action: 'dismiss' }],
      ['A separate sale', '/api/ledger/steam-sale', { assetid: '100', action: 'confirm', to: null }],
      [expect.stringContaining('sold €5.00'), '/api/ledger/steam-sale', { assetid: '100', action: 'confirm', to: 2 }],
    ])
    expect(questionsOf([listed], [sale({ hint_ids: [2] })])[0].buttons[1].body).toEqual({ assetid: '100', action: 'confirm', to: null })
  })

  it('shows three of one list, CSFloat first, and offers the rest', () => {
    const rows = [probable({ id: 7, name: 'Older', sold_at: '2026-03-01' }), probable({ id: 8, name: 'Newer' })]
    const sales = [sale(), sale({ assetid: '101' })]
    expect(questionsOf(rows, sales).map((q) => q.id)).toEqual(['8', '7', 'steam-100', 'steam-101'])
    const html = asks(rows, sales)
    expect(html.match(/role="group"/g)).toHaveLength(3)
    expect(html).toContain('4 sales to confirm')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('Show all 4')
    expect(asks(rows, sales, true)).toContain('data-ask="steam-101"')
    expect(asks(rows, sales, true)).toContain('Show fewer')
    expect(asks([], [sale()])).not.toContain('Show all')
    expect(asks([])).toBe('')
  })

  it('keeps the question itself focusable, and shows a refusal inside it, also below the first three', () => {
    const sales = ['1', '2', '3', '4'].map((assetid) => sale({ assetid }))
    const html = renderToStaticMarkup(
      createElement(SalesToConfirm, { questions: questionsOf([], sales), showAll: false, busy: true, refused: { id: 'steam-4', text: 'Too late.' }, onShowAll: noop, onAnswer: noop }),
    )
    expect(html).toContain('data-ask="steam-4" tabindex="-1"')
    expect(html).toContain('role="alert">Too late.</p>')
    expect(html.match(/disabled=""/g)).toHaveLength(8)
  })

  it('shows the amount, hints and numbered twins', () => {
    const html = asks([], [sale()])
    for (const text of ['Invented Knife', 'Float 0.2500, 5 Mar 2026', '€12.34', 'asked on Steam', 'Invented Knife, float 0.2500, sold on Steam for €12.34?', 'data-ask="steam-100"']) {
      expect(html).toContain(text)
    }
    const hinted = asks([probable({ link_ids: [], hint_ids: [5, 6] }), row({ id: 5, qty: 7, sold_cents: 3430, status: 'sold' }), row({ id: 6, sold_cents: 480, status: 'sold' })])
    expect(hinted).toContain('There is a 7× row of this item')
    expect(hinted).toContain('This looks like the sale of €4.80 on your list, but the two rows have different details')
    const twin = (id: number) => row({ id, sold_cents: 500, status: 'sold' })
    const twins = asks([probable({ link_ids: [2, 3] }), twin(2), twin(3)])
    expect(twins).toContain('Is it a sale already on your list?')
    expect(twins).toContain('Sold €5.00 (1 of 2)')
    expect(twins).toContain('Sold €5.00 (2 of 2)')
    expect(twins).toContain('aria-label="sold €5.00 · Invented Knife (2 of 2)"')
  })
})
