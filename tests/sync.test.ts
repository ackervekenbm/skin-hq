// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { ItemRow, MyListingRow, PendingListingRow, PriceSnapshotRow, PurchaseRow, StrategyRow } from '../src/server/db'
import type { SoldReference, SoldView } from '../src/shared/sold'

const dbMock = vi.hoisted(() => ({
  insertPriceSnapshot: vi.fn(),
  prunePriceSnapshots: vi.fn(() => 0),
  latestPriceSnapshots: vi.fn(() => ({ byItem: new Map(), latestAt: null })),
  listItems: vi.fn(() => [] as ItemRow[]),
  listMyListings: vi.fn(() => [] as MyListingRow[]),
  listPurchases: vi.fn(() => [] as PurchaseRow[]),
  listLedger: vi.fn(() => []),
  listCsfloatListings: vi.fn(() => []),
  listStrategies: vi.fn(() => [] as StrategyRow[]),
  deleteMyListing: vi.fn(),
  replaceMyListings: vi.fn(),
  clearSession: vi.fn(),
  loadSession: vi.fn(() => undefined),
  saveSession: vi.fn(),
  upsertItems: vi.fn(),
}))

// sync.ts reaches listing state through listings.ts (single-flight refresh +
// pending rows); stub it so buildGrid can be exercised without Steam or SQLite.
const listingsMock = vi.hoisted(() => ({
  pendingByAssetId: vi.fn(() => new Map<string, PendingListingRow>()),
  pendingDeadlines: vi.fn(() => ({ checks_at: 'C', gives_up_at: 'G' })),
  refreshListings: vi.fn(async () => ({ ok: true as const, total: 0, confirmed: [] })),
}))

const soldMock = vi.hoisted(() => ({ soldViews: vi.fn(() => new Map<string, SoldView>()) }))

vi.mock('../src/server/db', () => dbMock)
vi.mock('../src/server/listings', () => listingsMock)
vi.mock('../src/server/sold', async (original) => ({ ...(await original<object>()), ...soldMock }))

import { attachedItemHashes, buildGrid, enrichOwnStickers, makeListingLookup } from '../src/server/sync'

function steamSnapshot(overrides: Partial<PriceSnapshotRow> = {}): PriceSnapshotRow {
  return {
    id: 0,
    market_hash_name: 'x',
    provider: 'steam',
    lowest_cents: null,
    median_cents: null,
    volume: null,
    sell_count: null,
    buy_count: null,
    highest_buy_cents: null,
    float_value: null,
    paint_seed: null,
    stickers: null,
    had_error: 0,
    note: null,
    fetched_at: '2026-09-20T00:00:00Z',
    ...overrides,
  }
}

describe('attachedItemHashes', () => {
  it('collects mounted-charm market hashes, deduped across weapons', () => {
    const rows = [
      JSON.stringify({ stickers: [], keychains: [{ name: 'Gritty' }] }),
      JSON.stringify({ stickers: [], keychains: [{ name: 'Gritty' }] }),
      JSON.stringify({ stickers: [], keychains: [{ name: "Lil' No. 2" }] }),
    ]
    expect(attachedItemHashes(rows)).toEqual(["Charm | Gritty", "Charm | Lil' No. 2"])
  })

  it('skips null/malformed rows and charms without a name', () => {
    expect(attachedItemHashes([null, 'not json', JSON.stringify({ keychains: [{}] })])).toEqual([])
  })
})

