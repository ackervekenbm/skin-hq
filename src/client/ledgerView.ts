// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// What the Buys & sales page shows of the rows: filters, search, order and the
// wording of amounts. Pure, so it is tested without a browser.

import { depositFor, eurAtDeposit, type Deposit, type ImportChoice, type ImportPreviewData, type PendingRow, type LedgerKind, type LedgerRow, type LedgerStatus, type RateSource, type SteamSale, isFree, NOT_BOUGHT } from '../shared/ledger'
import { wearBand } from '../shared/sold'
import type { Currency } from './Fields'
import { formatEuro, formatFloat, formatPnl, paidToCents } from './format'

export type ViewRow = LedgerRow & {
  status: LedgerStatus
  /** What the row can be linked to in your inventory. */
  link_options?: Array<{ assetid: string; name: string; float_value: number | null }>
  /** The rows this CSFloat sale may be moved onto: sales it may be, and unsold buys. */
  link_ids?: number[]
  /** Sales an unconfirmed one looks like but can't be moved onto: quantity rows, or other details. */
  hint_ids?: number[]
}

export type LedgerFilter = 'all' | 'owned' | 'sold' | 'consumables' | 'used' | 'check' | 'float'

// A wear, or a "Weapon | Skin" name that is not one of the kinds without a float.
const canHaveFloat = (name: string): boolean =>
  wearBand(name) != null ||
  (name.includes(' | ') && !/^(stattrak\S* )?(sticker|charm|music kit|patch|(sealed )?graffiti)\b/i.test(name))

export const hasNoFloat = (r: ViewRow): boolean => r.kind === 'item' && canHaveFloat(r.name) && !(r.float_value != null && r.float_value > 0)

export const LEDGER_FILTERS: Array<{ id: LedgerFilter; label: string; match: (r: ViewRow) => boolean }> = [
  { id: 'all', label: 'All', match: () => true },
  { id: 'owned', label: 'Owned', match: (r) => r.status === 'owned' },
  { id: 'sold', label: 'Sold', match: (r) => r.status === 'sold' },
  { id: 'consumables', label: 'Consumables', match: (r) => r.kind === 'consumable' },
  { id: 'used', label: 'Used', match: (r) => r.status === 'used' },
  { id: 'check', label: 'To check', match: (r) => r.status === 'check' || r.sold_state === 'probable' },
  { id: 'float', label: 'Float missing', match: hasNoFloat },
]

export const STATUS_LABEL: Record<LedgerStatus, string> = {
  sold: 'Sold',
  used: 'Used',
  consumable: 'Consumable',
  owned: 'Owned',
  check: 'To check',
}

export const RATE_LABEL: Record<RateSource, string> = {
  manual: 'your euros',
  deposit: 'deposit rate',
  ecb: 'bank rate',
  estimate: 'estimate',
}

/** Sale minus buy; null unless both are known and the sale is sure. */
export const profitOf = (r: ViewRow): number | null =>
  r.sold_cents == null || r.bought_cents == null || r.sold_state === 'probable' ? null : r.sold_cents - r.bought_cents

export const dateOf = (r: ViewRow): string | null => r.sold_at ?? r.bought_at
export const whereOf = (r: ViewRow): string | null => r.sold_on ?? r.source

export type SortKey = 'item' | 'float' | 'bought' | 'sold' | 'profit' | 'date' | 'where'
export interface Sort {
  key: SortKey
  desc: boolean
}

const SORT_VALUE: Record<SortKey, (r: ViewRow) => string | number | null> = {
  item: (r) => r.name,
  float: (r) => r.float_value,
  bought: (r) => r.bought_cents,
  sold: (r) => r.sold_cents,
  profit: profitOf,
  date: dateOf,
  where: whereOf,
}

