// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { rmSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LedgerRow, SteamSale } from '../src/shared/ledger'

// Possible Steam sales, end to end on the real app and database; only Steam's
// web answers are made up.
const dir = vi.hoisted(() => {
  const d = `${process.env.TMPDIR?.replace(/\/$/, '') ?? '/tmp'}/skinhq-steamsales-${process.pid}-${Math.random().toString(36).slice(2)}`
  process.env.DATA_DIR = d
  process.env.SKINHQ_SESSION_KEY = 'test-key-for-steam-sales-tests'
  return d
})

interface Listed {
  id: string
  asset: string
  price?: number
}
const fx = vi.hoisted(() => ({
  account: '765' as string | null,
  listings: [] as Listed[],
  total: null as number | null,
  eResult: 1,
  inventory: [] as string[],
  down: null as string | null,
  hold: null as Promise<void> | null,
  cancel: (async () => 200) as (id: string) => Promise<number>,
}))

const AK = 'AK-47 | Invented (Field-Tested)'

// A turn of the event loop, so the approval watcher cannot starve the test.
vi.mock('../src/server/sleep', () => ({ sleep: () => new Promise((resolve) => setImmediate(resolve)) }))
vi.mock('../src/server/steamWeb', async (original) => ({
  ...(await original<typeof import('../src/server/steamWeb')>()),
  steamId: () => fx.account,
  sessionId: () => 'sid',
  clearCookies: () => {
    fx.account = null
  },
  inventoryContents: async (context: string) => {
    if (context === fx.down) throw new Error('HTTP error 500')
    const ids = context === '2' ? [...fx.inventory] : []
    const hold = fx.hold
    fx.hold = null
    await hold
    return ids.map((assetid, pos) => ({ assetid, market_hash_name: AK, name: AK, marketable: true, tradable: true, pos }))
  },
  httpJson: async (_method: string, url: string) => {
    const cancel = /removelisting\/(\d+)/.exec(url)
    if (cancel) return { status: await fx.cancel(cancel[1]), body: {} }
    if (!url.includes('/market/actions')) return { status: 200, body: {} }
    const rgItems = fx.listings.map((l) => ({
      listing: { listingid: l.id, price: l.price, asset: { id: l.asset } },
      description: { market_hash_name: AK },
    }))
    return { status: 200, body: { data: { eResult: fx.eResult, cTotal: fx.total ?? rgItems.length, rgItems } } }
  },
}))

const { createApp } = await import('../src/server/app')
const db = await import('../src/server/db')
const { markPendingSell, refreshListings } = await import('../src/server/listings')
const { getInventory } = await import('../src/server/steam')
const { cancel, relist } = await import('../src/server/selling')

let server: Server
let base: string
let clock: number
/** Every step is a minute after the one before. */
const tick = () => vi.setSystemTime((clock += 60_000))

