# SkinHQ

A local, single-user Counter-Strike 2 listing workspace. It pulls your CS2
inventory, shows Steam + third-party market prices and liquidity, and lets
you manage Steam Market listings via a **semi-auto** workflow — listing
actions are prepared by the app but confirmed by you on your phone in the
Steam Mobile app (CSFloat listings go live without that step). No maFile, no 2FA/Steam Guard automation.

One npm package: Express + better-sqlite3 backend (`src/server/`), React +
Vite frontend (`src/client/`), code shared by both in `src/shared/`.

## Verify every change

```bash
npm run build && npm run test:coverage   # typecheck, lint, both builds, tests + coverage thresholds
```

## Always

- Create a GitHub issue before starting work; one issue, one branch, one PR.
- Never push to `main`, and merge your own PR only when the maintainer asks.
- Update the README and these docs in the same PR as the change they describe.
- Never commit plans, specs, mockups or screenshots.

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

## Read before you work on

- Issues, branches, commits, PRs: [docs/agents/git-workflow.md](docs/agents/git-workflow.md)
- README, docs, plans: [docs/agents/documentation.md](docs/agents/documentation.md)
- Dependencies, tests, CI, Docker image, icons: [docs/agents/build-and-release.md](docs/agents/build-and-release.md)
- Server, Steam, CSFloat, database: [src/server/AGENTS.md](src/server/AGENTS.md)
- Fees, price suggestions: [src/shared/AGENTS.md](src/shared/AGENTS.md)
- React UI: [src/client/AGENTS.md](src/client/AGENTS.md)