/** The rows of one filter and search, sorted. Rows without the sorted value come last either way. */
export function viewRows(rows: ViewRow[], filter: LedgerFilter, query: string, sort: Sort): ViewRow[] {
  const match = LEDGER_FILTERS.find((f) => f.id === filter)!.match
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const value = SORT_VALUE[sort.key]
  return rows
    .filter((r) => {
      if (!match(r)) return false
      const hay = [r.name, r.source, r.sold_on, r.notes].join(' ').toLowerCase()
      return words.every((w) => hay.includes(w))
    })
    .sort((a, b) => {
      const x = value(a)
      const y = value(b)
      if (x == null || y == null) return x == null ? (y == null ? b.id - a.id : 1) : -1
      const order = typeof x === 'number' ? x - (y as number) : x.localeCompare(y as string)
      return (sort.desc ? -order : order) || b.id - a.id
    })
}

/** The rows behind a sale's link_ids: the sales it may be, or (sold false) the unsold buys it may belong to. */
export function linkRows(row: ViewRow, rows: ViewRow[], sold: boolean): ViewRow[] {
  const ids = new Set(row.link_ids)
  return rows.filter((r) => ids.has(r.id) && (r.sold_cents != null) === sold)
}

/** What tells two rows of one item apart. */
export function linkLabel(r: ViewRow): string {
  return [
    r.sold_cents != null && `sold ${formatEuro(r.sold_cents)}${r.sold_at ? ` on ${formatDay(r.sold_at)}` : ''}`,
    isNotBought(r)
      ? 'not bought'
      : r.bought_cents != null && `bought ${formatEuro(r.bought_cents)}${r.bought_at ? ` on ${formatDay(r.bought_at)}` : ''}`,
    r.float_value ? `float ${formatFloat(r.float_value)}` : null,
    r.name,
    r.source && `from ${r.source}`,
    r.sold_on && `on ${r.sold_on}`,
    r.notes,
  ]
    .filter(Boolean)
    .join(' · ')
}

/** One label per row; rows that read the same are numbered. */
export function linkLabels(rows: ViewRow[]): string[] {
  const labels = rows.map(linkLabel)
  return labels.map((label, i) => {
    const alike = labels.filter((l) => l === label).length
    return alike > 1 ? `${label} (${labels.slice(0, i + 1).filter((l) => l === label).length} of ${alike})` : label
  })
}

/** A CSFloat sale the page still asks about. */
export const isUnconfirmed = (r: ViewRow): boolean => r.sold_state === 'probable' && r.sold_cents != null

/** An item that cost nothing: from a pass, a case, a trade-up or a drop. */
export const isNotBought = (r: ViewRow): boolean => r.kind === 'item' && isFree(r.bought_cents, r.bought_usd_cents)

export interface Answer {
  label: string
  url: '/api/ledger/link' | '/api/ledger/steam-sale'
  body: Record<string, unknown>
}

/** A sale that is not counted until you say what it is. */
export interface Question {
  /** `data-ask`: the row's id, or steam-<assetid>. */
  id: string
  name: string
  /** What screen readers call the question. */
  title: string
  float: number | null
  date: string | null
  cents: number
  market: 'on CSFloat' | 'asked on Steam'
  /** Sales that look like it but can't take it. */
  hints: ViewRow[]
  buttons: Answer[]
  /** One per sale on your list it may be: `full` tells them apart, `nth` numbers those that read the same. */
  same: Array<Answer & { row: ViewRow; full: string; nth: string | null }>
}

const sameAs = (rows: ViewRow[], answer: (r: ViewRow) => Omit<Answer, 'label'>): Question['same'] =>
  linkLabels(rows).map((full, i) => ({ ...answer(rows[i]), label: full, full, nth: /\((\d+ of \d+)\)$/.exec(full)?.[1] ?? null, row: rows[i] }))

