// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// Purchase-price import: reads a CSV export of a spreadsheet and plans which
// inventory item each row belongs to. Pure (no db): the route feeds it the
// items and purchases, and preview and commit run the same plan.

import { createHash } from 'node:crypto'
import { eurosToCents, isZeroAmount } from '../shared/money'
import {
  MATCHED_BY_PRICE,
  statusOf,
  type ImportChoice,
  type ImportCopy,
  type ImportListRow,
  type ImportPreviewData,
  type ImportStatus,
  type ImportSummary,
  type LedgerKind,
  type LedgerRow,
  type PendingRow,
  type PreviewRow,
  type RateSource,
  isFree,
} from '../shared/ledger'
import type { ItemRow } from './db'

export const MAX_CSV_BYTES = 1024 * 1024
export const MAX_ROWS = 5000
export const MAX_PAID_CENTS = 10_000_000 // €100 000
export const MAX_SOURCE = 100
export const MAX_NOTES = 500
export const MAX_QTY = 1000
export const MAX_NAME = 200

/** A float of 0 is "no float": charms and vanilla knives decode to 0 (floats.ts). */
export const hasFloat = (f: number | null | undefined): f is number => f != null && f > 0

// ---------- CSV reader ----------

/** RFC 4180 records with the line each starts on. Delimiter `,` `;` or tab, picked from the header line. */
export function parseCsv(input: string): Array<{ line: number; cells: string[] }> {
  let text = input.replace(/^\uFEFF/, '')
  let line = 1
  // Excel's "sep=;" hint line.
  const sep = /^sep=(.)\r?\n/i.exec(text)
  let delim = sep?.[1]
  if (sep) {
    text = text.slice(sep[0].length)
    line = 2
  }
  if (!delim) {
    const count = { ',': 0, ';': 0, '\t': 0 }
    let quoted = false
    for (const ch of text) {
      if (ch === '"') quoted = !quoted
      else if (!quoted && (ch === '\n' || ch === '\r')) break
      else if (!quoted && ch in count) count[ch as keyof typeof count]++
    }
    delim = count[';'] > count[','] && count[';'] >= count['\t'] ? ';' : count['\t'] > count[','] ? '\t' : ','
  }

  const records: Array<{ line: number; cells: string[] }> = []
  let cells: string[] = []
  let cell = ''
  let quoted = false
  let start = line
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"'
        i++
      } else if (ch === '"') quoted = false
      else {
        if (ch === '\n') line++
        cell += ch
      }
    } else if (ch === '"') quoted = true
    else if (ch === delim) {
      cells.push(cell)
      cell = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      cells.push(cell)
      records.push({ line: start, cells })
      cells = []
      cell = ''
      start = ++line
    } else cell += ch
  }
  if (cell || cells.length) {
    cells.push(cell)
    records.push({ line: start, cells })
  }
  // Blank lines (a trailing newline, empty rows between data) are not records.
  return records.filter((r) => r.cells.some((c) => c.trim()))
}

// ---------- Cell values ----------

/** Paid amount in EUR cents, or why it isn't one. €0 is allowed (drops, case openings). */
export function parsePaid(raw: string): number | string {
  const text = raw.replace(/[\s\u00a0\u202f]/g, '').replace(/^€|€$/g, '').replace(/eur$/i, '').replace(/^eur/i, '')
  if (!text) return 'no price'
  if (/[$£¥]|usd|gbp/i.test(text)) return 'EUR only'
  if (/^-/.test(text)) return 'negative price'
  if (isZeroAmount(text)) return 0
  // A lone separator before 3 digits could be thousands or decimals: 1,234 or 1.234.
  if (/^\d+[.,]\d{3}$/.test(text)) return `"${raw.trim()}" is ambiguous, write 1234 or 1.234,00`
  const cents = eurosToCents(text)
  if (cents == null) return `"${raw.trim()}" is not an amount`
  if (cents > MAX_PAID_CENTS) return 'over €100 000'
  return cents
}

export const isIsoDate = (s: string): boolean => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!m) return false
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]))
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3]
}

/** Up to tomorrow in UTC: the server runs in UTC and you may be ahead of it. */
export const isNotFuture = (iso: string, now = new Date()): boolean =>
  iso <= new Date(now.getTime() + 86_400_000).toISOString().slice(0, 10)

/** "2026-03-04", "4/3/2026", "04-03-2026", "4.3.2026" (day first) → ISO, or why not. */
export function parseDate(raw: string, now = new Date()): string | { error: string } {
  const s = raw.trim()
  let iso: string
  const dmy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s)
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) iso = s
  else if (dmy) iso = `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`
  else if (/^\d+([.,]\d+)?$/.test(s)) return { error: `date "${s}" is a number, format the column as a date` }
  else return { error: `"${s}" is not a date (use 2026-03-04 or 4/3/2026)` }
  if (!isIsoDate(iso)) return { error: `"${s}" is not a date` }
  if (!isNotFuture(iso, now)) return { error: `${iso} is in the future` }
  return iso
}

/** A float as typed, with its decimals (the precision to match at). */
export function parseFloatCell(raw: string): { value: number; decimals: number } | string {
  const s = raw.trim().replace(',', '.')
  if (!/^\d+(\.\d+)?$/.test(s)) return `float "${raw.trim()}" is not a number`
  const value = Number(s)
  if (value > 1) return `float ${s} is not between 0 and 1`
  return { value, decimals: s.split('.')[1]?.length ?? 0 }
}

// ---------- Item names ----------

const WEARS: Array<[RegExp, string]> = [
  [/^(factory new|fn)$/, 'fn'],
  [/^(minimal wear|mw)$/, 'mw'],
  [/^(field-tested|field tested|ft)$/, 'ft'],
  [/^(well-worn|well worn|ww)$/, 'ww'],
  [/^(battle-scarred|battle scarred|bs)$/, 'bs'],
]
const LONG_WEAR: Record<string, string> = { fn: 'Factory New', mw: 'Minimal Wear', ft: 'Field-Tested', ww: 'Well-Worn', bs: 'Battle-Scarred' }
const wearToken = (s: string): string | null => WEARS.find(([re]) => re.test(s.trim().toLowerCase()))?.[1] ?? null
/** The wear in a name's trailing brackets, as a token ("ft"), or null. */
const nameWear = (name: string): string | null => wearToken(/\(([^)]*)\)\s*$/.exec(name)?.[1] ?? '')

/**
 * One matching key for a sheet's name and a market hash name: case, spacing,
 * ★, "StatTrak™"/"ST" and the wear's long or short form all fold together.
 * StatTrak and Souvenir stay in the key: they are different items.
 */
