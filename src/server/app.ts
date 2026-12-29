// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type Express } from 'express'
import { existsSync } from 'node:fs'
import path from 'node:path'
import * as steam from './steam'
import {
  deleteDeposit,
  deleteLedger,
  forgetListingsOwner,
  deletePurchase,
  getItem,
  getLedger,
  getPurchase,
  insertLedger,
  listDeposits,
  listItems,
  listLedger,
  listStrategies,
  saveDeposit,
  setStrategy,
  updateLedger,
  upsertPurchases,
  type ItemRow,
} from './db'
import type { LedgerRow } from '../shared/ledger'
import { fromMarket, linker, linkSale, nameKeys } from './csfloatSales'
import { answerSteamSale, steamSales } from './steamSales'
import { changeDeposits, dollarBuy, importEuros, saveImport, statusOf, totalsOf, type Euros } from './ledger'
import { resolveStrategy, STRATEGIES, strategyIndex, type Strategy } from '../shared/strategy'
import { refreshListings } from './listings'
import { cancel, refreshContexts, relist, sellAndTrack } from './selling'
import { dump, dumpRunning, parseDumpBody, quote } from './dump'
import { buildGrid, refreshItemPrices, refreshRefusal, sync } from './sync'
import { buildCompare } from './compare'
import { soldReference } from './sold'
import { cachedEurUsd, eurUsdRate, providers } from './price'
import { isNotFuture, isIsoDate, MAX_CSV_BYTES, MAX_NAME, MAX_NOTES, MAX_QTY, MAX_SOURCE, MAX_PAID_CENTS, planImport, readPurchaseRows } from './purchaseCsv'
import { delistOnCsfloat, isUsdPrice, listOnCsfloat } from './csfloatSelling'
import { isAllowedHost, isCrossSiteWrite, isSteamId, parseAllowedHosts } from './guard'

// Body fields: each answers the value to store (null when left out), or false when it isn't one.
const text = (v: unknown, max: number): string | null | false =>
  v == null ? null : typeof v === 'string' && v.trim().length <= max ? v.trim() || null : false
const cents = (v: unknown, min = 0): number | null | false =>
  v == null ? null : typeof v === 'number' && Number.isInteger(v) && v >= min && v <= MAX_PAID_CENTS ? v : false
const pastDate = (v: unknown): string | null | false => (v == null ? null : typeof v === 'string' && isIsoDate(v) && isNotFuture(v) ? v : false)
const isRowId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const DATE_RULE = 'a YYYY-MM-DD date that is not in the future'
const today = () => new Date().toISOString().slice(0, 10)

