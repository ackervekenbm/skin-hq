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
  and `__LICENSE__` from `package.json`'s `license`.
  The header's "Inventory | Buys & sales" switch is remembered in localStorage.
  `LedgerPage.tsx` needs no Steam session; its filters, order and wording are
  the pure `ledgerView.ts`, which also turns the form into the request body and
  reads typed dates. Dialogs are `Dialog.tsx`, a native modal `<dialog>` (focus
  trap and Escape come with it; `locked` holds it open while a save is on its
  way). Settings and the detail view are its `Overlay`, a `<dialog>` whose card
  scrolls as a whole. The page behind any of them does not scroll
  (`html:has(...)` in `styles.css`). `PurchaseImport.tsx` is the Import
  dialog (state and requests), `ImportPreview.tsx` its Decide / Ready / Left out
  views and `ImportMatch.tsx` the lines it couldn't place, with a radio button
  per answer (the pick values, `acceptAll`, `groupChoices` and `importCounts`
  are in `ledgerView.ts`). `SalesToConfirm.tsx` asks every sale that is
  not counted yet (CSFloat `probable` rows and `steam_sales`) in one list; what
  each answer sends is `questionsOf` in `ledgerView.ts` (`link_ids` from
  `GET /api/ledger` says which rows a sale may go onto). `LedgerTable.tsx` keeps
  explicit ARIA roles so it stays a table for screen readers when its rows stack
  below 720px; its head sticks under the app bar from 960px, below that the table
  scrolls sideways. An item bought for 0 reads "Not bought"; its `source` shows only in Where.
  After an answer, focus goes to the next question's group (never a button) and
  the buttons stay disabled for 500 ms; a refusal shows inside its question.

## UI rules

- Every dialog uses `Dialog` (Settings and the detail view: its `Overlay`): fixed head, `.dlg-body` scrolls, actions in `.dlg-foot`. Its size does not depend on its content.
- Footer order: destructive action or summary left, Cancel, then the one filled button. One filled button per view.
- "One of several" (filters, views, currency) is `.seg` with `aria-pressed`, never a filled button.
- Fields come from `Fields.tsx`: visible label above, 38px box, currency inside the box. No placeholder as a label.
  `.form-grid` (six columns: `half`, `full`, `sixth`, `money`, `phone-full`) lays forms out. A form is `noValidate`: `firstInvalid` and `ledgerBody` name the field, which is focused and marked, with the message above the buttons.
- A price of 0 on an item is "not bought" (`gotOf`/`gotSource`, `HowYouGotIt` and `CameFrom`, `NOT_BOUGHT`): the typed price stays in state, the save sends 0 euros and no dollars. An empty price is unknown, never 0.
- Dates: show with `formatDay`, a moment with `formatMoment`, type with `DateField`. Never `type="date"` or `toLocaleDateString([])`.
- Amounts and floats in tables: right-aligned, tabular figures, no wrapping; unknown is a muted dash.
- Up to about eight answers: show them as options, not in a select. Say why an option is disabled.
- Nothing moves or disappears while someone works through a list; show progress and a "next" button.
- Row actions are `.icon-btn` with a name that includes the row. Ask before deleting, and say what else changes.
- Colour never carries meaning alone, and only theme variables are used. Warn = waiting on the owner, err = failed or destructive.
- Every view has its loading, empty, no-match, error and busy state. Errors say what to do and appear next to the action.
- Check 1280 and 375 px, all four themes and the keyboard before opening a PR.
