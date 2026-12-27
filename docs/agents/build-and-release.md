# Build and release

For dependencies, tests, CI, the Docker image and generated images.

## Installs

Installs are **script-free**: `.npmrc` sets `ignore-scripts=true`.
`better-sqlite3` (13.x) ships `prebuilds/<platform>.node` (glibc + musl, amd64 +
arm64), so nothing needs compiling, but npm would otherwise run its legacy
implicit `node-gyp rebuild` on every install, which wants python3/make/g++ and
discards the shipped binary. protobufjs's postinstall only prints a warning, so
skipping it is safe. The Dockerfile relies on this; a dependency that genuinely
needs an install script cannot be added without revisiting `.npmrc`.

- `better-sqlite3` is a native module: must stay external in the tsup build
  and be installed in the runtime image. Its bundled musl prebuild serves
  `node:22-alpine`; a major that changes the native ABI or drops a musl
  prebuild is caught by the smoke job before merge.

## Tests and CI

`npm test` runs the Vitest unit tests in `tests/` (node env). `tests/setup.ts`
makes `fetch` throw for anything but 127.0.0.1 unless a test stubs it.

CI runs the `check`
job (`npm ci && npm run build && npm run test:coverage`) on every PR, and a green `check`
is required to merge. The coverage thresholds in `vitest.config.ts` are a
ratchet: raise them when a change adds tests, never lower them. Every PR also runs the **smoke** job
(`.github/workflows/docker-build.yml`): build the image, boot it, and check
that the app runs as `node`, takes over a root-owned data volume (without
following a planted symlink) and works with `--user 1000:1000`.

## Dependabot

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

## Docker image

The container runs the Express server
(`node:22-alpine`, pinned by digest, healthcheck against `/api/health`) with a
named volume for `/app/data` (SQLite + encrypted session). The process runs as
the image's unprivileged `node` user (uid 1000): `docker-entrypoint.sh` starts
as root only to hand `/app/data` to `node` (files a root-run image or a
restore left there) and then drops to it with `su-exec`.

On `main`, after the smoke job, the image is built natively per arch (amd64 +
arm64 runners, no QEMU) and combined into the multi-arch
`ghcr.io/ackervekenbm/skin-hq:latest` / `:<sha7>`. The deployment guide is
`docs/deploy/README.md`, one guide per route plus HTTPS, operations and troubleshooting.

## Icons and banner

- `public/` — favicon, apple-touch-icon, manifest icons and
  `manifest.webmanifest` (no service worker). The PNGs are rendered by
  `scripts/gen-icons.mjs` (`npm run icons`, dev dependency `sharp`, which
  loads its prebuilt `@img/*` binary without an install script) and committed.
  The README banner `docs/banner.png` is rendered the same way by
  `scripts/banner.mjs` (`npm run banner`) from `public/favicon.svg` and the
  Onyx colours, and committed; it shows no item data.

## Screenshots

The README screenshots in `docs/screenshots/` come from `scripts/screenshots.mjs`, which fills an empty database with
`scripts/seed-demo.ts`.
The data is made up: never put your own in them. Run it again when a screen in them changes.
