// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    setupFiles: ['tests/setup.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.d.ts', 'src/client/main.tsx'],
      reporter: ['text-summary', 'text', 'html'],
      // A ratchet, not a goal: raise these as coverage grows, never lower them.
      thresholds: { statements: 70.8, branches: 64.1, functions: 63.2, lines: 70.1 },
    },
  },
})
