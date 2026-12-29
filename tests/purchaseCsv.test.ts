// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest'
import type { ItemRow, PurchaseRow } from '../src/server/db'
import type { LedgerRow } from '../src/shared/ledger'
import {
  hasFloat,
  isIsoDate,
  itemKey,
  parseCsv,
  parseDate,
  parseFloatCell,
  parsePaid,
  planImport,
  readPurchaseRows,
  type CsvPurchase,
  type ImportContext,
} from '../src/server/purchaseCsv'

const NOW = new Date('2026-12-08T12:00:00Z')
const cells = (text: string) => parseCsv(text).map((r) => r.cells)

describe('parseCsv', () => {
  it('reads a Google Sheets export: commas, quoted decimal commas, CRLF', () => {
    expect(cells('name,price\r\n"AK-47 | Redline (Field-Tested)","12,50"\r\n')).toEqual([
      ['name', 'price'],
      ['AK-47 | Redline (Field-Tested)', '12,50'],
    ])
  })

  it('strips a BOM and picks ; or tab from the header line', () => {
    expect(cells('﻿name;price\nA;12,50')).toEqual([['name', 'price'], ['A', '12,50']])
    expect(cells('name\tprice\nA, B\t3')).toEqual([['name', 'price'], ['A, B', '3']])
  })

  it('falls back to a comma on a tie and ignores delimiters inside quotes', () => {
    expect(cells('"a;b",c;d\n1,2;3')).toEqual([['a;b', 'c;d'], ['1', '2;3']])
  })

  it('skips an Excel sep= line', () => {
    expect(parseCsv('sep=;\nname;price\nA;1')).toEqual([
      { line: 2, cells: ['name', 'price'] },
      { line: 3, cells: ['A', '1'] },
    ])
  })

  it('handles "" escapes, newlines in quotes and trailing blank lines, and counts source lines', () => {
    expect(parseCsv('n,notes\nA,"say ""hi""\nthere"\n\nB,x\n\n\n')).toEqual([
      { line: 1, cells: ['n', 'notes'] },
      { line: 2, cells: ['A', 'say "hi"\nthere'] },
      { line: 5, cells: ['B', 'x'] },
    ])
  })

  it('returns nothing for an empty file', () => {
    expect(parseCsv('')).toEqual([])
    expect(parseCsv('﻿\r\n')).toEqual([])
  })
})

describe('parsePaid', () => {
  it.each([
    ['12,50', 1250], ['12.50', 1250], ['€12,50', 1250], ['€ 12,50', 1250], ['12,50 €', 1250], ['12,50 EUR', 1250],
    ['EUR 3', 300], ['1.234,56', 123456], ['1,234.56', 123456], ['1 234,56', 123456], ['0,5', 50], ['12', 1200],
    ['0', 0], ['0,00', 0], ['€0', 0], ['12.5', 1250], ['12.345,67', 1234567],
  ])('%s → %i cents', (raw, cents) => {
    expect(parsePaid(raw)).toBe(cents)
  })

  it.each([
    ['$12', /EUR only/], ['12 USD', /EUR only/], ['-3', /negative/], ['abc', /not an amount/], ['', /no price/],
    ['100000,01', /over/], ['1,234', /ambiguous/], ['12.345', /ambiguous/], ['1.234', /ambiguous/],
    ['1.234.567', /not an amount/], ['1,234,567', /not an amount/], ['12.34.56', /not an amount/], ['1,23,45', /not an amount/],
    ['1.2.3', /not an amount/], ['1..2', /not an amount/], ['1.23,4', /not an amount/], ['12,3456', /not an amount/],
    ['1.234.56', /not an amount/], ['1.234.567,89', /over/],
  ])('%s is invalid', (raw, reason) => {
    expect(parsePaid(raw)).toMatch(reason)
  })
})

describe('dates', () => {
  it('reads ISO and day-first dates', () => {
    expect(parseDate('2026-03-04', NOW)).toBe('2026-03-04')
    expect(parseDate('3/4/2026', NOW)).toBe('2026-04-03')
    expect(parseDate('03-04-2026', NOW)).toBe('2026-04-03')
    expect(parseDate('3.4.2026', NOW)).toBe('2026-04-03')
  })

  it('rejects impossible, future, serial and unknown dates', () => {
    expect(parseDate('31/2/2026', NOW)).toEqual({ error: expect.stringMatching(/not a date/) })
    expect(parseDate('2026-12-10', NOW)).toEqual({ error: expect.stringMatching(/future/) })
    expect(parseDate('45383', NOW)).toEqual({ error: expect.stringMatching(/number/) })
    expect(parseDate('March 4', NOW)).toEqual({ error: expect.stringMatching(/not a date/) })
  })

  it('allows tomorrow in UTC, for users ahead of the server', () => {
    expect(parseDate('2026-12-09', NOW)).toBe('2026-12-09')
  })

  it('isIsoDate checks the calendar', () => {
    expect(isIsoDate('2028-02-29')).toBe(true)
    expect(isIsoDate('2026-02-29')).toBe(false)
    expect(isIsoDate('2026-2-1')).toBe(false)
  })
})

describe('floats', () => {
  it('reads a decimal comma or point and keeps the typed precision', () => {
    expect(parseFloatCell('0,1534')).toEqual({ value: 0.1534, decimals: 4 })
    expect(parseFloatCell('0.07')).toEqual({ value: 0.07, decimals: 2 })
    expect(parseFloatCell('1.2')).toMatch(/between 0 and 1/)
    expect(parseFloatCell('x')).toMatch(/not a number/)
  })

  it('treats 0 as no float', () => {
    expect([hasFloat(0), hasFloat(null), hasFloat(undefined), hasFloat(0.01)]).toEqual([false, false, false, true])
  })
})

describe('itemKey', () => {
  it('folds case, spacing, ★, StatTrak and the wear', () => {
    const key = itemKey('★ StatTrak™ Karambit | Doppler (Factory New)')
    expect(key).toBe('stattrak karambit | doppler (fn)')
    expect(itemKey('ST karambit|doppler', 'FN')).toBe(key)
    expect(itemKey('StatTrak Karambit  |  Doppler (factory new)')).toBe(key)
    expect(itemKey('AK-47 | Redline', 'Field-Tested')).toBe(itemKey('AK-47 | Redline (Field-Tested)'))
  })

  it('keeps StatTrak and Souvenir apart from the plain item', () => {
    expect(itemKey('AK-47 | Redline (FT)')).not.toBe(itemKey('StatTrak™ AK-47 | Redline (Field-Tested)'))
    expect(itemKey('Souvenir AWP | Safari Mesh (BS)')).toBe('souvenir awp | safari mesh (bs)')
  })

  it('leaves a non-wear bracket alone', () => {
    expect(itemKey('Sticker | Team (Holo)')).toBe('sticker | team (holo)')
  })
})

