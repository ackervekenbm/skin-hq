// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

/** The longest wait a Node timer takes; a longer one fires at once, over and over. */
const MAX_TIMER_MS = 2 ** 31 - 1
export const MAX_TIMER_MIN = Math.floor(MAX_TIMER_MS / 60_000)

/** A number setting: empty is the default, and so is anything that is no number from 0 to `max` ("30m"), with a warning. */
export function numEnv(name: string, fallback: number, max = MAX_TIMER_MS): number {
  const raw = process.env[name]?.trim()
  if (!raw) return fallback
  const n = Number(raw)
  if (Number.isFinite(n) && n >= 0 && n <= max) return n
  console.warn(`[settings] ${name}=${raw} is not a number ${max < Infinity ? `from 0 to ${max}` : 'of 0 or more'}: using ${fallback}`)
  return fallback
}