/** CSFloat sales first, newest first, then the possible Steam sales. */
export function questionsOf(rows: ViewRow[], sales: SteamSale[]): Question[] {
  const csfloat = rows
    .filter(isUnconfirmed)
    .sort((a, b) => (b.sold_at ?? '').localeCompare(a.sold_at ?? '') || b.id - a.id)
    .map((r): Question => {
      const same = linkRows(r, rows, true)
      const link = (to: number | null) => ({ url: '/api/ledger/link' as const, body: { from: r.id, to } })
      return {
        id: String(r.id),
        name: r.name,
        title: `Which sale is ${r.name}${r.sold_at ? `, sold ${formatDay(r.sold_at)}` : ''}?`,
        float: r.float_value,
        date: r.sold_at,
        cents: r.sold_cents!,
        market: 'on CSFloat',
        hints: rows.filter((other) => r.hint_ids?.includes(other.id)),
        buttons: [{ label: same.length ? 'No, a separate sale' : 'Yes, count it', ...link(null) }],
        same: sameAs(same, (other) => link(other.id)),
      }
    })
  const steam = sales.map((s): Question => {
    const same = rows.filter((r) => s.link_ids.includes(r.id))
    const hints = rows.filter((r) => s.hint_ids.includes(r.id))
    // With a look-alike on the list, adding it says it is not that one.
    const separate = same.length > 0 || hints.length > 0
    const answer = (action: 'confirm' | 'dismiss', to?: number | null) => ({
      url: '/api/ledger/steam-sale' as const,
      body: { assetid: s.assetid, action, to },
    })
    const float = s.float_value ? `float ${formatFloat(s.float_value)}` : null
    return {
      id: `steam-${s.assetid}`,
      name: s.name,
      title: [s.name, float, `sold on Steam for ${formatEuro(s.net_cents)}?`].filter(Boolean).join(', '),
      float: s.float_value,
      date: s.sold_at,
      cents: s.net_cents,
      market: 'asked on Steam',
      hints,
      buttons: [
        { label: separate ? 'Dismiss' : 'No, dismiss', ...answer('dismiss') },
        { label: separate ? 'A separate sale' : 'Yes, add it', ...answer('confirm', separate ? null : undefined) },
      ],
      same: sameAs(same, (r) => answer('confirm', r.id)),
    }
  })
  return [...csfloat, ...steam]
}

/** An unknown amount is an en dash, never €0. */
export const euroOrDash = (cents: number | null): string => (cents == null ? '–' : formatEuro(cents))
export const signedEuro = (cents: number): string => formatPnl(cents, 0)
export const pnlClass = (cents: number): string => (cents < 0 ? 'pnl-neg' : 'pnl-pos')

/** Day first whatever the browser's language: "27 Nov 2026". */
export const formatDay = (iso: string): string =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

/** An ISO date the way it is typed: dd/mm/yyyy. */
export const typedDay = (iso: string): string => iso.split('-').reverse().join('/')

/** A typed date, day first and never swapped. `today` is the UTC day, as on the server. */
export function parseDay(text: string, today = new Date().toISOString().slice(0, 10)): { iso: string } | { error: string } {
  const t = text.trim()
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t)
  const m = iso
    ? [t, iso[3], iso[2], iso[1]]
    : (/^(\d{1,2})[/.\- ](\d{1,2})[/.\- ](\d{4}|\d{2})$/.exec(t) ?? /^(\d{2})(\d{2})(\d{4})$/.exec(t))
  if (!m) return { error: 'Type a date as day/month/year, like 27/11/2026.' }
  const [day, month] = [Number(m[1]), Number(m[2])]
  const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])
  const two = (n: number) => String(n).padStart(2, '0')
  if (month > 12 && day <= 12) return { error: `There is no month ${month}. The day goes first: ${two(month)}/${two(day)}/${year}.` }
  const value = `${String(year).padStart(4, '0')}-${two(month)}-${two(day)}`
  const date = new Date(`${value}T00:00:00Z`)
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) return { error: 'That date does not exist.' }
  return value > today ? { error: 'That day has not come yet.' } : { iso: value }
}

