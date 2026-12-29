// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { decryptSecret, encryptSecret } from './crypto'
import type { Strategy, StrategyRow } from '../shared/strategy'
import type { Deposit, LedgerRow, RateSource } from '../shared/ledger'

export type { StrategyRow }

const dataDir = path.resolve(process.env.DATA_DIR || path.resolve(process.cwd(), 'data'))
mkdirSync(dataDir, { recursive: true })

export const db = new Database(path.join(dataDir, 'skin-hq.db'))
db.pragma('journal_mode = WAL')

db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      account_name TEXT NOT NULL,
      steamid TEXT NOT NULL,
      cookies_enc TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS items (
      assetid TEXT PRIMARY KEY,
      appid INTEGER NOT NULL,
      contextid TEXT NOT NULL,
      market_hash_name TEXT NOT NULL,
      name TEXT,
      type TEXT,
      icon_url TEXT,
      tradable INTEGER NOT NULL,
      marketable INTEGER NOT NULL,
      raw TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS price_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      market_hash_name TEXT NOT NULL,
      provider TEXT NOT NULL,
      lowest_cents INTEGER,
      median_cents INTEGER,
      volume INTEGER,
      sell_count INTEGER,
      buy_count INTEGER,
      highest_buy_cents INTEGER,
      float_value REAL,
      paint_seed INTEGER,
      stickers TEXT,
      had_error INTEGER NOT NULL DEFAULT 0,
      note TEXT,
      fetched_at TEXT NOT NULL
    );
    -- fetched_at in the index turns latestPriceSnapshots' per-row MAX() into a
    -- lookup; without it the grid query grows with the square of the history
    -- (minutes after months of syncs). Replaces the (hash, provider) index.
    CREATE INDEX IF NOT EXISTS idx_price_snapshots_latest
      ON price_snapshots (market_hash_name, provider, fetched_at);
    DROP INDEX IF EXISTS idx_price_snapshots_hash;
    CREATE TABLE IF NOT EXISTS my_listings (
      listingid TEXT PRIMARY KEY,
      assetid TEXT,
      market_hash_name TEXT,
      price_cents INTEGER,
      appid INTEGER NOT NULL DEFAULT 730,
      updated_at TEXT NOT NULL
    );
    -- Steam listings that disappeared although SkinHQ did not cancel them: a
    -- possible sale the page asks about (steamSales.ts). checked_at is the start
    -- of the last full inventory read that no longer had the item.
    CREATE TABLE IF NOT EXISTS gone_listings (
      assetid TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      float_value REAL,
      net_cents INTEGER NOT NULL,
      steamid TEXT NOT NULL,
      gone_at TEXT NOT NULL,
      checked_at TEXT,
      dismissed INTEGER NOT NULL DEFAULT 0
    );
    -- Listings SkinHQ asked Steam to cancel: their disappearing is no sale.
    CREATE TABLE IF NOT EXISTS cancelled_listings (listingid TEXT PRIMARY KEY);
    -- Sell requests Steam has accepted but that have not become listings yet:
    -- Steam holds them until the sell is confirmed in the Steam Mobile app. The
    -- row is the app's memory of that in-between state, so the grid can say
    -- "awaiting approval" instead of pretending the item is still sellable.
    -- state: 'awaiting' while we have seen nothing, 'declined' once the asset
    -- is still marketable in the active context (the confirmation was rejected
    -- in the mobile app, or expired).
    CREATE TABLE IF NOT EXISTS pending_listings (
      assetid TEXT PRIMARY KEY,
      market_hash_name TEXT,
      price_cents INTEGER,
      state TEXT NOT NULL DEFAULT 'awaiting',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    -- Purchase prices of releases before the ledger (user_version 2), which
    -- copies them over once. Nothing else reads or writes it: it stays as what a
    -- rolled-back version shows.
    CREATE TABLE IF NOT EXISTS purchases (
      assetid TEXT PRIMARY KEY,
      market_hash_name TEXT NOT NULL,
      float_value REAL,
      paid_cents INTEGER NOT NULL CHECK (paid_cents >= 0),
      paid_at TEXT,
      source TEXT,
      notes TEXT,
      origin TEXT NOT NULL CHECK (origin IN ('import', 'manual')),
      updated_at TEXT NOT NULL
    );
    -- Individual sold listings from marketplaces that publish them (CSFloat), in
    -- EUR cents converted at fetch time. At most 100 per item (storeSales), kept
    -- 90 days by sold_at (pruneSales).
    CREATE TABLE IF NOT EXISTS sales (
      provider TEXT NOT NULL,
      sale_id TEXT NOT NULL,
      market_hash_name TEXT NOT NULL,
      sold_at TEXT NOT NULL,
      price_cents INTEGER NOT NULL,
      float_value REAL,
      paint_seed INTEGER,
      fetched_at TEXT NOT NULL,
      PRIMARY KEY (provider, sale_id)
    );
    CREATE INDEX IF NOT EXISTS idx_sales_hash ON sales (market_hash_name, sold_at);
    -- When each item's sales were last asked for, also when the answer was empty
    -- or failed, so a restart doesn't refetch everything.
    -- One row per asset that is being listed, listed, or sold and awaiting
    -- delivery on CSFloat. CSFloat listings stay in the Steam inventory, so this
    -- row is what stops a Steam sell of the same asset. Prices in USD cents (what
    -- the buyer pays). Deleted once a stall + trades read (or a successful
    -- delist) shows the listing is gone.
    CREATE TABLE IF NOT EXISTS csfloat_listings (
      assetid TEXT PRIMARY KEY,
      listing_id TEXT,
      market_hash_name TEXT,
      price_usd_cents INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('creating', 'listed', 'sold')),
      trade_id TEXT,
      trade_state TEXT,
      trade_url TEXT,
      sold_at TEXT,
      external INTEGER NOT NULL DEFAULT 0,
      seen_in_inventory INTEGER NOT NULL DEFAULT 0,
      misses INTEGER NOT NULL DEFAULT 0,
      conflict TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sales_fetches (
      provider TEXT NOT NULL,
      market_hash_name TEXT NOT NULL,
      fetched_at TEXT NOT NULL,
      PRIMARY KEY (provider, market_hash_name)
    );
    -- The strategy you picked (#15). assetid '' is the default for every copy of
    -- the skin; a row with an assetid overrides it. Never pruned: rows only come
    -- from clicks, and a row for an asset you no longer own is never read.
    CREATE TABLE IF NOT EXISTS strategies (
      market_hash_name TEXT NOT NULL,
      assetid TEXT NOT NULL DEFAULT '',
      strategy TEXT NOT NULL CHECK (strategy IN ('dump', 'premium', 'trader')),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (market_hash_name, assetid)
    );
  `)

  // Migrations for pre-P1-B databases: add the liquidity/float columns that
  // the original price_snapshots table did not have, plus the own-item float
  // columns on items. Idempotent. Only add nullable columns here, or a data
  // fix gated on PRAGMA user_version that runs once in a transaction (below):
  // a running install upgrades in place on start (tests/dbMigration.test.ts
  // opens an old-schema file and starts twice on it).
  const cols = (db.prepare('PRAGMA table_info(price_snapshots)').all() as Array<{ name: string }>).map((c) => c.name)
  const addCol = (name: string, ddl: string): void => {
    if (!cols.includes(name)) db.exec(`ALTER TABLE price_snapshots ADD COLUMN ${ddl}`)
  }
  addCol('highest_buy_cents', 'highest_buy_cents INTEGER')
  addCol('float_value', 'float_value REAL')
  addCol('paint_seed', 'paint_seed INTEGER')
  addCol('stickers', 'stickers TEXT')

  const itemCols = (db.prepare('PRAGMA table_info(items)').all() as Array<{ name: string }>).map((c) => c.name)
  const addItemCol = (name: string, ddl: string): void => {
    if (!itemCols.includes(name)) db.exec(`ALTER TABLE items ADD COLUMN ${ddl}`)
  }
  addItemCol('own_float', 'own_float REAL')
  addItemCol('own_seed', 'own_seed INTEGER')
  addItemCol('own_stickers', 'own_stickers TEXT')

  const listingCols = (db.prepare('PRAGMA table_info(my_listings)').all() as Array<{ name: string }>).map((c) => c.name)
  if (!listingCols.includes('steamid')) db.exec('ALTER TABLE my_listings ADD COLUMN steamid TEXT')

  const pendingCols = (db.prepare('PRAGMA table_info(pending_listings)').all() as Array<{ name: string }>).map((c) => c.name)
  if (!pendingCols.includes('steamid')) db.exec('ALTER TABLE pending_listings ADD COLUMN steamid TEXT')

  const sessionCols = (db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map((c) => c.name)
  if (!sessionCols.includes('refresh_enc')) db.exec('ALTER TABLE sessions ADD COLUMN refresh_enc TEXT')

  // Data fixes, each run once. 1: CSFloat snapshots held USD cents and nothing
  // marked them; prices are stored in EUR now, so drop them (each item's next
  // price pass, or a manual refresh, fetches them again in EUR).
  if ((db.pragma('user_version', { simple: true }) as number) < 1) {
    db.transaction(() => {
      db.prepare("DELETE FROM price_snapshots WHERE provider = 'csfloat'").run()
      db.pragma('user_version = 1')
    })()
  }

  // 2: the buys & sales list. `purchases` is copied into it once and then left
  // alone, as the copy a rolled-back version still reads.
  if ((db.pragma('user_version', { simple: true }) as number) < 2) {
    db.transaction(() => {
      db.exec(`
        -- One row per buy, with its sale on the same row. Amounts are totals for
        -- qty in EUR cents; NULL is unknown, 0 is free. A dollar buy keeps its
        -- dollars and says where the euros came from.
        CREATE TABLE ledger (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL DEFAULT 'item' CHECK (kind IN ('item', 'consumable')),
          name TEXT NOT NULL,
          assetid TEXT UNIQUE,
          float_value REAL,
          qty INTEGER NOT NULL DEFAULT 1 CHECK (qty >= 1),
          bought_cents INTEGER CHECK (bought_cents >= 0),
          bought_usd_cents INTEGER CHECK (bought_usd_cents >= 0),
          bought_rate_source TEXT CHECK (bought_rate_source IN ('manual', 'deposit', 'ecb', 'estimate')),
          bought_at TEXT,
          source TEXT,
          sold_cents INTEGER CHECK (sold_cents >= 0),
          sold_usd_cents INTEGER CHECK (sold_usd_cents >= 0),
          sold_at TEXT,
          sold_on TEXT,
          sold_ref TEXT UNIQUE,
          sold_state TEXT CHECK (sold_state IN ('open', 'done', 'probable')),
          used INTEGER NOT NULL DEFAULT 0 CHECK (used IN (0, 1)),
          notes TEXT,
          origin TEXT NOT NULL CHECK (origin IN ('import', 'manual', 'auto')),
          import_key TEXT UNIQUE,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK (assetid IS NULL OR qty = 1),
          CHECK ((bought_usd_cents IS NULL) = (bought_rate_source IS NULL))
        );
        -- What you sent to CSFloat and got in dollars: the rate of later buys.
        CREATE TABLE deposits (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          deposited_at TEXT NOT NULL,
          eur_cents INTEGER NOT NULL CHECK (eur_cents > 0),
          usd_cents INTEGER NOT NULL CHECK (usd_cents > 0)
        );
        INSERT INTO ledger (name, assetid, float_value, bought_cents, bought_at, source, notes, origin, created_at, updated_at)
          SELECT market_hash_name, assetid, float_value, paid_cents, paid_at, source, notes, origin, updated_at, updated_at FROM purchases;
      `)
      db.pragma('user_version = 2')
    })()
  }

// A save from the page names the row as it was (updated_at), so no write may
// leave that unchanged, two within one millisecond included.
db.exec(`CREATE TRIGGER IF NOT EXISTS ledger_touched AFTER UPDATE ON ledger WHEN NEW.updated_at <= OLD.updated_at
  BEGIN UPDATE ledger SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', OLD.updated_at, '+0.001 seconds') WHERE id = NEW.id; END`)

export interface StoredSession {
  accountName: string
  steamid: string
  cookies: string[]
  // Steam's long-lived refresh token: renews the cookies without a new sign-in.
  refreshToken?: string | null
}

export function saveSession(session: StoredSession): void {
  db.prepare(
    `INSERT INTO sessions (id, account_name, steamid, cookies_enc, refresh_enc, updated_at)
     VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       account_name = excluded.account_name,
       steamid = excluded.steamid,
       cookies_enc = excluded.cookies_enc,
       refresh_enc = excluded.refresh_enc,
       updated_at = excluded.updated_at`,
  ).run(
    session.accountName,
    session.steamid,
    encryptSecret(JSON.stringify(session.cookies)),
    session.refreshToken ? encryptSecret(session.refreshToken) : null,
    new Date().toISOString(),
  )
}

export function loadSession(): StoredSession | null {
  const row = db.prepare('SELECT account_name, steamid, cookies_enc, refresh_enc FROM sessions WHERE id = 1').get() as
    | { account_name: string; steamid: string; cookies_enc: string; refresh_enc: string | null }
    | undefined
  if (!row) return null
  try {
    return {
      accountName: row.account_name,
      steamid: row.steamid,
      cookies: JSON.parse(decryptSecret(row.cookies_enc)),
      refreshToken: row.refresh_enc ? decryptSecret(row.refresh_enc) : null,
    }
  } catch (err) {
    // Usually a changed SKINHQ_SESSION_KEY: start signed out instead of crashing.
    console.warn('[db] Stored session could not be decrypted, clearing', (err as Error).message)
    clearSession()
    return null
  }
}

export function clearSession(): void {
  db.prepare('DELETE FROM sessions WHERE id = 1').run()
}

export function upsertItems(items: ItemRow[]): void {
  const stmt = db.prepare(
    `INSERT INTO items (assetid, appid, contextid, market_hash_name, name, type, icon_url, tradable, marketable, raw, own_float, own_seed, own_stickers, updated_at)
     VALUES (@assetid, @appid, @contextid, @market_hash_name, @name, @type, @icon_url, @tradable, @marketable, @raw, @own_float, @own_seed, @own_stickers, @updated_at)
     ON CONFLICT(assetid) DO UPDATE SET
       -- contextid moves between 2 (active) and 16 (listed / on-market) as items
       -- get listed and cancelled, so it must be updated and not only inserted.
       -- Without this a cancelled item keeps its stale context, the grid reads it
       -- as unsellable, and the item vanishes from the UI until the next sync.
       contextid = excluded.contextid,
       market_hash_name = excluded.market_hash_name,
       name = excluded.name,
       type = excluded.type,
       icon_url = excluded.icon_url,
       tradable = excluded.tradable,
       marketable = excluded.marketable,
       raw = excluded.raw,
       -- Own-item floats come from a best-effort asset_properties pass. Keep the
       -- stored value when a sync has no float for this asset, otherwise one
       -- failed (or skipped) pass silently erases the whole inventory's floats.
       own_float = COALESCE(excluded.own_float, items.own_float),
       own_seed = COALESCE(excluded.own_seed, items.own_seed),
       own_stickers = COALESCE(excluded.own_stickers, items.own_stickers),
       updated_at = excluded.updated_at`,
  )
  const tx = db.transaction((rows: ItemRow[]) => rows.forEach((r) => stmt.run(r)))
  tx(items)
}

// Drop items that are no longer in the inventory (traded, consumed, sold), so
// the grid stops offering them. Assets with a pending sell or a listing row are
// kept: Steam can hide a pending sell from both contexts, and listings.ts owns
// those rows.
export function pruneItemsExcept(assetids: string[]): number {
  return db
    .prepare(
      `DELETE FROM items
       WHERE assetid NOT IN (SELECT value FROM json_each(?))
         AND assetid NOT IN (SELECT assetid FROM pending_listings)
         AND assetid NOT IN (SELECT assetid FROM my_listings WHERE assetid IS NOT NULL)`,
    )
    .run(JSON.stringify(assetids)).changes
}

export function listItems(): ItemRow[] {
  return db.prepare('SELECT * FROM items ORDER BY updated_at DESC').all() as ItemRow[]
}

export function getItem(assetid: string): ItemRow | undefined {
  return db.prepare('SELECT * FROM items WHERE assetid = ?').get(assetid) as ItemRow | undefined
}

export interface ItemRow {
  assetid: string
  appid: number
  contextid: string
  market_hash_name: string
  name: string | null
  type: string | null
  icon_url: string | null
  tradable: number
  marketable: number
  raw: string
  own_float: number | null
  own_seed: number | null
  own_stickers: string | null
  updated_at: string
}

export interface PriceSnapshotInput {
  market_hash_name: string
  provider: string
  lowest_cents?: number | null
  median_cents?: number | null
  volume?: number | null
  sell_count?: number | null
  buy_count?: number | null
  highest_buy_cents?: number | null
  float_value?: number | null
  paint_seed?: number | null
  stickers?: string | null
  had_error?: number
  note?: string | null
}

export interface PriceSnapshotRow extends PriceSnapshotInput {
  id: number
  fetched_at: string
}

export interface MyListingRow {
  listingid: string
  assetid: string
  market_hash_name: string
  price_cents: number | null
  updated_at: string
}

export function insertPriceSnapshot(input: PriceSnapshotInput): void {
  db.prepare(
    `INSERT INTO price_snapshots
       (market_hash_name, provider, lowest_cents, median_cents, volume, sell_count, buy_count, highest_buy_cents, float_value, paint_seed, stickers, had_error, note, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.market_hash_name,
    input.provider,
    input.lowest_cents ?? null,
    input.median_cents ?? null,
    input.volume ?? null,
    input.sell_count ?? null,
    input.buy_count ?? null,
    input.highest_buy_cents ?? null,
    input.float_value ?? null,
    input.paint_seed ?? null,
    input.stickers ?? null,
    input.had_error ?? 0,
    input.note ?? null,
    new Date().toISOString(),
  )
}

export const SNAPSHOT_HISTORY_DAYS = 90

// Keeps, per item and provider, the newest snapshot and the newest successful
// one (what the grid shows, see latestPriceSnapshots), plus the last successful
// one of each day for SNAPSHOT_HISTORY_DAYS (price history), and deletes the
// rest. Returns how many rows went.
export function prunePriceSnapshots(now = new Date()): number {
  const cutoff = new Date(now.getTime() - SNAPSHOT_HISTORY_DAYS * 86_400_000).toISOString()
  return db
    .prepare(
      `DELETE FROM price_snapshots WHERE id NOT IN (
         SELECT MAX(id) FROM price_snapshots GROUP BY market_hash_name, provider
         UNION
         SELECT MAX(id) FROM price_snapshots WHERE had_error = 0 GROUP BY market_hash_name, provider
         UNION
         SELECT MAX(id) FROM price_snapshots WHERE had_error = 0 AND fetched_at >= ?
           GROUP BY market_hash_name, provider, substr(fetched_at, 1, 10)
         UNION
         -- A Steam row whose priceoverview failed but orderbook answered has no
         -- median: keep the day's last row that has one (steamDailyMedians).
         SELECT MAX(id) FROM price_snapshots WHERE median_cents IS NOT NULL AND fetched_at >= ?
           GROUP BY market_hash_name, provider, substr(fetched_at, 1, 10)
       )`,
    )
    .run(cutoff, cutoff).changes
}

export interface SaleInput {
  sale_id: string
  /** ISO 8601 */
  sold_at: string
  price_cents: number
  float_value: number | null
  paint_seed: number | null
}

export interface SaleRow extends SaleInput {
  provider: string
  market_hash_name: string
}

/**
 * Adds one fetch's sales of an item (a sale already stored keeps its first
 * price), trims the item to its 100 newest sales and records the
 * fetch time, also for an empty or failed fetch.
 */
export function storeSales(provider: string, hash: string, rows: SaleInput[], now = new Date()): void {
  const at = now.toISOString()
  const insert = db.prepare(
    `INSERT OR IGNORE INTO sales (provider, sale_id, market_hash_name, sold_at, price_cents, float_value, paint_seed, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  db.transaction(() => {
    for (const r of rows) insert.run(provider, r.sale_id, hash, r.sold_at, r.price_cents, r.float_value, r.paint_seed, at)
    db.prepare(
      `DELETE FROM sales WHERE provider = ? AND market_hash_name = ? AND sale_id NOT IN (
         SELECT sale_id FROM sales WHERE provider = ? AND market_hash_name = ? ORDER BY sold_at DESC LIMIT ?)`,
    ).run(provider, hash, provider, hash, 100)
    db.prepare(
      `INSERT INTO sales_fetches (provider, market_hash_name, fetched_at) VALUES (?, ?, ?)
       ON CONFLICT(provider, market_hash_name) DO UPDATE SET fetched_at = excluded.fetched_at`,
    ).run(provider, hash, at)
  })()
}

/** When each item's sales were last fetched from `provider`. */
export function salesFetchedAt(provider: string): Map<string, string> {
  const rows = db.prepare('SELECT market_hash_name, fetched_at FROM sales_fetches WHERE provider = ?').all(provider) as Array<{
    market_hash_name: string
    fetched_at: string
  }>
  return new Map(rows.map((r) => [r.market_hash_name, r.fetched_at]))
}

/** Every stored sale since `since` (ISO), newest first. */
export function listSales(provider: string, since: string): SaleRow[] {
  return db
    .prepare(
      `SELECT provider, sale_id, market_hash_name, sold_at, price_cents, float_value, paint_seed
       FROM sales WHERE provider = ? AND sold_at >= ? ORDER BY sold_at DESC`,
    )
    .all(provider, since) as SaleRow[]
}

/** Deletes sales older than 90 days; returns how many went. */
export function pruneSales(now = new Date()): number {
  const cutoff = new Date(now.getTime() - 90 * 86_400_000).toISOString()
  return db.prepare('DELETE FROM sales WHERE sold_at < ?').run(cutoff).changes
}

export interface SteamDay {
  /** UTC 'YYYY-MM-DD' */
  day: string
  median_cents: number
  volume: number | null
}

/** Per item, Steam's 24 h sold median from the last snapshot of each UTC day since `since` (ISO) that has one, also when its order book was rate-limited. */
export function steamDailyMedians(since: string): Map<string, SteamDay[]> {
  const rows = db
    .prepare(
      `SELECT market_hash_name, substr(fetched_at, 1, 10) AS day, median_cents, volume FROM price_snapshots WHERE id IN (
         SELECT MAX(id) FROM price_snapshots
         WHERE provider = 'steam' AND median_cents IS NOT NULL AND fetched_at >= ?
         GROUP BY market_hash_name, substr(fetched_at, 1, 10))`,
    )
    .all(since) as Array<SteamDay & { market_hash_name: string }>
  const byHash = new Map<string, SteamDay[]>()
  for (const { market_hash_name, ...day } of rows) {
    const list = byHash.get(market_hash_name)
    if (list) list.push(day)
    else byHash.set(market_hash_name, [day])
  }
  return byHash
}

// Per item and provider: the newest successful snapshot, or the newest failed
// one when none ever succeeded. A failed fetch (429, network) must not hide the
// last good price, nor count as fresh for the sync. One indexed lookup per pair.
export const LATEST_SNAPSHOTS_SQL = `
  SELECT s.market_hash_name, s.provider, s.lowest_cents, s.median_cents, s.volume, s.sell_count, s.buy_count,
         s.highest_buy_cents, s.float_value, s.paint_seed, s.stickers, s.had_error, s.note, s.fetched_at
  FROM (SELECT DISTINCT market_hash_name AS h, provider AS p FROM price_snapshots) g
  JOIN price_snapshots s ON s.id = COALESCE(
    (SELECT id FROM price_snapshots WHERE market_hash_name = g.h AND provider = g.p AND had_error = 0
       ORDER BY fetched_at DESC LIMIT 1),
    (SELECT id FROM price_snapshots WHERE market_hash_name = g.h AND provider = g.p
       ORDER BY fetched_at DESC LIMIT 1))`

export function latestPriceSnapshots(): { byItem: Map<string, Map<string, PriceSnapshotRow>>; latestAt: string | null } {
  const rows = db.prepare(LATEST_SNAPSHOTS_SQL).all() as Array<Omit<PriceSnapshotRow, 'id'>>

  const byItem = new Map<string, Map<string, PriceSnapshotRow>>()
  let latestAt: string | null = null
  for (const r of rows) {
    let providers = byItem.get(r.market_hash_name)
    if (!providers) {
      providers = new Map()
      byItem.set(r.market_hash_name, providers)
    }
    const row = { ...r, id: 0 }
    providers.set(r.provider, row)
    if (!latestAt || r.fetched_at > latestAt) latestAt = r.fetched_at
  }
  return { byItem, latestAt }
}

/**
 * `steamid` is whose listings these are; null when that is not certain.
 * `complete` says Steam's whole list was read: only then, and only for the same
 * account as last time, is a listing that is missing remembered as gone.
 */
export function replaceMyListings(rows: MyListingRow[], steamid: string | null = null, complete = false): void {
  db.transaction(() => {
    // A savepoint of its own: failing here must not lose the new listings.
    try {
      if (steamid && complete) db.transaction(() => recordGoneListings(rows, steamid))()
    } catch (err) {
      console.warn('[listings] could not note the listings that are gone:', (err as Error).message)
    }
    db.prepare('DELETE FROM my_listings').run()
    const stmt = db.prepare(
      `INSERT OR REPLACE INTO my_listings (listingid, assetid, market_hash_name, price_cents, updated_at, steamid)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    for (const l of rows) stmt.run(l.listingid, l.assetid, l.market_hash_name, l.price_cents, l.updated_at, steamid)
    try {
      // Listed again: not sold after all.
      db.prepare('DELETE FROM gone_listings WHERE assetid IN (SELECT assetid FROM my_listings WHERE assetid IS NOT NULL)').run()
    } catch (err) {
      console.warn('[listings] could not drop the listings that are back:', (err as Error).message)
    }
  })()
}

function recordGoneListings(rows: MyListingRow[], steamid: string): void {
  const listings = new Set(rows.map((r) => r.listingid))
  const assets = new Set(rows.map((r) => r.assetid))
  const before = db
    .prepare('SELECT * FROM my_listings WHERE steamid = ? AND listingid NOT IN (SELECT listingid FROM cancelled_listings)')
    .all(steamid) as MyListingRow[]
  for (const l of before) {
    if (!l.assetid || !l.price_cents || listings.has(l.listingid) || assets.has(l.assetid)) continue
    addGoneListing(l.assetid, l.market_hash_name, l.price_cents, steamid)
  }
}

function addGoneListing(assetid: string, hash: string | null, netCents: number, steamid: string): void {
  // The float is taken now: the item is pruned by the next inventory read.
  const item = getItem(assetid)
  const name = hash || item?.market_hash_name
  if (!name) return
  db.prepare(
    `INSERT OR REPLACE INTO gone_listings (assetid, name, float_value, net_cents, steamid, gone_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(assetid, name, item?.own_float ?? null, netCents, steamid, new Date().toISOString())
}

/**
 * Drops sells that were never answered. An approved one may have sold before any
 * listings read saw it, so one of `steamid`'s still awaiting is remembered like a
 * gone listing; the inventory check drops it when the item is still there.
 */
export function expirePendingListings(assetids: string[], steamid: string | null): void {
  db.transaction(() => {
    try {
      if (steamid) {
        db.transaction(() => {
          const rows = db
            .prepare(
              `SELECT assetid, market_hash_name, price_cents FROM pending_listings
               WHERE state = 'awaiting' AND steamid = ? AND price_cents > 0 AND assetid IN (SELECT value FROM json_each(?))`,
            )
            .all(steamid, JSON.stringify(assetids)) as Array<{ assetid: string; market_hash_name: string | null; price_cents: number }>
          for (const p of rows) addGoneListing(p.assetid, p.market_hash_name, p.price_cents, steamid)
        })()
      }
    } catch (err) {
      console.warn('[listings] could not note the sells that may have sold:', (err as Error).message)
    }
    deletePendingListings(assetids)
  })()
}

export interface GoneListingRow {
  assetid: string
  name: string
  float_value: number | null
  net_cents: number
  gone_at: string
}

/** A full inventory read that started at `startedAt` has these assets: what it has is not sold, the rest is checked. */
export function checkGoneListings(startedAt: string, steamid: string, assetids: string[]): void {
  const ids = JSON.stringify(assetids)
  db.transaction(() => {
    db.prepare('DELETE FROM gone_listings WHERE gone_at < ? AND assetid IN (SELECT value FROM json_each(?))').run(startedAt, ids)
    // Those it had are gone from the table: the rest it did not have.
    db.prepare('UPDATE gone_listings SET checked_at = ? WHERE gone_at < ? AND steamid = ?').run(startedAt, startedAt, steamid)
  })()
}

/** The gone listings to ask about. One sold elsewhere or already on the list is forgotten here. */
export function listGoneListings(): GoneListingRow[] {
  db.prepare(
    `DELETE FROM gone_listings
     WHERE assetid IN (SELECT assetid FROM csfloat_listings)
        OR assetid IN (SELECT assetid FROM ledger WHERE assetid IS NOT NULL AND (sold_cents IS NOT NULL OR sold_ref IS NOT NULL))`,
  ).run()
  return db
    .prepare(
      `SELECT assetid, name, float_value, net_cents, gone_at FROM gone_listings
       WHERE checked_at IS NOT NULL AND dismissed = 0 AND assetid NOT IN (SELECT assetid FROM items)
       ORDER BY gone_at DESC, assetid`,
    )
    .all() as GoneListingRow[]
}

export function dismissGoneListing(assetid: string): void {
  db.prepare('UPDATE gone_listings SET dismissed = 1 WHERE assetid = ?').run(assetid)
}

export function deleteGoneListing(assetid: string): void {
  db.prepare('DELETE FROM gone_listings WHERE assetid = ?').run(assetid)
}

export function setListingCancelled(listingid: string, cancelled: boolean): void {
  db.prepare(
    cancelled ? 'INSERT OR IGNORE INTO cancelled_listings (listingid) VALUES (?)' : 'DELETE FROM cancelled_listings WHERE listingid = ?',
  ).run(listingid)
}

/** On sign-out: what the next read misses is not compared with these. */
export function forgetListingsOwner(): void {
  db.prepare('UPDATE my_listings SET steamid = NULL').run()
  db.prepare('UPDATE pending_listings SET steamid = NULL').run()
}

export function listMyListings(): MyListingRow[] {
  return db.prepare('SELECT * FROM my_listings').all() as MyListingRow[]
}

export function deleteMyListing(listingid: string): void {
  db.prepare('DELETE FROM my_listings WHERE listingid = ?').run(listingid)
}

export type PendingState = 'awaiting' | 'declined'

export interface PendingListingRow {
  assetid: string
  market_hash_name: string | null
  price_cents: number | null
  state: PendingState
  created_at: string
  updated_at: string
}

export function upsertPendingListing(row: {
  assetid: string
  market_hash_name: string | null
  price_cents: number | null
  /** The account that sent the sell; left out or null when unknown. */
  steamid?: string | null
}): void {
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO pending_listings (assetid, market_hash_name, price_cents, steamid, state, created_at, updated_at)
     VALUES (@assetid, @market_hash_name, @price_cents, @steamid, 'awaiting', @now, @now)
     ON CONFLICT(assetid) DO UPDATE SET
       market_hash_name = excluded.market_hash_name,
       price_cents = excluded.price_cents,
       steamid = excluded.steamid,
       state = 'awaiting',
       created_at = excluded.created_at,
       updated_at = excluded.updated_at`,
  ).run({ steamid: null, ...row, now })
}

export function listPendingListings(): PendingListingRow[] {
  return db.prepare('SELECT * FROM pending_listings ORDER BY created_at').all() as PendingListingRow[]
}

export function setPendingListingState(assetids: string[], state: PendingState): void {
  if (assetids.length === 0) return
  const stmt = db.prepare('UPDATE pending_listings SET state = ?, updated_at = ? WHERE assetid = ?')
  const now = new Date().toISOString()
  db.transaction(() => {
    for (const assetid of assetids) stmt.run(state, now, assetid)
  })()
}

export function deletePendingListings(assetids: string[]): void {
  if (assetids.length === 0) return
  const stmt = db.prepare('DELETE FROM pending_listings WHERE assetid = ?')
  db.transaction(() => {
    for (const assetid of assetids) stmt.run(assetid)
  })()
}
export interface PurchaseRow {
  assetid: string
  market_hash_name: string
  float_value: number | null
  paid_cents: number
  /** Set when you paid in US dollars; paid_cents is then what that cost in euros. */
  paid_usd_cents?: number | null
  rate_source?: RateSource | null
  /** 'YYYY-MM-DD' */
  paid_at: string | null
  source: string | null
  notes: string | null
  origin: 'import' | 'manual'
  updated_at: string
}

// The purchase functions are a view on the ledger: rows of an asset with a buy price.
const PURCHASES = `SELECT assetid, name AS market_hash_name, float_value, bought_cents AS paid_cents,
  bought_usd_cents AS paid_usd_cents, bought_rate_source AS rate_source, bought_at AS paid_at, source, notes, origin, updated_at
  FROM ledger WHERE assetid IS NOT NULL AND bought_cents IS NOT NULL`

export function listPurchases(): PurchaseRow[] {
  return db.prepare(PURCHASES).all() as PurchaseRow[]
}

export function getPurchase(assetid: string): PurchaseRow | undefined {
  return db.prepare(`${PURCHASES} AND assetid = ?`).get(assetid) as PurchaseRow | undefined
}

/**
 * Writes the buy fields only. A float the caller does not know keeps the stored
 * one. Stored dollars stay unless new ones come along or the euros changed.
 */
export function upsertPurchases(rows: Array<Omit<PurchaseRow, 'updated_at'>>): void {
  // Every SET expression reads the row as it was.
  const usd = (col: string) =>
    `${col} = CASE WHEN excluded.bought_usd_cents IS NOT NULL THEN excluded.${col} WHEN ledger.bought_cents IS excluded.bought_cents THEN ledger.${col} END`
  // A row without a price is not a purchase yet, so the caller never saw these: a blank one keeps them.
  const kept = (col: string) =>
    `${col} = CASE WHEN ledger.bought_cents IS NULL THEN COALESCE(excluded.${col}, ledger.${col}) ELSE excluded.${col} END`
  const stmt = db.prepare(
    `INSERT INTO ledger (assetid, name, float_value, bought_cents, bought_usd_cents, bought_rate_source, bought_at, source, notes, origin, created_at, updated_at)
     VALUES (@assetid, @market_hash_name, @float_value, @paid_cents, @paid_usd_cents, @rate_source, @paid_at, @source, @notes, @origin, @updated_at, @updated_at)
     ON CONFLICT(assetid) DO UPDATE SET
       name = excluded.name,
       float_value = COALESCE(excluded.float_value, ledger.float_value),
       ${usd('bought_usd_cents')},
       ${usd('bought_rate_source')},
       bought_cents = excluded.bought_cents,
       ${kept('bought_at')},
       ${kept('source')},
       ${kept('notes')},
       origin = excluded.origin,
       updated_at = excluded.updated_at`,
  )
  const updated_at = new Date().toISOString()
  db.transaction(() => {
    for (const r of rows) stmt.run({ ...r, paid_usd_cents: r.paid_usd_cents ?? null, rate_source: r.rate_source ?? null, updated_at })
  })()
}

/** Clears the buy. The row goes only when nothing else is on it: a sale, an import key or notes keep it. */
export function deletePurchase(assetid: string): void {
  db.transaction(() => {
    db.prepare(
      `UPDATE ledger SET bought_cents = NULL, bought_usd_cents = NULL, bought_rate_source = NULL, bought_at = NULL, source = NULL, updated_at = ?
       WHERE assetid = ?`,
    ).run(new Date().toISOString(), assetid)
    db.prepare(
      `DELETE FROM ledger WHERE assetid = ? AND sold_cents IS NULL AND sold_ref IS NULL AND import_key IS NULL AND notes IS NULL`,
    ).run(assetid)
  })()
}

/** The fields the buys & sales page edits. */
export type LedgerInput = Omit<LedgerRow, 'id' | 'assetid' | 'sold_ref' | 'import_key' | 'created_at' | 'updated_at'>

const LEDGER_COLUMNS = [
  'kind', 'name', 'float_value', 'qty', 'bought_cents', 'bought_usd_cents', 'bought_rate_source', 'bought_at', 'source',
  'sold_cents', 'sold_usd_cents', 'sold_at', 'sold_on', 'sold_state', 'used', 'notes', 'origin',
] as const

export function listLedger(): LedgerRow[] {
  return db.prepare('SELECT * FROM ledger ORDER BY id').all() as LedgerRow[]
}

export function getLedger(id: number): LedgerRow | undefined {
  return db.prepare('SELECT * FROM ledger WHERE id = ?').get(id) as LedgerRow | undefined
}

/** The columns only an import or a market sale sets; an update that leaves them out keeps them. */
type LedgerIdentity = Partial<Pick<LedgerRow, 'assetid' | 'import_key' | 'sold_ref'>>
const columnsOf = (row: LedgerIdentity) => [...LEDGER_COLUMNS, ...(['assetid', 'import_key', 'sold_ref'] as const).filter((c) => c in row)]

export function insertLedger(row: LedgerInput & LedgerIdentity): number {
  const now = new Date().toISOString()
  const cols = [...columnsOf(row), 'created_at', 'updated_at']
  return Number(
    db
      .prepare(`INSERT INTO ledger (${cols.join(', ')}) VALUES (${cols.map((c) => `@${c}`).join(', ')})`)
      .run({ ...row, created_at: now, updated_at: now }).lastInsertRowid,
  )
}

export function updateLedger(id: number, row: LedgerInput & LedgerIdentity): void {
  db.prepare(`UPDATE ledger SET ${columnsOf(row).map((c) => `${c} = @${c}`).join(', ')}, updated_at = @updated_at WHERE id = @id`).run({
    ...row,
    updated_at: new Date().toISOString(),
    id,
  })
}

export function setImportKey(id: number, importKey: string | null): void {
  db.prepare('UPDATE ledger SET import_key = ? WHERE id = ?').run(importKey, id)
}

export function setBoughtEur(id: number, cents: number, source: RateSource): void {
  db.prepare('UPDATE ledger SET bought_cents = ?, bought_rate_source = ?, updated_at = ? WHERE id = ?').run(
    cents,
    source,
    new Date().toISOString(),
    id,
  )
}

export function deleteLedger(id: number): void {
  db.prepare('DELETE FROM ledger WHERE id = ?').run(id)
}

export function listDeposits(): Deposit[] {
  return db.prepare('SELECT * FROM deposits ORDER BY deposited_at, id').all() as Deposit[]
}

/** Adds a deposit, or replaces the one with this id; returns its id. */
export function saveDeposit(d: Omit<Deposit, 'id'> & { id?: number }): number {
  const { lastInsertRowid } = db.prepare(
    `INSERT INTO deposits (id, deposited_at, eur_cents, usd_cents) VALUES (@id, @deposited_at, @eur_cents, @usd_cents)
     ON CONFLICT(id) DO UPDATE SET deposited_at = excluded.deposited_at, eur_cents = excluded.eur_cents, usd_cents = excluded.usd_cents`,
  ).run({ ...d, id: d.id ?? null })
  return d.id ?? Number(lastInsertRowid)
}

export function deleteDeposit(id: number): void {
  db.prepare('DELETE FROM deposits WHERE id = ?').run(id)
}

export interface CsfloatListingRow {
  assetid: string
  /** CSFloat's listing id, digits only; null while creating, or when CSFloat sent it as a JSON number. */
  listing_id: string | null
  market_hash_name: string | null
  price_usd_cents: number
  state: 'creating' | 'listed' | 'sold'
  trade_id: string | null
  trade_state: string | null
  trade_url: string | null
  sold_at: string | null
  /** 1 when the listing was found on the stall rather than made by SkinHQ. */
  external: number
  /** 1 when the asset was in `items` when the row was made: only then can it "leave" the inventory. */
  seen_in_inventory: number
  /** Successful stall reads that missed a 'creating' row. */
  misses: number
  /** Why this row needs you (a red to-do line), or null. */
  conflict: string | null
  created_at: string
  updated_at: string
}

export type CsfloatListingInput = Pick<CsfloatListingRow, 'assetid' | 'listing_id' | 'market_hash_name' | 'price_usd_cents' | 'state'> &
  Partial<Omit<CsfloatListingRow, 'updated_at'>>

export function listCsfloatListings(): CsfloatListingRow[] {
  return db.prepare('SELECT * FROM csfloat_listings ORDER BY created_at').all() as CsfloatListingRow[]
}

export function getCsfloatListing(assetid: string): CsfloatListingRow | undefined {
  return db.prepare('SELECT * FROM csfloat_listings WHERE assetid = ?').get(assetid) as CsfloatListingRow | undefined
}

/** Inserts or replaces a row (omitted fields reset to their defaults); an existing row keeps its created_at. */
export function upsertCsfloatListing(row: CsfloatListingInput): void {
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO csfloat_listings (assetid, listing_id, market_hash_name, price_usd_cents, state, trade_id, trade_state, trade_url, sold_at,
       external, seen_in_inventory, misses, conflict, created_at, updated_at)
     VALUES (@assetid, @listing_id, @market_hash_name, @price_usd_cents, @state, @trade_id, @trade_state, @trade_url, @sold_at,
       @external, @seen_in_inventory, @misses, @conflict, @created_at, @updated_at)
     ON CONFLICT(assetid) DO UPDATE SET
       listing_id = excluded.listing_id, market_hash_name = excluded.market_hash_name, price_usd_cents = excluded.price_usd_cents,
       state = excluded.state, trade_id = excluded.trade_id, trade_state = excluded.trade_state, trade_url = excluded.trade_url,
       sold_at = excluded.sold_at, external = excluded.external, seen_in_inventory = excluded.seen_in_inventory,
       misses = excluded.misses, conflict = excluded.conflict, updated_at = excluded.updated_at`,
  ).run({
    trade_id: null,
    trade_state: null,
    trade_url: null,
    sold_at: null,
    external: 0,
    seen_in_inventory: 0,
    misses: 0,
    conflict: null,
    created_at: now,
    ...row,
    updated_at: now,
  })
}

export function deleteCsfloatListings(assetids: string[]): void {
  const stmt = db.prepare('DELETE FROM csfloat_listings WHERE assetid = ?')
  db.transaction(() => {
    for (const assetid of assetids) stmt.run(assetid)
  })()
}

export function listStrategies(): StrategyRow[] {
  return db.prepare('SELECT * FROM strategies').all() as StrategyRow[]
}

/**
 * `allCopies`: the pick becomes the skin's default and every per-copy pick is
 * dropped (null clears the skin). Otherwise only this copy's own pick is set,
 * or dropped by null so the copy follows the skin again.
 */
export function setStrategy(input: { hash: string; assetid: string; strategy: Strategy | null; allCopies: boolean }): void {
  const { hash, assetid, strategy, allCopies } = input
  db.transaction(() => {
    if (allCopies) db.prepare('DELETE FROM strategies WHERE market_hash_name = ?').run(hash)
    else db.prepare('DELETE FROM strategies WHERE market_hash_name = ? AND assetid = ?').run(hash, assetid)
    if (strategy) {
      db.prepare('INSERT INTO strategies (market_hash_name, assetid, strategy, updated_at) VALUES (?, ?, ?, ?)').run(
        hash,
        allCopies ? '' : assetid,
        strategy,
        new Date().toISOString(),
      )
    }
  })()
}
