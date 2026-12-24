// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

// Purchase-price import: reads a CSV export of a spreadsheet and plans which
// inventory item each row belongs to. Pure (no db): the route feeds it the
// items and purchases, and preview and commit run the same plan.

import { createHash } from 'node:crypto'
import { eurosToCents, isZeroAmount } from '../shared/money'
import type { ItemRow, PurchaseRow } from './db'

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

export type Field = 'name' | 'assetid' | 'float' | 'wear' | 'price' | 'date' | 'source' | 'notes' | 'qty'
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
}

export interface CsvPurchase {
  line: number
  name: string
  key: string | null
  assetid: string | null
  float: { value: number; decimals: number } | null
  paid_cents: number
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
  if (!index.has('price')) return { error: 'No "price" column. See the README for the column names.' }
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
    const paid = parsePaid(cell('price'))
    if (typeof paid === 'string') {
      fail(paid)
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
    let paid_at: string | undefined
    if (cell('date')) {
      const dmy = /^\d{1,2}[/.-](\d{1,2})[/.-]\d{4}$/.exec(cell('date'))
      if (dmy && +dmy[1] > 12) monthFirst = true
      const d = parseDate(cell('date'), now)
      if (typeof d !== 'string') {
        fail(d.error)
        continue
      }
      paid_at = d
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
      name,
      key: name ? itemKey(name, cell('wear')) : null,
      assetid,
      float,
      paid_cents: paid,
      paid_at,
      source: cell('source') || undefined,
      notes: cell('notes') || undefined,
      qty,
    })
  }
  if (monthFirst) return { error: 'The dates are month first (like 12/31/2026). Set the sheet to a day-first locale and export again.' }
  return { rows, invalid, columns: new Set(index.keys()) }
}

// ---------- Matching ----------

export type ImportStatus = 'new' | 'update' | 'override' | 'unchanged' | 'ambiguous' | 'unmatched' | 'invalid'
export type ImportSummary = Record<ImportStatus, number>

export interface PreviewRow {
  line: number
  name: string
  status: ImportStatus
  reason?: string
  assetid?: string
  paid_cents?: number
  previous_paid_cents?: number
  paid_at?: string
}

export interface PurchaseWrite {
  assetid: string
  market_hash_name: string
  float_value: number | null
  paid_cents: number
  paid_at: string | null
  source: string | null
  notes: string | null
  /** Set to keep a dollar buy's dollars with the euros marked as typed. */
  paid_usd_cents?: number
  rate_source?: 'manual'
}

export interface ImportPlan {
  summary: ImportSummary
  rows: PreviewRow[]
  writes: PurchaseWrite[]
  /** Fingerprint of summary + which asset gets which price: the commit must see the same one. */
  check: string
}

// The worst outcome of a CSV line's copies is the one the preview shows.
const RANK: ImportStatus[] = ['invalid', 'ambiguous', 'unmatched', 'override', 'update', 'new', 'unchanged']

