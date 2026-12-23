# SkinHQ

A local, single-user Counter-Strike 2 listing workspace. It pulls your CS2
inventory, shows Steam + third-party market prices and liquidity, and lets
you manage Steam Market listings via a **semi-auto** workflow — listing
actions are prepared by the app but confirmed by you on your phone in the
Steam Mobile app (CSFloat listings go live without that step). No maFile, no 2FA/Steam Guard automation.

One npm package: Express + better-sqlite3 backend (`src/server/`), React +
Vite frontend (`src/client/`), code shared by both in `src/shared/`.

## Build, lint, verify

```bash
npm install       # install deps (uses package-lock.json, commit it)
npm run build     # = typecheck && lint && vite build && tsup server  ← the verify step
npm test          # vitest unit tests (tests/, node env; tests/setup.ts makes fetch throw for anything but 127.0.0.1 unless a test stubs it)
npm run test:coverage  # the same with v8 coverage; fails under the thresholds
```

Installs are **script-free**: `.npmrc` sets `ignore-scripts=true`.
`better-sqlite3` (13.x) ships `prebuilds/<platform>.node` (glibc + musl, amd64 +
arm64), so nothing needs compiling, but npm would otherwise run its legacy
implicit `node-gyp rebuild` on every install, which wants python3/make/g++ and
discards the shipped binary. protobufjs's postinstall only prints a warning, so
skipping it is safe. The Dockerfile relies on this; a dependency that genuinely
needs an install script cannot be added without revisiting `.npmrc`.

**Verification for every change is `npm run build && npm run test:coverage`** (`npm run
build` = typecheck && lint && vite build && tsup server). CI runs the `check`
job (`npm ci && npm run build && npm run test:coverage`) on every PR, and a green `check`
is required to merge. The coverage thresholds in `vitest.config.ts` are a
ratchet: raise them when a change adds tests, never lower them. Every PR also runs the **smoke** job
(`.github/workflows/docker-build.yml`): build the image, boot it, and check
that the app runs as `node`, takes over a root-owned data volume (without
following a planted symlink) and works with `--user 1000:1000`.

## Copyright headers

The repo is public but **all rights reserved**: there is no `LICENSE` file on
purpose. Never add a licence, open-source or otherwise, without the owner.
Every tracked `.ts`, `.tsx`, `.js`, `.mjs` and `.css` file starts with

```ts
// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.
```

(a `/* … */` block in CSS, after a shebang in scripts). `npm run lint` runs
`scripts/check-headers.mjs`, which fails on a tracked file without it; `node
scripts/check-headers.mjs --fix` adds it (files are checked once `git add`ed).

## Working docs stay out of the repo

Plans, specs, design mockups and screenshots are working documents: write them
locally (`docs/plan.md`, `docs/superpowers/` and `.superpowers/` are
git-ignored) or in the issue/PR, never commit them. What outlives the work goes
into the README, this file or `docs/deploy/`; planned work is tracked in issues.

## README upkeep (MANDATORY)

`README.md` is the project's public front page, so it has to match the app.
Before opening a PR, check the README against your change and update it in
the **same PR** when you add, remove or rename a feature, a control or a setting;
change a command, script, port, environment variable or image tag; or change
what is stored where. Keep its style: plain user-facing wording, no internal
jargon. If nothing in the README is affected, strike it through in the PR checklist.
AGENTS.md (architecture) and `docs/deploy/` (deployment guides)
follow the same rule.

## Issue-first workflow (MANDATORY)

Before starting any new work item, create a GitHub issue:

```bash
gh issue create --title "<what>" --body "..."   # → gives an issue number
```

- Name the branch `fix/...`, `feat/...` or `chore/...` (one per issue).
- Put `Fixes #<n>` on its own line in the PR body so the issue auto-closes on merge.
- One issue, one PR, branched off the latest `main`. Every PR targets `main`
  (`Fixes #<n>` only closes issues from there; CI runs on every PR, stacked
  ones included).
- Don't stack by default. Work that needs an unmerged PR goes into that PR, as
  its own commit with its own `Fixes #<n>` line, or waits until it has merged.
- When a stack is unavoidable, keep it small and say "merge #<n> first" in the
  PR body. A squash lands the lower PR as a new commit, so the next PR conflicts
  wherever it edits those lines again. Right after each merge, rebase the next
  branch with `git fetch && git rebase origin/main` (git skips the commit that
  already landed; add `--update-refs` from the top branch to move the whole
  stack), then `git push --force-with-lease`. If the merged PR had several
  commits, git can't match its squash: use
  `git rebase --onto origin/main <old tip of the merged branch>`.

## Git / PR conventions

- `main` is protected (ruleset `main-branch-protection`): **no direct pushes**,
  linear history, and every change lands via a pull request and a **squash
  merge** (the only merge method). Required checks: `check` (CI) and `smoke`
  (image), on a branch that is up to date with `main` (the PR's **Update
  branch** button, or a rebase). CodeQL scans every PR, and Dependabot security
  updates open their own PRs.