export function itemKey(name: string, wear?: string): string {
  let s = name.replace(/™/g, ' ').normalize('NFKC').toLowerCase().replace(/★/g, ' ').replace(/\s+/g, ' ').trim()
  let ext = wear ? wearToken(wear.toLowerCase()) : null
  const paren = /\s*\(([^)]*)\)$/.exec(s)
  if (paren && wearToken(paren[1])) {
    ext ??= wearToken(paren[1])
    s = s.slice(0, paren.index)
  }
  const st = /^st\s/.test(s) || /\bstattrak\b/.test(s)
  const souvenir = /\bsouvenir\b/.test(s)
  s = s
    .replace(/^st\s|\bstattrak\b|\bsouvenir\b/g, '')
    .replace(/\s*\|\s*/g, ' | ')
    .replace(/\s+/g, ' ')
    .trim()
  return `${st ? 'stattrak ' : ''}${souvenir ? 'souvenir ' : ''}${s}${ext ? ` (${ext})` : ''}`
}

// ---------- Rows ----------

export type Field = 'name' | 'assetid' | 'float' | 'wear' | 'price' | 'date' | 'source' | 'notes' | 'qty' | 'total' | 'sold' | 'soldDate' | 'currency' | 'type'
const HEADERS: Record<string, Field> = {
  name: 'name', 'market hash name': 'name', item: 'name', naam: 'name',
  assetid: 'assetid', 'asset id': 'assetid', asset: 'assetid',
  float: 'float', 'float value': 'float', fv: 'float',
  wear: 'wear', exterior: 'wear', conditie: 'wear',
  price: 'price', paid: 'price', cost: 'price', prijs: 'price', aankoopprijs: 'price',
  date: 'date', bought: 'date', datum: 'date',
  source: 'source', bron: 'source', platform: 'source',
  notes: 'notes', note: 'notes', opmerking: 'notes',
  qty: 'qty', quantity: 'qty', aantal: 'qty',
  total: 'total', sold: 'sold', 'sold date': 'soldDate', 'sold at': 'soldDate', currency: 'currency', type: 'type',
}

export interface CsvPurchase {
  line: number
  name: string
  key: string | null
  assetid: string | null
  float: { value: number; decimals: number } | null
  /** Per copy, in the file's currency; null with a total instead, or for a row with only a sale. */
  paid_cents: number | null
  /** The price of the whole row, instead of paid_cents. */
  total_cents?: number
  /** Euros per copy, after fees. */
  sold_cents?: number
  sold_at?: string
  currency?: 'USD'
  kind?: 'consumable'
  /** undefined: the file has no value for it, keep what is stored. */
  paid_at?: string
  source?: string
  notes?: string
  qty: number
}

export interface RowError {
  line: number
  name: string
  reason: string
}

export type ReadResult = { rows: CsvPurchase[]; invalid: RowError[]; columns: Set<Field> } | { error: string }

export function readPurchaseRows(text: string, now = new Date()): ReadResult {
  const [header, ...records] = parseCsv(text)
  if (!header) return { error: 'The file is empty.' }
  const index = new Map<Field, number>()
  header.cells.forEach((h, i) => {
    const field = HEADERS[h.trim().toLowerCase().replace(/[_\s]+/g, ' ')]
    if (field && !index.has(field)) index.set(field, i)
  })
  if (!['price', 'total', 'sold'].some((f) => index.has(f as Field))) return { error: 'No "price" column. See the README for the column names.' }
  if (!index.has('name') && !index.has('assetid')) return { error: 'No "name" or "assetid" column. See the README for the column names.' }

  const rows: CsvPurchase[] = []
  const invalid: RowError[] = []
  let expanded = 0
  let monthFirst = false
  for (const { line, cells } of records) {
    const cell = (f: Field): string => (index.has(f) ? (cells[index.get(f)!] ?? '').trim() : '')
    const name = cell('name')
    const fail = (reason: string): void => void invalid.push({ line, name: name || cell('assetid'), reason })

    // An unquoted "12,50" in a comma file splits into two cells and would read as €12.
    if (cells.slice(header.cells.length).some((c) => c.trim())) {
      fail('more cells than the header: put amounts with a comma in quotes or use ;')
      continue
    }
    const wear = cell('wear') && wearToken(cell('wear'))
    if (wear && nameWear(name) && wear !== nameWear(name)) {
      fail(`the wear column says ${cell('wear')} but the name says another wear`)
      continue
    }

    const assetid = cell('assetid') || null
    if (assetid && !/^\d{1,20}$/.test(assetid)) {
      fail(`asset id "${assetid}" is not a number`)
      continue
    }
    if (!assetid && !name) {
      fail('no name or asset id')
      continue
    }
    if (name.length > MAX_NAME) {
      fail(`name is longer than ${MAX_NAME} characters`)
      continue
    }
    const type = cell('type').toLowerCase()
    if (type && type !== 'item' && type !== 'consumable') {
      fail(`type "${cell('type')}" must be item or consumable`)
      continue
    }
    const currency = cell('currency').toUpperCase()
    if (currency && !['EUR', '€', 'USD', '$'].includes(currency)) {
      fail(`currency "${cell('currency')}" must be EUR or USD`)
      continue
    }
    const usd = currency === 'USD' || currency === '$'
    // The amounts given on the row, or why one isn't an amount.
    const amounts: Partial<Record<'price' | 'total' | 'sold', number>> = {}
    let wrong = ''
    for (const f of ['price', 'total', 'sold'] as const) {
      if (!cell(f)) continue
      const v = parsePaid(usd && f !== 'sold' ? cell(f).replace(/\$|usd/gi, '') : cell(f))
      if (typeof v === 'number') amounts[f] = v
      else wrong ||= f === 'price' ? v : `${f}: ${v}`
    }
    const { price, sold } = amounts
    let { total } = amounts
    // A sheet with a total column next to the price says the same thing twice.
    if (price != null && total === price * (/^\d+$/.test(cell('qty')) ? Number(cell('qty')) : 1)) total = undefined
    if (!wrong && price != null && total != null) wrong = 'give a price or a total, not both'
    if (!wrong && price == null && total == null && sold == null) wrong = 'no price'
    if (!wrong && total != null && assetid) wrong = 'a total only works without an asset id'
    if (wrong) {
      fail(wrong)
      continue
    }
    let float: CsvPurchase['float'] = null
    if (cell('float')) {
      const f = parseFloatCell(cell('float'))
      if (typeof f === 'string') {
        fail(f)
        continue
      }
      if (hasFloat(f.value)) float = f
    }
    const dates: Partial<Record<'date' | 'soldDate', string>> = {}
    for (const f of ['date', 'soldDate'] as const) {
      if (!cell(f)) continue
      const dmy = /^\d{1,2}[/.-](\d{1,2})[/.-]\d{4}$/.exec(cell(f))
      if (dmy && +dmy[1] > 12) monthFirst = true
      const d = parseDate(cell(f), now)
      if (typeof d === 'string') dates[f] = d
      else wrong ||= d.error
    }
    if (!wrong && dates.soldDate && sold == null) wrong = 'a date sold needs a sold amount'
    if (wrong) {
      fail(wrong)
      continue
    }
    let qty = 1
    if (cell('qty')) {
      qty = /^\d+$/.test(cell('qty')) ? Number(cell('qty')) : NaN
      if (!(qty >= 1 && qty <= MAX_QTY)) {
        fail(`quantity "${cell('qty')}" must be a whole number from 1 to ${MAX_QTY}`)
        continue
      }
      if (qty > 1 && (assetid || float)) {
        fail('a quantity above 1 only works for items without a float or asset id')
        continue
      }
    }
    if (type === 'consumable' && (assetid || float)) {
      fail('a consumable has no float or asset id')
      continue
    }
    if (Math.max(total ?? 0, (price ?? 0) * qty, (sold ?? 0) * qty) > MAX_PAID_CENTS) {
      fail('over €100 000')
      continue
    }
    if (cell('source').length > MAX_SOURCE) {
      fail(`source is longer than ${MAX_SOURCE} characters`)
      continue
    }
    if (cell('notes').length > MAX_NOTES) {
      fail(`notes are longer than ${MAX_NOTES} characters`)
      continue
    }
    expanded += qty
    if (expanded > MAX_ROWS) return { error: `More than ${MAX_ROWS} rows (quantities included): that is more than an import takes.` }
    rows.push({
      line,
      // The wear column is part of the name your list shows.
      name: name && wear && !nameWear(name) ? `${name} (${LONG_WEAR[wear]})` : name,
      key: name ? itemKey(name, cell('wear')) : null,
      assetid,
      float,
      paid_cents: price ?? null,
      total_cents: total,
      sold_cents: sold,
      sold_at: dates.soldDate,
      currency: usd ? 'USD' : undefined,
      kind: type === 'consumable' ? 'consumable' : undefined,
      paid_at: dates.date,
      source: cell('source') || undefined,
      notes: cell('notes') || undefined,
      qty,
    })
  }
  if (monthFirst) return { error: 'The dates are month first (like 12/31/2026). Set the sheet to a day-first locale and export again.' }
  return { rows, invalid, columns: new Set(index.keys()) }
}