export function planImport(read: { rows: CsvPurchase[]; invalid: RowError[] }, items: ItemRow[], purchases: Map<string, PurchaseRow>): ImportPlan {
  const summary: ImportSummary = { new: 0, update: 0, override: 0, unchanged: 0, ambiguous: 0, unmatched: 0, invalid: read.invalid.length }
  const rows: PreviewRow[] = read.invalid.map((e) => ({ ...e, status: 'invalid' }))
  const writes: PurchaseWrite[] = []
  const byId = new Map(items.map((i) => [i.assetid, i]))
  const byKey = new Map<string, ItemRow[]>()
  for (const i of [...items].sort((a, b) => a.assetid.localeCompare(b.assetid))) {
    const k = itemKey(i.market_hash_name)
    byKey.set(k, [...(byKey.get(k) ?? []), i])
  }
  const claimedBy = new Map<string, number>()

  const match = (r: CsvPurchase): ItemRow | { status: 'ambiguous' | 'unmatched'; reason: string } => {
    if (r.assetid) return byId.get(r.assetid) ?? { status: 'unmatched', reason: 'not in your inventory' }
    const cands = byKey.get(r.key!) ?? []
    if (!cands.length) return { status: 'unmatched', reason: `no item called "${r.key}"` }
    if (r.float) {
      const tol = Math.max(10 ** -r.float.decimals, 1e-12)
      const hits = cands.filter((c) => hasFloat(c.own_float) && Math.abs(c.own_float - r.float!.value) <= tol)
      if (hits.length === 1) return hits[0]
      if (hits.length > 1) return { status: 'ambiguous', reason: `floats ${hits.map((h) => h.own_float).join(', ')} all match, add more decimals` }
      return { status: 'unmatched', reason: `no copy with float ${r.float.value}` }
    }
    if (cands.length === 1) return cands[0]
    if (cands.some((c) => hasFloat(c.own_float))) return { status: 'ambiguous', reason: `${cands.length} copies, add the float` }
    // Interchangeable copies: rows fill them in asset id order, so a re-import lands on the same assets.
    return cands.find((c) => !claimedBy.has(c.assetid)) ?? { status: 'unmatched', reason: 'more rows than copies' }
  }

  for (const r of read.rows) {
    const copies: Array<{ status: ImportStatus; reason?: string; assetid?: string; previous?: number }> = []
    for (let n = 0; n < r.qty; n++) {
      const hit = match(r)
      if ('status' in hit) {
        copies.push(hit)
        continue
      }
      const dup = claimedBy.get(hit.assetid)
      if (dup != null) {
        copies.push({ status: 'ambiguous', reason: `same item as line ${dup}` })
        continue
      }
      claimedBy.set(hit.assetid, r.line)
      const old = purchases.get(hit.assetid)
      // A field the file leaves out or blank keeps its stored value.
      const next: PurchaseWrite = {
        assetid: hit.assetid,
        market_hash_name: hit.market_hash_name,
        float_value: hit.own_float,
        paid_cents: r.paid_cents,
        paid_at: r.paid_at ?? old?.paid_at ?? null,
        source: r.source ?? old?.source ?? null,
        notes: r.notes ?? old?.notes ?? null,
      }
      // The same euros on another day: they are what you say you paid, so no rate may reprice them.
      if (old?.paid_usd_cents != null && old.paid_cents === next.paid_cents && old.paid_at !== next.paid_at) {
        Object.assign(next, { paid_usd_cents: old.paid_usd_cents, rate_source: 'manual' })
      }
      const same = old && old.paid_cents === next.paid_cents && old.paid_at === next.paid_at && old.source === next.source && old.notes === next.notes
      const status: ImportStatus = !old ? 'new' : same ? 'unchanged' : old.origin === 'manual' ? 'override' : 'update'
      if (status !== 'unchanged') writes.push(next)
      copies.push({ status, assetid: hit.assetid, previous: old?.paid_cents })
    }
    for (const c of copies) summary[c.status]++
    const worst = copies.reduce((a, b) => (RANK.indexOf(b.status) < RANK.indexOf(a.status) ? b : a))
    const matched = copies.filter((c) => c.assetid).length
    rows.push({
      line: r.line,
      name: r.name || r.assetid || '',
      status: worst.status,
      reason: r.qty > 1 && matched < r.qty ? `${matched} of ${r.qty} copies matched, ${worst.reason}` : worst.reason,
      assetid: r.qty === 1 ? worst.assetid : undefined,
      paid_cents: r.paid_cents,
      previous_paid_cents: r.qty === 1 ? worst.previous : undefined,
      paid_at: r.paid_at,
    })
  }
  rows.sort((a, b) => a.line - b.line)
  const targets = writes.map((w) => `${w.assetid}:${w.paid_cents}`).sort()
  const check = createHash('sha256').update(JSON.stringify([summary, targets])).digest('hex').slice(0, 16)
  return { summary, rows, writes, check }
}
