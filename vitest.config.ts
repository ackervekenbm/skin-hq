// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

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
      thresholds: { statements: 73.4, branches: 67.1, functions: 64.8, lines: 72.5 },
    },
  },
})
