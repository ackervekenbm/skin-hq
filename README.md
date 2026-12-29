<h1 align="center">
  <img src="docs/banner.png" width="860" alt="SkinHQ: your CS2 inventory, priced and listed on the Steam Market, from one screen">
</h1>

<p align="center">
  A local, single-user listing workspace for your Counter-Strike 2 skins.
</p>

<p align="center">
  <a href="https://github.com/ackervekenbm/skin-hq/actions/workflows/ci.yml"><img src="https://github.com/ackervekenbm/skin-hq/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://github.com/ackervekenbm/skin-hq/actions/workflows/docker-build.yml"><img src="https://github.com/ackervekenbm/skin-hq/actions/workflows/docker-build.yml/badge.svg?branch=main" alt="Docker image"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--or--later-blue" alt="License: AGPL-3.0-or-later"></a>
  <a href="https://github.com/ackervekenbm/skin-hq/pkgs/container/skin-hq"><img src="https://img.shields.io/badge/image-ghcr.io-2496ED?logo=docker&logoColor=white" alt="Image on GHCR"></a>
</p>

SkinHQ pulls your Steam inventory, shows what your skins are really worth
(the Steam Market floor and order book next to the cash-out marketplaces
CSFloat and Skinport), and manages your Steam Market listings from one
screen.

Confirmations stay **semi-auto**: the app prepares listing changes, but you
confirm them on your phone in the Steam Mobile app. (A CSFloat listing goes live
without that step.) No automated 2FA, no maFile.

## Highlights

- 🎒 **Your whole inventory.** Every CS2 item you can sell, with name, icon, wear/float and market status, grouped by rarity or as a flat list.
- 🔎 **Search and filters.** Search by name, wear (also FN/MW/FT/WW/BS), rarity or attached sticker/charm, and show only sellable, listed, awaiting or locked items.
- 💶 **Price comparison.** Steam lowest price and volume, buy-order depth, and third-party listings net after fees, side by side, and what similar floats actually sold for.
- 📈 **Purchase prices and profit.** Import what you paid from your spreadsheet (CSV) or type it per item, and see your inventory's value, cost and profit or loss.
- 🧾 **Buys & sales.** One list of what you bought and sold, in euros, with dollar buys converted, and what you spent, received and made. Import your spreadsheet into it from a CSV.
- 🏷️ **Listing manager.** Sell, cancel and relist at a new price, or **Dump** into the highest buy order, then approve it in Steam Mobile.
- 🧭 **Strategies.** Mark a skin (or one copy) as Dump, Premium or Trader, filter on it, and get a Trader price that never goes under what you paid.
- ⚡ **Never waits on Steam.** Paced background syncs fill a local cache, so the screen opens instantly.
- 📱 **On your phone too.** Add it to your home screen and it opens full screen with its own icon.
- 🎨 **Four styles:** Onyx, Dusk, Ember and Blue. Pick one when you sign in, and change it later in **Settings**.
- 🔒 **Yours.** One SQLite file on your own machine. Your password is never stored, and your Steam session is encrypted with a key only you have.

## Screenshots

<table>
  <tr>
    <td align="center"><img src="docs/screenshots/inventory-phone.png" width="250" alt="The inventory on a phone: a skin with its Steam, CSFloat and Skinport prices"><br><sub>Inventory (Onyx)</sub></td>
    <td align="center"><img src="docs/screenshots/item-phone.png" width="250" alt="One skin on a phone: strategy, what you paid, profit and prices"><br><sub>One skin (Ember)</sub></td>
    <td align="center"><img src="docs/screenshots/ledger-phone.png" width="250" alt="Buys and sales on a phone: totals and a list of sold skins"><br><sub>Buys &amp; sales (Dusk)</sub></td>
  </tr>
</table>

<p align="center">
  <img src="docs/screenshots/inventory-desktop.png" width="900" alt="SkinHQ on a desktop: the inventory with prices per market, grouped by rarity">
</p>

## Quick start