describe('enrichOwnStickers', () => {
  it('decorates the charm keychain with venue worth, buy depth and volume', () => {
    const raw = JSON.stringify({ stickers: [], keychains: [{ stickerId: 7, slot: 5, pattern: 42, name: 'Gritty' }] })
    const steam = new Map<string, PriceSnapshotRow>()
    steam.set(
      'steam',
      steamSnapshot({
        lowest_cents: 32,
        median_cents: 30,
        highest_buy_cents: 28,
        buy_count: 9,
        volume: 41,
      }),
    )
    steam.set('csfloat', steamSnapshot({ provider: 'csfloat', lowest_cents: 26 }))
    const byItem = new Map<string, Map<string, PriceSnapshotRow>>([['Charm | Gritty', steam]])

    const out = JSON.parse(enrichOwnStickers(raw, byItem) ?? 'null') as {
      keychains: Array<Record<string, unknown>>
    }
    expect(out.keychains[0]).toMatchObject({
      name: 'Gritty',
      steam_cents: 32,
      steam_median_cents: 30,
      steam_buy_cents: 28,
      steam_buy_count: 9,
      steam_volume: 41,
      csfloat_cents: 26,
    })
  })

  it('leaves a charm with no snapshot untouched', () => {
    const raw = JSON.stringify({ stickers: [], keychains: [{ name: 'Nobody' }] })
    const out = JSON.parse(enrichOwnStickers(raw, new Map()) ?? 'null') as { keychains: Array<Record<string, unknown>> }
    expect(out.keychains[0]).toEqual({ name: 'Nobody' })
  })

  it('returns null for null input and the raw string for malformed JSON', () => {
    expect(enrichOwnStickers(null, new Map())).toBeNull()
    expect(enrichOwnStickers('not json {', new Map())).toBe('not json {')
  })
})

// ── Listing join ───────────────────────────────────────────────────────────
//
// The grid used to match owned items to listings on market_hash_name alone,
// which is wrong on any inventory with duplicates: listing one of six identical
// "Charm | Lil' SAS" marked all six as listed and left no way to cancel just
// one. assetid is the exact key; hash is only a fallback for rows whose assetid
// went stale.

describe('makeListingLookup', () => {
  it('matches by assetid, so duplicate items are told apart', () => {
    const find = makeListingLookup(
      [
        { listingid: 'L1', assetid: 'A1', market_hash_name: "Charm | Lil' SAS", price_cents: 500 },
        { listingid: 'L2', assetid: 'A2', market_hash_name: "Charm | Lil' SAS", price_cents: 700 },
      ],
      // We own several of these, so the name cannot identify one.
      new Map([["Charm | Lil' SAS", 6]]),
    )
    expect(find('A1', "Charm | Lil' SAS")?.listingid).toBe('L1')
    expect(find('A2', "Charm | Lil' SAS")?.listingid).toBe('L2')
    // A third, unlisted copy must not inherit a neighbour's listing.
    expect(find('A3', "Charm | Lil' SAS")).toBeNull()
  })

  it('falls back to the hash when we own a single copy and the row has no assetid', () => {
    const find = makeListingLookup([{ listingid: 'L1', assetid: '', market_hash_name: 'USP-S | Ticket to Hell', price_cents: 300 }])
    expect(find('ONLY', 'USP-S | Ticket to Hell')?.listingid).toBe('L1')
  })

  it("never gives an unlisted copy the listing of another asset, even when we only know of one copy", () => {
    const find = makeListingLookup([{ listingid: 'L-of-B', assetid: 'B', market_hash_name: 'X', price_cents: 100 }])
    expect(find('A', 'X')).toBeNull()
    expect(find('B', 'X')?.listingid).toBe('L-of-B')
  })

  it('refuses to guess between duplicates: an orphan row is dropped, not misattributed', () => {
    const find = makeListingLookup(
      [{ listingid: 'orphan', assetid: '', market_hash_name: "Charm | Lil' SAS", price_cents: 100 }],
      // We own six of them, so the name says nothing about which one this is.
      new Map([["Charm | Lil' SAS", 6]]),
    )
    expect(find("ANY", "Charm | Lil' SAS")).toBeNull()
  })

  it('still matches a duplicate by assetid even though the hash is ambiguous', () => {
    const find = makeListingLookup(
      [{ listingid: 'mine', assetid: 'A9', market_hash_name: "Charm | Lil' SAS", price_cents: 900 }],
      new Map([["Charm | Lil' SAS", 6]]),
    )
    expect(find('A9', "Charm | Lil' SAS")?.listingid).toBe('mine')
    expect(find('A8', "Charm | Lil' SAS")).toBeNull()
  })

  it('never lets the hash fallback override an assetid match', () => {
    const find = makeListingLookup([
      { listingid: 'orphan', assetid: '', market_hash_name: 'Charm | Lil SAS', price_cents: 100 },
      { listingid: 'mine', assetid: 'A9', market_hash_name: 'Charm | Lil SAS', price_cents: 900 },
    ])
    expect(find('A9', 'Charm | Lil SAS')?.listingid).toBe('mine')
  })

  it('prefers the cheapest listing for a hash fallback', () => {
    const find = makeListingLookup([
      { listingid: 'expensive', assetid: '', market_hash_name: 'X', price_cents: 900 },
      { listingid: 'cheap', assetid: '', market_hash_name: 'X', price_cents: 100 },
    ])
    expect(find('ONLY', 'X')?.listingid).toBe('cheap')
  })

  it('returns null for an item with no listing, and for unusable rows', () => {
    const find = makeListingLookup([{ listingid: 'L1', assetid: 'A1', market_hash_name: 'Y', price_cents: 1 }])
    expect(find('A2', 'Z')).toBeNull()
    expect(makeListingLookup([{ listingid: 'L1', assetid: '', market_hash_name: '', price_cents: null }])('A1', 'Y')).toBeNull()
  })

  it('does not mutate the caller\'s rows while picking the cheapest', () => {
    const rows = [
      { listingid: 'expensive', assetid: '', market_hash_name: 'X', price_cents: 900 },
      { listingid: 'cheap', assetid: '', market_hash_name: 'X', price_cents: 100 },
    ]
    makeListingLookup(rows)
    expect(rows.map((r) => r.listingid)).toEqual(['expensive', 'cheap'])
  })
})