- After merging, GitHub auto-deletes the head branch (`delete-branch-on-merge` is on).
- Pattern: create branch → implement → update README/docs → `npm run build && npm run test:coverage` → push → `gh pr create`
  → merge once the checks pass. Use `gh pr merge --squash` when asked to merge.
- **Never merge your own PR.** Ready PRs are handed over to a reviewer to merge;
  if the author merges, the other party reviews the squash only after the fact.
- Every PR body follows `.github/pull_request_template.md`, also with
  `gh pr create --body`: tick what is done, tick and ~~strike through~~ what
  does not apply, and drop the "After merge" section when there is nothing to do.
- Commit messages are imperative, single-paragraph (plus context lines), and
  reference the fix: `Fixes #<n>`.
- **Branch hygiene** — keep the workspace tidy:
  - Always branch off the latest `main` before starting new work.
  - After a PR lands (squash merged), GitHub auto-deletes the remote branch.
    Also delete the local branch afterwards:
    `git checkout main && git fetch --prune && git branch -D <branch>`.
  - Periodically prune stale local branches whose remotes are already gone:
    `git fetch --prune && git for-each-ref --format='%(refname:short) %(upstream:track)' refs/heads | grep gone`.
    Keep the workspace down to `main` plus active work branches.

## Architecture

- `src/server/index.ts` — startup only: `createApp()`, the auto-sync timer,
  the watcher for sells still awaiting approval, the CSFloat watch loop and the listener. Binds `127.0.0.1:3000` in dev, `0.0.0.0:3000` in the
  container (`HOST` env). Exits on SIGTERM (PID 1 in the container),
  after a sell or relist under way (`whenIdle` in `selling.ts`), and fails
  on a taken port (`tests/startup.test.ts` runs it as a process). It stays the tsup entry.
- `src/server/app.ts` — `createApp()`: the guards, every `/api/*` route and
  the built client from `dist/`. `tests/app.test.ts` serves it on a random
  port (`listen(0)` + `fetch`) against a throwaway `DATA_DIR`.
- `src/server/db.ts` — better-sqlite3 in `data/skin-hq.db` (`DATA_DIR` env).
  Tables: `sessions` (encrypted Steam cookies and refresh token), plus `items` /
  `price_snapshots` / `my_listings` / `pending_listings` / `purchases` / `strategies` /
  `sales` (CSFloat's individual sales, EUR, deduped on provider + sale id, at
  most 100 newest per item, 90 days by `sold_at`) / `sales_fetches` (when
  each item's sales were last asked for, also on an empty or failed answer) /
  `csfloat_listings` (one row per asset being listed, listed or sold on
  CSFloat, USD cents; see `csfloatSelling.ts`).
  `purchases` (paid EUR cents, date, source, notes, `origin` import|manual)
  is keyed by assetid and never pruned with `items`: rows of sold or traded
  assets stay for realised P&L later. There is no automatic re-keying when an
  item comes back under a new asset id; re-running the import re-matches it.
  `strategies` (#15) holds the picks: `assetid ''` is the skin's default, a row
  with an assetid overrides it for that copy (`setStrategy`: `allCopies`
  deletes the skin's rows and writes the default; never pruned). Every price is
  stored in EUR cents. Schema changes only add nullable columns; one-off data
  fixes are gated on `PRAGMA user_version` (1: drop the old USD CSFloat rows). `price_snapshots`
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
  cached 12 h, `FX_EUR_USD` fallback). Skinport is keyless: one bulk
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
- `src/shared/fees.ts` — seller-fee math per venue and `bestCashOut()`, the
  stable "where does selling net the most" contract (EUR cents).
  `bestFromPrices()` applies it to an item's latest snapshots (lowest
  listing per venue) and is the one value rule for the grid card, the detail
  verdict (`compare.ts`), the portfolio line and per-item P&L.
- `src/shared/strategy.ts` — pure, shared: `resolveStrategy` (asset row >
  name row > null), `isDumpCandidate` (no strategy, sellable on Steam: not listed, pending or on CSFloat, ≤ €2, ≥ 20 Steam
  sales a day, a buy order not `belowMarket`, which lives in `shared/dump.ts`),
  `premiumGap`, and `suggestTraderPrice` with the venue as a parameter (only
  `'steam'` is wired; CSFloat needs the USD sell box and sell-time FX). Rules: your own listing is not the
  competition only when `lowest === ` your cheapest listing of the skin; target
  = 7-day median × 1.02, or lowest − 1 without sales or with < 5 of them;
  capped at lowest − 1; `hold` when the paid floor
  (`priceForNet(paid)`, Steam wallet money) is above that cap; bid floor =
  `priceForNet(netFromPrice(bid) + 1)` and `none` (Dump) when it is above the
  cap. `buildGrid` fills `strategy`, `strategy_scope`, `dump_candidate`,
  `suggestion` (Trader only) and `premium_gap` (listed Premium only). The
  client takes the API's types from the server with `import type` (nothing of
  it ends up in the bundle). The sell box's buttons only fill
  the ask. `fees.ts` adds `netFromPrice`, `priceForNet` (smallest buyer price
  netting at least n) and `snap` (highest reachable buyer price ≤ x).
