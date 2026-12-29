# Server design notes

How the server works and why. Fees and strategy are in `src/shared/AGENTS.md`.

## Steam limits (important)

- Steam rate limits: inventories (sequential, delay between page fetches,
  exponential backoff on 429s) and market endpoints (pace raw POSTs; keep
  a delay between sell/cancel batches). UI never blocks on live calls —
  background jobs write snapshots to SQLite, UI reads the cache.
- Steam sessions are cookie-based and do not survive forever; the probe
  detects an expired one and the UI surfaces a re-login prompt.

## Modules

- `src/server/index.ts` — startup only: `createApp()`, the auto-sync timer,
  the watcher for sells still awaiting approval, the CSFloat watch loop and the listener. Binds `127.0.0.1:3000` in dev, `0.0.0.0:3000` in the
  container (`HOST` env). Exits on SIGTERM (PID 1 in the container),
  after a sell or relist under way (`whenIdle` in `selling.ts`), and fails
  on a taken port (`tests/startup.test.ts` runs it as a process). It stays the tsup entry.
- `src/server/env.ts` — `numEnv()`: number settings go through it (not a number, or
  too long for a timer: the default, with a warning), except `PORT` and `FX_EUR_USD`.
- `src/server/app.ts` — `createApp()`: the guards, every `/api/*` route and
  the built client from `dist/`. `tests/app.test.ts` serves it on a random
  port (`listen(0)` + `fetch`) against a throwaway `DATA_DIR`.
