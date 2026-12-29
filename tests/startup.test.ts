// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, expect, it } from 'vitest'

// The real entry point as its own process: it has to start, stop and fail the way Docker and systemd expect.
const dir = mkdtempSync(path.join(tmpdir(), 'skinhq-startup-'))
const children: ChildProcess[] = []
afterAll(() => {
  for (const child of children) child.kill('SIGKILL') // only alive after a timeout
  rmSync(dir, { recursive: true, force: true })
})

function start(port: number, onStarted?: (kill: () => void) => void, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
    env: { ...process.env, DATA_DIR: dir, SKINHQ_SESSION_KEY: 'test-key-for-startup', PORT: String(port), HOST: '127.0.0.1', SYNC_INTERVAL_MIN: '0', CSFLOAT_API_KEY: '', ...env },
  })
  children.push(child)
  let output = ''
  const read = (chunk: Buffer): void => {
    const before = output.includes('[skin-hq]')
    output += String(chunk)
    if (!before && output.includes('[skin-hq]')) onStarted?.(() => child.kill('SIGTERM'))
  }
  child.stdout.on('data', read)
  child.stderr.on('data', read)
  return new Promise<{ code: number | null; signal: string | null; output: string }>((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal, output }))
  })
}

it('handles SIGTERM itself: as PID 1 in the container Linux would ignore it otherwise', async () => {
  expect(await start(0, (kill) => kill())).toMatchObject({ code: 0, signal: null })
}, 20_000)

it('fails when the port is taken, instead of saying it runs', async () => {
  const other = createServer().listen(0, '127.0.0.1')
  await new Promise((resolve) => other.once('listening', resolve))
  try {
    const { code, output } = await start((other.address() as AddressInfo).port)
    expect(code).toBe(1)
    expect(output).toContain('EADDRINUSE')
    expect(output).not.toContain('[skin-hq] ')
  } finally {
    other.close()
  }
}, 20_000)

it('does not start without the session key in production, so the stored Steam session stays', async () => {
  const read = `import Database from 'better-sqlite3'; const db = new Database(process.argv[1]); console.log(db.prepare('SELECT count(*) AS n FROM sessions').get().n)`
  const count = () => execFileSync(process.execPath, ['--input-type=module', '-e', read, path.join(dir, 'skin-hq.db')]).toString().trim()
  const seed = `import { saveSession } from './src/server/db.ts'; saveSession({ accountName: 'demo', steamid: '1', cookies: ['made=up'] })`
  execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', seed], { env: { ...process.env, DATA_DIR: dir, SKINHQ_SESSION_KEY: 'test-key-for-startup' } })
  expect(count()).toBe('1')
  const { code, output } = await start(0, (kill) => kill(), { NODE_ENV: 'production', SKINHQ_SESSION_KEY: '' })
  expect(code).toBe(1)
  expect(output).toContain('SKINHQ_SESSION_KEY is required')
  expect(count()).toBe('1')
}, 20_000)

it('says so and uses the default when a number setting is not a number', async () => {
  const { output } = await start(0, (kill) => kill(), { SKINHQ_PENDING_TTL_MS: '30m', SYNC_INTERVAL_MIN: '99999', SYNC_PRICE_FRESH_MS: '2592000000' })
  expect(output).toContain('[settings] SKINHQ_PENDING_TTL_MS=30m')
  expect(output).toContain('[settings] SYNC_INTERVAL_MIN=99999')
  // Thirty days is fine for an age: only a wait has a limit.
  expect(output).not.toContain('SYNC_PRICE_FRESH_MS')
}, 20_000)
