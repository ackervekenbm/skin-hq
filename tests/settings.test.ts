// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'

const dir = mkdtempSync(path.join(tmpdir(), 'skin-hq-settings-'))

beforeEach(() => {
  vi.resetModules()
  vi.stubEnv('DATA_DIR', dir)
})
afterEach(() => vi.unstubAllEnvs())
afterAll(() => rmSync(dir, { recursive: true, force: true }))

// Compose passes an unset `${VAR:-}` as an empty string.
it('keeps the default for an empty setting', async () => {
  vi.stubEnv('SYNC_INTERVAL_MIN', '')
  vi.stubEnv('SKINHQ_RELIST_GAP_MS', '')
  expect((await import('../src/server/sync')).AUTO_SYNC_MIN).toBe(60)
  expect((await import('../src/server/selling')).RELIST_GAP_MS).toBe(1500)
})

it('still takes an explicit 0', async () => {
  vi.stubEnv('SYNC_INTERVAL_MIN', '0')
  expect((await import('../src/server/sync')).AUTO_SYNC_MIN).toBe(0)
})
