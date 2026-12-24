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
