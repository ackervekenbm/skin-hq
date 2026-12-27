// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The shared CSFloat request helper: what writes do differently from reads.
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
const fetchMock = vi.fn()
const URL_ = 'https://csfloat.com/api/v1/listings'

async function helper() {
  vi.resetModules() // a fresh cooldown per test
  return import('../src/server/csfloat')
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('csfloatRequest', () => {
  it('never retries a write after a 5xx or a timeout', async () => {
    const { csfloatRequest } = await helper()
    fetchMock.mockResolvedValueOnce(json({ message: 'down' }, 503))
    expect(await csfloatRequest('k', URL_, { method: 'POST' }, false, true)).toMatchObject({
      ok: false,
      unavailable: true,
      status: 503,
      message: 'down',
    })
    fetchMock.mockRejectedValueOnce(new Error('The operation was aborted due to timeout'))
    expect(await csfloatRequest('k', URL_, { method: 'POST' }, false, true)).toMatchObject({ ok: false, unavailable: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('fails a write at once on a 429 and pauses every read, but not the next write', async () => {
    const { csfloatRequest, csfloatCooldownMs } = await helper()
    fetchMock.mockResolvedValue(json({}, 429, { 'Retry-After': '120' }))
    expect(await csfloatRequest('k', URL_, { method: 'POST' }, false, true)).toMatchObject({ error: 'CSFloat rate-limited (HTTP 429)', fatal: true })
    expect(csfloatCooldownMs()).toBeGreaterThan(110_000)
    expect(await csfloatRequest('k', URL_, {}, false)).toMatchObject({ ok: false, fatal: true, error: expect.stringMatching(/paused/) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await csfloatRequest('k', URL_, { method: 'DELETE' }, true, true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("passes CSFloat's own message on: message, else error, else the text, cut to 300 characters", async () => {
    const { csfloatRequest } = await helper()
    fetchMock.mockResolvedValueOnce(json({ message: 'complete onboarding first' }, 400))
    expect(await csfloatRequest('k', URL_, {}, true, true)).toMatchObject({ error: 'HTTP 400', message: 'complete onboarding first', status: 400 })
    fetchMock.mockResolvedValueOnce(new Response(`bad\u0007 ${'x'.repeat(400)}`, { status: 400 }))
    const cut = await csfloatRequest('k', URL_, {}, true, true)
    expect(!cut.ok && cut.message).toMatch(/^bad\s+x+$/)
    expect(!cut.ok && cut.message?.length).toBeLessThanOrEqual(300)
    fetchMock.mockResolvedValueOnce(new Response('', { status: 400 }))
    expect(await csfloatRequest('k', URL_, {}, true, true)).toMatchObject({ message: undefined })
  })

  it('reads error when there is no message', async () => {
    const { csfloatRequest } = await helper()
    fetchMock.mockResolvedValueOnce(json({ error: 'price too low' }, 422))
    expect(await csfloatRequest('k', URL_, {}, true, true)).toMatchObject({ message: 'price too low' })
  })

  it('keeps the message of a 403 write, and only a read 403 pauses the reads', async () => {
    const { csfloatRequest, csfloatCooldownMs } = await helper()
    fetchMock.mockResolvedValueOnce(json({ message: 'verify your identity (KYC)' }, 403))
    expect(await csfloatRequest('k', URL_, {}, true, true)).toMatchObject({ fatal: true, status: 403, message: 'verify your identity (KYC)' })
    expect(csfloatCooldownMs()).toBe(0)
    fetchMock.mockResolvedValueOnce(json({}, 401))
    await csfloatRequest('k', URL_, {}, true)
    expect(csfloatCooldownMs()).toBeGreaterThan(50 * 60_000)
  })

  it('pauses 60 s after a 429 without Retry-After', async () => {
    const { csfloatRequest, csfloatCooldownMs } = await helper()
    fetchMock.mockResolvedValueOnce(json({}, 429))
    await csfloatRequest('k', URL_, {}, true)
    expect(csfloatCooldownMs()).toBeGreaterThan(55_000)
    expect(csfloatCooldownMs()).toBeLessThanOrEqual(60_000)
  })

  it('calls an unreadable 2xx a format error, with its status', async () => {
    const { csfloatRequest } = await helper()
    fetchMock.mockResolvedValueOnce(new Response('<html>', { status: 201 }))
    expect(await csfloatRequest('k', URL_, {}, true, true)).toMatchObject({ ok: false, status: 201, fatal: true })
  })

  it('reads rows from a bare array or { data }', async () => {
    const { rowsOf } = await helper()
    expect(rowsOf([1])).toEqual([1])
    expect(rowsOf({ data: [2] })).toEqual([2])
    expect(rowsOf({ trades: [] })).toBeNull()
    expect(rowsOf(null)).toBeNull()
  })
})