describe('readPurchaseRows', () => {
  const read = (text: string) => readPurchaseRows(text, NOW)

  it('maps header aliases in any case and ignores unknown columns', () => {
    const r = read('Naam;Aankoopprijs;Datum;Bron;Opmerking;Whatever\nAK-47 | Redline (FT);12,50;3/4/2026;Skinport;gift;x')
    expect(r).toMatchObject({
      rows: [{ line: 2, name: 'AK-47 | Redline (FT)', key: 'ak-47 | redline (ft)', paid_cents: 1250, paid_at: '2026-04-03', source: 'Skinport', notes: 'gift', qty: 1 }],
      invalid: [],
    })
    expect('columns' in r && [...r.columns]).toEqual(['name', 'price', 'date', 'source', 'notes'])
  })

  it('fails the whole file without a price or a name/assetid column', () => {
    expect(read('name,date\nA,2026-01-01')).toEqual({ error: expect.stringMatching(/price/) })
    expect(read('price,date\n1,2026-01-01')).toEqual({ error: expect.stringMatching(/name/) })
    expect(read('')).toEqual({ error: expect.stringMatching(/empty/) })
  })

  it('reads a header-only file as no rows', () => {
    expect(read('name,price\n')).toMatchObject({ rows: [], invalid: [] })
  })

  it('takes short and long rows, and empty cells as "no value"', () => {
    const r = read('name,price,date,source\nA,1\nB,2,,, ,')
    expect(r).toMatchObject({ rows: [{ name: 'A', paid_cents: 100 }, { name: 'B', paid_cents: 200 }] })
    if ('rows' in r) expect(r.rows[0].paid_at).toBeUndefined()
  })

  it('refuses a row with more filled cells than the header: an unquoted decimal comma', () => {
    const r = read('name,price\nAK,12,50')
    expect(r).toMatchObject({ rows: [], invalid: [{ line: 2, reason: expect.stringMatching(/more cells than the header/) }] })
    expect(read('name,price,qty\nCase,0,80,3')).toMatchObject({ rows: [], invalid: [{ reason: expect.stringMatching(/more cells/) }] })
  })

  it('needs a quantity in plain digits', () => {
    for (const qty of ['1e2', '2.0', ' +3', '0x2']) {
      expect(read(`name,price,qty\nCase,1,"${qty}"`)).toMatchObject({ invalid: [{ reason: expect.stringMatching(/quantity/) }] })
    }
  })

  it('refuses a wear column that contradicts the name', () => {
    expect(read('name,wear,price\nAK-47 | Redline (Field-Tested),MW,1')).toMatchObject({ invalid: [{ reason: expect.stringMatching(/wear/) }] })
    expect(read('name,wear,price\nAK-47 | Redline (Field-Tested),FT,1')).toMatchObject({ invalid: [], rows: [{ key: 'ak-47 | redline (ft)' }] })
  })

  it('lists invalid rows with their line and reason', () => {
    const r = read('name,assetid,price,float,qty,date\n,12a,1\nA,,$5\nB,,1,2\nC,,1,,0\n,,1\nD,,1,,,31/2/2026\nE,123,1,,2')
    expect('invalid' in r && r.invalid).toEqual([
      { line: 2, name: '12a', reason: expect.stringMatching(/asset id/) },
      { line: 3, name: 'A', reason: 'EUR only' },
      { line: 4, name: 'B', reason: expect.stringMatching(/between 0 and 1/) },
      { line: 5, name: 'C', reason: expect.stringMatching(/quantity/) },
      { line: 6, name: '', reason: 'no name or asset id' },
      { line: 7, name: 'D', reason: expect.stringMatching(/not a date/) },
      { line: 8, name: 'E', reason: expect.stringMatching(/quantity above 1/) },
    ])
  })

  it('rejects overlong source or notes', () => {
    const r = read(`name,price,source,notes\nA,1,${'s'.repeat(101)}\nB,1,,${'n'.repeat(501)}`)
    expect('invalid' in r && r.invalid.map((e) => e.reason)).toEqual([expect.stringMatching(/source/), expect.stringMatching(/notes/)])
  })

  it('refuses a month-first file', () => {
    expect(read('name,price,date\nA,1,1/2/2026\nB,1,4/13/2026')).toEqual({ error: expect.stringMatching(/month first/) })
  })

  it('caps the rows, quantities included', () => {
    expect(read(`name,price,qty\nA,1,1000\n`.repeat(1) + 'A,1,1000\n'.repeat(5))).toEqual({ error: expect.stringMatching(/5000/) })
  })

  it('treats a float of 0 as no float', () => {
    expect(read('name,price,float\nCharm | X,1,0')).toMatchObject({ rows: [{ float: null }] })
  })
})

const item = (assetid: string, market_hash_name: string, own_float: number | null = null): ItemRow => ({
  assetid,
  appid: 730,
  contextid: '2',
  market_hash_name,
  name: market_hash_name,
  type: null,
  icon_url: null,
  tradable: 1,
  marketable: 1,
  raw: '{}',
  own_float,
  own_seed: null,
  own_stickers: null,
  updated_at: 'T',
})

const purchase = (assetid: string, over: Partial<PurchaseRow> = {}): PurchaseRow => ({
  assetid,
  market_hash_name: 'x',
  float_value: null,
  paid_cents: 1000,
  paid_at: null,
  source: null,
  notes: null,
  origin: 'import',
  updated_at: 'T',
  ...over,
})

const listRow = (over: Partial<LedgerRow>): LedgerRow => ({
  id: 1, kind: 'item', name: 'x', assetid: null, float_value: null, qty: 1,
  bought_cents: null, bought_usd_cents: null, bought_rate_source: null, bought_at: null, source: null,
  sold_cents: null, sold_usd_cents: null, sold_at: null, sold_on: null, sold_ref: null, sold_state: null,
  used: 0, notes: null, origin: 'import', import_key: null, created_at: '2026-01-01T00:00:00Z', updated_at: 'T',
  ...over,
})
const fromPurchase = ({ market_hash_name, paid_cents, paid_at, ...p }: PurchaseRow, i: number) =>
  listRow({ ...p, id: i + 1, name: market_hash_name, bought_cents: paid_cents, bought_at: paid_at })
/** A dollar is half a euro. */
const CTX: ImportContext = { euros: (usd) => ({ cents: Math.round(usd / 2), source: 'ecb' }), synced: false, today: '2026-12-08' }

function plan(csv: string, items: ItemRow[], purchases: PurchaseRow[] = [], list = purchases.map(fromPurchase), ctx: Partial<ImportContext> = {}) {
  const read = readPurchaseRows(csv, NOW)
  if ('error' in read) throw new Error(read.error)
  return planImport(read, items, list, { ...CTX, ...ctx })
}