/** A typed amount in cents (€ or $, comma or dot); null when it isn't one. */
export const typedCents = (input: string): number | null => paidToCents(input.replace('$', ''))

/** What a dollar amount will roughly cost in euros: the deposit of that date, else today's rate. */
export function estimateEur(usdCents: number, date: string, deposits: Deposit[], eurUsd: number): { cents: number; from: 'deposit' | 'today' } {
  const deposit = depositFor(deposits, date)
  return deposit ? { cents: eurAtDeposit(usdCents, deposit), from: 'deposit' } : { cents: Math.round(usdCents / eurUsd), from: 'today' }
}

/** Switching to $ with an empty $ field: what was typed as euros was meant as dollars. */
export function switchCurrency<F extends { currency: Currency; usd: string; eur: string }>(f: F, currency: Currency): F {
  return currency === 'usd' && !f.usd.trim() ? { ...f, currency, usd: f.eur, eur: '' } : { ...f, currency }
}

export interface LedgerFields {
  name: string
  kind: LedgerKind
  qty: string
  float: string
  currency: Currency
  usd: string
  eur: string
  boughtAt: string
  source: string
  sold: string
  soldAt: string
  soldOn: string
  used: boolean
  notes: string
  /** '' is not linked. */
  assetid?: string
  /** "Didn't buy it": `got` (with 'Other': `other`) is then where it came from. The price fields keep what was typed. */
  notBought?: boolean
  got?: string
  other?: string
}

/** How the form opens: a price of 0 without dollars is an item you didn't buy. */
export function gotOf(cents?: number | null, usdCents?: number | null, source?: string | null): { notBought: boolean; got: string; other: string } {
  const notBought = isFree(cents, usdCents)
  const known = NOT_BOUGHT.includes(source ?? '')
  return { notBought, got: known ? source! : 'Other', other: known ? '' : (source ?? '') }
}

export const NOT_BOUGHT_HINT = 'Costs €0 here: a pass, a case or traded-up skins are on your list as their own spending.'

export const gotSource = (f: { got?: string; other?: string }): string => (f.got === 'Other' ? f.other : f.got) ?? ''

/** The body POST /api/ledger gets for what the form holds, or what is wrong with it. */
export function ledgerBody(f: LedgerFields, row: ViewRow | null): { error: string; field: string } | { body: Record<string, unknown> } {
  if (f.kind === 'item' && f.notBought) f = { ...f, currency: 'eur', eur: '0', source: gotSource(f) }
  // '' is "unknown" (null); anything else has to be an amount.
  const read = (text: string) => (text.trim() ? typedCents(text) : null)
  const bought = read(f.eur)
  const dollars = f.currency === 'usd' ? read(f.usd) : null
  const sold = read(f.sold)
  const float = f.float.trim() ? Number(f.float.trim().replace(',', '.')) : null
  if ((f.eur.trim() && bought == null) || (f.sold.trim() && sold == null) || (f.currency === 'usd' && f.usd.trim() && dollars == null)) {
    const field = f.eur.trim() && bought == null ? 'eur' : f.sold.trim() && sold == null ? 'sold' : 'usd'
    return { error: 'Type amounts like 12,50.', field }
  }
  if (f.currency === 'usd' && dollars == null && bought != null) return { error: 'Fill in the dollar amount, or switch to euro.', field: 'usd' }
  // Saving this would silently drop the price of a dollar buy.
  if (f.currency === 'eur' && bought == null && row?.bought_usd_cents != null) {
    return { error: 'Type the euro amount, or switch back to dollar.', field: 'eur' }
  }
  if (f.kind === 'item' && float != null && !(float >= 0 && float <= 1)) return { error: 'A float is a number between 0 and 1, like 0,1534.', field: 'float' }
  return {
    body: {
      id: row?.id,
      // The server refuses a save over a row that changed since it was loaded.
      updated_at: row?.updated_at,
      ...(f.assetid != null && f.assetid !== (row?.assetid ?? '') ? { assetid: f.assetid || null } : {}),
      kind: f.kind,
      name: f.name,
      qty: Number(f.qty),
      float_value: f.kind === 'item' ? float : null,
      bought_cents: bought,
      bought_usd_cents: dollars,
      bought_at: f.boughtAt || null,
      source: f.source,
      sold_cents: sold,
      sold_at: f.soldAt || null,
      sold_on: f.soldOn,
      used: f.used,
      notes: f.notes,
    },
  }
}

