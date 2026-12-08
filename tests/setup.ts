// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

// No test may reach the network: a test that needs fetch stubs it (vi.stubGlobal).
globalThis.fetch = async (input) => {
  throw new Error(`network access in tests: ${String(input instanceof Request ? input.url : input)}`)
}