- `src/server/db.ts` — better-sqlite3 in `data/skin-hq.db` (`DATA_DIR` env).
  Tables: `sessions` (encrypted Steam cookies and refresh token), plus `items` /
  `price_snapshots` / `my_listings` / `pending_listings` / `ledger` / `deposits` / `strategies` /
  `gone_listings` / `cancelled_listings` (see `steamSales.ts`) / `sales` (CSFloat's individual sales, EUR, deduped on provider + sale id, at
  most 100 newest per item, 90 days by `sold_at`) / `sales_fetches` (when
  each item's sales were last asked for, also on an empty or failed answer) /
  `csfloat_listings` (one row per asset being listed, listed or sold on
  CSFloat, USD cents; see `csfloatSelling.ts`).
  `ledger` (buys & sales) is one row per buy with its sale on it: totals for
  `qty` in EUR cents (NULL unknown, 0 free), US cents kept beside them for a
  dollar amount, never pruned with `items`. The `*Purchase*` functions are a
  view on it (rows with an `assetid` and a buy price); upserting touches buy
  fields only and keeps the stored dollars unless the euros changed, and
  clearing a buy deletes the row only when it has no sale, `import_key` or
  notes. The old `purchases` table was copied into it once (`user_version` 2)
  and is not read or written any more. There is no automatic re-keying when an
  item comes back under a new asset id.
  `strategies` (#15) holds the picks: `assetid ''` is the skin's default, a row
  with an assetid overrides it for that copy (`setStrategy`: `allCopies`
  deletes the skin's rows and writes the default; never pruned). Every price is
  stored in EUR cents. Schema changes only add nullable columns; one-off data
  fixes are gated on `PRAGMA user_version` (1: drop the old USD CSFloat rows; 2:
  create `ledger` and `deposits` and copy `purchases`). `price_snapshots`
  is pruned after each price phase (`prunePriceSnapshots`): the newest row and
  the newest successful row per item+provider, plus the last successful row of
  each day for 90 days, plus the last row of each day that has a Steam median
  (`steamDailyMedians`). `latestPriceSnapshots` returns the newest successful
  row (the newest failed one only when none succeeded), so a 429 never hides a
  good price and failed items count as stale for the next sync.
- `src/server/steam.ts` — Steam app logic: `login()` via `steam-session`
  (Steam Guard code or phone approval entered in the UI), restore of the
  stored session, the session probe (`GET /my`), inventory (`getInventory`,
  floats pass), `sellitem`/`removelisting`, your listings (`getMyListings`:
  the React market's `GET /market/actions?q=QueryMyListings&qp=[start, 50,
  {category: 'active', bGetAllData: true}]` with `x-valve-request-type:
  queryAction`, parsed by `parseMyListingsPage`; anything but `eResult` 1
  throws; the old `/market/mylistings` is gone, 404 for everyone), and the cookie-less
  price fetches (`fetchText`). Session cookies and the login's
  refresh token are stored encrypted (AES-256-GCM, key from
  `SKINHQ_SESSION_KEY` env). A probe that finds the session rejected first
  renews the cookies from the refresh token (`renewOrClear`:
  `renewRefreshToken` + `getWebCookies`, the renewed token saved at once);
  only a refusal from Steam (an `eresult`, or an HTTP 4xx other than 429)
  or a missing token clears it; a network failure, a 429/5xx or no answer
  within 20 s leaves it for the next probe, and a sign-out or new sign-in
  during the renewal wins over it. A listings refresh that
  fails on the session re-probes and tries once more.
- `src/server/steamWeb.ts` — the Steam Community web session on native
  `fetch`: an in-memory cookie jar fed by `steam-session`'s web cookies (only
  ever sent to `https://steamcommunity.com`; `Set-Cookie` never replaces
  `steamLoginSecure`/`sessionid`), `httpJson` (GETs back off on 429/4xx/5xx
  except 401/403 and follow at most 3 same-host redirects; POSTs are never
  retried, so a sell can't go out twice), `loggedIn()` for the probe and the
  inventory pager (`inventoryContents`, which throws rather than return a
  partial list). A login redirect or a 403 `null` inventory triggers
  `probeSessionNow()`; only the probe clears a session.
- `src/server/price.ts` — pluggable price providers. Interface:
  `{ name, getItem(hash, { detail? }) }`; an `ItemPrice` with `fatal` means
  the provider can't answer anything else this pass, and the sync skips it
  with one phase error. Steam combines `priceoverview` with the orderbook
  (`marketOrderSpread`, see `orderbook.ts`); a 429 on either one is an error
  even when the other answered. CSFloat is registered only with `CSFLOAT_API_KEY`;
  its requests go through `csfloatRequest` (`csfloat.ts`); retryable errors (429 with `Retry-After`, 5xx/timeouts) vs terminal ones
  (401/403, unreadable answers); the 3rd item in a row it can't answer is
  fatal; `detail` (the manual refresh) never waits or retries and adds the
  top buy order (`similar-orders`, best effort). USD is converted to EUR at
  the ECB daily rate (`eurUsdRate`, fetched lazily on the first CSFloat price,
  cached 12 h, `FX_EUR_USD` fallback). Past rates (`eurUsdHistory`) come from
  the ECB data API in one range request (slow when uncached: 30 s timeout), past
  days cached in memory. Skinport is keyless: one bulk
  `GET /v1/items` (EUR, `Accept-Encoding: br`) loaded lazily by `getItem`,
  single-flight, cached 10 min, matched by `market_hash_name` (the count of
  unmatched names is logged when the list is replaced); any failure is
  `fatal` and remembered for 6 min, so retries can't extend Skinport's
  rate-limit block. Optional `getSales(hash)` (CSFloat only:
  `/history/{name}/sales`, unofficial, first page) returns individual sales;
  optional `resetPass()`, called as each price phase starts, clears CSFloat's
  outage streak so the last sync's failures don't count against this one.
  `registeredSnapshots()` hides rows of
  providers that are no longer registered (grid + compare). In the sync's
  price phase only Steam's own 429s, timeouts and failed connections count
  toward the abort.
- `src/server/csfloat.ts` — `csfloatRequest(key, url, init, quick, write)`,
  the one way to CSFloat (prices, sales, the poller, the selling routes): the
  retry policy above, CSFloat's own error text as `message` (300 chars), and
  one module-level cooldown set by a final 429 (`Retry-After`, else 60 s) or
  a read's 401/403 (1 h) that every read honours. A `write` is always quick
  (never retried: a retried create could list twice), gets 20 s, bypasses the
  cooldown, and its 403 (account gating, KYC) doesn't set it.
- `src/server/csfloatSelling.ts` — selling on CSFloat. A CSFloat listing or
  sale stays in the Steam inventory, so the `csfloat_listings` row is what
  blocks Steam selling. Routes `/api/csfloat/list` (pre-checks: in items,
  context 2, tradable, not on Steam or awaiting, no row, and not >20% under
  the market (`underpriced` in `shared/fees.ts`, the client's tick-box rule)
  unless `accept_below_floor_cents` is that exact price; a `creating` row is
  written before the POST and kept on a timeout/5xx → 202 `uncertain`) and
  `/api/csfloat/delist` (only a 2xx removes the row; a 404 runs a pass and
  says "it sold" when it did). `refreshCsfloat()` (single flight; in the
  sync's listings phase, after list/delist, and every
  `SKINHQ_CSFLOAT_POLL_MIN` via `startCsfloatWatch`): `/me` (required,
  cached; a Steam id other than the session's stops the pass and the routes),
  then the stall, then `/me/trades` (in that order; trades paged until a short
  page, at most 5), and a listing or trade without an asset id fails the
  whole pass; then `reconcile`: open
  trades (any state but verified/cancelled/failed) → `sold`, stall →
  `listed` (website listings imported as `external`), rows touched since the
  pass started, held, or delisted by SkinHQ since it started are skipped, a
  full page deletes nothing (except a `sold` row whose own trade ended), and a row
  goes only after two reads in a row miss it (a `creating` one also 5 min
  after the create). Then conflicts: a `listed` row whose asset is listed or
  awaiting on Steam (asset id only), or that left the inventory
  (`seen_in_inventory` and missing after a full read, `lastFullInventoryRead`,
  made after the row), gets a DELETE; a failed one, a website listing that
  left, or a `sold` row also on Steam becomes `conflict` (a red to-do line).
  Listing ids are stored only as JSON strings. `csfloatGrid()` adds the rate
  and the to-do to the grid. A pass skipped by the shared cooldown is
  `paused`; the poller then waits out the pause (at least its base).
- `src/server/sync.ts` — phases inventory → listings → prices → sales. The
  sales phase runs after the prices so it can't slow or abort them: up to 40
  skins (`isSalesCandidate`: `own_float > 0` and a wear band) whose sales are
  over 24 h old, listed first, quick requests (a 429 is fatal at once);
  skipped when CSFloat went fatal in the price phase. The manual refresh
  follows the same rule.
- `src/server/sold.ts` — the recently-sold reference: CSFloat's weighted
  lower median over 90 days, weight = recency (half-life 14 d) × float
  closeness (Gaussian, 0.15 × the wear band's width, floor 0.01), confidence
  from Σweights; Steam's volume-weighted median of the stored daily 24 h
  medians of 7 days (all floats). `soldReference(assetid)` gives both per venue
  for price suggestions (#15); `primary` is only the card's pick. `src/shared/sold.ts`
  holds `wearOf`/`wearBand` and the types.
- `src/server/purchaseCsv.ts` — pure buy-and-sale import: an RFC 4180
  reader (BOM, `sep=`, `,`/`;`/tab), cell parsers (ambiguous `1,234` refused,
  day-first dates, month-first files refused), `itemKey()` (the normalised name
  used for matching) and `planImport()`. CSV `price`/`sold` are per copy; a row
  without an asset stores the total for its `qty`. After an import the list is
  the source of truth. Each list row gets an `import_key` (name, type, qty,
  currency, amounts as typed, a number per such line, `#n` for the nth copy; no
  dates or float). Lines and rows of one key
  without the number are interchangeable and paired by asset id, float, then
  order (unsold and owned rows first; not across differing floats or asset ids
  unless one line and one row are left). Only an explicit "same as" moves a key
  (`saveImport` clears the keys it writes first). (A) a paired row only has NULL fields
  filled, never amounts, sale or `used`; if you edited it, its line is done.
  (B) a line without a pair, while unpaired rows carry its name (any wear) and
  type, needs a choice: same as one of them of the line's quantity (fills NULLs, gives the row the
  line's key), new, or skip; other quantities leave only new or skip. A sale is never suggested onto an item still in the inventory. Exception: an asset the line names without doubt (id,
  float, only copy, or float-less copies) whose row has a price and no key is
  updated as price imports always did (the line with the stored price first;
  more lines than copies at several prices need a choice). The rest match by asset id, float (at the
  typed precision), then name (with a wear, else any wear), by themselves only
  when which copy gets which row makes no difference (copies are alike only
  without a float and under one name) and no row with the exact name still waits
  for one of them. A copy is suggested only when it is the line's one option,
  no other line has it, and the line's float or id agrees. Everything else becomes a `PendingRow`;
  `apply()` validates the choices sent with a commit and `used` is never written
  without one. Preview and commit of `/api/purchases/import` run the same plan;
  a commit carries `check` (a hash of everything it could write and the whole
  list) and gets 409 when it no longer matches. Rates are fetched first
  (`importEuros`), then plan and write run without a pause, the writes in one
  transaction (`saveImport`). An import never deletes. `POST /api/ledger` links
  an unsold single item row to a free inventory item (`assetid`, null unlinks).
- `src/server/ledger.ts` — buys & sales. Status is derived, never stored (sold,
  used, consumable, owned, else "check"); totals skip unknown amounts and
  `probable` sales. A dollar buy's euros come from, in order: typed (`manual`),
  the last deposit on or before the buy date or, undated, `created_at`
  (`deposit`), the ECB rate of that day (`ecb`, `eurUsdHistory`), today's rate
  (`estimate`). A deposit change reprices every non-`manual` dollar buy: rates
  are fetched first, then one transaction; a failed lookup keeps the stored
  euros, and nothing is ever downgraded to `estimate`. Deposits are not
  spending. A row with a `sold_ref` (a CSFloat sale) can't be deleted (409).
  `shared/ledger.ts` holds the types and the deposit rule the client's estimate uses.
- `src/server/csfloatSales.ts` — CSFloat sales on the ledger.
  `recordCsfloatSales` is started last in the CSFloat pass (after the rows that
  block selling are settled) and not awaited: one run at a time, then once more
  with the newest trades; it never rejects, and writes and asks the ECB only for
  something new: cancelled/failed trades first, matched on `sold_ref` only (the
  sale is cleared; the row goes when it has no buy, `import_key` or notes), then
  open (`sold_state` open) and verified (done). Once `sold_ref` is set, polls
  change only `sold_state`, so your edits stay. A new trade goes to the row of
  its asset (a sale you typed there keeps its euros and date), else the one
  unsold row of that name and float (not bought after the sale) whose asset left
  the inventory, else a new row, `probable` when a sale without `sold_ref` of
  that name may be it (`sameSale`: the same float, or per copy within 10% or 2
  cents; floats that differ rule it out). `probable` rows count nowhere until
  `POST /api/ledger/link` (`linker` says what is allowed; nothing on the deleted
  row may be lost but its `import_key`, which wins over the target's; a
  look-alike that can't take it is returned as a hint). No rate means no row; the next poll retries.
  `POST /api/ledger` updates carry the row's `updated_at` and get 409 when it
  moved on; the `ledger_touched` trigger makes every write change it.
  `POST /api/purchase` does the same with `seen` (the grid's `purchase.updated_at` or `notes_updated_at`, null
  without either). Add forms send a `form` id: the same form with the same content again adds nothing.
- `src/server/steamSales.ts` — possible Steam sales, confirm-only (Steam has no
  sales history readable here). `replaceMyListings` remembers in `gone_listings`
  each listing that is missing from a complete read of the same account
  (`my_listings.steamid`, cleared on sign-out), except those in
  `cancelled_listings` (noted by `cancel()` before Steam is asked, and dropped
  again, before the re-read, unless Steam clearly said yes). An `awaiting`
  pending sell that expires under the account that made it
  (`pending_listings.steamid`, `expirePendingListings`) is remembered the same
  way: it may have sold before any read saw the listing. `getInventory` marks a row
  (`checked_at`) when a read of both contexts that started after `gone_at` lacks
  the asset, and deletes it when it has it. Listed again, on CSFloat or already
  sold on the ledger: deleted. `GET /api/ledger` returns the marked ones
  (`steam_sales`); only `POST /api/ledger/steam-sale` writes the ledger. All of it
  is best effort and caught: it must never fail a refresh, sell or cancel. A
  confirmed row has `sold_on` Steam, no `sold_ref`; like a CSFloat one it can be
  linked to its buy while `origin` is `auto` (`fromMarket`).
- `src/server/portfolio.ts` — pure `portfolioSummary()`: Steam and best-venue
  value, cost and unrealised P&L over the grid's shown items (`buildGrid`
  adds it as `portfolio`); a purchase without a price is cost, not P&L.
- `src/server/selling.ts` — `sellAndTrack()` (sell + pending-sell bookkeeping,
  used by `/api/sell` and Dump; a timeout, 5xx or unreadable 2xx may have sold,
  so the item is marked pending and the result is `unknown`; a 4xx is a refusal),
  `cancel()` (`/api/cancel` and relist: without a clear yes the live listings are
  read again, and a listing that is gone may have sold, so relist sells nothing)
  and `relist()` (`/api/relist`: check the listing is that asset, cancel, re-read inventory contexts, pause, sell from the
  asset's current context; a failed re-sell reports that the item is now
  unlisted). Both refuse, before changing anything, an asset with a
  `csfloat_listings` row (`csfloatBlock`) or one held by the per-asset lock
  (`holdAsset`) that sells, relists and CSFloat list/delist share.
- `src/server/guard.ts` — the API has no login, so every POST under `/api`
  must be JSON and must not carry a cross-site `Sec-Fetch-Site`; this keeps
  other websites in the same browser from selling, cancelling or logging out.
  Every request must also carry a known `Host` (`isAllowedHost`: localhost,
  IP literals, `SKINHQ_ALLOWED_HOSTS`), which closes DNS rebinding.
  `app.ts` sends `frame-ancestors 'none'` with every page and API answer
  (clickjacking).
  Ids sent on to Steam are digits only (`isSteamId`).
- `src/server/dump.ts` — Dump (`/api/dump/quote`, `/api/dump`): sells up to
  `DUMP_MAX` (20) copies of one item into the highest buy orders, all at one
  price, `fillPrice(buy_levels, n)` (the level the last copy needs: Steam
  Mobile approves in no promised order). The dump re-reads the book and marks
  the whole group `stale` when the fill dropped more than 2% (floored, so any
  drop on cheap items), the book is too thin, the bid is under 3 cents, or it
  is >20% under the fresh lowest sell unless `accept_below_market_cents` (the
  fill price you ticked) is at or under the fresh fill. Seller amount is
  `steamNetFromBuyerPrice(fill)`. Refused (409) while a dump or a sync runs
  or the item has an awaiting pending sell; `/api/sell` and `/api/relist`
  answer 409 while a dump runs (`dumpRunning`). Sells go through
  `sellAndTrack` with `RELIST_GAP_MS` before each. A no-session throw stops
  the batch (rest `aborted`); two refusals or unknowns in a row stop it. `src/shared/dump.ts` holds
  `DUMP_MAX`, the default gap and the `DumpResult` type. Assumes a EUR wallet.
  Copies on CSFloat are skipped in `plan()`, so they neither count toward the
  fill nor as refusals.
- `src/server/orderbook.ts` — pure decoder (`decodeOrderbook`, from the answer text) for one
  item's order book as the React market loads it: `GET /market/orderbook
  ?q=Load&qp=[730,"<market_hash_name>"]` with `x-valve-request-type:
  queryAction`, no session (`marketOrderSpread` fetches it and refuses a
  non-EUR book). It reads the `rgCompactBuyOrders` depth as `buyLevels`,
  which is `[]` (so no dump) unless every price and quantity is a positive
  integer, prices strictly fall and the first one is `amtMaxBuyOrder`. The
  listing page is no use: `/market/listings/730/<name>` redirects to the
  skin's group page (`G…`, all wears), which embeds one default wear's book.
- `src/server/locks.ts` — pure: when a temporarily locked item becomes
  marketable (`unlockDate`, from the owner text's `[date]` token or its
  "Tradable/Marketable After" date text, read in UTC), stored as `unlocks_at` in the item's
  raw JSON. `buildGrid` shows sellable, listed, pending and locked items
  (locked only under the Locked filter) and drops items that can never be sold
  from the grid and the counts.
- `src/server/floats.ts` — pure offline decoder for own-item floats: Steam's
  CS2 inventory JSON exposes per-asset `asset_properties` whose `propertyid 6`
  ("Item Certificate") is the self-encoded inspect-link hex; it decodes it
  with `@csfloat/cs2-inspect-serializer` into exact float/paint-seed/
  stickers/keychains. `steam.ts` attaches these in `getInventory()` (best-
  effort, contexts 2 + 16) and stores them on `items.own_float/*`.
