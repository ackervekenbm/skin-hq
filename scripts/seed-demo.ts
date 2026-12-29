// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// Fills DATA_DIR with a made-up inventory for the README screenshots:
//   DATA_DIR=<folder> npx tsx scripts/seed-demo.ts
// Prices, floats and purchases are invented and belong to no account.
if (!process.env.DATA_DIR) throw new Error('Set DATA_DIR to an empty folder: this must never touch your own inventory')

// Loaded after the check above: importing it opens (and creates) the database.
const { db, insertLedger, insertPriceSnapshot, listItems, listLedger, replaceMyListings, setStrategy, upsertItems, upsertPurchases } = await import('../src/server/db')
if (listItems().length || listLedger().length) throw new Error(`${process.env.DATA_DIR} already holds an inventory or buys and sales: use an empty folder`)

const now = new Date()
const day = (ago: number) => new Date(now.getTime() - ago * 86_400_000).toISOString().slice(0, 10)

// [name, wear, rarity tag, rarity name, float, Steam cents, paid cents, tint]
const SKINS = [
  ['AK-47 | Redline', 'Field-Tested', 'Rarity_Legendary_Weapon', 'Classified', 0.1742, 3480, 2150, 'c0392b'],
  ['AWP | Asiimov', 'Battle-Scarred', 'Rarity_Ancient_Weapon', 'Covert', 0.4631, 11840, 9600, 'e67e22'],
  ['M4A1-S | Decimator', 'Minimal Wear', 'Rarity_Legendary_Weapon', 'Classified', 0.0912, 2260, 1890, '8e44ad'],
  ['USP-S | Cortex', 'Factory New', 'Rarity_Legendary_Weapon', 'Classified', 0.0381, 1190, 1420, 'd6336c'],
  ['Desert Eagle | Mecha Industries', 'Minimal Wear', 'Rarity_Legendary_Weapon', 'Classified', 0.1033, 1575, 980, '7f8c8d'],
  ['Glock-18 | Vogue', 'Field-Tested', 'Rarity_Legendary_Weapon', 'Classified', 0.2215, 415, 520, '16a085'],
  ['AK-47 | Slate', 'Minimal Wear', 'Rarity_Mythical_Weapon', 'Restricted', 0.1187, 640, 385, '34495e'],
  ['P250 | Asiimov', 'Field-Tested', 'Rarity_Mythical_Weapon', 'Restricted', 0.1904, 325, 210, 'f39c12'],
  ['MAC-10 | Disco Tech', 'Factory New', 'Rarity_Mythical_Weapon', 'Restricted', 0.0556, 890, 760, '9b59b6'],
  ['FAMAS | Mecha Industries', 'Minimal Wear', 'Rarity_Mythical_Weapon', 'Restricted', 0.0874, 560, 610, '95a5a6'],
] as const

const items = SKINS.map(([name, wear, tag, rarity, float], i) => ({
  assetid: String(9000000001 + i),
  appid: 730,
  contextid: '2',
  market_hash_name: `${name} (${wear})`,
  name: `${name} (${wear})`,
  type: `${rarity} Weapon`,
  icon_url: `demo-${SKINS[i][7]}`,
  tradable: 1,
  marketable: 1,
  raw: JSON.stringify({ tags: [{ category: 'Rarity', internal_name: tag, name: rarity }, { category: 'Exterior', internal_name: 'WearCategory', name: wear }] }),
  own_float: float,
  own_seed: 100 + i * 37,
  own_stickers: null,
  updated_at: now.toISOString(),
}))
upsertItems(items)

SKINS.forEach(([, , , , , steam], i) => {
  const market_hash_name = items[i].market_hash_name
  insertPriceSnapshot({ market_hash_name, provider: 'steam', lowest_cents: steam, median_cents: Math.round(steam * 1.02), volume: 40 + i * 13, sell_count: 120 + i * 31, buy_count: 900 + i * 77, highest_buy_cents: Math.round(steam * 0.93) })
  insertPriceSnapshot({ market_hash_name, provider: 'skinport', lowest_cents: Math.round(steam * 0.81), volume: 9 + i })
  insertPriceSnapshot({ market_hash_name, provider: 'csfloat', lowest_cents: Math.round(steam * 0.78), volume: 14 + i })
})
upsertPurchases(
  SKINS.map(([, , , , float, , paid], i) => ({ assetid: items[i].assetid, market_hash_name: items[i].market_hash_name, float_value: float, paid_cents: paid, paid_at: day(40 + i * 19), source: i % 2 ? 'CSFloat' : 'Skinport', notes: null, origin: 'manual' as const })),
)
replaceMyListings([{ listingid: '7001', assetid: items[4].assetid, market_hash_name: items[4].market_hash_name, price_cents: 1410, updated_at: now.toISOString() }])
setStrategy({ hash: items[1].market_hash_name, assetid: items[1].assetid, strategy: 'trader', allCopies: true })
setStrategy({ hash: items[5].market_hash_name, assetid: items[5].assetid, strategy: 'dump', allCopies: true })

const sold: Array<[string, number, number, number, number, string]> = [
  ['AWP | Neo-Noir (Field-Tested)', 0.2214, 2450, 3120, 21, 'CSFloat'],
  ['M4A4 | The Emperor (Minimal Wear)', 0.0987, 1640, 1530, 34, 'Steam'],
  ['Glock-18 | Water Elemental (Field-Tested)', 0.1841, 480, 690, 58, 'Steam'],
]
for (const [name, float_value, bought_cents, sold_cents, ago, sold_on] of sold) {
  insertLedger({
    kind: 'item', name, float_value, qty: 1, bought_cents, bought_usd_cents: null, bought_rate_source: null, bought_at: day(ago + 90), source: 'Skinport',
    sold_cents, sold_usd_cents: null, sold_at: day(ago), sold_on, sold_state: 'done', used: 0, notes: null, origin: 'manual',
  })
}
db.close()

// Makes this file a module, for the await above.
export {}