// ── Pending sells ──────────────────────────────────────────────────────────
//
// Steam accepts a sell and then holds it until the sell is approved in the
// Steam Mobile app. Nothing exists on the market in between, so without an
// explicit record of that window the item kept looking sellable.

function itemRow(over: Partial<ItemRow> = {}): ItemRow {
  return {
    assetid: 'A1',
    appid: 730,
    contextid: '2',
    market_hash_name: 'AK-47 | Vulcan',
    name: 'AK-47 | Vulcan',
    type: 'Rifle',
    icon_url: 'icon',
    tradable: 1,
    marketable: 1,
    raw: '{}',
    own_float: null,
    own_seed: null,
    own_stickers: null,
    updated_at: '2026-09-25T00:00:00Z',
    ...over,
  }
}

function pendingRow(over: Partial<PendingListingRow> = {}): PendingListingRow {
  return {
    assetid: 'A1',
    market_hash_name: 'AK-47 | Vulcan',
    price_cents: 1250,
    state: 'awaiting',
    created_at: '2026-09-25T00:00:00Z',
    updated_at: '2026-09-25T00:00:00Z',
    ...over,
  }
}

describe('buildGrid price sources', () => {
  it('lists the providers it asks and hides rows of the ones it no longer asks', () => {
    // No CSFLOAT_API_KEY in tests, so Steam and the keyless Skinport are registered.
    dbMock.listItems.mockReturnValue([itemRow()])
    listingsMock.pendingByAssetId.mockReturnValue(new Map())
    const rows = new Map([
      ['steam', steamSnapshot({ lowest_cents: 100 })],
      ['csfloat', steamSnapshot({ provider: 'csfloat', lowest_cents: 90, fetched_at: '2026-09-21T00:00:00Z' })],
    ])
    dbMock.latestPriceSnapshots.mockReturnValue({ byItem: new Map([[itemRow().market_hash_name, rows]]), latestAt: null })
    const grid = buildGrid()
    expect(grid.providers).toEqual(['steam', 'skinport'])
    expect(Object.keys(grid.items[0].prices)).toEqual(['steam'])
    expect(grid.items[0].pricesSyncedAt).toBe('2026-09-20T00:00:00Z')
    dbMock.latestPriceSnapshots.mockReturnValue({ byItem: new Map(), latestAt: null })
  })
})

