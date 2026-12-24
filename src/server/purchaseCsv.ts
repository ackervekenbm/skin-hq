// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

// Purchase-price import: reads a CSV export of a spreadsheet and plans which
// inventory item each row belongs to. Pure (no db): the route feeds it the
// items and purchases, and preview and commit run the same plan.

import { createHash } from 'node:crypto'
import { eurosToCents, isZeroAmount } from '../shared/money'
import type { ImportCopy, ImportStatus, ImportSummary, LedgerKind, LedgerRow, PendingRow, PreviewRow, RateSource, ImportChoice, ImportPreviewData } from '../shared/ledger'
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
    const { price, total, sold } = amounts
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
    if (expanded > MAX_ROWS) return { error: `More than ${MAX_ROWS} rows (quantities included). Split the file.` }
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
  used?: 1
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

const withoutWear = (key: string): string => key.replace(/ \((fn|mw|ft|ww|bs)\)$/, '')
const unsuffixed = (importKey: string): string => importKey.replace(/#\d+$/, '')

interface Copy {
  status: ImportStatus
  reason?: string
  assetid?: string
  previous?: number
}

interface Work {
  r: CsvPurchase
  /** Name, type, quantity, currency and the amounts as typed, and which such row of the file this is. */
  key: string
  /** Rows of an earlier import of this line. */
  hits: LedgerRow[]
  /** Copy numbers not on your list yet. */
  open: number[]
  copies: Copy[]
}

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
  const byAsset = new Map(ledger.flatMap((l) => (l.assetid ? [[l.assetid, l] as const] : [])))
  const isSold = (assetid: string) => byAsset.get(assetid)?.sold_cents != null
  const claimedBy = new Map<string, number>()
  const free = (c: ItemRow) => !claimedBy.has(c.assetid) && !isSold(c.assetid)

  // ----- Rows of an earlier import, found before anything is matched -----

  const keyed = new Map<string, LedgerRow[]>()
  for (const l of ledger) {
    if (l.import_key) keyed.set(unsuffixed(l.import_key), [...(keyed.get(unsuffixed(l.import_key)) ?? []), l])
  }
  const seen = new Map<string, number>()
  const sig = (r: CsvPurchase, sold: number | undefined) =>
    [r.key ?? r.assetid, r.kind ?? 'item', r.qty, r.currency ?? 'EUR', r.paid_cents ?? '', r.total_cents ?? '', sold ?? ''].join('\t')
  const work: Work[] = read.rows.map((r) => {
    const base = sig(r, r.sold_cents)
    const n = seen.get(base) ?? 0
    seen.set(base, n + 1)
    const key = `${base}\t${n}`
    return { r, key, hits: keyed.get(key) ?? [], open: [], copies: [] }
  })
  const used = new Set(work.flatMap((w) => w.hits.map((h) => h.id)))
  for (const w of work) {
    const { r } = w
    if (w.hits.length || r.sold_cents == null) continue
    // A sale filled in since the last import, or one of a row your list has under its asset id.
    const before = `${sig(r, undefined)}\t`
    const hit =
      ledger.find((l) => !used.has(l.id) && l.sold_cents == null && l.qty === r.qty && l.import_key?.startsWith(before)) ??
      (r.assetid ? byAsset.get(r.assetid) : undefined)
    if (hit && !used.has(hit.id)) {
      w.hits = [hit]
      used.add(hit.id)
    }
  }
  for (const w of work) for (const h of w.hits) if (h.assetid) claimedBy.set(h.assetid, w.r.line)

  // ----- What a row writes -----

  /** The price of these copies in the file's currency: a total is split to the cent, the first copies get the extra. */
  const amountOf = (r: CsvPurchase, nrs: number[]): number | null => {
    if (r.total_cents != null) {
      return nrs.reduce((sum, n) => sum + Math.floor(r.total_cents! / r.qty) + (n < r.total_cents! % r.qty ? 1 : 0), 0)
    }
    return r.paid_cents == null ? null : r.paid_cents * nrs.length
  }

  /** The list row `nrs` of a file row make: on `old` when given, on `item` when matched to one. */
  const build = (w: Work, nrs: number[], item: ItemRow | null, old: LedgerRow | undefined, keyHit = false) => {
    const { r } = w
    // A row found by its key only has its blanks filled by dates and floats; a match takes the file's.
    const pick = <T>(file: T | undefined, stored: T | null | undefined): T | null => (keyHit ? (stored ?? file) : (file ?? stored)) ?? null
    const qty = old?.qty ?? nrs.length
    const amount = amountOf(r, nrs)
    const next: ImportWrite = {
      id: old?.id,
      assetid: old?.assetid ?? item?.assetid ?? null,
      market_hash_name: (keyHit ? old?.name : item?.market_hash_name) ?? (r.name || old?.name || r.assetid!),
      float_value: item ? (item.own_float ?? old?.float_value ?? null) : pick(r.float?.value, old?.float_value),
      paid_cents: old?.bought_cents ?? null,
      paid_at: pick(r.paid_at, old?.bought_at),
      source: r.source ?? old?.source ?? null,
      notes: r.notes ?? old?.notes ?? null,
      import_key: nrs[0] ? `${w.key}#${nrs[0]}` : w.key,
    }
    if (!old) {
      delete next.id
      if (r.kind) next.kind = r.kind
      if (qty > 1) next.qty = qty
    }
    const moved = old != null && old.bought_at !== next.paid_at
    if (amount != null && r.currency === 'USD') {
      // The same dollars keep their euros; a new date reprices them unless you typed them.
      if (old?.bought_usd_cents !== amount || (moved && old.bought_rate_source !== 'manual')) {
        const eur = ctx.euros(amount, next.paid_at ?? old?.created_at.slice(0, 10) ?? today, old)
        Object.assign(next, { paid_cents: eur.cents, paid_usd_cents: amount, rate_source: eur.source })
      }
    } else if (amount != null) {
      next.paid_cents = amount
      if (old?.bought_usd_cents != null) {
        // The same euros on another day: they are what you say you paid, so no rate may reprice them.
        if (old.bought_cents !== amount) Object.assign(next, { paid_usd_cents: null, rate_source: null })
        else if (moved) Object.assign(next, { paid_usd_cents: old.bought_usd_cents, rate_source: 'manual' })
      }
    }
    // A sale a market reported is its own record.
    if (r.sold_cents != null && !old?.sold_ref) {
      next.sold_cents = r.sold_cents * qty
      next.sold_at = pick(r.sold_at, old?.sold_at)
    }
    return next
  }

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
    const blank = !old || (old.bought_cents == null && old.sold_cents == null && !old.import_key)
    const status: ImportStatus = same ? 'unchanged' : blank ? 'new' : old.origin === 'manual' ? 'override' : 'update'
    if (status !== 'unchanged') writes.push(next)
    else if (old && old.import_key !== next.import_key) links.push({ id: old.id, import_key: next.import_key })
    w.copies.push({ status, assetid: next.assetid ?? undefined, previous: old?.bought_cents ?? undefined })
  }

  for (const w of work) {
    const taken = new Set<number>()
    for (const h of w.hits) {
      const nr = Number(/#(\d+)$/.exec(h.import_key ?? '')?.[1] ?? 0)
      const nrs = Array.from({ length: h.qty }, (_, i) => nr + i)
      taken.add(nr)
      const next = build(w, nrs, null, h, true)
      // Its own suffix, also when it was found another way.
      next.import_key = nr ? `${w.key}#${nr}` : w.key
      put(w, next, h)
    }
    const covered = w.hits.reduce((sum, h) => sum + h.qty, 0)
    w.open = Array.from({ length: w.r.qty }, (_, i) => i)
      .filter((i) => !taken.has(i))
      .slice(0, Math.max(0, w.r.qty - covered))
    // Sold and consumable rows are no item in your inventory: one list row, as is.
    if (w.open.length && (w.r.kind || w.r.sold_cents != null)) {
      put(w, build(w, w.open, null, undefined), undefined)
      w.open = []
    }
  }

  // ----- Matching the rest to your inventory: asset ids, then floats, then names -----

  const pending: Array<{ w: Work; nrs: number[]; cands: ItemRow[] }> = []
  const leave = (w: Work, nrs: number[], cands: ItemRow[], status: ImportStatus, reason: string) => {
    w.copies.push(...nrs.map(() => ({ status, reason })))
    pending.push({ w, nrs, cands })
  }
  const assign = (w: Work, nr: number, item: ItemRow) => {
    claimedBy.set(item.assetid, w.r.line)
    const old = byAsset.get(item.assetid)
    put(w, build(w, [nr], item, old), old)
  }
  const one = (w: Work, item: ItemRow, cands: ItemRow[]) => {
    const dup = claimedBy.get(item.assetid)
    if (dup == null) assign(w, w.open[0], item)
    else leave(w, w.open, cands, 'ambiguous', `same item as line ${dup}`)
  }

  const todo = work.filter((w) => w.open.length)
  for (const w of todo.filter((w) => w.r.assetid)) {
    const item = byId.get(w.r.assetid!)
    if (item) one(w, item, candidates(w.r.key))
    else leave(w, w.open, candidates(w.r.key), 'unmatched', 'not in your inventory')
  }
  const groups = new Map<string, Work[]>()
  for (const w of todo.filter((w) => !w.r.assetid)) {
    const { float, key } = w.r
    if (!float) {
      groups.set(key!, [...(groups.get(key!) ?? []), w])
      continue
    }
    const cands = candidates(key)
    const tol = Math.max(10 ** -float.decimals, 1e-12)
    const hits = cands.filter((c) => !isSold(c.assetid) && hasFloat(c.own_float) && Math.abs(c.own_float - float.value) <= tol)
    if (hits.length === 1) one(w, hits[0], cands)
    else if (hits.length) leave(w, w.open, cands, 'ambiguous', `floats ${hits.map((h) => h.own_float).join(', ')} all match, add more decimals`)
    else leave(w, w.open, cands, 'unmatched', cands.length ? `no copy with float ${float.value}` : `no item called "${key}"`)
  }

  // Exact names first, so a name without a wear only gets what they leave.
  for (const [key, rows] of [...groups].sort((a, b) => Number(!byKey.has(a[0])) - Number(!byKey.has(b[0])))) {
    const cands = candidates(key)
    const copies = cands.filter(free)
    const prices = new Set(rows.map((w) => `${w.r.currency} ${w.r.paid_cents ?? w.r.total_cents! / w.r.qty}`))
    const wanted = rows.reduce((sum, w) => sum + w.open.length, 0)
    // Which copy gets which row only matters when the copies and the prices differ.
    const fill =
      copies.every((c) => !hasFloat(c.own_float)) ||
      (rows.length === 1 && copies.length === 1) ||
      (prices.size === 1 && wanted >= copies.length)
    for (const w of rows) {
      if (copies.length && !fill) {
        leave(w, w.open, cands, 'ambiguous', copies.length === 1 ? 'one copy for several rows' : `${copies.length} copies, add the float`)
        continue
      }
      let n = 0
      for (let next = cands.find(free); next && n < w.open.length; next = cands.find(free)) assign(w, w.open[n++], next)
      const rest = w.open.slice(n)
      if (!rest.length) continue
      const dup = !copies.length && cands.length === 1 ? claimedBy.get(cands[0].assetid) : undefined
      if (dup != null) leave(w, rest, cands, 'ambiguous', `same item as line ${dup}`)
      else if (!cands.length) leave(w, rest, cands, 'unmatched', `no item called "${key}"`)
      else leave(w, rest, cands, 'unmatched', cands.every((c) => isSold(c.assetid)) ? 'already sold on your list' : 'more rows than copies')
    }
  }

  // ----- Choices -----

  pending.sort((a, b) => a.w.r.line - b.w.r.line)
  const suggested = new Set<string>()
  const open = pending.map(({ w, nrs, cands }) => {
    const copies = cands.filter(free)
    const options: ImportCopy[] =
      nrs.length === 1
        ? copies.map((c) => ({
            assetid: c.assetid,
            name: c.market_hash_name,
            float_value: c.own_float,
            paid_cents: byAsset.get(c.assetid)?.bought_cents ?? undefined,
          }))
        : []
    const copy = options.find((o) => !suggested.has(o.assetid))
    if (copy) suggested.add(copy.assetid)
    const name = w.r.name
    // "Used" only when the inventory was read and holds no copy.
    const suggest: ImportChoice = !name ? 'skip' : copy ? { assetid: copy.assetid } : ctx.synced && !copies.length ? 'used' : 'check'
    const row: PendingRow = { line: w.r.line, name: name || w.r.assetid!, copies: nrs.length, options, suggest }
    return { row, w, nrs, check: build(w, nrs, null, undefined) }
  })

  const apply: ImportPlan['apply'] = (choices) => {
    const out: ImportWrite[] = []
    const picked = new Set<string>()
    for (const [line, choice] of Object.entries(choices)) {
      const p = open.find((o) => String(o.row.line) === line)
      if (!p) return `line ${line} needs no choice`
      if (choice === 'skip') continue
      if (choice === 'used' || choice === 'check') {
        if (!p.w.r.name) return `line ${line} has no name, it can only be skipped`
        out.push(choice === 'used' ? { ...p.check, used: 1 } : p.check)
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
    const amount = amountOf(r, Array.from({ length: r.qty }, (_, i) => i))
    const usd = r.currency === 'USD' ? (amount ?? undefined) : undefined
    const spent = usd != null ? ctx.euros(usd, r.paid_at ?? today).cents : (amount ?? undefined)
    const sold = r.sold_cents == null ? undefined : r.sold_cents * r.qty
    totals.spent_cents += spent ?? 0
    totals.received_cents += sold ?? 0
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
      spent_cents: spent,
      usd_cents: usd,
      sold_cents: sold,
    })
  }
  rows.sort((a, b) => a.line - b.line)

  const written = new Set([...writes, ...links].map((x) => x.id))
  const missing = ledger
    .filter((l) => l.import_key && !used.has(l.id) && !written.has(l.id))
    .map((l) => ({ id: l.id, name: l.name, bought_cents: l.bought_cents, sold_cents: l.sold_cents }))
  // Everything a commit can write is in here, so a change to any of it asks for a new preview.
  const check = createHash('sha256')
    .update(JSON.stringify([summary, writes, links, open.map((o) => [o.row, o.check])]))
    .digest('hex')
    .slice(0, 16)
  return { summary, rows, choices: open.map((o) => o.row), totals, missing, synced: ctx.synced, check, writes, links, apply }
}