// Everything but the listener and the auto-sync timer, so tests can serve the
// routes on a random port (tests/app.test.ts).
export function createApp(): Express {
  const app = express()
  const allowedHosts = parseAllowedHosts(process.env.SKINHQ_ALLOWED_HOSTS)
  // The app has no login: a page that frames it could steer your clicks into it (clickjacking).
  app.use((_req, res, next) => {
    res.set('Content-Security-Policy', "frame-ancestors 'none'")
    next()
  })
  app.use((req, res, next) => {
    if (!isAllowedHost(req.get('host'), allowedHosts)) {
      res.status(421).type('text').send('Unknown host name. Add it to SKINHQ_ALLOWED_HOSTS to open SkinHQ through it.')
      return
    }
    next()
  })
  app.use('/api', (req, res, next) => {
    if (isCrossSiteWrite(req.method, (name) => req.get(name))) {
      res.status(403).json({ error: 'Cross-site or non-JSON write refused' })
      return
    }
    next()
  })
  // A 1 MB CSV grows when escaped into JSON. body-parser skips a body that is
  // already parsed, so this route's larger limit must come first.
  app.use('/api/purchases/import', express.json({ limit: '2mb' }))
  app.use(express.json())

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, version: '0.1.0' })
  })

  app.get('/api/auth/status', async (_req, res) => {
    // Re-probe only when the cached result is stale, so polling status never
    // hammers Steam while a dead session still auto-resolves.
    await steam.ensureSessionProbe()
    // The price sources ride along so Settings can list them while signed out.
    res.json({ ...steam.authStatus(), providers: providers.map((p) => p.name) })
  })

  app.post('/api/auth/login', async (req, res) => {
    const { accountName, password } = req.body as { accountName?: string; password?: string }
    if (!accountName || !password) {
      res.status(400).json({ error: 'accountName and password are required' })
      return
    }
    try {
      const step = await steam.login(accountName, password)
      if (step.status === 'ok') {
        res.json({ loggedIn: true, steamid: step.steamid })
        return
      }
      if (step.guard === 'approval') {
        res.json({ needsApproval: true })
        return
      }
      res.json({ needsCode: true, guard: step.guard, emaildomain: step.emaildomain })
    } catch (err) {
      res.status(401).json({ error: (err as Error).message })
    }
  })

  app.post('/api/auth/guard', async (req, res) => {
    const { code } = req.body as { code?: string }
    if (!code) {
      res.status(400).json({ error: 'code is required' })
      return
    }
    try {
      res.json(await steam.submitGuardCode(code.trim()))
    } catch (err) {
      res.status(401).json({ error: (err as Error).message })
    }
  })

  app.post('/api/auth/logout', (_req, res) => {
    try {
      forgetListingsOwner()
    } catch (err) {
      console.warn('[auth] could not forget whose listings these are:', (err as Error).message)
    }
    res.json(steam.logout())
  })

  app.get('/api/grid', (_req, res) => {
    res.json(buildGrid())
  })

  app.get('/api/compare', (req, res) => {
    const hash = typeof req.query.hash === 'string' ? req.query.hash : ''
    if (!hash) {
      res.status(400).json({ error: 'hash query param is required' })
      return
    }
    res.json({ compare: buildCompare(hash) })
  })

  app.get('/api/sold', (req, res) => {
    const { assetid } = req.query
    if (!isSteamId(assetid)) {
      res.status(400).json({ error: 'assetid query param (digits) is required' })
      return
    }
    res.json({ sold: soldReference(assetid) })
  })

  app.post('/api/sync', async (_req, res) => {
    // Answers once it runs: a full sync takes minutes, longer than a reverse proxy waits. The client polls the status.
    const started = (await sync.start()) != null
    res.json({ started, sync: sync.status() })
  })

  app.get('/api/sync/status', (_req, res) => {
    res.json(sync.status())
  })

  // Fresh prices for one item, on demand, stored like a sync would store them.
  // Only items in your inventory: this must not become a way to make the server
  // fetch arbitrary market pages.
  app.post('/api/price/refresh', async (req, res) => {
    const { hash } = req.body as { hash?: unknown }
    if (typeof hash !== 'string' || !hash) {
      res.status(400).json({ error: 'hash is required' })
      return
    }
    if (!listItems().some((i) => i.market_hash_name === hash)) {
      res.status(404).json({ error: 'not in your inventory' })
      return
    }
    const refusal = refreshRefusal(hash)
    if (refusal) {
      res.status(429).json({ error: refusal })
      return
    }
    const errors = await refreshItemPrices(hash)
    res.json({ compare: buildCompare(hash), errors })
  })

  // A dump checks eligibility once, then sells for up to ~30 s: no other sell meanwhile.
  app.post(['/api/sell', '/api/relist'], (_req, res, next) => {
    if (dumpRunning()) res.status(409).json({ error: 'a dump is running; try again when it finishes' })
    else next()
  })

  app.post('/api/sell', async (req, res) => {
    const { assetid, contextid, price } = req.body as { assetid?: unknown; contextid?: unknown; price?: unknown }
    if (!isSteamId(assetid) || (contextid != null && !isSteamId(contextid)) || typeof price !== 'number' || !Number.isInteger(price) || price <= 0) {
      res.status(400).json({ error: 'assetid and a whole, positive price in cents are required' })
      return
    }
    let result: steam.SellResult
    try {
      result = await sellAndTrack(assetid, contextid ?? undefined, price)
    } catch (err) {
      res.status(401).json({ error: (err as Error).message })
      return
    }
    res.json(result.success ? { ...result, pending: true } : result)
  })

  // Dump (sell into the highest buy orders): quote first, then dump with the quoted price.
  app.post('/api/dump/quote', async (req, res) => {
    const body = parseDumpBody(req.body, false)
    if (typeof body === 'string') {
      res.status(400).json({ error: body })
      return
    }
    try {
      const q = await quote(body.assetids)
      if ('status' in q) res.status(q.status).json({ error: q.error })
      else res.json(q)
    } catch (err) {
      res.status(502).json({ error: `could not read the buy orders: ${(err as Error).message}` })
    }
  })

  app.post('/api/dump', async (req, res) => {
    const body = parseDumpBody(req.body, true)
    if (typeof body === 'string') {
      res.status(400).json({ error: body })
      return
    }
    const r = await dump(body)
    if ('status' in r) res.status(r.status).json({ error: r.error })
    else res.json(r)
  })

  app.post('/api/relist', async (req, res) => {
    const { listingid, assetid, price } = req.body as { listingid?: unknown; assetid?: unknown; price?: unknown }
    if (!isSteamId(listingid) || !isSteamId(assetid) || typeof price !== 'number' || !Number.isInteger(price) || price <= 0) {
      res.status(400).json({ error: 'listingid, assetid and a whole, positive price in cents are required' })
      return
    }
    try {
      res.json(await relist(listingid, assetid, price))
    } catch (err) {
      // Only the cancel can throw here (no session), so nothing changed.
      res.status(401).json({ error: (err as Error).message })
    }
  })

  app.post('/api/cancel', async (req, res) => {
    const { listingid } = req.body as { listingid?: unknown }
    // Goes into the removelisting/<id>/ URL path, so digits only.
    if (!isSteamId(listingid)) {
      res.status(400).json({ error: 'a numeric listingid is required' })
      return
    }
    try {
      const result = await cancel(listingid)
      if (result.success) {
        void refreshListings()
        void refreshContexts()
      }
      res.json(result)
    } catch (err) {
      res.status(401).json({ error: (err as Error).message })
    }
  })

  // Selling on CSFloat. Only the asset id comes from the browser; the listing id comes from our own table.
  app.post('/api/csfloat/list', async (req, res) => {
    const { assetid, price_usd_cents, accept_below_floor_cents: accept } = req.body as Record<string, unknown>
    if (!isSteamId(assetid) || !isUsdPrice(price_usd_cents) || (accept != null && !isUsdPrice(accept))) {
      res.status(400).json({ error: 'assetid and price_usd_cents (whole US cents, 3 to 10000000) are required' })
      return
    }
    const r = await listOnCsfloat(assetid, price_usd_cents, accept ?? null)
    res.status(r.status).json(r.body)
  })

  app.post('/api/csfloat/delist', async (req, res) => {
    const { assetid } = req.body as { assetid?: unknown }
    if (!isSteamId(assetid)) {
      res.status(400).json({ error: 'a numeric assetid is required' })
      return
    }
    const r = await delistOnCsfloat(assetid)
    res.status(r.status).json(r.body)
  })

  // The row each add form made, by all that it sent (its `form` id with it): the
  // same again is a retry after a lost answer, and adds nothing. A changed form
  // adds a row: writing over the first one could undo what happened to it since.
  // shortcut: in memory, so a retry across a restart still adds twice; store the id when that happens.
  const addedRows = new Map<string, number>()
  const addedDeposits = new Map<string, number>()
  // The last buy price saved per item: that same save sent again is no conflict with itself.
  const lastSaves = new Map<string, { sent: string; version: string | null }>()

  // Set or clear (paid_cents: null) what you paid for one item. With
  // paid_usd_cents, paid_cents is optional: left out, the euros are worked out.
  // `seen` is the updated_at of the price (or notes) the form was opened on, null without one.
  app.post('/api/purchase', async (req, res) => {
    const { assetid, paid_cents, paid_usd_cents, paid_at, source, notes, seen } = req.body as Record<string, unknown>
    if (!isSteamId(assetid)) {
      res.status(400).json({ error: 'a numeric assetid is required' })
      return
    }
    const item = getItem(assetid)
    if (!item) {
      res.status(404).json({ error: 'not in your inventory' })
      return
    }
    // Saved over a newer purchase, a date or note added elsewhere would be gone.
    const version = () => listLedger().find((r) => r.assetid === assetid && (r.bought_cents != null || r.notes))?.updated_at ?? null
    const sent = JSON.stringify(req.body)
    const saved = () => {
      lastSaves.set(assetid, { sent, version: version() })
      res.json({ purchase: getPurchase(assetid) ?? null })
    }
    const stale = () => {
      const now = version()
      if (seen === undefined || now === seen) return false
      const last = lastSaves.get(assetid)
      if (last?.sent === sent && last.version === now) {
        saved()
        return true
      }
      res.status(409).json({ error: 'this buy price changed meanwhile: cancel and open it again' })
      return true
    }
    if (stale()) return
    if (paid_cents === null && paid_usd_cents == null) {
      deletePurchase(assetid)
      saved()
      return
    }
    const eur = cents(paid_cents)
    const usd = cents(paid_usd_cents)
    const date = pastDate(paid_at)
    const src = text(source, MAX_SOURCE)
    const note = text(notes, MAX_NOTES)
    if (eur === false || usd === false || (eur === null && usd === null)) {
      res.status(400).json({ error: 'paid_cents (or paid_usd_cents) must be whole cents from 0 to 10000000; paid_cents null clears' })
      return
    }
    if (date === false) {
      res.status(400).json({ error: `paid_at must be ${DATE_RULE}` })
      return
    }
    if (src === false || note === false) {
      res.status(400).json({ error: `source is at most ${MAX_SOURCE} characters and notes at most ${MAX_NOTES}` })
      return
    }
    let paid: Euros | null = null
    if (usd !== null) {
      const old = listLedger().find((r) => r.assetid === assetid)
      // A row without a price keeps its date when none is sent (upsertPurchases).
      const kept = old && old.bought_cents == null ? old.bought_at : null
      paid = await dollarBuy(usd, date ?? kept ?? old?.created_at.slice(0, 10) ?? today(), eur, old)
      // Again: the rate lookup takes a while.
      if (stale()) return
    }
    upsertPurchases([
      {
        assetid,
        market_hash_name: item.market_hash_name,
        float_value: item.own_float,
        paid_cents: paid?.cents ?? eur!,
        paid_usd_cents: usd,
        rate_source: paid?.source,
        paid_at: date,
        source: src,
        notes: note,
        origin: 'manual',
      },
    ])
    saved()
  })

  // The list shows also when the Steam questions can't be worked out.
  const suggestions = (rows: LedgerRow[], owned: ReadonlySet<string>) => {
    try {
      return steamSales(rows, owned)
    } catch (err) {
      console.warn('[ledger] could not list the possible Steam sales:', (err as Error).message)
      return []
    }
  }

  app.get('/api/ledger', (_req, res) => {
    void eurUsdRate() // for the next load: the list never waits on the ECB
    const owned = new Set(listItems().map((i) => i.assetid))
    const rows = listLedger()
    const items = listItems()
    const linked = new Set(rows.map((r) => r.assetid))
    const keyOf = nameKeys()
    const linksOf = linker(rows, owned)
    // What an unsold single item can be linked to: free copies of its name, any wear, and the one it has.
    const linkOptions = (r: LedgerRow) => {
      if (r.kind !== 'item' || r.qty !== 1 || r.sold_cents != null || r.used) return undefined
      const name = keyOf(r.name)
      const options = items
        .filter((i) => i.assetid === r.assetid || (!linked.has(i.assetid) && keyOf(i.market_hash_name) === name))
        .map((i) => ({ assetid: i.assetid, name: i.market_hash_name, float_value: i.own_float }))
      if (r.assetid && !owned.has(r.assetid)) options.push({ assetid: r.assetid, name: `${r.name}, not in your inventory now`, float_value: r.float_value })
      return options.length ? options : undefined
    }
    res.json({
      rows: rows.map((r) => {
        const links = fromMarket(r) ? linksOf(r) : undefined
        return {
          ...r,
          status: statusOf(r, owned),
          link_options: linkOptions(r),
          // The rows this market sale may be moved onto (/api/ledger/link), and those it looks like but can't take it.
          link_ids: links?.targets.map((t) => t.id),
          hint_ids: links?.hints.map((t) => t.id),
        }
      }),
      steam_sales: suggestions(rows, owned),
      totals: totalsOf(rows),
      deposits: listDeposits(),
      eur_usd: cachedEurUsd().rate,
    })
  })

  // Add a row, or (with id) replace everything the page can edit on it.
  app.post('/api/ledger', async (req, res) => {
    const body = req.body as Record<string, unknown>
    const { id, kind, qty, float_value: float = null, used = false } = body
    const bad = (error: string) => void res.status(400).json({ error })
    const name = text(body.name, MAX_NAME)
    const source = text(body.source, MAX_SOURCE)
    const soldOn = text(body.sold_on, MAX_SOURCE)
    const notes = text(body.notes, MAX_NOTES)
    const eur = cents(body.bought_cents)
    const usd = cents(body.bought_usd_cents)
    const sold = cents(body.sold_cents)
    const boughtAt = pastDate(body.bought_at)
    const soldAt = pastDate(body.sold_at)
    if (id !== undefined && !isRowId(id)) return bad('id must be a positive whole number')
    if (id !== undefined && typeof body.updated_at !== 'string') return bad('updated_at of the row you are changing is required')
    if (kind !== 'item' && kind !== 'consumable') return bad('kind must be item or consumable')
    if (!name) return bad(`a name of at most ${MAX_NAME} characters is required`)
    if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) return bad(`quantity must be 1 to ${MAX_QTY}`)
    if (float !== null && !(typeof float === 'number' && float >= 0 && float <= 1)) return bad('float must be a number from 0 to 1')
    if (typeof used !== 'boolean') return bad('used must be true or false')
    if (eur === false || usd === false || sold === false) return bad('amounts must be whole cents from 0 to 10000000')
    if (boughtAt === false || soldAt === false) return bad(`dates must be ${DATE_RULE}`)
    if (source === false || soldOn === false || notes === false) {
      return bad(`bought from and sold on are at most ${MAX_SOURCE} characters and notes at most ${MAX_NOTES}`)
    }
    if (sold === null && (soldAt || soldOn)) return bad('fill in what you got for it, or clear the date sold and sold on')
    if (sold !== null && used) return bad('an item is either sold or used, not both')

    const stored = id === undefined ? undefined : getLedger(id)
    const paid = usd === null ? null : await dollarBuy(usd, boughtAt ?? stored?.created_at.slice(0, 10) ?? today(), eur, stored)
    // Read again: the rate lookup takes a while.
    const old = id === undefined ? undefined : getLedger(id)
    if (id !== undefined && !old) {
      res.status(404).json({ error: 'this row no longer exists' })
      return
    }
    // The form holds the whole row: saved over a newer one, a sale recorded meanwhile would be gone.
    if (old && old.updated_at !== body.updated_at) {
      res.status(409).json({ error: 'this row changed meanwhile: close it and open it again' })
      return
    }
    // Left out: the row keeps what it is linked to.
    const assetid = body.assetid === undefined ? (old?.assetid ?? null) : (body.assetid as string | null)
    let item: ItemRow | undefined
    if (assetid !== (old?.assetid ?? null)) {
      if (!old || kind !== 'item' || sold !== null || used) return bad('only an item you have not sold or used can be linked')
      if (assetid !== null) {
        item = isSteamId(assetid) ? getItem(assetid) : undefined
        if (!item) return bad('that item is not in your inventory')
        if (listLedger().some((r) => r.id !== old.id && r.assetid === assetid)) {
          res.status(409).json({ error: 'another row on your list already has that item' })
          return
        }
      }
    }
    if (assetid && qty !== 1) return bad('this row is one item in your inventory: its quantity is 1')
    const row = {
      assetid,
      kind,
      name: item?.market_hash_name ?? name,
      float_value: item?.own_float ?? (float as number | null),
      qty,
      bought_cents: paid?.cents ?? eur,
      bought_usd_cents: usd,
      bought_rate_source: paid?.source ?? null,
      bought_at: boughtAt,
      source,
      sold_cents: sold,
      // Dollars of an automatic sale stay while its euros do.
      sold_usd_cents: old && old.sold_cents === sold ? old.sold_usd_cents : null,
      sold_at: soldAt,
      sold_on: soldOn,
      // A sale typed here is finished; one from a market keeps its own state.
      sold_state: sold === null && !old?.sold_ref ? null : (old?.sold_state ?? 'done'),
      used: used ? 1 : 0,
      notes,
      origin: 'manual',
    } as const
    if (id !== undefined) {
      updateLedger(id, row)
      res.json({ id })
      return
    }
    const sent = JSON.stringify(body)
    const before = addedRows.get(sent)
    const made = before !== undefined && getLedger(before) ? before : insertLedger(row)
    if (body.form) addedRows.set(sent, made)
    res.json({ id: made })
  })

  // Say what a CSFloat sale is: the same as another row (or the sale of that
  // buy), or (to: null) a separate sale.
  app.post('/api/ledger/link', (req, res) => {
    const { from, to } = req.body as { from?: unknown; to?: unknown }
    if (!isRowId(from) || (to !== null && !isRowId(to))) {
      res.status(400).json({ error: 'from must be a row id, and to a row id or null' })
      return
    }
    const rows = listLedger()
    const sale = rows.find((r) => r.id === from)
    const target = to === null ? null : rows.find((r) => r.id === to)
    if (!sale || target === undefined) {
      res.status(404).json({ error: 'this row no longer exists' })
      return
    }
    const owned = new Set(listItems().map((i) => i.assetid))
    const allowed = target ? linker(rows, owned)(sale).targets.includes(target) : sale.sold_state === 'probable'
    if (!allowed) {
      res.status(409).json({ error: 'these two cannot be linked (any more)' })
      return
    }
    linkSale(sale, target)
    res.json({ id: target?.id ?? sale.id })
  })

  // Answers "Sold on Steam for €x?" (see steamSales.ts).
  app.post('/api/ledger/steam-sale', (req, res) => {
    const { assetid, action, to } = req.body as { assetid?: unknown; action?: unknown; to?: unknown }
    if (!isSteamId(assetid) || (action !== 'confirm' && action !== 'dismiss') || (to !== undefined && to !== null && !isRowId(to))) {
      res.status(400).json({ error: 'assetid and action (confirm or dismiss) are required, and to is a row id or null' })
      return
    }
    const r = answerSteamSale(assetid, action, to)
    res.status(r.status).json(r.error ? { error: r.error } : { ok: true })
  })

  app.post('/api/ledger/delete', (req, res) => {
    const { id } = req.body as { id?: unknown }
    if (!isRowId(id)) {
      res.status(400).json({ error: 'id must be a positive whole number' })
      return
    }
    const row = getLedger(id)
    if (!row) {
      res.status(404).json({ error: 'this row no longer exists' })
      return
    }
    if (row.sold_ref) {
      res.status(409).json({ error: 'this sale comes from CSFloat; edit it instead' })
      return
    }
    deleteLedger(id)
    res.json({ deleted: true })
  })

  app.post('/api/deposits', async (req, res) => {
    const { id, deposited_at, eur_cents, usd_cents } = req.body as Record<string, unknown>
    const date = pastDate(deposited_at)
    const eur = cents(eur_cents, 1)
    const usd = cents(usd_cents, 1)
    if (id !== undefined && !isRowId(id)) {
      res.status(400).json({ error: 'id must be a positive whole number' })
      return
    }
    if (!date || !eur || !usd) {
      res.status(400).json({ error: `deposited_at must be ${DATE_RULE}; eur_cents and usd_cents whole cents from 1 to 10000000` })
      return
    }
    if (id !== undefined && !listDeposits().some((d) => d.id === id)) {
      res.status(404).json({ error: 'this deposit no longer exists' })
      return
    }
    await changeDeposits(() => {
      const sent = JSON.stringify(req.body)
      const before = addedDeposits.get(sent)
      if (id === undefined && listDeposits().some((d) => d.id === before)) return
      const made = saveDeposit({ id, deposited_at: date, eur_cents: eur, usd_cents: usd })
      if (id === undefined && req.body.form) addedDeposits.set(sent, made)
    })
    res.json({ saved: true })
  })

  app.post('/api/deposits/delete', async (req, res) => {
    const { id } = req.body as { id?: unknown }
    if (!isRowId(id)) {
      res.status(400).json({ error: 'id must be a positive whole number' })
      return
    }
    if (!listDeposits().some((d) => d.id === id)) {
      res.status(404).json({ error: 'this deposit no longer exists' })
      return
    }
    await changeDeposits(() => deleteDeposit(id))
    res.json({ deleted: true })
  })

  // Pick a strategy for one copy, or (all_copies) for every copy of the skin; null clears it.
  app.post('/api/strategy', (req, res) => {
    const { assetid, strategy, all_copies } = req.body as Record<string, unknown>
    if (!isSteamId(assetid)) {
      res.status(400).json({ error: 'a numeric assetid is required' })
      return
    }
    if (strategy !== null && !STRATEGIES.includes(strategy as Strategy)) {
      res.status(400).json({ error: `strategy must be one of ${STRATEGIES.join(', ')}, or null to clear` })
      return
    }
    if (all_copies !== undefined && typeof all_copies !== 'boolean') {
      res.status(400).json({ error: 'all_copies must be true or false' })
      return
    }
    const item = getItem(assetid)
    if (!item) {
      res.status(404).json({ error: 'not in your inventory' })
      return
    }
    const hash = item.market_hash_name
    setStrategy({ hash, assetid, strategy: strategy as Strategy | null, allCopies: all_copies ?? false })
    res.json(resolveStrategy(strategyIndex(listStrategies()), hash, assetid))
  })

  // Preview a CSV of buys and sales, or (commit: true) apply it. Both run the
  // same plan; a commit carries the preview's check and gets 409 when the plan
  // is no longer the same, and its choices for the rows the plan can't place.
  app.post('/api/purchases/import', async (req, res) => {
    const { csv, commit, expect, choices = {} } = req.body as { csv?: unknown; commit?: unknown; expect?: unknown; choices?: unknown }
    if (typeof csv !== 'string') {
      res.status(400).json({ error: 'csv must be the file as text' })
      return
    }
    if (Buffer.byteLength(csv) > MAX_CSV_BYTES) {
      res.status(413).json({ error: 'The file is larger than 1 MB.' })
      return
    }
    if (typeof choices !== 'object' || choices === null || Array.isArray(choices)) {
      res.status(400).json({ error: 'choices must map line numbers to a choice' })
      return
    }
    const read = readPurchaseRows(csv)
    if ('error' in read) {
      res.status(400).json({ error: read.error })
      return
    }
    const day = today()
    // Rates first: everything after this runs without a pause, so nothing changes under the plan.
    const euros = await importEuros(read.rows, day)
    const items = listItems()
    const synced = steam.lastFullInventoryRead() != null && items.length > 0
    const { writes, links, apply, ...plan } = planImport(read, items, listLedger(), { euros, synced, today: day })
    let written: typeof writes = []
    if (commit === true) {
      if (expect !== plan.check) {
        res.status(409).json({ error: 'Your inventory or list changed since the preview.' })
        return
      }
      const chosen = apply(choices as Record<string, unknown>)
      if (typeof chosen === 'string') {
        res.status(400).json({ error: chosen })
        return
      }
      written = [...writes, ...chosen]
      saveImport(written, links)
    }
    const saved = written.map((w) => ({ name: w.market_hash_name, updated: w.id != null }))
    res.json({ ...plan, links: links.length, saved, committed: written.length })
  })

  const distDir = path.resolve(process.cwd(), 'dist')
  app.use(express.static(distDir))
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api/')) {
      next()
      return
    }
    if (existsSync(path.join(distDir, 'index.html'))) {
      // By name within the folder: Express refuses a full path with a dot folder in it, like ~/.local.
      res.sendFile('index.html', { root: distDir })
      return
    }
    next()
  })

  // body-parser's own 413 is an HTML page; the client reads JSON errors.
  app.use((err: { type?: string }, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err.type !== 'entity.too.large') {
      next(err)
      return
    }
    res.status(413).json({ error: 'The request is too large.' })
  })
  return app
}
