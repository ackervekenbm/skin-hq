// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// When a temporarily locked item can be sold on the Market. Steam puts the
// date in the owner's item text, "Tradable/Marketable After …", either as a
// [date]<unix seconds>[/date] token or as plain text: "17 Jul @ 3:00am"
// (day-first, next occurrence) or the legacy "Jul 11, 2025 (2:00:00)". The
// text is in UTC because steamWeb sends the timezoneOffset=0,0 cookie. Items
// that can never be sold (medals, default graffiti, storage units) carry no
// such date.

interface LockSource {
  marketable?: boolean | number
  owner_descriptions?: Array<{ value?: string }>
}

const PREFIX = 'Tradable/Marketable After '
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

function month(name: string): number {
  return MONTHS.indexOf(name.slice(0, 3).toLowerCase())
}

function fromText(text: string, now: Date): Date | null {
  const dayFirst = /(\d{1,2}) (\w+) @ (\d{1,2}):(\d{2})(am|pm)/i.exec(text)
  if (dayFirst) {
    const [, day, mon, hour, minute, meridian] = dayFirst
    const m = month(mon)
    if (m < 0) return null
    const h = (Number(hour) % 12) + (meridian.toLowerCase() === 'pm' ? 12 : 0)
    const at = (year: number) => new Date(Date.UTC(year, m, Number(day), h, Number(minute)))
    // The text has no year. Steam can still show a date that has just passed: that one is not next year's.
    const year = now.getUTCFullYear()
    return [at(year - 1), at(year), at(year + 1)].find((d) => d.getTime() > now.getTime() - 30 * 86_400_000)!
  }
  const legacy = /^(\w+) (\d{1,2}), (\d{4}) \((\d{1,2}):(\d{2}):(\d{2})\)/.exec(text.slice(PREFIX.length))
  if (!legacy) return null
  const [, mon, day, year, hour, minute, second] = legacy
  const m = month(mon)
  return m < 0 ? null : new Date(Date.UTC(Number(year), m, Number(day), Number(hour), Number(minute), Number(second)))
}

/** ISO time the item becomes marketable, or null when it already is or never will be. */
export function unlockDate(item: LockSource, now = new Date()): string | null {
  if (item.marketable) return null
  for (const d of item.owner_descriptions ?? []) {
    if (!/after/i.test(d.value ?? '')) continue
    const token = /\[date\](\d+)\[\/date\]/.exec(d.value ?? '')
    if (token) return new Date(Number(token[1]) * 1000).toISOString()
  }
  const text = item.owner_descriptions?.find((d) => d.value?.startsWith(PREFIX))?.value
  const date = text ? fromText(text, now) : null
  return date && !isNaN(date.getTime()) ? date.toISOString() : null
}