const REDLINE = 'AK-47 | Redline (Field-Tested)'
const CASE = 'Kilowatt Case'

describe('planImport', () => {
  it('matches an asset id, and does not fall back to the name when it is gone', () => {
    const p = plan(`assetid,name,price\n11,${REDLINE},5\n99,"${REDLINE}",6`, [item('11', REDLINE, 0.2)])
    expect(p.rows.map((r) => [r.status, r.assetid, r.reason])).toEqual([
      ['new', '11', undefined],
      ['unmatched', undefined, 'not in your inventory'],
    ])
    expect(p.writes).toEqual([
      { assetid: '11', market_hash_name: REDLINE, float_value: 0.2, paid_cents: 500, paid_at: null, source: null, notes: null, import_key: expect.any(String) },
    ])
  })

  it('matches a unique name through the normalised key, and reports a missing one', () => {
    const p = plan('name,wear,price\nak-47 | redline,FT,5\nAWP | Nope,FN,1', [item('11', REDLINE, 0.2)])
    expect(p.rows.map((r) => [r.status, r.reason])).toEqual([
      ['new', undefined],
      ['unmatched', 'no item called "awp | nope (fn)"'],
    ])
  })

  it('matches name + float at the typed precision, truncated or rounded', () => {
    const items = [item('1', REDLINE, 0.27259123), item('2', REDLINE, 0.31)]
    expect(plan(`name,float,price\n${REDLINE},0.2725,5`, items).rows[0]).toMatchObject({ status: 'new', assetid: '1' })
    expect(plan(`name,float,price\n${REDLINE},"0,2726",5`, items).rows[0]).toMatchObject({ status: 'new', assetid: '1' })
    expect(plan(`name,float,price\n${REDLINE},0.5,5`, items).rows[0]).toMatchObject({ status: 'unmatched', reason: 'no copy with float 0.5' })
    expect(plan(`name,float,price\n${REDLINE},0.3,5`, items).rows[0]).toMatchObject({ status: 'ambiguous', reason: expect.stringMatching(/0.27259123, 0.31/) })
  })

  it('asks for the float when copies have floats', () => {
    const p = plan(`name,price\n${REDLINE},5`, [item('1', REDLINE, 0.2), item('2', REDLINE, 0.3)])
    expect(p.rows[0]).toMatchObject({ status: 'ambiguous', reason: '2 copies, pick the one it is' })
  })

  it('fills float-less copies in asset id order, also when floats are 0 (charms)', () => {
    const charms = [item('30', 'Charm | Lil SAS', 0), item('4', 'Charm | Lil SAS', 0)]
    const p = plan('name,price\nCharm | Lil SAS,1\nCharm | Lil SAS,2\nCharm | Lil SAS,3', charms)
    expect(p.rows.map((r) => [r.status, r.assetid, r.reason])).toEqual([
      ['new', '30', undefined],
      ['new', '4', undefined],
      ['unmatched', undefined, 'more rows than copies'],
    ])
  })

  it('expands a quantity and reports one line', () => {
    const cases = [item('1', CASE), item('2', CASE), item('3', CASE)]
    const p = plan(`name,price,qty\n${CASE},0.5,5`, cases)
    expect(p.summary).toMatchObject({ new: 3, unmatched: 2 })
    expect(p.rows).toEqual([{ line: 2, name: CASE, status: 'unmatched', reason: '3 of 5 copies matched, more rows than copies', paid_cents: 50, qty: 5, spent_cents: 250, assetid: undefined, previous_paid_cents: undefined, paid_at: undefined }])
    expect(p.writes.map((w) => [w.assetid, w.paid_cents])).toEqual([['1', 50], ['2', 50], ['3', 50]])
  })

  it('marks a second row for the same asset as a duplicate', () => {
    const p = plan(`assetid,name,price\n1,,5\n,${REDLINE},6`, [item('1', REDLINE, 0.2)])
    expect(p.rows[1]).toMatchObject({ status: 'ambiguous', reason: 'same item as line 2' })
  })

  it('compares with stored purchases: new, update, override, unchanged', () => {
    const items = [item('1', 'A'), item('2', 'B'), item('3', 'C'), item('4', 'D')]
    const stored = [purchase('2', { paid_cents: 100 }), purchase('3', { paid_cents: 100, origin: 'manual' }), purchase('4', { paid_cents: 400 })]
    const p = plan('name,price\nA,1\nB,2\nC,3\nD,4', items, stored)
    expect(p.rows.map((r) => [r.status, r.previous_paid_cents])).toEqual([
      ['new', undefined],
      ['update', 100],
      ['override', 100],
      ['unchanged', 400],
    ])
    expect(p.summary).toEqual({ new: 1, update: 1, override: 1, unchanged: 1, ambiguous: 0, unmatched: 0, invalid: 0 })
    expect(p.writes.map((w) => w.assetid).sort()).toEqual(['1', '2', '3'])
  })

  it('keeps fields the file leaves out or blank', () => {
    const stored = [purchase('1', { paid_cents: 500, paid_at: '2026-01-02', source: 'trade', notes: 'mine', origin: 'manual' })]
    const p = plan('name,price,source\nA,5,', [item('1', 'A')], stored)
    expect(p.rows[0].status).toBe('unchanged')
    const q = plan('name,price,notes\nA,6,new note', [item('1', 'A')], stored)
    expect(q.writes[0]).toMatchObject({ paid_cents: 600, paid_at: '2026-01-02', source: 'trade', notes: 'new note' })
  })

  it('is idempotent: the same file after a commit changes nothing', () => {
    const items = [item('1', CASE), item('2', CASE), item('3', REDLINE, 0.2)]
    const csv = `name,price,float,date\n${CASE},1,,1/2/2026\n${CASE},2,,\n${REDLINE},3,0.2,`
    const first = plan(csv, items)
    const stored = first.writes.map((w) => purchase(w.assetid!, { ...(w as Partial<PurchaseRow>), origin: 'import' }))
    expect(plan(csv, items, stored).summary).toMatchObject({ unchanged: 3, new: 0, update: 0 })
  })

  it('lists invalid rows in line order with the rest', () => {
    const p = plan('name,price\nA,1\nB,$2', [item('1', 'A')])
    expect(p.rows.map((r) => [r.line, r.status])).toEqual([[2, 'new'], [3, 'invalid']])
    expect(p.summary.invalid).toBe(1)
  })

  it('uses a typed shape for rows', () => {
    const r: CsvPurchase = { line: 1, name: 'A', key: 'a', assetid: null, float: null, paid_cents: 0, qty: 1 }
    expect(planImport({ rows: [r], invalid: [] }, [item('1', 'A')], [], CTX).summary.new).toBe(1)
  })
})

// ---------- Buys and sales (step 2) ----------

