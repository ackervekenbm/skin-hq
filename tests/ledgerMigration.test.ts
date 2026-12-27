// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import Database from 'better-sqlite3'
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

// A database of the release before the ledger (user_version 1) with purchases in it.
const dir = vi.hoisted(
  () => `${process.env.TMPDIR?.replace(/\/$/, '') ?? '/tmp'}/skinhq-ledger-migrate-${process.pid}-${Math.random().toString(36).slice(2)}`,
)
process.env.DATA_DIR = dir
process.env.SKINHQ_SESSION_KEY = 'test-key-for-migration-tests'

mkdirSync(dir, { recursive: true })
const old = new Database(path.join(dir, 'skin-hq.db'))
old.exec(`
  CREATE TABLE purchases (
    assetid TEXT PRIMARY KEY, market_hash_name TEXT NOT NULL, float_value REAL,
    paid_cents INTEGER NOT NULL CHECK (paid_cents >= 0), paid_at TEXT, source TEXT, notes TEXT,
    origin TEXT NOT NULL CHECK (origin IN ('import', 'manual')), updated_at TEXT NOT NULL
  );
  INSERT INTO purchases VALUES ('1', 'Invented Knife', 0.25, 5000, '2026-02-01', NULL, NULL, 'manual', '2026-02-02T00:00:00Z');
  INSERT INTO purchases VALUES ('2', 'Invented Case', NULL, 0, NULL, NULL, NULL, 'import', '2026-02-02T00:00:00Z');
  PRAGMA user_version = 1;
`)
old.close()

afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('1 -> 2', () => {
  it('copies the purchases once and keeps the ledger on a second start', async () => {
    const first = await import('../src/server/db')
    expect(first.db.pragma('user_version', { simple: true })).toBe(2)
    expect(first.listPurchases()).toMatchObject([
      { assetid: '1', paid_cents: 5000, float_value: 0.25, origin: 'manual' },
      { assetid: '2', paid_cents: 0, paid_at: null, origin: 'import' },
    ])
    first.upsertPurchases([{ assetid: '3', market_hash_name: 'Invented Pin', float_value: null, paid_cents: 7, paid_at: null, source: null, notes: null, origin: 'manual' }])
    first.deletePurchase('2')
    const before = first.listLedger()
    first.db.close()

    vi.resetModules()
    const second = await import('../src/server/db')
    expect(second.listLedger()).toEqual(before)
    expect(second.listLedger()).toHaveLength(2)
  })
})
