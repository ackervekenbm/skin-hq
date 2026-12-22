// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import express, { type Express } from 'express'
import { existsSync } from 'node:fs'
import path from 'node:path'
import * as steam from './steam'
import { deletePurchase, getItem, getPurchase, listItems, listPurchases, listStrategies, setStrategy, upsertPurchases } from './db'
import { resolveStrategy, STRATEGIES, strategyIndex, type Strategy } from '../shared/strategy'
import { forgetListing, refreshListings } from './listings'
import { relist, sellAndTrack } from './selling'
import { dump, dumpRunning, parseDumpBody, quote } from './dump'
import { buildGrid, refreshItemPrices, refreshRefusal, sync } from './sync'
import { buildCompare } from './compare'
import { soldReference } from './sold'
import { providers } from './price'
import { isNotFuture, isIsoDate, MAX_CSV_BYTES, MAX_NOTES, MAX_SOURCE, MAX_PAID_CENTS, planImport, readPurchaseRows } from './purchaseCsv'
import { delistOnCsfloat, isUsdPrice, listOnCsfloat } from './csfloatSelling'
import { isAllowedHost, isCrossSiteWrite, isSteamId, parseAllowedHosts } from './guard'

// Everything but the listener and the auto-sync timer, so tests can serve the
// routes on a random port (tests/app.test.ts).
export function createApp(): Express {
  const app = express()
  const allowedHosts = parseAllowedHosts(process.env.SKINHQ_ALLOWED_HOSTS)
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
    res.json(steam.logout())
  })

  app.get('/api/inventory', async (_req, res) => {
    try {
      res.json(await steam.getInventory())
    } catch (err) {
      res.status(401).json({ error: (err as Error).message })
    }
  })

  app.get('/api/items', (_req, res) => {
    res.json({ items: listItems() })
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

  app.get('/api/mylistings', async (_req, res) => {
    try {
      res.json(await steam.getMyListings())
    } catch (err) {
      res.status(401).json({ error: (err as Error).message })
    }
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
    let result: { success: boolean }
    try {
      result = await steam.cancelListing(listingid)
    } catch (err) {
      res.status(401).json({ error: (err as Error).message })
      return
    }
    if (!result.success) {
      res.json(result)
      return
    }
    // Stop showing it as listed straight away rather than after the next sync,
    // then reconcile against Steam to confirm it really is gone.
    forgetListing(listingid)
    void refreshListings()
    // The asset is back in the active inventory, but our cached row still says
    // context 16 / marketable=0, which would drop it out of the grid until the
    // next full sync. Re-read both contexts so it comes back immediately.
    void steam
      .refreshInventoryContexts()
      .then(() => undefined)
      .catch((err: Error) => console.warn('[inventory] post-cancel context refresh failed:', err.message))
    res.json(result)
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

  // Set or clear (paid_cents: null) what you paid for one item.
  app.post('/api/purchase', (req, res) => {
    const { assetid, paid_cents, paid_at, source, notes } = req.body as Record<string, unknown>
    if (!isSteamId(assetid)) {
      res.status(400).json({ error: 'a numeric assetid is required' })
      return
    }
    const item = getItem(assetid)
    if (!item) {
      res.status(404).json({ error: 'not in your inventory' })
      return
    }
    if (paid_cents === null) {
      deletePurchase(assetid)
      res.json({ purchase: null })
      return
    }
    const text = (v: unknown, max: number): string | null | false =>
      v == null ? null : typeof v === 'string' && v.trim().length <= max ? v.trim() || null : false
    const src = text(source, MAX_SOURCE)
    const note = text(notes, MAX_NOTES)
    if (typeof paid_cents !== 'number' || !Number.isInteger(paid_cents) || paid_cents < 0 || paid_cents > MAX_PAID_CENTS) {
      res.status(400).json({ error: 'paid_cents must be whole cents from 0 to 10000000, or null to clear' })
      return
    }
    if (paid_at != null && (typeof paid_at !== 'string' || !isIsoDate(paid_at) || !isNotFuture(paid_at))) {
      res.status(400).json({ error: 'paid_at must be a YYYY-MM-DD date that is not in the future' })
      return
    }
    if (src === false || note === false) {
      res.status(400).json({ error: `source is at most ${MAX_SOURCE} characters and notes at most ${MAX_NOTES}` })
      return
    }
    upsertPurchases([
      {
        assetid,
        market_hash_name: item.market_hash_name,
        float_value: item.own_float,
        paid_cents,
        paid_at: (paid_at as string | null | undefined) ?? null,
        source: src,
        notes: note,
        origin: 'manual',
      },
    ])
    res.json({ purchase: getPurchase(assetid) })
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

  // Preview a CSV of purchase prices, or (commit: true) apply it. Both run the
  // same plan; a commit carries the preview's check and gets 409 when the
  // inventory changed in between.
  app.post('/api/purchases/import', (req, res) => {
    const { csv, commit, expect } = req.body as { csv?: unknown; commit?: unknown; expect?: unknown }
    if (typeof csv !== 'string') {
      res.status(400).json({ error: 'csv must be the file as text' })
      return
    }
    if (Buffer.byteLength(csv) > MAX_CSV_BYTES) {
      res.status(413).json({ error: 'The file is larger than 1 MB.' })
      return
    }
    const read = readPurchaseRows(csv)
    if ('error' in read) {
      res.status(400).json({ error: read.error })
      return
    }
    const plan = planImport(read, listItems(), new Map(listPurchases().map((p) => [p.assetid, p])))
    if (commit === true) {
      if (expect !== plan.check) {
        res.status(409).json({ error: 'Your inventory changed since the preview. Preview the file again.' })
        return
      }
      upsertPurchases(plan.writes.map((w) => ({ ...w, origin: 'import' as const })))
    }
    res.json({ summary: plan.summary, rows: plan.rows, check: plan.check, committed: commit === true ? plan.writes.length : 0 })
  })

  const distDir = path.resolve(process.cwd(), 'dist')
  app.use(express.static(distDir))
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api/')) {
      next()
      return
    }
    const index = path.join(distDir, 'index.html')
    if (existsSync(index)) {
      res.sendFile(index)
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