/** The import's select values per line: 'used', 'check', 'new', 'skip', 'a:<assetid>' or 'r:<row id>'. */
export type Picks = Record<number, string>

export const pickOf = (c: ImportChoice): string => (typeof c === 'string' ? c : 'row' in c ? `r:${c.row}` : `a:${c.assetid}`)

export const choiceOf = (pick: string): ImportChoice =>
  pick.startsWith('a:') ? { assetid: pick.slice(2) } : pick.startsWith('r:') ? { row: Number(pick.slice(2)) } : (pick as 'used' | 'check' | 'new' | 'skip')

/** A copy or a row one line has picked is off the others. */
export const isExclusive = (pick: string): boolean => pick.includes(':')

/** Fills the suggestions into the lines you have not picked for, never taking what another line has. */
export function acceptAll(preview: ImportPreviewData, picks: Picks): Picks {
  const out = { ...picks }
  const taken = new Set(Object.values(out))
  for (const c of preview.choices) {
    if (out[c.line] || !c.suggest) continue
    const pick = pickOf(c.suggest)
    if (isExclusive(pick) && taken.has(pick)) continue
    out[c.line] = pick
    taken.add(pick)
  }
  return out
}

/** Lines with one name and the same copies on offer are decided side by side, in file order. */
export function groupChoices(choices: PendingRow[]): PendingRow[][] {
  const groups = new Map<string, PendingRow[]>()
  for (const c of choices) {
    const key = JSON.stringify([c.name, c.same ? c.same.map((r) => r.id) : c.options.map((o) => o.assetid)])
    groups.set(key, [...(groups.get(key) ?? []), c])
  }
  return [...groups.values()]
}

/** What an import would do with the picks so far. */
export function importCounts(preview: ImportPreviewData, picks: Picks): { added: number; updated: number; skipped: number; toWrite: number } {
  const { summary } = preview
  let updated = summary.update + summary.override
  let toWrite = summary.new + updated
  let skipped = 0
  for (const c of preview.choices) {
    const pick = picks[c.line]
    if (!pick) continue
    if (pick === 'skip') {
      skipped++
      continue
    }
    toWrite++
    if (pick.startsWith('r:') || c.options.some((o) => `a:${o.assetid}` === pick && o.paid_cents != null)) updated++
  }
  return { added: toWrite - updated, updated, skipped, toWrite }
}

/** What the import says when a commit was refused and the preview was read again; `lost` are the lines whose pick is gone. */
export function refreshedMessage(reason: string, lost: number[] = []): string {
  const message = `${reason} The preview was refreshed: check it and import again.`
  if (!lost.length) return message
  const lines = lost.length === 1 ? `line ${lost[0]}` : `lines ${lost.slice(0, -1).join(', ')} and ${lost.at(-1)}`
  return `${message} Your choice for ${lines} no longer applies.`
}

/** The first field the browser would refuse, and what to say about it. */
export function firstInvalid(form: HTMLFormElement): { field: HTMLInputElement; text: string } | null {
  const field = form.querySelector<HTMLInputElement>('input:invalid:not(.date-native), select:invalid')
  return field && { field, text: `${field.getAttribute('aria-label') ?? field.labels?.[0]?.textContent}: ${field.validationMessage}` }
}
