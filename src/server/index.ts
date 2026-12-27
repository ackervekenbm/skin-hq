// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { existsSync } from 'node:fs'
import path from 'node:path'
import './db'
import { createApp } from './app'
import { ensureReconciler } from './listings'
import { startAutoSync, sync } from './sync'
import { startCsfloatWatch } from './csfloatSelling'
import { whenIdle } from './selling'

const app = createApp()
startAutoSync()
// Sells still waiting for approval when the app last stopped.
ensureReconciler()
startCsfloatWatch(() => sync.status().running)

const distDir = path.resolve(process.cwd(), 'dist')
const port = Number(process.env.PORT || 3000)
const host = process.env.HOST || '127.0.0.1'

// As PID 1 in the container, a signal without a handler is ignored.
process.on('SIGTERM', () => whenIdle(() => process.exit(0)))

app.listen(port, host, (err) => {
  // Express calls this for a failed listen (port taken) too.
  if (err) throw err
  if (existsSync(path.join(distDir, 'index.html'))) {
    console.info(`[skin-hq] http://${host}:${port} (client + API)`)
  } else {
    console.info(`[skin-hq] API on http://${host}:${port}; client runs via \`npm run dev:client\``)
  }
})