const SKIN = 'Testgun | Invented Finish (Field-Tested)'
const NAME = 'Testgun | Invented Finish'
const BOX = 'Invented Box'
const HEAD = 'name,type,qty,price,total,currency,sold,sold date,date,float\n'
const copies = (n: number) => Array.from({ length: n }, (_, i) => item(String(i + 1), SKIN, (i + 1) / 10))
const boxes = [item('1', BOX), item('2', BOX), item('3', BOX)]
type Writes = ReturnType<typeof plan>['writes']

/** The list after a commit of this plan, plus the writes of the choices made. */
function saved(p: ReturnType<typeof plan>, list: LedgerRow[] = [], extra: Writes | string = []): LedgerRow[] {
  const out = list.map((l) => ({ ...l, import_key: p.links.find((x) => x.id === l.id)?.import_key ?? l.import_key }))
  for (const w of [...p.writes, ...(extra as Writes)]) {
    const at = out.findIndex((l) => l.id === w.id)
    const old = out[at] ?? listRow({ id: Math.max(0, ...out.map((l) => l.id)) + 1 })
    const next: LedgerRow = {
      ...old,
      assetid: w.assetid, name: w.market_hash_name, float_value: w.float_value, bought_cents: w.paid_cents,
      bought_at: w.paid_at, source: w.source, notes: w.notes, import_key: w.import_key, origin: w.origin ?? 'import',
      kind: w.kind ?? old.kind, qty: w.qty ?? old.qty, used: w.used ?? old.used,
      sold_cents: w.sold_cents ?? old.sold_cents, sold_at: w.sold_at ?? old.sold_at,
      bought_usd_cents: w.paid_usd_cents === undefined ? old.bought_usd_cents : w.paid_usd_cents,
      bought_rate_source: w.rate_source === undefined ? old.bought_rate_source : w.rate_source,
    }
    if (at < 0) out.push(next)
    else out[at] = next
  }
  return out
}
/** Imports a file into an empty list. */
const imported = (csv: string, items: ItemRow[] = []) => saved(plan(csv, items))
/** What you do to a row in the app. */
const edit = (list: LedgerRow[], id: number, over: Partial<LedgerRow>) =>
  list.map((l) => (l.id === id ? { ...l, ...over, origin: 'manual' as const } : l))