beforeAll(async () => {
  server = createApp().listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => {
  server.close()
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
  db.db.exec(
    'DELETE FROM ledger; DELETE FROM items; DELETE FROM my_listings; DELETE FROM gone_listings; DELETE FROM cancelled_listings; DELETE FROM csfloat_listings; DELETE FROM pending_listings',
  )
  Object.assign(fx, { account: '765', listings: [], total: null, eResult: 1, inventory: [], down: null, hold: null, cancel: async () => 200 })
  vi.useFakeTimers({ toFake: ['Date'] })
  clock = Date.parse('2026-12-10T10:00:00Z')
  tick()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
})

const post = (path: string, body: unknown) =>
  fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const answer = async (assetid: string, action: string, to?: number | null) => (await post('/api/ledger/steam-sale', { assetid, action, to })).status
const page = async () => (await (await fetch(`${base}/api/ledger`)).json()) as { rows: Array<LedgerRow & { link_ids?: number[] }>; steam_sales: SteamSale[] }
const asked = async () => (await page()).steam_sales.map((s) => s.assetid)
const add = async (over: Record<string, unknown> = {}): Promise<number> => {
  const res = await post('/api/ledger', { kind: 'item', name: AK, qty: 1, ...over })
  expect(res.status).toBe(200)
  return ((await res.json()) as { id: number }).id
}

const listings = async () => {
  tick()
  return refreshListings()
}
const inventory = async () => {
  tick()
  await getInventory()
}
/** Listed and seen as such: in the inventory read, then in the listings. */
async function listed(...ls: Listed[]): Promise<void> {
  fx.listings = ls.map((l) => ({ price: 1234, ...l }))
  fx.inventory = ls.map((l) => l.asset)
  await inventory()
  await listings()
  // A float of its own for each copy: 0.25 for '100', 0.35 for '200'.
  for (const l of ls) db.db.prepare('UPDATE items SET own_float = ? WHERE assetid = ?').run((Number(l.asset || 0) / 100 + 1.5) / 10, l.asset)
}
/** The listing and the item are gone, and both have been read. */
async function goes(...left: Listed[]): Promise<void> {
  fx.listings = left.map((l) => ({ price: 1234, ...l }))
  fx.inventory = left.map((l) => l.asset)
  await listings()
  await inventory()
}
const L = { id: '1', asset: '100' }

describe('a listing that is gone', () => {
  it('is asked about once a later inventory read misses the item, and goes on the list only on confirm', async () => {
    await listed(L)
    fx.listings = []
    fx.inventory = []
    await listings()
    expect(await asked()).toEqual([])
    await inventory()
    expect((await page()).steam_sales).toEqual([
      { assetid: '100', name: AK, float_value: 0.25, net_cents: 1234, sold_at: '2026-12-10', link_ids: [], hint_ids: [] },
    ])
    expect(db.listLedger()).toEqual([])
    expect(await answer('100', 'confirm')).toBe(200)
    expect(db.listLedger()).toMatchObject([
      { assetid: '100', float_value: 0.25, sold_cents: 1234, sold_on: 'Steam', sold_state: 'done', sold_ref: null, sold_at: '2026-12-10', bought_cents: null },
    ])
    expect(await answer('100', 'confirm')).toBe(404)
    expect(db.listLedger()).toHaveLength(1)
  })

  it('puts the sale on the row of that item, with or without a buy price', async () => {
    await listed(L, { id: '2', asset: '200' })
    const insert = (assetid: string, bought: number | null) =>
      db.insertLedger({
        kind: 'item', name: AK, assetid, float_value: null, qty: 1, bought_cents: bought, bought_usd_cents: null, bought_rate_source: null,
        bought_at: null, source: null, sold_cents: null, sold_usd_cents: null, sold_at: null, sold_on: null, sold_ref: null, sold_state: null,
        used: 0, notes: 'mine', origin: 'manual',
      })
    insert('100', 500)
    insert('200', null)
    await goes()
    expect(await answer('100', 'confirm')).toBe(200)
    expect(await answer('200', 'confirm')).toBe(200)
    expect(db.listLedger()).toMatchObject([
      { assetid: '100', bought_cents: 500, sold_cents: 1234, notes: 'mine' },
      { assetid: '200', bought_cents: null, sold_cents: 1234, notes: 'mine' },
    ])
  })

  it('finds the buy of a copy that came back under a new id, and lets you link another by hand', async () => {
    await listed(L, { id: '2', asset: '200' })
    const moved = await add({ float_value: 0.25, bought_cents: 700 })
    await goes({ id: '2', asset: '200' })
    expect(await answer('100', 'confirm')).toBe(200)
    expect(db.getLedger(moved)).toMatchObject({ assetid: '100', bought_cents: 700, sold_cents: 1234 })

    await goes()
    expect(await answer('200', 'confirm')).toBe(200)
    const buy = await add({ bought_cents: 800 })
    const sale = (await page()).rows.find((r) => r.assetid === '200')!
    expect(sale.link_ids).toEqual([buy])
    expect((await post('/api/ledger/link', { from: sale.id, to: buy })).status).toBe(200)
    expect(db.getLedger(buy)).toMatchObject({ assetid: '200', bought_cents: 800, sold_cents: 1234, sold_on: 'Steam', sold_ref: null })
  })

  it('takes several copies sold at once, as a dump does', async () => {
    await listed(L, { id: '2', asset: '200' }, { id: '3', asset: '300' })
    await goes()
    expect((await asked()).sort()).toEqual(['100', '200', '300'])
    // One confirmed Steam sale is no look-alike of the next.
    for (const id of ['100', '200', '300']) expect(await answer(id, 'confirm')).toBe(200)
    expect(db.listLedger()).toHaveLength(3)
  })

  it('has the last price of a listing that was listed again for less', async () => {
    await listed({ ...L, price: 2000 })
    await listed({ id: '9', asset: '100', price: 1500 })
    await goes()
    expect((await page()).steam_sales).toMatchObject([{ net_cents: 1500 }])
  })

  it('stays dismissed, until the item is listed again and goes again', async () => {
    await listed(L)
    await goes()
    expect(await answer('100', 'dismiss')).toBe(200)
    await inventory()
    expect(await asked()).toEqual([])
    expect(await answer('100', 'confirm')).toBe(404)
    expect(db.listLedger()).toEqual([])
    await listed({ id: '2', asset: '100' })
    await goes()
    expect(await asked()).toEqual(['100'])
  })

  it('is forgotten when the item is back: cancelled on Steam itself', async () => {
    await listed(L)
    fx.listings = []
    await listings()
    await inventory()
    expect(await asked()).toEqual([])
    fx.inventory = []
    await inventory()
    expect(await asked()).toEqual([])
  })

  it('is forgotten when the item turns up after all, when it is listed again, on CSFloat, or already sold on the list', async () => {
    await listed(L)
    await goes()
    fx.inventory = ['100']
    await inventory()
    fx.inventory = []
    await inventory()
    expect(await asked()).toEqual([])

    await listed(L)
    await goes()
    fx.listings = [{ id: '5', asset: '100', price: 1 }]
    await listings()
    fx.listings = []
    db.db.exec('DELETE FROM my_listings')
    expect(await asked()).toEqual([])

    await listed(L)
    await goes()
    db.upsertCsfloatListing({ assetid: '100', listing_id: '7', market_hash_name: AK, price_usd_cents: 100, state: 'sold' } as never)
    expect(await asked()).toEqual([])

    db.db.exec('DELETE FROM csfloat_listings')
    await listed(L)
    await goes()
    await add({ name: AK, sold_cents: 1 })
    db.db.prepare("UPDATE ledger SET assetid = '100', sold_ref = 'trade-1'").run()
    expect(await asked()).toEqual([])
  })

  it('only counts an inventory read that started after it went', async () => {
    await listed(L)
    let finish = () => {}
    fx.inventory = []
    fx.hold = new Promise<void>((resolve) => (finish = resolve))
    tick()
    const early = getInventory()
    fx.listings = []
    await listings()
    tick()
    finish()
    await early
    expect(await asked()).toEqual([])
    await inventory()
    expect(await asked()).toEqual(['100'])
  })

  it('is not fooled by one empty inventory answer', async () => {
    await listed(L)
    fx.listings = []
    await listings()
    let finish = () => {}
    fx.inventory = []
    fx.hold = new Promise<void>((resolve) => (finish = resolve))
    tick()
    const read = getInventory()
    fx.inventory = ['100'] // What the second read, after the empty one, finds.
    finish()
    await read
    expect(await asked()).toEqual([])
  })

  it('is remembered over a restart between the two reads', async () => {
    await listed(L)
    fx.listings = []
    fx.inventory = []
    await listings()
    vi.resetModules()
    const steam = await import('../src/server/steam')
    expect(steam.lastFullInventoryRead()).toBeNull()
    expect(await asked()).toEqual([])
    tick()
    await steam.getInventory()
    expect(await asked()).toEqual(['100'])
  })
})

describe('never a sale', () => {
  const none = async () => {
    fx.inventory = []
    await inventory()
    expect(await asked()).toEqual([])
  }

  it('a listing SkinHQ cancelled, also when Steam still showed it once more', async () => {
    await listed(L)
    expect(await cancel('1')).toEqual({ success: true })
    await listings() // Steam lags: the listing is still in its answer.
    fx.listings = []
    await listings()
    await none()
  })

  /** The item is back in the inventory: the cancel did go through. */
  const back = async () => {
    fx.inventory = ['100']
    await inventory()
    expect(await asked()).toEqual([])
  }

  it('a cancel whose answer was lost', async () => {
    await listed(L)
    fx.cancel = async () => {
      fx.listings = []
      throw new Error('timed out')
    }
    expect((await cancel('1')).success).toBe(false)
    await back()
  })

  it('a cancel whose answer and re-read were both lost', async () => {
    await listed(L)
    fx.cancel = async () => {
      fx.eResult = 21
      throw new Error('timed out')
    }
    expect((await cancel('1')).message).toMatch(/may still be listed/)
    fx.eResult = 1
    fx.listings = []
    await listings()
    await back()
  })

  it('a listings read while the cancel is on its way', async () => {
    await listed(L)
    fx.cancel = async () => {
      fx.listings = []
      await listings()
      return 200
    }
    await cancel('1')
    await none()
  })

  it('a relist', async () => {
    await listed(L)
    fx.cancel = async () => {
      fx.listings = []
      return 200
    }
    await relist('1', '100', 900)
    await listings()
    db.db.exec('DELETE FROM pending_listings')
    await none()
  })

  it('but a listing that had just sold when you cancelled it is asked about', async () => {
    await listed(L)
    fx.cancel = async () => {
      fx.listings = []
      return 400
    }
    expect((await cancel('1')).message).toMatch(/cancelled or sold/)
    fx.inventory = []
    await inventory()
    expect(await asked()).toEqual(['100'])
  })

  it('but a listing Steam refused to cancel can still sell', async () => {
    await listed(L)
    fx.cancel = async () => 400
    expect((await cancel('1')).message).toMatch(/still showed as listed/)
    await goes()
    expect(await asked()).toEqual(['100'])
  })

  it('after signing out, also into the same account', async () => {
    await listed(L)
    await post('/api/auth/logout', {})
    fx.account = '765'
    await goes()
    expect(await asked()).toEqual([])
  })

  it('another account, also one that takes over during a read', async () => {
    await listed(L)
    fx.account = '999'
    await goes()
    expect(await asked()).toEqual([])

    fx.account = '765'
    await listed(L)
    fx.listings = []
    tick()
    const read = refreshListings()
    fx.account = '999'
    await read
    await none()
  })

  it('not checked against the inventory of another account', async () => {
    await listed(L)
    fx.listings = []
    await listings()
    fx.account = '999'
    await none()
  })

  it('a read that failed or was cut off', async () => {
    await listed(L, { id: '2', asset: '200' })
    fx.eResult = 21
    fx.listings = []
    expect((await listings()).ok).toBe(false)
    expect(db.listMyListings()).toHaveLength(2)
    fx.eResult = 1
    fx.total = 3
    fx.listings = []
    await listings()
    fx.total = null
    await none()
  })

  it('a listing without an asset id or a price', async () => {
    await listed({ id: '1', asset: '' }, { id: '2', asset: '200', price: 0 })
    await goes()
    expect(await asked()).toEqual([])
  })

  it('without a whole inventory read', async () => {
    await listed(L)
    fx.listings = []
    fx.inventory = []
    await listings()
    fx.down = '16'
    await inventory()
    fx.down = '2'
    await expect(inventory()).rejects.toThrow()
    expect(await asked()).toEqual([])
  })
})

describe('a sell that sold before any read saw its listing', () => {
  const sell = async () => {
    await listed(L)
    db.db.exec('DELETE FROM my_listings')
    fx.listings = []
    markPendingSell({ assetid: '100', market_hash_name: AK, price_cents: 900 })
  }
  const expire = async () => {
    vi.setSystemTime((clock += 31 * 60_000))
    await vi.waitFor(() => expect(db.listPendingListings()).toEqual([]))
  }
  const read = async (...left: string[]) => {
    fx.inventory = left
    await inventory()
    return asked()
  }

  it('is asked about once it is no longer waited for and the item is gone', async () => {
    await sell()
    await expire()
    expect(await asked()).toEqual([])
    expect(await read()).toEqual(['100'])
    expect((await page()).steam_sales).toMatchObject([{ net_cents: 900, float_value: 0.25 }])
  })

  it('is not when the item is still there: the sell was rejected', async () => {
    await sell()
    await expire()
    expect(await read('100')).toEqual([])
  })

  it('is not when the sell was declined', async () => {
    await sell()
    db.setPendingListingState(['100'], 'declined')
    await expire()
    expect(await read()).toEqual([])
  })

  it('is not for another account, or after signing out', async () => {
    await sell()
    fx.account = '999'
    await expire()
    expect(await read()).toEqual([])

    fx.account = '765'
    await sell()
    await post('/api/auth/logout', {})
    fx.account = '765'
    await expire()
    expect(await read()).toEqual([])
  })

  it('still stops waiting when noting it fails', async () => {
    await sell()
    db.db.exec("CREATE TRIGGER boom_expire BEFORE INSERT ON gone_listings BEGIN SELECT RAISE(ABORT, 'boom'); END")
    try {
      await expire()
    } finally {
      db.db.exec('DROP TRIGGER boom_expire')
    }
  })
})

describe('a sale that may already be on the list', () => {
  const setup = async () => {
    await listed(L)
    const typed = await add({ float_value: 0.25, sold_cents: 1200, sold_at: '2026-12-09' })
    await goes()
    return typed
  }

  it('is offered as the same, and is never added a second time without saying', async () => {
    const typed = await setup()
    expect((await page()).steam_sales).toMatchObject([{ link_ids: [typed] }])
    expect(await answer('100', 'confirm')).toBe(409)
    expect(await answer('100', 'confirm', typed + 50)).toBe(409)
    expect(db.listLedger()).toHaveLength(1)
    expect(await answer('100', 'confirm', typed)).toBe(200)
    expect(db.listLedger()).toMatchObject([{ id: typed, assetid: '100', sold_cents: 1200, sold_at: '2026-12-09', sold_on: 'Steam', sold_ref: null }])
  })

  it('is offered for the same float under an older asset id', async () => {
    const typed = await setup()
    db.db.prepare("UPDATE ledger SET assetid = '55' WHERE id = ?").run(typed)
    expect((await page()).steam_sales).toMatchObject([{ link_ids: [typed] }])
    db.db.prepare('UPDATE ledger SET float_value = 0.5 WHERE id = ?').run(typed)
    expect((await page()).steam_sales).toMatchObject([{ link_ids: [] }])
  })

  it('can also be a sale of its own', async () => {
    await setup()
    expect(await answer('100', 'confirm', null)).toBe(200)
    expect(db.listLedger()).toHaveLength(2)
  })

  it('takes the buy of the item along onto it', async () => {
    await listed(L)
    const typed = await add({ sold_cents: 1234 })
    db.insertLedger({ ...db.getLedger(typed)!, assetid: '100', bought_cents: 600, sold_cents: null, sold_state: null })
    await goes()
    expect(await answer('100', 'confirm', typed)).toBe(200)
    expect(db.listLedger()).toMatchObject([{ id: typed, assetid: '100', bought_cents: 600, sold_cents: 1234 }])
  })

  it('refuses a malformed answer', async () => {
    for (const body of [{ assetid: 'x', action: 'confirm' }, { assetid: '1', action: 'sell' }, { assetid: '1', action: 'confirm', to: 'a' }]) {
      expect((await post('/api/ledger/steam-sale', body)).status).toBe(400)
    }
  })
})

describe('when this goes wrong', () => {
  const broken = async (table: string, run: () => Promise<void>) => {
    const name = `boom_${table}`
    db.db.exec(`CREATE TRIGGER ${name} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'boom'); END`)
    try {
      await run()
    } finally {
      db.db.exec(`DROP TRIGGER ${name}`)
    }
  }

  it('the listings are still refreshed', async () => {
    await listed(L)
    await broken('gone_listings', async () => {
      fx.listings = []
      expect(await listings()).toMatchObject({ ok: true, total: 0 })
      expect(db.listMyListings()).toEqual([])
    })
  })

  it('signing out still goes through', async () => {
    await listed(L)
    db.db.exec("CREATE TRIGGER boom_owner BEFORE UPDATE ON my_listings BEGIN SELECT RAISE(ABORT, 'boom'); END")
    try {
      expect((await post('/api/auth/logout', {})).status).toBe(200)
      expect(fx.account).toBeNull()
    } finally {
      db.db.exec('DROP TRIGGER boom_owner')
    }
  })

  it('the listings are refreshed without the table at all', async () => {
    db.db.exec('ALTER TABLE gone_listings RENAME TO gone_away')
    try {
      await listed(L)
      expect(db.listMyListings()).toHaveLength(1)
    } finally {
      db.db.exec('ALTER TABLE gone_away RENAME TO gone_listings')
    }
  })

  it('a cancel still goes through', async () => {
    await listed(L)
    await broken('cancelled_listings', async () => expect(await cancel('1')).toEqual({ success: true }))
  })

  it('the list and the inventory still load', async () => {
    db.db.exec('ALTER TABLE gone_listings RENAME TO gone_away')
    try {
      await inventory()
      expect((await page()).steam_sales).toEqual([])
    } finally {
      db.db.exec('ALTER TABLE gone_away RENAME TO gone_listings')
    }
  })
})