describe('buildGrid price age', () => {
  const ageOf = (...rows: PriceSnapshotRow[]) => {
    dbMock.listItems.mockReturnValue([itemRow({ assetid: 'A1' })])
    dbMock.latestPriceSnapshots.mockReturnValue({ byItem: new Map([['AK-47 | Vulcan', new Map(rows.map((r) => [r.provider, r]))]]), latestAt: null })
    const at = buildGrid().items[0].pricesSyncedAt
    dbMock.latestPriceSnapshots.mockReturnValue({ byItem: new Map(), latestAt: null })
    return at
  }
  const skinport = steamSnapshot({ provider: 'skinport', fetched_at: '2026-09-21T00:00:00Z' })

  it("is Steam's, also when another source was refreshed later", () => {
    expect(ageOf(steamSnapshot(), skinport)).toBe('2026-09-20T00:00:00Z')
  })

  it('never comes from a failed fetch', () => {
    expect(ageOf(steamSnapshot({ had_error: 1 }), skinport)).toBe('2026-09-21T00:00:00Z')
    expect(ageOf(steamSnapshot({ had_error: 1 }))).toBeNull()
  })
})

describe('buildGrid pending sells', () => {
  beforeEach(() => {
    dbMock.listItems.mockReturnValue([])
    dbMock.listMyListings.mockReturnValue([])
    listingsMock.pendingByAssetId.mockReturnValue(new Map())
  })

  it('surfaces a pending sell so the item stops offering itself for sale', () => {
    // Steam flips marketable off while it holds the sell, so the pending row is
    // the only thing keeping the item in the grid at all.
    dbMock.listItems.mockReturnValue([itemRow({ marketable: 0, contextid: '16' })])
    listingsMock.pendingByAssetId.mockReturnValue(new Map([['A1', pendingRow()]]))

    const grid = buildGrid()
    expect(grid.items).toHaveLength(1)
    expect(grid.items[0].pending).toEqual({ state: 'awaiting', price_cents: 1250, created_at: '2026-09-25T00:00:00Z', checks_at: 'C', gives_up_at: 'G' })
    expect(grid.items[0].listing).toBeNull()
    expect(grid.counts.pending).toBe(1)
  })

  it('keeps a rejected sell visible and counted', () => {
    dbMock.listItems.mockReturnValue([itemRow()])
    listingsMock.pendingByAssetId.mockReturnValue(new Map([['A1', pendingRow({ state: 'declined' })]]))

    const grid = buildGrid()
    expect(grid.items[0].pending?.state).toBe('declined')
    expect(grid.counts.pending).toBe(1)
  })

  it('clears the pending row once the listing exists, since the listing is the stronger fact', () => {
    dbMock.listItems.mockReturnValue([itemRow({ marketable: 0, contextid: '16' })])
    dbMock.listMyListings.mockReturnValue([
      { listingid: 'L1', assetid: 'A1', market_hash_name: 'AK-47 | Vulcan', price_cents: 1250, updated_at: '2026-09-25T00:00:00Z' },
    ])
    listingsMock.pendingByAssetId.mockReturnValue(new Map([['A1', pendingRow()]]))

    const grid = buildGrid()
    expect(grid.items[0].listing).toEqual({ listingid: 'L1', price_cents: 1250 })
    expect(grid.items[0].pending).toBeNull()
    expect(grid.counts.pending).toBe(0)
  })

  it('keeps a listed item in the grid even though Steam reports it unmarketable', () => {
    dbMock.listItems.mockReturnValue([itemRow({ marketable: 0, contextid: '16' })])
    dbMock.listMyListings.mockReturnValue([
      { listingid: 'L1', assetid: 'A1', market_hash_name: 'AK-47 | Vulcan', price_cents: 1250, updated_at: '2026-09-25T00:00:00Z' },
    ])

    const grid = buildGrid()
    expect(grid.items).toHaveLength(1)
    expect(grid.counts.marketable).toBe(1)
    expect(grid.counts.listed).toBe(1)
  })

  it('drops an item Steam will not sell and has no listing for', () => {
    dbMock.listItems.mockReturnValue([itemRow({ assetid: 'A2', marketable: 0 })])
    expect(buildGrid().items).toHaveLength(0)
  })

  it('shows and counts a CSFloat listing, and keeps its item visible', () => {
    dbMock.listItems.mockReturnValue([itemRow({ marketable: 0 })])
    dbMock.listCsfloatListings.mockReturnValueOnce([
      { assetid: 'A1', listing_id: '9', market_hash_name: 'AK-47 | Vulcan', price_usd_cents: 1234, state: 'listed', external: 1 },
    ] as never)
    const grid = buildGrid()
    expect(grid.items[0].csfloat).toEqual({ state: 'listed', price_usd_cents: 1234, listing_id: '9', external: true })
    expect(grid.counts.csfloat_listed).toBe(1)
    expect(grid.csfloat).toBeNull() // no CSFLOAT_API_KEY in this test
  })

  it('does not let one duplicate item mark its twins as listed', () => {
    // Three copies of the same market item, only one of them listed.
    const dupes = ['A1', 'A2', 'A3'].map((assetid) => itemRow({ assetid, marketable: 0, contextid: '16' }))
    dbMock.listItems.mockReturnValue(dupes)
    dbMock.listMyListings.mockReturnValue([
      { listingid: 'L1', assetid: 'A2', market_hash_name: 'AK-47 | Vulcan', price_cents: 1250, updated_at: '2026-09-25T00:00:00Z' },
    ])

    const grid = buildGrid()
    const byAsset = new Map(grid.items.map((i) => [i.assetid, i]))
    expect(grid.counts.listed).toBe(1)
    expect(byAsset.get('A2')?.listing).toEqual({ listingid: 'L1', price_cents: 1250 })
    // The twins are unmarketable in context 16 with no listing of their own, so
    // they leave the grid instead of inheriting the listed copy's state.
    expect(byAsset.has('A1')).toBe(false)
    expect(byAsset.has('A3')).toBe(false)
  })

  it('keeps sellable duplicates in the grid, and only marks the listed one', () => {
    const dupes = ['A1', 'A2', 'A3'].map((assetid) => itemRow({ assetid }))
    dbMock.listItems.mockReturnValue(dupes)
    dbMock.listMyListings.mockReturnValue([
      { listingid: 'L1', assetid: 'A2', market_hash_name: 'AK-47 | Vulcan', price_cents: 1250, updated_at: '2026-09-25T00:00:00Z' },
    ])

    const grid = buildGrid()
    const byAsset = new Map(grid.items.map((i) => [i.assetid, i]))
    expect(grid.items).toHaveLength(3)
    expect(byAsset.get('A2')?.listing?.listingid).toBe('L1')
    expect(byAsset.get('A1')?.listing).toBeNull()
    expect(byAsset.get('A3')?.listing).toBeNull()
  })

  it('matches a listing without an asset id by hash when the item is unique', () => {
    dbMock.listItems.mockReturnValue([itemRow({ assetid: 'A1', marketable: 0, contextid: '16' })])
    dbMock.listMyListings.mockReturnValue([
      { listingid: 'L1', assetid: '', market_hash_name: 'AK-47 | Vulcan', price_cents: 1250, updated_at: '2026-09-25T00:00:00Z' },
    ])

    const grid = buildGrid()
    expect(grid.items[0].listing).toEqual({ listingid: 'L1', price_cents: 1250 })
  })
})
describe('buildGrid order', () => {
  beforeEach(() => {
    dbMock.listMyListings.mockReturnValue([])
    listingsMock.pendingByAssetId.mockReturnValue(new Map())
  })

  it('keeps copies of one skin in the same order whatever order the db returns them in', () => {
    // listItems orders by updated_at, which every inventory sync rewrites.
    const copies = ['A3', 'A1', 'A2'].map((assetid) => itemRow({ assetid }))
    dbMock.listItems.mockReturnValue(copies)
    const first = buildGrid().items.map((i) => i.assetid)
    dbMock.listItems.mockReturnValue([...copies].reverse())
    expect(buildGrid().items.map((i) => i.assetid)).toEqual(first)
    expect(first).toEqual(['A1', 'A2', 'A3'])
  })
})