describe('buys and sales rows', () => {
  it('takes a blank price only with a sale, and keeps 0 as free', () => {
    const p = plan(`${HEAD}A,,,,,,3\nB,,,0,,,\nC,,,,,,\nD,,,1,,,,1/2/2026`, [])
    expect(p.writes).toMatchObject([{ market_hash_name: 'A', paid_cents: null, sold_cents: 300, assetid: null }])
    expect(p.choices.map((c) => c.name)).toEqual(['B'])
    expect(p.rows.map((r) => [r.line, r.status, r.reason])).toEqual([
      [2, 'new', undefined],
      [3, 'unmatched', 'no item called "b"'],
      [4, 'invalid', 'no price'],
      [5, 'invalid', 'a date sold needs a sold amount'],
    ])
    expect(p.apply({ 3: 'check' })).toMatchObject([{ paid_cents: 0 }])
  })

  it('reads dollars with a decimal comma, for the price only', () => {
    const p = plan(`${HEAD}Invented Knife,,,"$10,50",,USD,4`, [])
    expect(p.writes[0]).toMatchObject({ paid_cents: 525, paid_usd_cents: 1050, rate_source: 'ecb', sold_cents: 400 })
    expect(p.totals).toEqual({ rows: 1, spent_cents: 525, received_cents: 400 })
    expect(p.rows[0]).toMatchObject({ usd_cents: 1050, spent_cents: 525 })
  })

  it('stores price x quantity or the total on a row without an asset, and takes both only when they agree', () => {
    const p = plan(`${HEAD}Pass,consumable,3,0.50,,,\nKey,consumable,4,,9.99,,\nX,,1,1,2,,\nCharm,,7,,,,0.13\nPass,consumable,1,1,,GBP,\nY,weapon,1,1,,,\nTicket,consumable,4,0.25,1.00,,`, [])
    expect(p.writes.map((w) => [w.kind, w.qty, w.paid_cents, w.sold_cents])).toEqual([
      ['consumable', 3, 150, undefined],
      ['consumable', 4, 999, undefined],
      [undefined, 7, null, 91],
      ['consumable', 4, 100, undefined],
    ])
    expect(p.rows.filter((r) => r.status === 'invalid').map((r) => r.reason)).toEqual([
      'give a price or a total, not both',
      expect.stringMatching(/currency/),
      expect.stringMatching(/type/),
    ])
    expect(p.totals).toEqual({ rows: 4, spent_cents: 1249, received_cents: 91 })
    expect(p.rows.filter((r) => r.status === 'new').map((r) => r.reason)).toEqual([undefined, undefined, undefined, undefined])
  })

  it('splits a total over matched copies to the cent', () => {
    const csv = `${HEAD}${BOX},,3,,1.00,,`
    const p = plan(csv, boxes)
    expect(p.writes.map((w) => w.paid_cents)).toEqual([34, 33, 33])
    expect(new Set(p.writes.map((w) => w.import_key)).size).toBe(3)
    expect(plan(csv, boxes, [], saved(p)).writes).toEqual([])
  })

  it('matches a name without a wear: one copy by itself, equal prices too, else a choice', () => {
    expect(plan(`name,price\n${NAME},5`, copies(1)).writes).toMatchObject([{ assetid: '1', market_hash_name: SKIN }])
    expect(plan(`name,price\n${NAME},5\n${NAME},5\n${NAME},5`, copies(2)).writes.map((w) => w.assetid)).toEqual(['1', '2'])
    // Fewer rows than copies: which copy gets the price matters.
    const two = plan(`name,price\n${NAME},5`, copies(2)).choices[0]
    expect([two.suggest, two.options.length]).toEqual([undefined, 2])
  })

  it('suggests "used" only after a full inventory read, and never while there is a copy', () => {
    const suggest = (synced: boolean, items: ItemRow[], line = 'Gone,1') => plan(`name,price\n${line}`, items, [], [], { synced }).choices[0].suggest
    expect([suggest(false, copies(1)), suggest(true, copies(1))]).toEqual(['check', 'used'])
    expect(suggest(true, copies(1), `${NAME},1\n${NAME},1`)).toBe('check') // the second row: the copy is taken
    expect(plan(`name,float,price\n${NAME},0.9,1`, copies(1), [], [], { synced: true }).choices[0].suggest).toBe('check')
  })

  it('suggests nothing for several rows of several prices, and fills nothing that a waiting row may want', () => {
    const p = plan(`name,price\n${NAME},5\n${NAME},6`, copies(3))
    expect(p.writes).toEqual([])
    expect(p.choices.map((c) => c.suggest)).toEqual([undefined, undefined])
    // The row with the wear still waits for a choice, so the one without may not take its copy.
    const q = plan(`name,price\n${SKIN},5\n${SKIN},6\n${NAME},7\n${NAME},7`, copies(3))
    expect(q.writes).toEqual([])
    expect(q.choices).toHaveLength(4)
  })

  it('checks every choice and writes nothing when one is wrong', () => {
    const list = [listRow({ id: 9, assetid: '3', name: 'Other', sold_cents: 100 })]
    const items = [...copies(4), item('7', BOX)]
    const p = plan(`name,price,qty\n${NAME},5,\n${NAME},6,\nGone,1,3`, items, [], list)
    expect(p.choices[0].options.map((o) => o.assetid)).toEqual(['1', '2', '4'])
    expect(p.choices[2]).toMatchObject({ copies: 3, options: [] })
    expect(p.apply({ 99: 'used' })).toMatch(/needs no choice/)
    expect(p.apply({ 2: { assetid: '7' } })).toMatch(/not a free copy/) // another name
    expect(p.apply({ 2: { assetid: '3' } })).toMatch(/not a free copy/) // sold
    expect(p.apply({ 2: { assetid: '1' }, 3: { assetid: '1' } })).toMatch(/chosen on another line/)
    expect(p.apply({ 2: 'new' })).toMatch(/not a free copy/)
    expect(p.apply({ 2: { assetid: '2' }, 3: 'skip', 4: 'used' })).toMatchObject([
      { assetid: '2', paid_cents: 500 },
      { assetid: null, qty: 3, paid_cents: 300, used: 1 },
    ])
    expect(p.apply({})).toEqual([])
  })

  it('adds nothing on a second import, choices included, and ties unchanged rows to the file', () => {
    const csv = `${HEAD}${NAME},,,5,,,\n${NAME},,,6,,,\nGone,,,1,,,\nGone,,,1,,,\nOld,,,,,,2\nPass,consumable,2,,3,,`
    const first = plan(csv, copies(3))
    const list = saved(first, [], first.apply({ 2: { assetid: '2' }, 3: { assetid: '1' }, 4: 'used', 5: 'check' }))
    const again = plan(csv, copies(3), [], list)
    expect([again.writes, again.links, again.choices, again.missing]).toEqual([[], [], [], []])
    expect(again.summary).toMatchObject({ unchanged: 6, new: 0 })
    expect(again.totals).toEqual(first.totals)
    // A purchase from before keys existed gets one, so it is still known after the item is gone.
    const old = [listRow({ assetid: '1', name: BOX, bought_cents: 100 })]
    const legacy = plan(`name,price\n${BOX},1`, boxes, [], old)
    expect([legacy.writes, legacy.choices]).toEqual([[], []])
    expect(plan(`name,price\n${BOX},1`, [], [], saved(legacy, old)).choices).toEqual([])
  })

  it('gives an old price file the same result as before for items you still have', () => {
    const list = [1, 2, 3].map((id) => listRow({ id, assetid: String(id), name: BOX, bought_cents: 100 }))
    const p = plan(`name,price,qty\n${BOX},1,3`, boxes, [], list)
    expect([p.writes, p.choices, p.links.length]).toEqual([[], [], 3])
  })

  it('fills only what a row leaves empty, and never takes back an app edit', () => {
    const list = imported(`${HEAD}Old,,,1,,,2,,,`)
    const p = plan(`${HEAD}Old,,,1,,,2,2/2/2026,1/2/2026,0.25`, [], [], list)
    expect(p.writes).toMatchObject([{ id: 1, paid_at: '2026-02-01', sold_at: '2026-02-02', float_value: 0.25 }])
    expect(plan(`${HEAD}Old,,,1,,,2,,,`, [], [], saved(p, list)).writes).toEqual([])

    const csv = `${HEAD}Old,,,1,,,2,,1/2/2026,`
    const mine = edit(imported(csv), 1, { bought_cents: 900, sold_cents: 950, bought_at: '2026-01-05', used: 0 })
    const again = plan(csv, [], [], mine)
    expect([again.writes, again.summary.override, again.rows[0].status]).toEqual([[], 0, 'unchanged'])
    expect(again.totals).toEqual({ rows: 1, spent_cents: 900, received_cents: 950 })
  })

  it('does not add the copies again when you changed the quantity in the app', () => {
    const csv = `${HEAD}Pin,,3,1,,,`
    const first = plan(csv, [])
    const list = edit(saved(first, [], first.apply({ 2: 'check' })), 1, { qty: 1, bought_cents: 100 })
    const again = plan(csv, [], [], list)
    expect([again.writes, again.choices]).toEqual([[], []])
  })

  it('does not put a sale on the copy you still have when another one with that price left', () => {
    const list = imported(`${HEAD}${BOX},,,1,,,\n${BOX},,,1,,,`, boxes.slice(0, 2))
    const p = plan(`${HEAD}${BOX},,,1,,,3\n${BOX},,,1,,,`, [item('2', BOX)], [], list)
    expect(p.writes).toEqual([])
    expect(p.choices[0]).toMatchObject({ same: [{ id: 1, status: 'check' }], suggest: { row: 1 } })
    expect(p.missing).toEqual([]) // it is on offer above
    expect(p.apply({ 2: { row: 1 } })).toMatchObject([{ id: 1, sold_cents: 300, paid_cents: 100, used: 0 }])
    expect(p.apply({ 2: { row: 2 } })).toMatch(/pick one of its rows/)
  })

  it('counts a sale typed in the app and in the sheet once', () => {
    const first = plan(`${HEAD}Old,,,1,,,`, [])
    const mine = edit(saved(first, [], first.apply({ 2: 'check' })), 1, { sold_cents: 300 })
    const p = plan(`${HEAD}Old,,,1,,,3`, [], [], mine)
    expect(p.writes).toEqual([])
    expect(p.choices[0].suggest).toEqual({ row: 1 })
    // "Same as" never overwrites: there is nothing left to fill, the row only takes the line's key.
    expect(p.apply({ 2: { row: 1 } })).toMatchObject([{ id: 1, paid_cents: 100, import_key: expect.stringContaining('300') }])
    expect(p.apply({ 2: { row: 1 } })).not.toHaveProperty('0.sold_cents')
    expect(p.apply({ 2: 'skip' })).toEqual([])
  })

  it('does not double copies of one line once the sheet marks them sold', () => {
    const list = imported(`${HEAD}${BOX},,2,1,,,`, boxes.slice(0, 2))
    const p = plan(`${HEAD}${BOX},,2,1,,,3`, [], [], list)
    expect(p.writes).toEqual([])
    expect(p.choices[0]).toMatchObject({ same: [] })
    expect(p.choices[0].suggest).toBeUndefined()
    expect(p.rows[0].reason).toContain('on your list as 2 separate rows: enter the sales there and choose Skip')
    expect(p.apply({ 2: { row: 1 } })).toMatch(/pick one of its rows/)
    expect(p.apply({ 2: 'skip' })).toEqual([])
    expect(p.apply({ 2: 'new' })).toMatchObject([{ qty: 2, sold_cents: 600 }])
  })

  it('does not ask again once you said a changed line is the same row', () => {
    const first = plan(`${HEAD}Old,,,1,,,`, [])
    const list = saved(first, [], first.apply({ 2: 'check' }))
    const csv = `${HEAD}Old,,,1,,,3`
    const p = plan(csv, [], [], list)
    const after = saved(p, list, p.apply({ 2: { row: 1 } }))
    const again = plan(csv, [], [], after)
    expect([again.writes, again.choices, again.summary.unchanged, again.missing]).toEqual([[], [], 1, []])
    expect(after).toHaveLength(1)
  })

  it('suggests no sale onto an item you still have, though you may still pick it', () => {
    const list = imported(`${HEAD}${SKIN},,,1,,,`, copies(1))
    const p = plan(`${HEAD}${SKIN},,,1,,,3`, copies(1), [], list)
    expect(p.choices[0]).toMatchObject({ same: [{ id: 1, status: 'owned' }] })
    expect(p.choices[0].suggest).toBeUndefined()
    expect(p.apply({ 2: { row: 1 } })).toMatchObject([{ id: 1, sold_cents: 300 }])
  })

  it('puts an unsold buy on the copy you still have, not on a sold row', () => {
    const list = [listRow({ name: SKIN, sold_cents: 700, sold_ref: 'T1', origin: 'auto' })]
    const p = plan(`name,price\n${NAME},5`, copies(1), [], list)
    expect(p.choices).toEqual([])
    expect(p.writes).toMatchObject([{ assetid: '1', paid_cents: 500 }])
    // Without a copy left, that sale is what the buy belongs to.
    expect(plan(`name,price\n${NAME},5`, [], [], list).choices[0].suggest).toEqual({ row: 1 })
  })

  it('suggests no row whose float differs from the line', () => {
    const list = [listRow({ name: SKIN, float_value: 0.25, sold_cents: 700 })]
    const csv = (float: string) => `name,price,sold,float\n${NAME},5,7,${float}`
    expect(plan(csv('0.31'), [], [], list).choices[0].suggest).toBeUndefined()
    expect(plan(csv('0.25'), [], [], list).choices[0].suggest).toEqual({ row: 1 })
  })

  it('asks instead of "used" for a buy your list already has', () => {
    // A price from before keys existed, on an item that has left.
    const list = [listRow({ assetid: '5', name: SKIN, bought_cents: 500 })]
    const p = plan(`name,price\n${NAME},5`, [], [], list, { synced: true })
    expect(p.writes).toEqual([])
    expect(p.choices[0]).toMatchObject({ same: [{ id: 1 }], options: [], suggest: { row: 1 } })
    expect(p.apply({ 2: 'used' })).toMatch(/pick one of its rows/)
    expect(p.apply({ 2: { row: 1 } })).toMatchObject([{ id: 1, paid_cents: 500, import_key: expect.any(String) }])
    // Another amount is a conflict: nothing is suggested, and the stored one stays.
    const other = plan(`name,price\n${NAME},6`, [], [], list, { synced: true })
    expect(other.choices[0].suggest).toBeUndefined()
    expect(other.apply({ 2: { row: 1 } })).toMatchObject([{ paid_cents: 500 }])
  })

  it('fills a buy price added later into the sale, instead of adding a second sale', () => {
    const list = imported(`${HEAD}Old,,,,,,3`)
    const p = plan(`${HEAD}Old,,,1,,,3`, [], [], list)
    expect(p.writes).toEqual([])
    expect(p.choices[0].suggest).toEqual({ row: 1 })
    expect(p.apply({ 2: { row: 1 } })).toMatchObject([{ id: 1, paid_cents: 100 }])
    expect(p.totals.received_cents).toBe(300)
  })

  it('lets "new" take the copy a line names, when your list has nothing on it', () => {
    const list = imported(`${HEAD}${SKIN},,,1,,,3`)
    const p = plan(`${HEAD}${SKIN},,,2,,,`, copies(1), [], list)
    expect(p.writes).toEqual([])
    expect(p.apply({ 2: 'new' })).toMatchObject([{ assetid: '1', paid_cents: 200 }])
  })

  it('pairs equal lines with their rows by asset id, then float', () => {
    const list = imported(`${HEAD}${SKIN},,,1,,,,,,0.11\n${SKIN},,,1,,,,,,0.31`, [item('1', SKIN, 0.11), item('2', SKIN, 0.31)])
    const reversed = `${HEAD}${SKIN},,,1,,,,,1/2/2026,0.31\n${SKIN},,,1,,,,,2/2/2026,0.11`
    expect(plan(reversed, [], [], list).writes.map((w) => [w.id, w.paid_at])).toEqual([
      [2, '2026-02-01'],
      [1, '2026-02-02'],
    ])
  })

  it('lists a row of an earlier import that the file no longer has', () => {
    const list = imported(`${HEAD}Old,,,1,,,2\nOther,,,1,,,2`)
    expect(plan(`${HEAD}Old,,,1,,,2`, [], [], list).missing).toEqual([{ id: 2, name: 'Other', bought_cents: 100, sold_cents: 200 }])
  })

  it('rounds dollars per copy in the totals, as they are written', () => {
    const p = plan(`${HEAD}${BOX},,3,0.01,,USD,`, boxes, [], [], { euros: (usd) => ({ cents: Math.round(usd / 2), source: 'ecb' }) })
    expect(p.totals.spent_cents).toBe(p.writes.reduce((sum, w) => sum + w.paid_cents!, 0))
  })

  it('changes the check when any written or stored value changes', () => {
    const base = 'name,price,date,source,notes,sold\nA,1,1/2/2026,s,n,2'
    const checks = [base, base.replace('1/2', '2/2'), base.replace(',s,', ',t,'), base.replace(',n,', ',m,'), base.replace(/2$/, '3')].map((c) => plan(c, []).check)
    expect(new Set(checks).size).toBe(5)
    const pending = (price: number, items: ItemRow[]) => plan(`name,price\n${NAME},${price}`, items).check
    expect(new Set([pending(1, copies(2)), pending(2, copies(2)), pending(1, copies(3))]).size).toBe(3)
    // A stored value the file does not touch.
    const list = imported(`${HEAD}Old,,,1,,,2`)
    expect(plan(`${HEAD}Old,,,1,,,2`, [], [], list).check).not.toBe(plan(`${HEAD}Old,,,1,,,2`, [], [], edit(list, 1, { sold_cents: 250 })).check)
  })

  it('suggests a copy only when it is the one possibility, and keeps a float it did not find', () => {
    const alone = plan(`name,price\nAK | A,1`, [])
    expect(alone.choices[0].suggest).toBe('check')
    // One copy, two lines that could take it: neither is suggested.
    const shared = plan(`name,price\n${NAME},5\n${NAME},6`, copies(1))
    expect(shared.choices.map((c) => [c.options.length, c.suggest])).toEqual([[1, undefined], [1, undefined]])
    const off = plan(`name,float,price\n${NAME},0.77,1`, copies(1), [], [], { synced: true })
    expect(off.choices[0].suggest).toBe('check')
    expect(off.apply({ 2: 'check' })).toMatchObject([{ assetid: null, float_value: 0.77 }])
    expect(plan(`assetid,name,price\n99,${NAME},1`, copies(1)).choices[0].suggest).toBe('check')
  })

  it('offers "same as" only for a row of the same quantity, so a sale is never multiplied by another', () => {
    const list = [listRow({ id: 1, name: BOX, qty: 3, bought_cents: 300 })]
    const p = plan(`${HEAD}${BOX},,,1,,,2`, [], [], list)
    expect(p.choices[0]).toMatchObject({ same: [] })
    expect(p.choices[0].suggest).toBeUndefined()
    expect(p.rows[0].reason).toBe('on your list with another quantity: change that row, then skip')
    expect(p.apply({ 2: { row: 1 } })).toMatch(/pick one of its rows/)
    expect(p.apply({ 2: 'new' })).toMatchObject([{ sold_cents: 200 }])
  })

  it('does not pair by order a line and a row with different floats, unless they are the only two left', () => {
    const list = imported(`${HEAD}${SKIN},,,1,,,,,,0.11\n${SKIN},,,1,,,,,,0.31`, [item('1', SKIN, 0.11), item('2', SKIN, 0.31)])
    const p = plan(`${HEAD}${SKIN},,,1,,,,,1/2/2026,0.55\n${SKIN},,,1,,,,,1/2/2026,0.66`, [], [], list)
    expect(p.writes).toEqual([])
    expect(p.choices).toHaveLength(2)
    const one = plan(`${HEAD}${SKIN},,,1,,,,,,0.11\n${SKIN},,,1,,,,,1/2/2026,0.55`, [], [], list)
    expect(one.writes).toMatchObject([{ id: 2, float_value: 0.31 }])
  })

  it('gives a priced copy to the line with that price, and asks when none has it', () => {
    const list = [listRow({ id: 1, assetid: '1', name: SKIN, bought_cents: 500 })]
    const p = plan(`name,price\n${NAME},7\n${NAME},5`, copies(1), [], list)
    expect([p.writes, p.links.map((l) => l.id)]).toEqual([[], [1]])
    const none = plan(`name,price\n${NAME},7\n${NAME},8`, copies(1), [], list)
    expect([none.writes, none.links, none.choices.length]).toEqual([[], [], 2])
    // Interchangeable copies: each row keeps its own price, whatever the order of the lines.
    const priced = [1, 2].map((id) => listRow({ id, assetid: String(id), name: BOX, bought_cents: id * 100 }))
    expect(plan(`name,price\n${BOX},2\n${BOX},1`, boxes.slice(0, 2), [], priced).writes).toEqual([])
  })

  it('does not call copies of two wears interchangeable, though equal prices may fill them', () => {
    const wears = [item('1', `${NAME} (Field-Tested)`), item('2', `${NAME} (Minimal Wear)`)]
    const p = plan(`name,price\n${NAME},5\n${NAME},6`, wears)
    expect([p.writes, p.choices.length]).toEqual([[], 2])
    expect(plan(`name,price\n${NAME},5\n${NAME},5`, wears).writes).toHaveLength(2)
    expect(plan(`name,price\n${NAME},5`, wears).choices).toHaveLength(1)
  })

  it('refuses a file too large without telling you to split it', () => {
    expect(readPurchaseRows('name,price,qty\n' + 'A,1,1000\n'.repeat(6), NOW)).toEqual({ error: expect.not.stringMatching(/split/i) })
  })
})