// ---------- Matching ----------

export type { ImportStatus, ImportSummary, PreviewRow }

export interface ImportWrite {
  /** The list row to change; without it a new one is added. */
  id?: number
  assetid: string | null
  market_hash_name: string
  float_value: number | null
  paid_cents: number | null
  paid_at: string | null
  source: string | null
  notes: string | null
  import_key: string
  /** Left out: keep what the row has. */
  kind?: LedgerKind
  qty?: number
  sold_cents?: number
  sold_at?: string | null
  used?: 0 | 1
  /** Left out: the row becomes an imported one. */
  origin?: LedgerRow['origin']
  paid_usd_cents?: number | null
  rate_source?: RateSource | null
}

export interface ImportContext {
  /** The euros of a dollar buy on `date`; `old` is the row it replaces. */
  euros: (usdCents: number, date: string, old?: LedgerRow) => { cents: number; source: RateSource }
  /** A full inventory read happened, so an item that isn't there really is gone. */
  synced: boolean
  today?: string
}

export interface ImportPlan extends Omit<ImportPreviewData, 'links'> {
  writes: ImportWrite[]
  /** Unchanged rows that get the file's key. */
  links: Array<{ id: number; import_key: string }>
  /** The extra writes of the picked choices, or why a choice is refused. A row without one is left out. */
  apply: (choices: Record<string, unknown>) => ImportWrite[] | string
}

// The worst outcome of a CSV line's copies is the one the preview shows.
const RANK: ImportStatus[] = ['invalid', 'ambiguous', 'unmatched', 'override', 'update', 'new', 'unchanged']

export const withoutWear = (key: string): string => key.replace(/ \((fn|mw|ft|ww|bs)\)$/, '')

interface Copy {
  status: ImportStatus
  reason?: string
  assetid?: string
  previous?: number
}

interface Work {
  /** The float of the one copy byPrice gave this line. */
  float?: number
  r: CsvPurchase
  /** Name, type, quantity, currency and the amounts as typed: lines that share it are interchangeable. */
  base: string
  /** The import key of the list rows this line makes. */
  key: string
  /** Rows of an earlier import of this line. */
  hits: LedgerRow[]
  /** Copy numbers not on your list yet. */
  open: number[]
  copies: Copy[]
  /** What the list holds for this line after the import, in euro cents. */
  spent?: number
  sold?: number
}

const plus = (sum: number | undefined, cents: number | null | undefined) => (cents == null ? sum : (sum ?? 0) + cents)

