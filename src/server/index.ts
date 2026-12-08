// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { existsSync } from 'node:fs'
import path from 'node:path'
import './db'
import { createApp } from './app'
import { startAutoSync } from './sync'

const app = createApp()
startAutoSync()

const distDir = path.resolve(process.cwd(), 'dist')
const port = Number(process.env.PORT ?? 3000)
const host = process.env.HOST ?? '127.0.0.1'

app.listen(port, host, () => {
  if (existsSync(path.join(distDir, 'index.html'))) {
    console.info(`[skin-hq] http://${host}:${port} (client + API)`)
  } else {
    console.info(`[skin-hq] API on http://${host}:${port}; client runs via \`npm run dev:client\``)
  }
})