describe('a line with an asset id and no name', () => {
  it('is marked, and can only go on a copy or be skipped', () => {
    const p = plan('assetid,price\n999,5', [])
    expect(p.choices).toEqual([expect.objectContaining({ name: '999', nameless: true, options: [] })])
    expect(p.apply({ 2: 'used' })).toBe('line 2 has no name, it can only be skipped')
    expect(plan(`name,price\n${SKIN},5`, []).choices.every((c) => !c.nameless)).toBe(true)
  })
})

describe('as many buys as copies of one skin', () => {
  const lines = (...prices: string[]) => `name,price,currency,qty\n${prices.map((p) => `${SKIN},${p}`).join('\n')}`
  const matched = (p: ReturnType<typeof plan>) => p.writes.map((w) => [w.assetid, w.paid_cents]).sort()

  it('gives the highest price to the lowest float, and so on', () => {
    const p = plan(lines('7', '19', '8'), copies(3))
    expect(p.choices).toEqual([])
    expect(matched(p)).toEqual([['1', 1900], ['2', 800], ['3', 700]])
    expect(p.rows[0].reason).toBe('matched by price and float')
    // The preview shows the float each line got: the dearest line the lowest one.
    expect(p.rows.map((r) => r.float_value)).toEqual([copies(3)[2].own_float, copies(3)[0].own_float, copies(3)[1].own_float])
  })

  it('compares dollars in euros and counts a quantity as copies', () => {
    expect(matched(plan(lines('10,USD', '6,EUR,2'), copies(3)))).toEqual([['1', 600], ['2', 600], ['3', 500]])
  })

  it('still asks with another number of copies, or one without a float', () => {
    expect(plan(lines('7', '19'), copies(3)).choices).toHaveLength(2)
    expect(plan(lines('7', '19', '8'), copies(2)).choices).toHaveLength(3)
    expect(plan(lines('7', '19'), [item('1', SKIN, 0.1), item('2', SKIN)]).choices).toHaveLength(2)
  })

  describe('with one just sold on CSFloat', () => {
    const sale = (over: Partial<LedgerRow> = {}) =>
      listRow({ id: 9, assetid: '9', name: SKIN, float_value: 0.15, sold_cents: 3000, sold_at: '2026-12-01', sold_on: 'CSFloat', sold_ref: 't', origin: 'auto', ...over })

    it('counts it as one of the copies and gives it a buy price', () => {
      const p = plan(lines('7', '19', '8'), copies(2), [], [sale()])
      expect(p.choices).toEqual([])
      expect(matched(p)).toEqual([['1', 1900], ['2', 700], ['9', 800]])
      expect(p.writes.find((w) => w.assetid === '9')).toMatchObject({ id: 9, origin: 'auto' })
      const again = plan(lines('7', '19', '8'), copies(2), [], saved(p, [sale()]))
      expect([again.writes, again.choices]).toEqual([[], []])
    })

    it('leaves a sold copy you never bought alone when the buys fit the copies you still have', () => {
      for (const l of [sale(), sale({ bought_cents: 0, origin: 'manual' })]) {
        const p = plan(lines('7', '19'), copies(2), [], [l])
        expect(p.choices).toEqual([])
        expect(matched(p)).toEqual([['1', 1900], ['2', 700]])
      }
      expect(matched(plan(lines('7'), copies(1), [], [sale()]))).toEqual([['1', 700]])
    })

    it('asks when the file may hold that sale, when it is unconfirmed or priced, or the count differs', () => {
      const csv = 'name,price,sold\n' + ['7,', '19,', '8,'].map((c) => `${SKIN},${c}`).join('\n')
      const asked = (text: string, l: LedgerRow, n = 2) => plan(text, copies(n), [], [l]).choices.length
      expect(asked(`${csv}\n${SKIN},5,29`, sale())).toBe(4)
      expect(asked(csv, sale({ sold_state: 'probable' }))).toBe(3)
      expect(asked(csv, sale({ bought_cents: 500 }))).toBe(3)
      expect(asked(csv, sale(), 4)).toBe(3)
    })
  })

  it('changes nothing when the file is imported again', () => {
    const list = saved(plan(lines('7', '19', '8'), copies(3)))
    const again = plan(lines('7', '19', '8'), copies(3), [], list)
    expect(again.writes).toEqual([])
    expect(again.choices).toEqual([])
  })
})

