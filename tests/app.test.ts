// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { rmSync } from 'node:fs'
import { request } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// The real app on a random port, against a throwaway database and no Steam session.
const dir = vi.hoisted(
  () => `${process.env.TMPDIR?.replace(/\/$/, '') ?? '/tmp'}/skinhq-app-${process.pid}-${Math.random().toString(36).slice(2)}`,
)
process.env.DATA_DIR = dir
process.env.SKINHQ_SESSION_KEY = 'test-key-for-app-tests'

const { createApp } = await import('../src/server/app')

let server: Server
let base: string
beforeAll(async () => {
  server = createApp().listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => {
  server.close()
  rmSync(dir, { recursive: true, force: true })
})

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })

describe('createApp', () => {
  it('answers the health check', async () => {
    const res = await fetch(`${base}/api/health`)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true })
  })

  it('refuses an unknown host name', async () => {
    // fetch won't let us set Host, so go through node:http.
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${base}/api/health`, { headers: { Host: 'evil.example' } }, (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on('error', reject)
      req.end()
    })
    expect(status).toBe(421)
  })

  it('refuses a non-JSON or cross-site write', async () => {
    const plain = await fetch(`${base}/api/sell`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })
    expect(plain.status).toBe(403)
    expect((await post('/api/sell', {}, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403)
  })

  it('validates a sell before it reaches Steam', async () => {
    expect((await post('/api/sell', { assetid: 'abc', price: 100 })).status).toBe(400)
  })

  it('serves the grid from the cache', async () => {
    const res = await fetch(`${base}/api/grid`)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ items: [], counts: { inventory: 0 } })
  })
})
