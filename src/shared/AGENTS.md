# Shared design notes

Code used by both the server and the client: fees and strategy.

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