export function planImport(
  read: { rows: CsvPurchase[]; invalid: RowError[] },
  items: ItemRow[],
  ledger: LedgerRow[],
  ctx: ImportContext,
): ImportPlan {
  const today = ctx.today ?? new Date().toISOString().slice(0, 10)
  const summary: ImportSummary = { new: 0, update: 0, override: 0, unchanged: 0, ambiguous: 0, unmatched: 0, invalid: read.invalid.length }
  const writes: ImportWrite[] = []
  const links: ImportPlan['links'] = []
  const byId = new Map(items.map((i) => [i.assetid, i]))
  const byKey = new Map<string, ItemRow[]>()
  const byWearless = new Map<string, ItemRow[]>()
  for (const i of [...items].sort((a, b) => a.assetid.localeCompare(b.assetid))) {
    const k = itemKey(i.market_hash_name)
    byKey.set(k, [...(byKey.get(k) ?? []), i])
    byWearless.set(withoutWear(k), [...(byWearless.get(withoutWear(k)) ?? []), i])
  }
  /** Today's exact match first; a name without a wear then takes any wear. */
  const candidates = (key: string | null): ItemRow[] => (key == null ? [] : (byKey.get(key) ?? byWearless.get(key) ?? []))
  /** The same skin with or without StatTrak: sheets get that wrong, so it is offered, never matched. */
  const otherVersion = (key: string | null): ItemRow[] =>
    key == null ? [] : candidates(key.startsWith('stattrak ') ? key.slice('stattrak '.length) : `stattrak ${key}`)
  const byAsset = new Map(ledger.flatMap((l) => (l.assetid ? [[l.assetid, l] as const] : [])))
  const isSold = (assetid: string) => byAsset.get(assetid)?.sold_cents != null
  const owned = new Set(byId.keys())
  const claimedBy = new Map<string, number>()
  const free = (c: ItemRow) => !claimedBy.has(c.assetid) && !isSold(c.assetid)
  /** Rows of the list that a line of this file is already tied to. */
  const paired = new Set<number>()
  const floatFits = (value: number | null, float: CsvPurchase['float']) =>
    float != null && hasFloat(value) && Math.abs(value - float.value) <= Math.max(10 ** -float.decimals, 1e-12)

  /** A row you say you didn't buy is not repriced by a line with a price: that line asks. */
  const keeps = (r: CsvPurchase, l: LedgerRow) => (r.total_cents ?? r.paid_cents ?? 0) > 0 && isFree(l.bought_cents, l.bought_usd_cents)

  // ----- What a line writes -----

  /** The price of these copies in the file's currency: a total is split to the cent, the first copies get the extra. */
  const amountOf = (r: CsvPurchase, nrs: number[]): number | null => {
    if (r.total_cents != null) {
      return nrs.reduce((sum, n) => sum + Math.floor(r.total_cents! / r.qty) + (n < r.total_cents! % r.qty ? 1 : 0), 0)
    }
    return r.paid_cents == null ? null : r.paid_cents * nrs.length
  }
  const keyOf = (w: Work, nrs: number[]) => (nrs[0] ? `${w.key}#${nrs[0]}` : w.key)

  /** Sets the price of a row: dollars keep their euros while they are the same dollars on the same day. */
  const price = (next: ImportWrite, r: CsvPurchase, amount: number, old: LedgerRow | undefined) => {
    const moved = old != null && old.bought_at !== next.paid_at
    if (r.currency === 'USD') {
      if (old?.bought_usd_cents !== amount || (moved && old.bought_rate_source !== 'manual')) {
        const eur = ctx.euros(amount, next.paid_at ?? old?.created_at.slice(0, 10) ?? today, old)
        Object.assign(next, { paid_cents: eur.cents, paid_usd_cents: amount, rate_source: eur.source })
      }
      return
    }
    next.paid_cents = amount
    if (old?.bought_usd_cents != null) {
      // The same euros on another day: they are what you say you paid, so no rate may reprice them.
      if (old.bought_cents !== amount) Object.assign(next, { paid_usd_cents: null, rate_source: null })
      else if (moved) Object.assign(next, { paid_usd_cents: old.bought_usd_cents, rate_source: 'manual' })
    }
  }

  /** A line written fresh, or over a row from before imports had keys: there the file wins, as it always did. */
  const build = (w: Work, nrs: number[], item: ItemRow | null, old: LedgerRow | undefined): ImportWrite => {
    const { r } = w
    const qty = old?.qty ?? nrs.length
    const next: ImportWrite = {
      id: old?.id,
      assetid: old?.assetid ?? item?.assetid ?? null,
      market_hash_name: item?.market_hash_name ?? (r.name || old?.name || r.assetid!),
      float_value: item ? (item.own_float ?? old?.float_value ?? null) : (r.float?.value ?? old?.float_value ?? null),
      paid_cents: old?.bought_cents ?? null,
      paid_at: r.paid_at ?? old?.bought_at ?? null,
      source: r.source ?? old?.source ?? null,
      notes: r.notes ?? old?.notes ?? null,
      import_key: keyOf(w, nrs),
    }
    if (!old) {
      delete next.id
      if (r.kind) next.kind = r.kind
      if (qty > 1) next.qty = qty
    }
    const amount = amountOf(r, nrs)
    if (amount != null) price(next, r, amount, old)
    if (r.sold_cents != null) {
      next.sold_cents = r.sold_cents * qty
      next.sold_at = r.sold_at ?? old?.sold_at ?? null
    }
    return next
  }

  /** Fills what a row of your list leaves empty and changes nothing it has, but takes `importKey` when given; null when there is nothing to do. */
  const fill = (w: Work, old: LedgerRow, amounts: boolean, importKey: string | null): ImportWrite | null => {
    const { r } = w
    const next: ImportWrite = {
      id: old.id,
      assetid: old.assetid,
      market_hash_name: old.name,
      float_value: old.float_value ?? r.float?.value ?? null,
      paid_cents: old.bought_cents,
      paid_at: old.bought_at ?? r.paid_at ?? null,
      source: old.source ?? r.source ?? null,
      notes: old.notes ?? r.notes ?? null,
      import_key: importKey ?? old.import_key!,
      origin: old.origin,
    }
    const amount = amountOf(r, Array.from({ length: old.qty }, (_, i) => i))
    if (amounts && old.bought_cents == null && amount != null) price(next, r, amount, { ...old, bought_at: next.paid_at })
    // A sale a market reported is its own record.
    if (amounts && r.sold_cents != null && old.sold_cents == null && !old.sold_ref) {
      next.sold_cents = r.sold_cents * old.qty
      next.used = 0
    }
    if ((next.sold_cents ?? old.sold_cents) != null && old.sold_at == null && r.sold_at) next.sold_at = r.sold_at
    const same =
      next.float_value === old.float_value &&
      next.paid_cents === old.bought_cents &&
      next.paid_at === old.bought_at &&
      next.source === old.source &&
      next.notes === old.notes &&
      next.import_key === old.import_key &&
      next.sold_cents === undefined &&
      next.sold_at === undefined
    return same ? null : next
  }

  // ----- Lines that are already on the list: the same name, type, quantity and amounts as typed -----

  // The rows each earlier line made, per base key. No key ever moves to another row.
  const earlier = new Map<string, Map<string, LedgerRow[]>>()
  const numbers = new Map<string, Set<number>>()
  for (const l of ledger) {
    const m = l.import_key && /^(.*)\t(\d+)(#\d+)?$/s.exec(l.import_key)
    if (!m) continue
    const [, base, n] = m
    const groups = earlier.get(base) ?? new Map<string, LedgerRow[]>()
    groups.set(`${base}\t${n}`, [...(groups.get(`${base}\t${n}`) ?? []), l])
    earlier.set(base, groups)
    numbers.set(base, (numbers.get(base) ?? new Set()).add(Number(n)))
  }
  const work: Work[] = read.rows.map((r) => ({
    r,
    base: [r.key ?? r.assetid, r.kind ?? 'item', r.qty, r.currency ?? 'EUR', r.paid_cents ?? '', r.total_cents ?? '', r.sold_cents ?? ''].join('\t'),
    key: '',
    hits: [],
    open: [],
    copies: [],
  }))
  const pair = (w: Work, key: string, rows: LedgerRow[]) => Object.assign(w, { key, hits: rows })
  for (const [base, groups] of earlier) {
    // By order, a line takes an unsold row you still own first, so another line's sale is not offered the copy you have.
    const rank = (rows: LedgerRow[]) => (rows.some((l) => l.sold_cents != null) ? 2 : 0) + (rows.some((l) => l.assetid && owned.has(l.assetid)) ? 0 : 1)
    const left = [...groups].sort(([a, x], [b, y]) => rank(x) - rank(y) || a.localeCompare(b, 'en', { numeric: true }))
    const lines = work.filter((w) => w.base === base)
    const take = (fits: (r: CsvPurchase, rows: LedgerRow[]) => boolean) => {
      for (const w of lines) {
        if (w.key) continue
        const at = left.findIndex(([, rows]) => fits(w.r, rows))
        if (at >= 0) pair(w, ...left.splice(at, 1)[0])
      }
    }
    const sameId = (r: CsvPurchase, rows: LedgerRow[]) => rows.some((l) => l.assetid === r.assetid)
    const sameFloat = (r: CsvPurchase, rows: LedgerRow[]) => rows.some((l) => floatFits(l.float_value, r.float))
    take((r, rows) => r.assetid != null && sameId(r, rows))
    take(sameFloat)
    // By order, but not a line and a row that say they are different copies...
    take(
      (r, rows) =>
        !(r.assetid != null && rows.some((l) => l.assetid) && !sameId(r, rows)) &&
        !(r.float != null && rows.some((l) => hasFloat(l.float_value)) && !sameFloat(r, rows)),
    )
    // ...unless they are the only two left.
    if (left.length === 1 && lines.filter((w) => !w.key).length === 1) take(() => true)
  }
  for (const w of work) {
    if (!w.key) {
      const used = numbers.get(w.base) ?? new Set<number>()
      let n = 0
      while (used.has(n)) n++
      numbers.set(w.base, used.add(n))
      w.key = `${w.base}\t${n}`
    }
    for (const h of w.hits) {
      paired.add(h.id)
      if (h.assetid) claimedBy.set(h.assetid, w.r.line)
    }
  }

  // ----- Hits fill blanks -----

  for (const w of work) {
    const taken = new Set<number>()
    for (const h of w.hits) {
      taken.add(Number(/#(\d+)$/.exec(h.import_key!)?.[1] ?? 0))
      const next = fill(w, h, false, null)
      if (next) writes.push(next)
      w.copies.push({ status: next ? 'update' : 'unchanged', assetid: h.assetid ?? undefined, previous: h.bought_cents ?? undefined })
      w.spent = plus(w.spent, h.bought_cents)
      w.sold = plus(w.sold, h.sold_cents)
    }
    // A row you edited may stand for more or fewer copies than it did: then the line is done.
    const covered = w.hits.some((h) => h.origin === 'manual') ? w.r.qty : w.hits.reduce((sum, h) => sum + h.qty, 0)
    w.open = Array.from({ length: w.r.qty }, (_, i) => i)
      .filter((i) => !taken.has(i))
      .slice(0, Math.max(0, w.r.qty - covered))
  }

  // ----- Rows from before imports had keys: a line on exactly that asset changes it, as it always did -----

  const put = (w: Work, next: ImportWrite, old: LedgerRow | undefined) => {
    const same =
      old &&
      old.bought_cents === next.paid_cents &&
      (next.paid_usd_cents === undefined || old.bought_usd_cents === next.paid_usd_cents) &&
      old.bought_at === next.paid_at &&
      old.source === next.source &&
      old.notes === next.notes &&
      !(w.r.float && old.float_value == null) &&
      (next.sold_cents === undefined || (old.sold_cents === next.sold_cents && old.sold_at === next.sold_at))
    const blank = !old || (old.bought_cents == null && old.sold_cents == null)
    const status: ImportStatus = same ? 'unchanged' : blank ? 'new' : old.origin === 'manual' ? 'override' : 'update'
    if (status !== 'unchanged') writes.push(next)
    else if (old && old.import_key !== next.import_key) links.push({ id: old.id, import_key: next.import_key })
    w.copies.push({ status, assetid: next.assetid ?? undefined, previous: old?.bought_cents ?? undefined })
    w.spent = plus(w.spent, next.paid_cents)
    w.sold = plus(w.sold, next.sold_cents)
  }
  const assign = (w: Work, item: ItemRow) => {
    claimedBy.set(item.assetid, w.r.line)
    const old = byAsset.get(item.assetid)
    if (old) paired.add(old.id)
    put(w, build(w, [w.open.shift()!], item, old), old)
  }

  /** The asset a line names without any doubt: by id, by float, or as the only copy. */
  const exact = (r: CsvPurchase): ItemRow | undefined => {
    if (r.assetid) return byId.get(r.assetid)
    const cands = candidates(r.key)
    const hits = r.float ? cands.filter((c) => !isSold(c.assetid) && floatFits(c.own_float, r.float)) : cands
    return hits.length === 1 ? hits[0] : undefined
  }
  const legacy = (r: CsvPurchase, c: ItemRow) => {
    const old = byAsset.get(c.assetid)
    return !claimedBy.has(c.assetid) && old?.bought_cents != null && !old.import_key && !keeps(r, old)
  }
  /** Copies it makes no difference between: no float, and one and the same name. */
  const alike = (copies: ItemRow[]) => copies.every((c) => !hasFloat(c.own_float)) && new Set(copies.map((c) => c.market_hash_name)).size <= 1
  const priceOf = (r: CsvPurchase) => `${r.currency} ${r.paid_cents ?? r.total_cents! / r.qty}`
  /** Per copy, to compare lines in different currencies. */
  const euroPrice = (r: CsvPurchase): number => {
    const each = r.paid_cents ?? r.total_cents! / r.qty
    return r.currency === 'USD' ? ctx.euros(Math.round(each), r.paid_at ?? today).cents : each
  }
  /** The priced rows' assets a line could mean. */
  const reach = (r: CsvPurchase): ItemRow[] => {
    const only = exact(r)
    if (only && legacy(r, only)) return [only]
    const cands = r.assetid || r.float ? [] : candidates(r.key)
    return alike(cands) ? cands.filter((c) => legacy(r, c)) : []
  }
  const samePrice = (r: CsvPurchase, c: ItemRow) => {
    const old = byAsset.get(c.assetid)!
    const stored = r.currency === 'USD' ? old.bought_usd_cents : old.bought_cents
    return stored != null && Math.abs(stored - (r.paid_cents ?? r.total_cents! / r.qty)) < 1
  }
  // Asset ids before floats before names, so a name never takes what another line points at.
  const unsold = work
    .filter((w) => !w.r.kind && w.r.sold_cents == null)
    .sort((a, b) => Number(!a.r.assetid) - Number(!b.r.assetid) || Number(!a.r.float) - Number(!b.r.float))
  // The line with the stored price goes first: it is that row, whatever else competes for the copy.
  for (const w of unsold) {
    for (let next; w.open.length && (next = reach(w.r).find((c) => samePrice(w.r, c))); ) assign(w, next)
  }
  const pools = new Map(unsold.filter((w) => w.open.length).map((w) => [w, reach(w.r)]))
  /** More lines than copies and several prices: none of them may overwrite a stored price by coming first. */
  const contested = [...pools].filter(([, pool]) => {
    const rivals = [...pools].filter(([, other]) => other.some((c) => pool.includes(c)))
    const copies = new Set(rivals.flatMap(([, other]) => other))
    return rivals.reduce((sum, [w]) => sum + w.open.length, 0) > copies.size && new Set(rivals.map(([w]) => priceOf(w.r))).size > 1
  })
  const blocked = new Set(contested.map(([w]) => w))
  for (const w of pools.keys()) {
    for (let next; !blocked.has(w) && w.open.length && (next = reach(w.r)[0]); ) assign(w, next)
  }

  // ----- Lines whose name is on the list already: you say which row, or that it is new -----

  // Once per row, not once per line and row: a big file against a big list would hold up the whole server.
  const nameKeys = new Map(ledger.map((l) => [l.id, withoutWear(itemKey(l.name))]))
  const skinOf = new Map(work.map((w) => [w, w.r.key && withoutWear(w.r.key)]))
  /** A "didn't buy it" row on a copy the line could mean, whatever the row is called. */
  const guarded = (r: CsvPurchase, l: LedgerRow) =>
    keeps(r, l) && l.assetid != null && (r.assetid ? l.assetid === r.assetid : candidates(r.key).some((c) => c.assetid === l.assetid))
  const rowsFor = (r: CsvPurchase): LedgerRow[] => {
    const skin = r.key && withoutWear(r.key)
    return ledger.filter(
      (l) =>
        !paired.has(l.id) &&
        l.kind === (r.kind ?? 'item') &&
        ((r.key ? nameKeys.get(l.id) === skin : l.assetid === r.assetid) || guarded(r, l)),
    )
  }

  /** Only a row of the line's own quantity can be the same: a sale is per copy, and is multiplied by the row's. */
  const fitting = (copies: number, named: LedgerRow[]) => named.filter((l) => l.qty === copies)
  const whyAsk = (copies: number, named: LedgerRow[]): string => {
    if (fitting(copies, named).length) return 'a row with this name is on your list already'
    if (copies > 1 && named.length > 1 && named.every((l) => l.qty === 1)) {
      return `it is on your list as ${named.length} separate rows: enter the sales there and choose Skip`
    }
    return 'on your list with another quantity: change that row, then skip'
  }

  const pending: Array<{ w: Work; nrs: number[]; cands: ItemRow[]; same: LedgerRow[] }> = []
  const leave = (w: Work, cands: ItemRow[], status: ImportStatus, reason: string, same: LedgerRow[] = []) => {
    w.copies.push(...w.open.map(() => ({ status, reason })))
    pending.push({ w, nrs: w.open, cands, same })
    w.open = []
  }
  /** One buy per copy: the highest price goes to the lowest float (the least worn), and so on. */
  const byPrice = (lines: Work[], slots: Array<{ float: number; take: (w: Work) => void }>) => {
    slots.sort((a, b) => a.float - b.float)
    for (const w of [...lines].sort((a, b) => euroPrice(b.r) - euroPrice(a.r))) {
      while (w.open.length) {
        const slot = slots.shift()!
        if (w.r.qty === 1) w.float = slot.float
        slot.take(w)
      }
      for (const c of w.copies) c.reason ??= MATCHED_BY_PRICE
    }
  }
  const itemSlot = (c: ItemRow) => ({ float: c.own_float!, take: (w: Work) => assign(w, c) })
  const copiesOf = (lines: Work[]) => lines.reduce((sum, w) => sum + w.open.length, 0)

  // Market sales of the same skin: the file's buys are for the copies you still have, or for those and the sold ones without a buy price.
  for (const key of new Set(unsold.filter((w) => w.open.length).map((w) => w.r.key))) {
    if (!key) continue
    const skin = withoutWear(key)
    const ofSkin = (w: Work) => w.open.length > 0 && skinOf.get(w) === skin
    const lines = unsold.filter(ofSkin)
    if (!lines.length || lines.some((w) => w.r.key !== key || w.r.assetid || w.r.float)) continue
    const sales = rowsFor(lines[0].r)
    const items = candidates(key).filter(free)
    if (!sales.length || !sales.every((l) => l.sold_cents != null && l.sold_state !== 'probable' && (l.sold_ref != null || l.origin === 'auto'))) continue
    if ((items.length > 1 && !items.every((c) => hasFloat(c.own_float))) || items.some((c) => byAsset.has(c.assetid))) continue
    if (copiesOf(lines) === items.length) {
      byPrice(lines, items.map(itemSlot))
      continue
    }
    const unpriced = sales.filter((l) => l.bought_cents == null)
    /** The file has what may be this very sale. */
    const inFile = (l: LedgerRow) =>
      work.some((w) => ofSkin(w) && w.r.sold_cents != null && Math.abs(w.r.sold_cents - l.sold_cents!) <= Math.max(l.sold_cents! * 0.1, 2))
    if (copiesOf(lines) !== items.length + unpriced.length || !items.every((c) => hasFloat(c.own_float))) continue
    if (unpriced.some((l) => l.qty !== 1 || !hasFloat(l.float_value) || inFile(l))) continue
    byPrice(lines, [
      ...items.map(itemSlot),
      ...unpriced.map((l) => ({
        float: l.float_value!,
        take: (w: Work) => {
          paired.add(l.id)
          const next = fill(w, l, true, keyOf(w, [w.open.shift()!]))!
          writes.push(next)
          w.copies.push({ status: 'update', assetid: l.assetid ?? undefined })
          w.spent = plus(w.spent, next.paid_cents)
        },
      })),
    ])
  }

  for (const w of work) {
    if (!w.open.length) continue
    const same = rowsFor(w.r)
    if (same.length) leave(w, [], 'ambiguous', whyAsk(w.open.length, same), same)
    // Sold and consumable rows are no item in your inventory: one list row, as is.
    else if (w.r.kind || w.r.sold_cents != null) {
      put(w, build(w, w.open, null, undefined), undefined)
      w.open = []
    }
  }

  // ----- Matching the rest to your inventory: asset ids, then floats, then names -----

  /** Copies a line with their exact name still waits to be told about. */
  const waiting = new Set<string>()
  const ask = (w: Work, cands: ItemRow[], status: ImportStatus, reason: string) => {
    for (const c of cands) if (free(c)) waiting.add(c.assetid)
    leave(w, cands, status, reason)
  }
  const noItem = (key: string | null) =>
    otherVersion(key).some(free) ? `you only have it ${key!.startsWith('stattrak ') ? 'without' : 'as'} StatTrak™` : `no item called "${key}"`
  const one = (w: Work, item: ItemRow, cands: ItemRow[]) => {
    const dup = claimedBy.get(item.assetid)
    if (dup == null) assign(w, item)
    else ask(w, cands, 'ambiguous', `same item as line ${dup}`)
  }

  const todo = work.filter((w) => w.open.length)
  for (const w of todo.filter((w) => w.r.assetid)) {
    const item = byId.get(w.r.assetid!)
    if (item) one(w, item, candidates(w.r.key))
    else ask(w, candidates(w.r.key), 'unmatched', 'not in your inventory')
  }
  const groups = new Map<string, Work[]>()
  for (const w of todo.filter((w) => !w.r.assetid)) {
    const { float, key } = w.r
    if (!float) {
      groups.set(key!, [...(groups.get(key!) ?? []), w])
      continue
    }
    const cands = candidates(key)
    const hits = cands.filter((c) => !isSold(c.assetid) && floatFits(c.own_float, float))
    if (hits.length === 1) one(w, hits[0], cands)
    else if (hits.length) ask(w, cands, 'ambiguous', `floats ${hits.map((h) => h.own_float).join(', ')} all match, add more decimals`)
    else ask(w, cands, 'unmatched', cands.length ? `no copy with float ${float.value}` : noItem(key))
  }

  // Exact names first, so a name without a wear only gets what they leave.
  for (const [key, rows] of [...groups].sort((a, b) => Number(!byKey.has(a[0])) - Number(!byKey.has(b[0])))) {
    const cands = candidates(key)
    const copies = cands.filter(free)
    const prices = new Set(rows.map((w) => priceOf(w.r)))
    const wanted = copiesOf(rows)
    // Which copy gets which row only matters when the copies and the prices differ.
    const fill =
      alike(copies) ||
      (!copies.some((c) => waiting.has(c.assetid)) &&
        ((rows.length === 1 && copies.length === 1) || (prices.size === 1 && wanted >= copies.length)))
    if (!fill && wanted === copies.length && copies.every((c) => hasFloat(c.own_float) && !waiting.has(c.assetid))) {
      byPrice(rows, copies.map(itemSlot))
      continue
    }
    for (const w of rows) {
      if (copies.length && !fill) {
        ask(w, cands, 'ambiguous', copies.length === 1 ? 'one copy, pick the line it belongs to' : `${copies.length} copies, pick the one it is`)
        continue
      }
      for (let next = cands.find(free); next && w.open.length; next = cands.find(free)) assign(w, next)
      if (!w.open.length) continue
      const dup = !copies.length && cands.length === 1 ? claimedBy.get(cands[0].assetid) : undefined
      if (dup != null) ask(w, cands, 'ambiguous', `same item as line ${dup}`)
      else if (!cands.length) ask(w, cands, 'unmatched', noItem(key))
      else ask(w, cands, 'unmatched', cands.every((c) => isSold(c.assetid)) ? 'already sold on your list' : 'more rows than copies')
    }
  }

  // ----- Choices -----

  pending.sort((a, b) => a.w.r.line - b.w.r.line)
  const listRow = (l: LedgerRow): ImportListRow => ({
    id: l.id,
    name: l.name,
    float_value: l.float_value,
    bought_cents: l.bought_cents,
    bought_at: l.bought_at,
    sold_cents: l.sold_cents,
    sold_at: l.sold_at,
    status: statusOf(l, owned),
  })
  /** An amount both know and that differs. */
  const conflicts = (w: Work, nrs: number[], l: LedgerRow): boolean => {
    const amount = amountOf(w.r, nrs)
    const usd = w.r.currency === 'USD' && l.bought_usd_cents != null
    const bought = amount == null ? null : usd || w.r.currency !== 'USD' ? amount : ctx.euros(amount, w.r.paid_at ?? today).cents
    const stored = usd ? l.bought_usd_cents : l.bought_cents
    return (
      (bought != null && stored != null && bought !== stored) ||
      (w.r.sold_cents != null && l.sold_cents != null && w.r.sold_cents * nrs.length !== l.sold_cents)
    )
  }

  // A new row still goes on the asset the line names without doubt, when your list has nothing on it.
  const newRows = new Map<Work, ImportWrite>()
  for (const { w, nrs, same } of pending) {
    if (!same.length) continue
    const item = w.r.kind || w.r.sold_cents != null || nrs.length > 1 ? undefined : exact(w.r)
    const linked = item && !claimedBy.has(item.assetid) && !byAsset.has(item.assetid) ? item : null
    if (linked) claimedBy.set(linked.assetid, w.r.line)
    newRows.set(w, build(w, nrs, linked, undefined))
  }
  const offers = pending.map(({ w, nrs, cands, same }): ImportCopy[] =>
    nrs.length === 1 && !same.length
      ? [...new Set([...cands, ...otherVersion(w.r.key)])].filter(free).map((c) => ({
          assetid: c.assetid,
          name: c.market_hash_name,
          float_value: c.own_float,
          paid_cents: byAsset.get(c.assetid)?.bought_cents ?? undefined,
        }))
      : [],
  )

  /** A copy only when nothing else it could be, and no other line could take it: a wrong price is worse than a question. */
  const suggestCopy = (r: CsvPurchase, cands: ItemRow[], options: ImportCopy[]): ImportChoice | undefined => {
    if (!r.name) return 'skip'
    const missing = r.assetid ? !byId.has(r.assetid) : r.float != null && !cands.some((c) => floatFits(c.own_float, r.float))
    if (missing) return 'check'
    // Only the other StatTrak version is left: used, or a slip in the sheet?
    if (options.length && !options.some((o) => cands.some((c) => c.assetid === o.assetid))) return undefined
    // "Used" only when the inventory was read and holds no copy at all.
    if (!options.length) return ctx.synced && !cands.length ? 'used' : 'check'
    const [only] = options
    const fits = (!r.assetid || only.assetid === r.assetid) && (!r.float || floatFits(only.float_value, r.float))
    const rivals = offers.filter((o) => o.some((c) => c.assetid === only.assetid)).length
    return options.length === 1 && rivals === 1 && fits ? { assetid: only.assetid } : undefined
  }

  const open = pending.map(({ w, nrs, cands, same: named }, at) => {
    const { r } = w
    const same = fitting(nrs.length, named)
    const options = offers[at]
    let suggest: ImportChoice | undefined
    if (named.length) {
      const alone = pending.filter((p) => p.same.length && p.w.r.kind === r.kind && withoutWear(p.w.r.key ?? '') === withoutWear(r.key ?? ''))
      // A sale is never suggested onto an item you still have.
      const kept = r.sold_cents != null && same[0]?.assetid != null && owned.has(same[0].assetid)
      const only = same.length === 1 && alone.length === 1 && !kept ? same[0] : undefined
      if (only && !conflicts(w, nrs, only)) {
        // A buy next to a sold row may just as well be a copy you still have.
        const still =
          r.sold_cents == null &&
          only.sold_cents != null &&
          candidates(r.key).some((c) => !isSold(c.assetid) && (claimedBy.get(c.assetid) ?? r.line) === r.line)
        const otherFloat = r.float != null && hasFloat(only.float_value) && !floatFits(only.float_value, r.float)
        if (!still && !otherFloat) suggest = { row: only.id }
      }
    } else suggest = suggestCopy(r, cands, options)
    const add = newRows.get(w) ?? build(w, nrs, null, undefined)
    w.spent = plus(w.spent, add.paid_cents)
    w.sold = plus(w.sold, add.sold_cents)
    const row: PendingRow = {
      line: r.line,
      name: r.name || r.assetid!,
      nameless: r.name ? undefined : true,
      copies: nrs.length,
      options,
      same: named.length ? same.map(listRow) : undefined,
      suggest,
    }
    return { row, w, nrs, same, add }
  })

  const apply: ImportPlan['apply'] = (choices) => {
    const out: ImportWrite[] = []
    const picked = new Set<string | number>()
    for (const [line, choice] of Object.entries(choices)) {
      const p = open.find((o) => String(o.row.line) === line)
      if (!p) return `line ${line} needs no choice`
      if (choice === 'skip') continue
      if (p.row.same) {
        if (choice === 'new') {
          out.push(p.add)
          continue
        }
        const old = p.same.find((l) => l.id === (choice as { row?: unknown } | null)?.row)
        if (!old) return `line ${line}: pick one of its rows, a new one, or skip`
        if (picked.has(old.id)) return `line ${line}: that row is chosen on another line`
        picked.add(old.id)
        const next = fill(p.w, old, true, keyOf(p.w, p.nrs))
        if (next) out.push(next)
        continue
      }
      if (choice === 'used' || choice === 'check') {
        if (!p.w.r.name) return `line ${line} has no name, it can only be skipped`
        out.push(choice === 'used' ? { ...p.add, used: 1 } : p.add)
        continue
      }
      const assetid = (choice as { assetid?: unknown } | null)?.assetid
      if (!p.row.options.some((o) => o.assetid === assetid)) return `line ${line}: that is not a free copy of this item`
      if (picked.has(assetid as string)) return `line ${line}: that copy is chosen on another line`
      picked.add(assetid as string)
      out.push(build(p.w, p.nrs, byId.get(assetid as string)!, byAsset.get(assetid as string)))
    }
    return out
  }

  // ----- The preview -----

  const rows: PreviewRow[] = read.invalid.map((e) => ({ ...e, status: 'invalid' }))
  const totals = { rows: work.length, spent_cents: 0, received_cents: 0 }
  for (const w of work) {
    const { r, copies } = w
    for (const c of copies) summary[c.status]++
    const worst = copies.reduce((a, b) => (RANK.indexOf(b.status) < RANK.indexOf(a.status) ? b : a))
    const unplaced = copies.filter((c) => c.status === 'ambiguous' || c.status === 'unmatched').length
    totals.spent_cents += w.spent ?? 0
    totals.received_cents += w.sold ?? 0
    rows.push({
      line: r.line,
      name: r.name || r.assetid || '',
      status: worst.status,
      reason: r.qty > 1 && unplaced ? `${r.qty - unplaced} of ${r.qty} copies matched, ${worst.reason}` : worst.reason,
      assetid: r.qty === 1 ? worst.assetid : undefined,
      paid_cents: r.currency ? undefined : (r.paid_cents ?? undefined),
      previous_paid_cents: r.qty === 1 ? worst.previous : undefined,
      paid_at: r.paid_at,
      qty: r.qty > 1 ? r.qty : undefined,
      kind: r.kind,
      spent_cents: w.spent,
      usd_cents: r.currency === 'USD' ? (amountOf(r, Array.from({ length: r.qty }, (_, i) => i)) ?? undefined) : undefined,
      sold_cents: w.sold,
      float_value: w.float,
    })
  }
  rows.sort((a, b) => a.line - b.line)

  const written = new Set([...writes, ...links].map((x) => x.id))
  const offered = new Set(open.flatMap((o) => o.same.map((l) => l.id)))
  const missing = ledger
    .filter((l) => l.import_key && !paired.has(l.id) && !written.has(l.id) && !offered.has(l.id))
    .map((l) => ({ id: l.id, name: l.name, bought_cents: l.bought_cents, sold_cents: l.sold_cents }))
  // Everything a commit can write and every stored value it was worked out from: a change to any asks for a new preview.
  const check = createHash('sha256')
    .update(JSON.stringify([summary, writes, links, open.map((o) => [o.row, o.add]), ledger]))
    .digest('hex')
    .slice(0, 16)
  return { summary, rows, choices: open.map((o) => o.row), totals, missing, synced: ctx.synced, check, writes, links, apply }
}