describe('a sheet that is wrong about StatTrak', () => {
  const PLAIN = 'Testgun | Invented Finish'
  const ST = `StatTrak™ ${PLAIN} (Field-Tested)`
  const ctx = { synced: true }

  it('offers the StatTrak copy, never by itself and not as used', () => {
    const p = plan(`name,price\n${PLAIN},5`, [item('1', ST, 0.2)], [], [], ctx)
    expect(p.writes).toEqual([])
    expect(p.rows[0]).toMatchObject({ status: 'unmatched', reason: 'you only have it as StatTrak™' })
    expect(p.choices[0].options).toMatchObject([{ assetid: '1', name: ST }])
    expect(p.choices[0].suggest).toBeUndefined()
    expect(p.apply({ 2: { assetid: '1' } })).toMatchObject([{ assetid: '1', market_hash_name: ST, paid_cents: 500 }])
  })

  it('offers the plain copy for a StatTrak line', () => {
    const p = plan(`name,price\nStatTrak ${PLAIN},5`, [item('1', `${PLAIN} (Field-Tested)`, 0.2)], [], [], ctx)
    expect(p.rows[0].reason).toBe('you only have it without StatTrak™')
    expect(p.choices[0].options).toHaveLength(1)
    expect(p.choices[0].suggest).toBeUndefined()
  })

  it('leaves a copy another line names exactly to that line', () => {
    const p = plan(`name,price\n${PLAIN},5\nStatTrak ${PLAIN},7`, [item('1', ST, 0.2)], [], [], ctx)
    expect(p.writes).toMatchObject([{ assetid: '1', paid_cents: 700 }])
    expect(p.choices).toMatchObject([{ line: 2, options: [], suggest: 'used' }])
  })

  it('offers both versions when the exact ones run short', () => {
    const p = plan(`name,price\n${PLAIN},5\n${PLAIN},6`, [item('1', `${PLAIN} (Field-Tested)`, 0.1), item('2', ST, 0.2)], [], [], ctx)
    expect(p.choices.map((c) => c.options.map((o) => o.assetid))).toEqual([['1', '2'], ['1', '2']])
    expect(p.choices.every((c) => c.suggest === undefined)).toBe(true)
  })
})