describe('buildGrid locked and never-sellable items', () => {
  beforeEach(() => {
    dbMock.listMyListings.mockReturnValue([])
    listingsMock.pendingByAssetId.mockReturnValue(new Map())
  })

  it('shows and counts a locked skin, and leaves out items that can never be sold', () => {
    dbMock.listItems.mockReturnValue([
      itemRow({ assetid: 'SELL', market_hash_name: 'AK-47 | Slate (Factory New)' }),
      itemRow({ assetid: 'LOCK', market_hash_name: 'AWP | Atheris (Field-Tested)', marketable: 0, raw: JSON.stringify({ unlocks_at: '2026-11-27T00:00:00.000Z' }) }),
      itemRow({ assetid: 'MEDAL', market_hash_name: '2026 Service Medal', marketable: 0, raw: '{}' }),
    ])
    const grid = buildGrid()
    expect(grid.items.map((i) => [i.assetid, i.unlocks_at])).toEqual([
      ['SELL', null],
      ['LOCK', '2026-11-27T00:00:00.000Z'],
    ])
    expect(grid.counts).toMatchObject({ inventory: 2, marketable: 1 })
  })

  it('adds purchases and a portfolio over the shown items, locked and listed ones included', () => {
    dbMock.listItems.mockReturnValue([
      itemRow({ assetid: 'SELL', market_hash_name: 'AK-47 | Slate (Factory New)' }),
      itemRow({ assetid: 'LOCK', market_hash_name: 'AWP | Atheris (Field-Tested)', marketable: 0, raw: JSON.stringify({ unlocks_at: '2026-11-27T00:00:00.000Z' }) }),
      itemRow({ assetid: 'MEDAL', market_hash_name: '2026 Service Medal', marketable: 0, raw: '{}' }),
    ])
    dbMock.latestPriceSnapshots.mockReturnValue({
      byItem: new Map([['AK-47 | Slate (Factory New)', new Map([['steam', steamSnapshot({ market_hash_name: 'AK-47 | Slate (Factory New)', lowest_cents: 1150 })]])]]),
      latestAt: null,
    })
    const bought = (assetid: string, paid_cents: number): PurchaseRow => ({
      assetid, market_hash_name: 'x', float_value: null, paid_cents, paid_at: '2026-03-04', source: 'Skinport', notes: null, origin: 'manual', updated_at: 'T',
    })
    dbMock.listPurchases.mockReturnValue([bought('SELL', 800), bought('LOCK', 500), bought('MEDAL', 99)])
    const grid = buildGrid()
    expect(grid.items.find((i) => i.assetid === 'SELL')?.purchase).toEqual({ paid_cents: 800, paid_at: '2026-03-04', source: 'Skinport', notes: null, updated_at: 'T' })
    // €11.50 on Steam nets €10.00; the locked AWP has no price, so its €5 is cost but not P&L; the medal is never shown.
    expect(grid.portfolio).toEqual({
      items: 2, valued: 1, steamNetCents: 1000, bestNetCents: 1000, withPurchase: 2, costCents: 1300, pnlCents: 200, pnlBasisCents: 800,
    })
    dbMock.listPurchases.mockReturnValue([])
    dbMock.latestPriceSnapshots.mockReturnValue({ byItem: new Map(), latestAt: null })
  })
})

describe('buildGrid sold reference', () => {
  const ref = (source: 'csfloat' | 'steam'): SoldReference => ({
    source, reference_cents: 1000, n: 5, n_eff: 3, confidence: 'medium', window_days: source === 'csfloat' ? 90 : 7, newest_at: null,
  })
  it('shows the primary reference, but only for items with CSFloat sales', () => {
    dbMock.listItems.mockReturnValue([itemRow({ assetid: 'BOTH' }), itemRow({ assetid: 'STEAM' }), itemRow({ assetid: 'NONE' })])
    soldMock.soldViews.mockReturnValue(
      new Map([
        ['BOTH', { csfloat: ref('csfloat'), steam: ref('steam'), primary: ref('csfloat'), recent: [] }],
        ['STEAM', { csfloat: null, steam: ref('steam'), primary: ref('steam'), recent: [] }],
      ]),
    )
    const sold = Object.fromEntries(buildGrid().items.map((i) => [i.assetid, i.sold?.source ?? null]))
    expect(sold).toEqual({ BOTH: 'csfloat', STEAM: null, NONE: null })
    expect(soldMock.soldViews).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ assetid: 'BOTH' })]))
    soldMock.soldViews.mockReturnValue(new Map())
  })
})