- `src/shared/money.ts` — `eurosToCents()`, typed euro amounts, for the sell
  box and the CSV import.
- `src/server/purchaseCsv.ts` — pure purchase-price import: an RFC 4180
  reader (BOM, `sep=`, `,`/`;`/tab), cell parsers (EUR only, ambiguous
  `1,234` refused, day-first dates, month-first files refused), `itemKey()`
  (the normalised name used for matching) and `planImport()` (asset id, else
  name + float at the typed precision, else float-less copies in asset id
  order; `hasFloat` treats 0 as none). Preview and commit of
  `/api/purchases/import` run the same plan; a commit carries the preview's
  summary and asset targets (`check`) and gets 409 when they no longer match. Columns missing from the
  file or empty cells keep the stored value; an import never deletes.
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
- `public/` — favicon, apple-touch-icon, manifest icons and
  `manifest.webmanifest` (no service worker). The PNGs are rendered by
  `scripts/gen-icons.mjs` (`npm run icons`, dev dependency `sharp`, which
  loads its prebuilt `@img/*` binary without an install script) and committed.
  The README banner `docs/banner.png` is rendered the same way by
  `scripts/banner.mjs` (`npm run banner`) from `public/favicon.svg` and the
  Onyx colours, and committed; it shows no item data.
- `src/client/` — React UI. `App.tsx` holds sign-in, the sync and grid pollers,
  the sell/relist/cancel calls and the settings; `ItemCard.tsx` is one grid card,
  memoised, so text that ages is passed in (`cardTime`); `DetailModal.tsx` is the
  detail view, keyed by asset id, so its state is always about that item.
  Settings ends with an **About** section built from constants Vite defines
  (`vite.config.ts`, declared in `src/vite-env.d.ts`): `__BUILD_SHA__`,
  `__BUILD_TIME__`, `__REPO__` from the image build's `COMMIT_SHA` /
  `BUILD_TIME` / `GITHUB_REPOSITORY` args ("development build" without them)
  and `__LICENSE__` from `package.json`'s `license` ("not chosen yet" while empty).
- Vite dev proxies `/api` → `http://127.0.0.1:3000`; `npm run dev` runs the
  API (`tsx watch`) and the UI (`vite`) together.

## Platform caveats (important)

- Steam rate limits: inventories (sequential, delay between page fetches,
  exponential backoff on 429s) and market endpoints (pace raw POSTs; keep
  a delay between sell/cancel batches). UI never blocks on live calls —
  background jobs write snapshots to SQLite, UI reads the cache.
- `better-sqlite3` is a native module: must stay external in the tsup build
  and be installed in the runtime image. Its bundled musl prebuild serves
  `node:22-alpine`; a major that changes the native ABI or drops a musl
  prebuild is caught by the smoke job before merge.
- Steam sessions are cookie-based and do not survive forever; the probe
  detects an expired one and the UI surfaces a re-login prompt.

## Dependencies / Dependabot

- Every `updates:` entry in `.github/dependabot.yml` assigns its PRs to
  `ackervekenbm` (`assignees`), so each Dependabot PR notifies the maintainer.
  Keep it on any entry you add.
- Dependabot majors stay **enabled** — do not add `ignore` rules without the
  maintainer asking. One exception: the Docker base image is pinned by digest
  and Dependabot keeps it patched, but Node majors are a deliberate move, so
  they are ignored there.
- Second exception (issue #62): the `typescript` **major** is ignored in the
  npm group because TypeScript 7 (the native-compiler line) is outside
  typescript-eslint's `peer typescript <6.1.0` and would make the weekly group
  uninstallable. Patch/minor updates on the 6.0 line still land. Lift the
  ignore (and plan a deliberate TS7 migration) once typescript-eslint supports it.

## Deployment (local)

```bash
cp .env.example .env   # set SKINHQ_SESSION_KEY
docker compose up --build
```

Open <http://localhost:8090>. The container runs the Express server
(`node:22-alpine`, pinned by digest, healthcheck against `/api/health`) with a
named volume for `/app/data` (SQLite + encrypted session). The process runs as
the image's unprivileged `node` user (uid 1000): `docker-entrypoint.sh` starts
as root only to hand `/app/data` to `node` (files a root-run image or a
restore left there) and then drops to it with `su-exec`.

On `main`, after the smoke job, the image is built natively per arch (amd64 +
arm64 runners, no QEMU) and combined into the multi-arch
`ghcr.io/ackervekenbm/skin-hq:latest` / `:<sha7>`. The deployment guide is
`docs/deploy/README.md`, one guide per route plus HTTPS, operations and troubleshooting.
