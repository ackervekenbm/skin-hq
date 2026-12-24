# Client design notes

The React UI. Prices and strategy rules are in `src/shared/AGENTS.md`.

- `src/client/` — React UI. `App.tsx` holds sign-in, the sync and grid pollers,
  the sell/relist/cancel calls and the settings; `ItemCard.tsx` is one grid card,
  memoised, so text that ages is passed in (`cardTime`); `DetailModal.tsx` is the
  detail view, keyed by asset id, so its state is always about that item.
  Settings ends with an **About** section built from constants Vite defines
  (`vite.config.ts`, declared in `src/vite-env.d.ts`): `__BUILD_SHA__`,
  `__BUILD_TIME__`, `__REPO__` from the image build's `COMMIT_SHA` /
  `BUILD_TIME` / `GITHUB_REPOSITORY` args ("development build" without them)
  and `__LICENSE__` from `package.json`'s `license` ("not chosen yet" while empty).
  The header's "Inventory | Buys & sales" switch is remembered in localStorage.
  `LedgerPage.tsx` needs no Steam session; its filters, order and wording are
  the pure `ledgerView.ts`, which also turns the form into the request body. Forms open in `Dialog.tsx`, a native modal
  `<dialog>` (focus trap and Escape come with it; `locked` holds it open while
  a save is on its way). `PurchaseImport.tsx` is the page's Import dialog: the
  server's preview plus a select per row it couldn't place (the select values
  and `acceptAll` are in `ledgerView.ts`). Below 720px the table's rows
  stack; it keeps explicit ARIA roles so it stays a table for screen readers. An
  unconfirmed CSFloat sale asks which sale it is in its own row (`link_ids`
  from `GET /api/ledger` says which rows it may go onto). Possible Steam sales
  (`steam_sales`) are asked above the table (`SteamSales`).