You need **Docker**, a Steam account with CS2 items, and the **Steam Mobile**
app (for Steam Guard codes and confirmations).

```bash
echo "SKINHQ_SESSION_KEY=$(openssl rand -hex 32)" > skin-hq.env
docker run -d --name skin-hq -p 8090:3000 -v skin-hq-data:/app/data \
  --env-file skin-hq.env \
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \
  --restart unless-stopped --stop-timeout 300 ghcr.io/ackervekenbm/skin-hq:latest
```

Open <http://localhost:8090> and sign in with your Steam account name and
password, then approve the sign-in or enter the Steam Guard code from the
Steam Mobile app. The image
is public and built for `amd64` and `arm64`, so any 64-bit OS works.

Keep `skin-hq.env`: its key encrypts your stored Steam session, and a new
container needs the same key to use it. For Compose, OpenMediaVault and other setups, see
[Deployment](#deployment).

## Features in detail

<details>
<summary><strong>Inventory, search and filters</strong></summary>

- **Every CS2 item you can sell**, with name, icon, wear/float and market status. **Group by rarity** or switch to a **Flat list**.
- **Search** by name, wear (also FN/MW/FT/WW/BS), rarity or attached sticker/charm.
- **Filters** show all items but the locked ones, or only sellable, listed (on Steam or CSFloat), awaiting or locked items. A second filter shows only items with a given [strategy](#strategies), or none.
- **Locked items** (recently bought or traded) show when Steam lets you sell them.
- Items that can never be sold on the Market (medals, coins, default graffiti, storage units) are left out.

</details>

<details>
<summary><strong>Price comparison</strong></summary>

- Per item: the Steam lowest price and volume, buy-order depth, and third-party listings (net after each market's fee) from CSFloat and Skinport, side by side in euros. CSFloat's dollar prices are converted at the European Central Bank's daily rate. Skinport needs no key: its whole price list is fetched at most every 10 minutes. CSFloat is only asked once you set a CSFloat API key ([settings](docs/deploy/operations.md#settings)); Settings lists the price sources in use.
- Every card shows the CSFloat and Skinport floors under **Other markets**, with the **best net**: the most you'd receive after each market's seller fee, and where. The detail view says which market nets you more, and by how much. Steam proceeds stay in your Steam wallet; a cash-out marketplace pays real money.
- **Recently sold:** with a CSFloat key, cards of skins show **Sold ≈** what comparable items sold for on CSFloat in the last 90 days, where sales close to your float and recent sales count most, or Steam's 7-day median (all floats) when CSFloat has too few, and a **?** when there are only a few comparable sales. The detail view lists the newest sales (date, price, float, seed) next to Steam's median of the last 7 days, which covers all floats. Sales are fetched for up to 40 skins per sync, each at most once a day.
- **Refresh prices** in an item's detail view fetches that one item right away instead of waiting for the next sync (once every 30 s per item, and not while a sync is running, to stay under Steam's limits). It also fetches CSFloat's highest buy order, which the next sync clears again, and the item's CSFloat sales.

</details>

<details>
<summary><strong>Purchase prices and profit</strong></summary>

- Under the counts, one line shows your inventory's **value** (net after fees: on Steam, and at each item's best market), what it **cost** you, and your **profit or loss** (P&L) on the items that have both a price and a purchase price. Steam wallet money counts the same as cash. Items without a price are counted, never guessed.
- In an item's detail view you see what you paid, when and where, and its P&L against the market that nets the most. **Edit** sets the price, date, source and notes (**Didn't buy it** for a drop or a pass reward); **Clear price** removes it.
- **Buys & sales → Import** reads a CSV export of your spreadsheet (see [the CSV template](#purchase-price-csv)).
- **Edit** also takes a price in **US dollars**: SkinHQ keeps the dollars and works out the euros (see below).
- When you sell or trade an item away its purchase price stays on the [Buys & sales](#features-in-detail) page.

</details>

<details>
<summary><strong>Buys & sales</strong></summary>

- The **Buys & sales** page (top bar) lists every buy, with its sale on the same row: float, what you paid, what you got after fees, the profit, the date and where. Purchases of items in your inventory are on it already. It works without signing in to Steam.
- **Add** a buy or a sale by hand, also of things that are gone or were never in your inventory: passes, keys and other **consumables**, or items you used up (opened, applied or traded up). Amounts are totals for the quantity on the row. A price you don't know stays empty and shows as **–**; 0 means free.
- An unsold item without a link to your inventory can be linked when you edit it (**Item in your inventory**: free copies of that name, any wear), and unlinked the same way. For a row with a quantity above 1, lower it to 1 and the total to the price of one, and add the rest as separate rows.
- Filter on owned, sold, consumables, used, **to check** (not sold, not used, not found in your inventory; or a CSFloat sale to confirm) or **float missing** (skins without one; cases, stickers, charms and the like are left out), search, and sort on any column.
- Above the list: what you spent (on consumables and on used-up items too) and received (also without a buy price), the net, and the profit on sales where both prices are known.
- An item with a buy price of 0 shows as **Not bought**; where it came from (a pass, a case) is under **Where**. In the add and edit form, and in the item detail, **Didn't buy it** saves a price of 0 (no dollars) with where it came from: Armory Pass, Case, Trade-up, Drop or your own words.
- **Dollars:** everything is shown in euros, with the dollars underneath. The euros are the ones you typed; else the rate of your last **deposit** on or before the buy date; else the European Central Bank's rate of that date; else today's rate, marked **estimate**. A buy without a date uses the day you added it.
- **Import** (button next to **Add**) reads a CSV export of your spreadsheet: buys, sales and consumables (see [the CSV template](#purchase-price-csv)). Choose the file or drop it on the box. You first see the file's totals, to compare with your sheet, and only then import: **Decide** holds the lines that need your answer, **Ready** what the others would do (those matched by price and float apart), **Left out** the lines that can't be read and rows of an earlier import that the file no longer has.
  - **Always import the whole sheet**, not the new lines only. After an import your list is what counts: importing again only fills in what a row leaves empty (date, date sold, float, source, notes) and never changes a price or a sale you have on the list.
  - A row SkinHQ can't place on one item asks you to choose: one of your copies (float and wear), **used** (traded up, opened), **to check later** or skip. Each answer is a button; lines of one skin sit together, a copy taken by one line is struck through on the others, and **Next open line** takes you to what is left. When the sheet left StatTrak out, or added it, the other version is offered too, but never suggested. **Accept suggestions** fills in the ones it can suggest and leaves your picks alone; **used** is only suggested after your inventory has been read since SkinHQ started, so sync first. Items in a storage unit are not in your inventory.
  - A new or changed line with the name of a row already on your list asks whether it is the **same as** that row (which then gets what it was missing, such as the sale), a **new** row, or to be skipped. A changed amount is never written over a stored one: edit the row for that. Picking **same as** ties the row to that line, so the next import does not ask again; a skipped line asks again every time. A row you marked **Didn't buy it** is never given a price: a priced line for that item asks too. Only a row with the line's quantity can be the same: otherwise change the rows on your list and skip the line.
  - Price files from before still update the price of items you have, as they did. Rows of an earlier import that the file no longer has are listed and kept: an import never deletes.
- **Deposits** (button next to **Add**): what you sent to CSFloat in euros and got in dollars, newest first with the rate of each and the totals. Adding, changing or deleting one works out the dollar buys again, except where you typed the euros. Deposits are not counted as spending.
- **Dates** are shown and typed day first (27/11/2026), whatever your browser's language; the calendar button picks one.
- **CSFloat sales add themselves** (with a CSFloat API key): when something sells there, the sale goes on the row you bought it on, or on a new row without a buy price. You get the amount after CSFloat's 2% fee, in euros at the European Central Bank's rate of the sale date. It counts as received at once and says **awaiting delivery** until CSFloat has verified the trade; a cancelled or failed trade takes the sale off again. What you change on such a sale stays. Older sales are read too, as far back as CSFloat's last 250 trades as a seller.
  - When a sale looks like one you already entered or imported (same name, and the same float, or an amount within 10% or 2 cents; a different float means another copy), SkinHQ asks whether it is a sale already on your list, and counts it only after you say. Picking that sale moves it onto your row, which keeps its euros; **No, a separate sale** (**Yes, count it** when there is no row it can be moved onto) counts it.
  - All sales waiting for your answer, from CSFloat and Steam, are in one list above the table, three at a time (**Show all** for the rest). A row marked **To confirm** takes you to its question. After an answer the next question is selected and the answer buttons wait half a second, so a double click or second Enter does not answer it too.
  - A sale can't be moved onto a row with a quantity above 1. When it may be part of one (same name, amount per copy), the question says so: delete that row first, then confirm the sales one by one. The same goes for a sale whose own row holds another buy price, date, place or note than the one you entered: if they are the same sale, delete yours first.
  - A sale without a buy price has **Add buy price** (or **Add or link buy**, which can also move the sale onto an unsold buy of the same name).
- **Steam sales are suggested.** Steam gives no sales history SkinHQ can read, so it asks: when one of your listings disappears without SkinHQ cancelling it, and a later sync no longer finds the item in your inventory either, the sale joins that list, **asked on Steam** for the amount. Nothing goes on your list until you confirm; **dismiss** drops the question. A sell you approved that was bought before SkinHQ ever saw it as a listing (a Dump into buy orders, say) is asked about too, once SkinHQ has stopped waiting for it (after 30 minutes by default) and a later sync no longer finds the item. The amount is what you asked for it, after Steam's fees; a buy order can pay more, so change it on the row if it did. The date is the day the listing was found missing (change it on the row if it sold earlier). If a sale you typed or imported looks the same, you can say it is that one. It asks because it can be wrong: a listing Steam removed, or an item you cancelled on Steam and then traded away, looks the same as a sale. And it can miss one: a sale while you were signed out or right after upgrading, or of a listing you made outside SkinHQ that sold before SkinHQ read it.

</details>

<details>
<summary><strong>Selling, cancelling and relisting</strong></summary>

- Your active Steam Market listings, with **Sell** and **Cancel** and an "awaiting your confirmation in Steam Mobile" state until you approve them on your phone.
- To change the price of a listed item, type the new one and press **Relist**: the app cancels the old listing and lists it again for you to approve.
- **Sell on CSFloat** (with a CSFloat API key, [settings](docs/deploy/operations.md#settings)): the detail view switches between **Steam** and **CSFloat**. On CSFloat you type what the buyer pays, in US dollars (like 12.34), and see the euro estimate and what you get after CSFloat's 2% fee; more than 20% under the CSFloat floor (or the Steam price, when CSFloat has none) needs an extra tick for that price. **Delist** takes it off again (to change the price, delist and list again). Listings made on the CSFloat website show up too. An item listed or sold on one market can't be sold on the other: SkinHQ refuses a Steam sell, relist or dump of a CSFloat item, and takes a CSFloat listing down when the item gets listed on Steam or leaves your inventory. When it sells, a line at the top says so, with a link to your CSFloat trades: accept the sale and send the trade offer there, with CSFloat's browser extension. SkinHQ never sends trade offers itself. CSFloat is checked every 5 minutes.
- **Dump** (in the detail view, when Steam has a buy order) sells into the highest Steam buy order: **Dump** for this copy, **Dump all N copies** for up to 20 copies of the same item. It reads the buy orders fresh, then shows what you get, what it costs to go further down the buy orders when there are more copies than top buy orders (every copy is listed at the one price that fills them all), and whether that is less than you paid. More than 20% under the lowest listing needs an extra tick. If the highest buy order dropped since you opened it, or there are no longer enough buy orders, nothing is sold and you see the new price. You approve each listing in Steam Mobile: it sells the moment you approve it if that buy order is still there, otherwise it stays listed at that price, so decline it there if you can't approve it now. Not while a sync is running, and not while earlier sells of the same item still await your approval; while a dump runs, Sell and Relist wait for it. If Steam's answer to a sell gets lost, that copy shows as unknown: check Steam Mobile before you dump it again. Unlike the **At top buy** quick ask, which fills the sell box from the last sync's price for one item, Dump checks the price live and refuses when it dropped. SkinHQ assumes your Steam wallet is in euros.

</details>

<details>
<summary><strong>Strategies</strong></summary>

- In an item's detail view, pick what you plan to do with it: **None**, **Dump** (sell fast into buy orders), **Premium** (list high once and wait) or **Trader** (list a little over what it sells for). The card shows the label.
- With several copies of a skin, the pick is for this copy only, unless you tick **all N copies**: then every copy follows it, and it replaces any per-copy picks (the box says how many). A copy with its own pick says "this copy only". When a copy comes back under a new Steam asset id, it follows the skin's pick again.
- **Trader** suggests a price in the sell box: 2% over Steam's median of the last 7 days, but 1 cent under the cheapest listing that isn't yours, and always more than the highest buy order would give you. With fewer than 5 recent sales it goes 1 cent under the cheapest listing instead. It never goes under what you paid after Steam's fees (in Steam wallet money). When getting that back needs a price above the cheapest listing, it says **hold** and shows the price you would need. When a buy order sits within a cent of the cheapest listing, it points you to Dump. The note shows how sure it is and how old the prices are.
- **Use suggestion** (or **Fill €…** on a listed item) only puts the price in the box: you still press **Sell** or **Relist** and approve it in Steam Mobile. A listed Trader item whose price is 3% or more off the suggestion gets a badge on its card (only while its prices are less than a day old).
- **Premium** shows how far your listing is over recent Steam sales (or over the cheapest listing without them).
- **Dump** makes the Dump buttons the main ones. The **Dump** filter also shows **Dump candidates**: sellable items without a strategy that cost €2 or less, sell at least 20 times a day on Steam, and have a buy order no more than 20% under the cheapest listing.
- Nothing is ever listed on its own. Suggestions are for Steam only for now.

</details>

<details>
<summary><strong>Sync and the cache</strong></summary>

- Everything is synced by paced background jobs into a local SQLite cache, so the screen never waits on live Steam calls. The server syncs on its own every 60 minutes by default, and **Sync now** (the round arrows at the top) runs one right away. The bar at the bottom shows the sync's progress, when the last one ran and how old the oldest price is.
- Prices are kept for 90 days (one per day, plus the newest), and CSFloat sales for 90 days (at most 100 per item), so the file stays small. Your CSFloat listings and open CSFloat sales are kept until CSFloat no longer shows them.
- A failed price fetch keeps the last good price on screen and is retried at the next sync.

</details>

<details>
<summary><strong>Settings, styles and your phone</strong></summary>

- **Settings** shows the signed-in account with **Log out**, the UI style (Onyx, Dusk, Ember or Blue) and how often the server syncs on its own ([`SYNC_INTERVAL_MIN`](docs/deploy/operations.md#settings)).
- At the bottom, **About** shows which build is running (commit and build time), with links to the source, the issue tracker and the author.
- **Home screen:** add it to your phone's home screen (Share → Add to Home Screen on iPhone): it gets its own icon and opens full screen.

</details>

<details>
<summary><strong>How it works</strong></summary>

1. **Login.** You enter your Steam account name and password, then approve the sign-in or enter the Steam Guard code from the Steam Mobile app. The app signs in through Steam's login service and stores the resulting session, encrypted, in SQLite: the cookies plus Steam's long-lived refresh token. When the cookies expire (about once a day), the app gets new ones with that token on its own, so you only sign in again when Steam revokes it, for example after a password change or after months without use.
2. **Sync.** Your inventory is fetched from Steam; prices are gathered through paced background requests to the Steam Market, CSFloat and Skinport.
3. **Sell.** Pick an item and a price; the app posts the listing to Steam and shows "awaiting confirmation in Steam Mobile". Once you confirm it there, the app sees the live listing.

</details>

### Purchase-price CSV

The first row holds the column names, in any order and any case. Other columns are ignored, so you only rename headers in your sheet once.

| Column | Also accepted | Needed | What goes in it |
|---|---|---|---|
| `name` | `market_hash_name`, `item`, `naam` | name or assetid | The item, e.g. `Testgun \| Invented Finish (Field-Tested)`. Case, spacing, `★`, `StatTrak™`/`ST` and FN/MW/FT/WW/BS are all understood. The wear may be left out. |
| `wear` | `exterior`, `conditie` | no | `Field-Tested` or `FT`, when the name has no wear in brackets. |
| `float` | `float value`, `fv` | no | `0.1534` or `0,1534`. Needed to tell apart copies of a skin; matched at the decimals you typed. |
| `price` | `paid`, `cost`, `prijs`, `aankoopprijs` | price, total or sold | What you paid **per copy**, in euros (or dollars, see `currency`): `12,50`, `12.50`, `€ 12,50`, `1.234,56`. `0` is free. `1,234` and `12.345` are refused (write `1234` or `1.234,00`). May be empty on a row with `sold`. |
| `total` | | no | What you paid for the whole row, instead of `price` (both only when it is `price` × `qty`). Not with an `assetid`. |
| `currency` | | no | `EUR` (the default) or `USD`, for `price` and `total`. Dollars are [converted](#features-in-detail) like a dollar buy you type. |
| `sold` | | no | What you got **per copy**, in euros, after fees. |
| `sold date` | `sold at` | no | When you sold it; needs `sold`. |
| `type` | | no | `item` (the default) or `consumable` (passes, keys: bought, never in your inventory). |
| `date` | `bought`, `datum` | no | `2026-03-04` or day first: `4/3/2026`, `4-3-2026`, `4.3.2026`. A file with month-first dates is refused. |
| `source` | `bron`, `platform` | no | Where you bought it, up to 100 characters. |
| `notes` | `note`, `opmerking` | no | Up to 500 characters. |
| `qty` | `quantity`, `aantal` | no | Copies on this row (cases, stickers), 1 to 1000. Only for items without a float or asset id. |
| `assetid` | `asset id`, `asset` | name or assetid | Steam's asset id, the surest match. |

```csv
name,type,qty,price,total,currency,sold,float,date,source
Testgun | Invented Finish (Field-Tested),,,"11,11",,,,0.2111,4/3/2026,Market
Invented Box,,,"0,70",,,"1,30",,,Steam
Invented Knife | Example (Minimal Wear),,,44.00,,USD,,,,CSFloat
Invented Pass,consumable,4,,"22,00",,,,,Steam
```

Commas, semicolons (Excel) and tabs all work, in UTF-8 or Excel's Windows encoding; up to 1 MB and 5000 rows. In a comma file, amounts like 12,50 need quotes (Google Sheets adds them); a row with more cells than the header is refused. Other columns are ignored, but note that `type`, `total`, `currency` and `sold` now mean the above. An empty cell keeps what is stored, and 5000 rows is a limit of one import, not something to split the sheet for. Sold and consumable rows go on your list without an inventory item. Other rows are matched by asset id, else by name and float. Without a float, copies are filled by themselves only when it makes no difference which gets which (no floats and one name, one row and one copy, or equal prices for at least as many rows as copies). With exactly as many buys as copies that all have a float, the highest price goes to the lowest float (the least worn), and so on. Copies a market already reported as sold are left out when the buys fit the copies you still have; else one without a buy price counts as a copy, unless the file has a sale for about the same amount. Otherwise you choose in the preview, where a copy is only suggested when it is the one possibility.

## Where your data lives

Everything is in one SQLite file, `skin-hq.db` in the data folder
(`/app/data` in the container, `data/` when you run it from a checkout): your
Steam session, your buys, sales and deposits, the strategy you pick per skin or per
copy, and the inventory, price and listings cache. The browser keeps only your UI style and which page you were on.

For dollar amounts SkinHQ reads exchange rates from the European Central Bank
(today's rate, and the rate of the dates you bought on). Only dates are sent,
no amounts.

- **Your credentials go only to Steam** (its login service, then `steamcommunity.com`). Your password and session are never logged, and nothing is sent anywhere else. The password is never stored, only the resulting session (cookies and refresh token).
- **The session is encrypted** with the key you supply in `SKINHQ_SESSION_KEY`. The key lives in your `.env` (or your container settings) only, never in the repo. When you run it from a checkout without `SKINHQ_SESSION_KEY`, the app makes a key for you and keeps it in `data/.dev-session-key`.
- **The dev server listens on `127.0.0.1` only;** the Docker container is reached on port `8090` of your host by default.
- **It only answers to known names:** `localhost`, IP addresses and the host names you list in `SKINHQ_ALLOWED_HOSTS`, so a hostile website can't reach it by pointing its own name at your server (DNS rebinding).

## Deployment

SkinHQ is **one Node process**: it serves the app, the API and the background
sync, and runs anywhere Docker or Node 22+ does, on a 64-bit OS. Pick a route
in [docs/deploy/](docs/deploy/README.md):

| Route | Good for |
| --- | --- |
| [Prebuilt Docker image](docs/deploy/docker-image.md) (start here) | Anything with Docker: `amd64`/`arm64`, no build, easy updates and rollback |
| [OpenMediaVault](docs/deploy/openmediavault.md) | The OMV Compose plugin, all from the web UI |
| [Docker, built from a checkout](docs/deploy/from-source-docker.md) | Running a version you changed yourself |
| [Bare Node](docs/deploy/from-source-node.md) | A host that already runs Node 22+ (systemd) |

Settings, updating, rollback and backups are in
[operations.md](docs/deploy/operations.md); HTTPS behind a reverse proxy in
[https.md](docs/deploy/https.md); fixes in
[troubleshooting.md](docs/deploy/troubleshooting.md). Three rules apply to
every route:

- **Keep it on your LAN or tailnet.** SkinHQ has no login and holds your
  signed-in Steam session, so anyone who can open it can sell your items
  ([why](docs/deploy/README.md#keep-it-on-your-lan-or-tailnet)).
- **Keep `SKINHQ_SESSION_KEY`** (make one with `openssl rand -hex 32`). It
  encrypts the stored Steam session; lose it and you sign in again.
- **Keep the data folder** (`/app/data` in the image). It holds the session,
  the cache and the only copy of your buys, sales, deposits and strategies; updates keep it as long as the new container uses the same
  folder or volume.

## Development

You need Node 22 or newer.

```bash
npm install
npm run dev                 # API on :3000, app on :5173 (open this one)
```

Open <http://localhost:5173> and sign in. The session is stored encrypted in
`data/skin-hq.db`, so you don't sign in again every time.

| Command | Purpose |
| --- | --- |
| `npm run dev` | Vite dev server (5173) + API watch (3000), proxied together |
| `npm run build` | Type-check, lint, production build (client `dist/` + server `dist-server/`) |
| `npm test` / `test:coverage` | Unit tests (Vitest); `test:coverage` also writes a coverage report to `coverage/` and fails if coverage drops |
| `npm run start` | Run the built server (serves `dist/` + `/api`) |
| `npm run lint` / `lint:fix` | ESLint, plus the copyright-header check |
| `npm run icons` | Re-render the app icons in `public/` from `scripts/gen-icons.mjs` (commit the PNGs) |
| `npm run banner` | Re-render the README banner `docs/banner.png` from `scripts/banner.mjs` (commit the PNG) |

Every change is checked with `npm run build && npm run test:coverage`; CI runs the same on
each pull request.

<details>
<summary><strong>Project structure</strong></summary>

```
├── Dockerfile / docker-compose.yml / .env.example   # containerized hosting
├── docker-entrypoint.sh           # hands the data folder to the app user, then drops root
├── .github/workflows/
│   ├── ci.yml                     # PR check: type-check, lint, build, tests
│   └── docker-build.yml           # smoke-test the image, then publish it to GHCR
├── .github/dependabot.yml         # weekly dependency-update PRs
├── vite.config.ts / vitest.config.ts / tsconfig.json / eslint.config.js
├── index.html                     # app shell
├── public/                        # favicon, home-screen icons, web app manifest
├── scripts/                       # icons, README banner, copyright-header check
├── docs/                          # deployment guides (docs/deploy/), agent docs (docs/agents/), README banner
├── tests/                         # unit tests (Vitest)
└── src/
    ├── server/                    # Express API, SQLite cache, Steam session, background sync
    │   ├── index.ts               # startup
    │   ├── app.ts                 # routes
    │   ├── db.ts                  # SQLite tables and queries
    │   ├── steam.ts               # Steam login, inventory + market calls
    │   ├── steamWeb.ts            # Steam session cookies + requests
    │   ├── sync.ts                # background sync: inventory, listings, prices, sales
    │   ├── price.ts               # price providers (Steam, CSFloat, Skinport)
    │   ├── sold.ts                # recently sold: float-weighted CSFloat sales, Steam's weekly median
    │   ├── orderbook.ts           # reads the Steam order book
    │   ├── compare.ts / fees.ts   # Steam vs. CSFloat vs. Skinport, net after fees, best net
    │   ├── purchaseCsv.ts         # purchase-price CSV import and matching
    │   ├── portfolio.ts           # inventory value, cost, profit/loss
    │   ├── ledger.ts              # buys & sales: status, totals, dollar rates
    │   ├── listings.ts / selling.ts   # your listings, sell, cancel, relist
    │   ├── dump.ts                # Dump: sell into the highest buy orders
    │   ├── csfloat.ts             # CSFloat requests: retries, one shared rate-limit pause
    │   ├── csfloatSelling.ts      # sell on CSFloat: list, delist, your stall and sales
    │   ├── csfloatSales.ts        # CSFloat sales on the buys & sales list
    │   ├── steamSales.ts          # possible Steam sales, for you to confirm
    │   ├── floats.ts / locks.ts   # item floats, when locked items unlock
    │   ├── guard.ts               # allowed host names, no cross-site writes
    │   └── crypto.ts              # session-cookie encryption
    ├── client/                    # React UI: grid, filters, grouping, item details, settings
    ├── shared/                    # used by server and client
    │   ├── fees.ts                # market fees, best net
    │   ├── money.ts               # reading typed euro amounts
    │   ├── strategy.ts            # strategies, Dump candidates, the Trader price suggestion
    │   ├── ledger.ts / dump.ts    # buys & sales types and deposit rates, Dump limits
    │   └── sold.ts                # wear bands, the recently-sold types
    └── vite-env.d.ts              # build-info constants
```

Tech stack: React 19 · TypeScript · Vite · Express 5 · better-sqlite3 ·
Vitest. Architecture and conventions are in [AGENTS.md](AGENTS.md).

</details>

<details>
<summary><strong>Future ideas</strong></summary>

- Watchlist alerts ("floor dropped below your ask")
- Bulk relist rules ("match floor minus X%")
- Price-history charts
- Sticker/float appraiser

Planned work is tracked in the [issues](https://github.com/ackervekenbm/skin-hq/issues).

</details>

## Contributing

Bug reports and ideas are welcome: [open an issue](https://github.com/ackervekenbm/skin-hq/issues/new).
Every change starts with an issue and lands as one squash-merged pull request
with `Fixes #<n>`; `npm run build && npm run test:coverage` must pass, and the README and
docs change in the same pull request when what they describe changes. The
details are in [AGENTS.md](AGENTS.md).

## License

SkinHQ is free software under the
[GNU Affero General Public License v3.0 or later](LICENSE).

SkinHQ is not affiliated with or endorsed by Valve or Steam.
