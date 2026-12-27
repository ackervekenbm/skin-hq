// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// No test may reach the network: a test that needs fetch stubs it (vi.stubGlobal).
// Only the loopback server a test starts itself (app.test.ts) is let through.
const realFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.hostname === '127.0.0.1') return realFetch(input, init)
  throw new Error(`network access in tests: ${url.href}`)
}