describe("a row you say you didn't buy", () => {
  const free = (over: Partial<LedgerRow> = {}) => listRow({ id: 7, assetid: '1', name: SKIN, float_value: 0.1, bought_cents: 0, origin: 'manual', ...over })
  const nrs = (csv: string, items: ItemRow[], l = free()) => plan(csv, items, [], [l])

  it.each([
    ['the only copy', `name,price\n${SKIN},5`, copies(1), free()],
    ['its float', `name,price,float\n${SKIN},5,0.1`, copies(2), free()],
    ['its asset id', `name,price,assetid\n${SKIN},5,1`, copies(1), free()],
    ['its asset id, the row renamed', `name,price,assetid\n${SKIN},5,1`, copies(1), free({ name: 'My present' })],
    ['the only copy, the row renamed', `name,price\n${SKIN},5`, copies(1), free({ name: 'My present' })],
  ])('asks about a priced line that names %s, and keeps the 0 on "same as"', (_, csv, items, l) => {
    const p = nrs(csv, items, l)
    expect(p.writes).toEqual([])
    expect(p.choices).toMatchObject([{ same: [{ id: 7 }] }])
    expect(p.choices[0].suggest).toBeUndefined()
    const writes = p.apply({ 2: { row: 7 } }) as Writes
    expect(writes).toMatchObject([{ id: 7, paid_cents: 0 }])
    const again = plan(csv, items, [], saved(p, [l], writes))
    expect([again.writes, again.choices]).toEqual([[], []])
  })

  it('asks when lines are matched to copies by price and float', () => {
    const csv = `name,price\n${SKIN},7\n${SKIN},19`
    const p = nrs(csv, copies(2))
    expect(p.writes).toEqual([])
    expect(p.choices).toHaveLength(2)
    const writes = p.apply({ 2: 'new', 3: 'new' }) as Writes
    expect(writes.map((w) => w.id)).toEqual([undefined, undefined])
    const again = plan(csv, copies(2), [], saved(p, [free()], writes))
    expect([again.writes, again.choices]).toEqual([[], []])
  })

  it('takes a line that says 0 too, and leaves a priced row of another item as it was', () => {
    expect(nrs(`name,price\n${SKIN},0`, copies(1)).choices).toEqual([])
    expect(nrs(`name,price\n${SKIN},5`, copies(1), free({ bought_cents: 100 })).writes).toMatchObject([{ id: 7, paid_cents: 500 }])
  })
})

it('plans a big sheet against a big list without holding up the server', () => {
  const names = Array.from({ length: 2000 }, (_, i) => `Skin ${i} (Field-Tested)`)
  const list = names.map((name, i) => listRow({ id: i + 1, name, bought_cents: 5 }))
  const started = performance.now()
  const { choices } = plan('name,price\n' + names.map((n) => `${n},1.50`).join('\n'), [], [], list)
  expect(choices).toHaveLength(2000)
  expect(choices[7].same?.map((r) => r.id)).toEqual([8])
  // Well under a second; it took 9 s when every line worked out the name of every row again.
  expect(performance.now() - started).toBeLessThan(4000)
})
