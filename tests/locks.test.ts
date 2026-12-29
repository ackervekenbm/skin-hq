// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest'
import { unlockDate } from '../src/server/locks'
import { formatUnlock } from '../src/client/format'

describe('unlockDate', () => {
  it('reads the [date] token from the owner text of a locked item', () => {
    const item = { marketable: 0, owner_descriptions: [{ value: '' }, { value: 'Tradable/Marketable After [date]1795737600[/date]' }] }
    expect(unlockDate(item)).toBe('2026-11-27T00:00:00.000Z')
  })

  const text = (value: string) => ({ marketable: false, owner_descriptions: [{ value: ' ' }, { value }] })
  const now = new Date('2026-12-07T00:00:00Z')

  it('reads the day-first text in UTC, as the next occurrence of that date', () => {
    expect(unlockDate(text('Tradable/Marketable After 17 Dec @ 3:00am'), now)).toBe('2026-12-17T03:00:00.000Z')
    expect(unlockDate(text('Tradable/Marketable After 17 Jul @ 12:30pm'), now)).toBe('2027-07-17T12:30:00.000Z')
    expect(unlockDate(text('Tradable/Marketable After 1 Jan @ 12:05AM'), now)).toBe('2027-01-01T00:05:00.000Z')
    expect(unlockDate(text('Tradable/Marketable After 17 Foo @ 3:00am'), now)).toBeNull()
  })

  it('keeps a date that has just passed in its own year, also over New Year', () => {
    const at = (value: string, iso: string) => unlockDate(text(`Tradable/Marketable After ${value}`), new Date(iso))
    expect(at('29 Dec @ 7:00am', '2026-12-29T07:05:00Z')).toBe('2026-12-29T07:00:00.000Z')
    expect(at('30 Dec @ 7:00am', '2027-01-02T00:00:00Z')).toBe('2026-12-30T07:00:00.000Z')
  })

  it('reads the legacy month-first text in UTC', () => {
    expect(unlockDate(text('Tradable/Marketable After Jul 11, 2025 (2:00:00)'), now)).toBe('2025-07-11T02:00:00.000Z')
    expect(unlockDate(text('Tradable/Marketable After Foo 11, 2025 (2:00:00)'), now)).toBeNull()
    expect(unlockDate(text('Tradable/Marketable After the next update'), now)).toBeNull()
  })

  it('ignores date-like text without the "Tradable/Marketable After" prefix', () => {
    expect(unlockDate(text('Available after 17 Jul @ 3:00am, maybe'), now)).toBeNull()
    expect(unlockDate(text('Sealed Graffiti, after Jul 11, 2025 (2:00:00)'), now)).toBeNull()
  })

  it('is null for a sellable item, and for one that can never be sold', () => {
    expect(unlockDate({ marketable: 1, owner_descriptions: [{ value: 'Tradable/Marketable After 17 Jul @ 3:00am' }] })).toBeNull()
    expect(unlockDate({ marketable: 0, owner_descriptions: [{ value: 'Not Marketable' }] })).toBeNull()
  })
})

describe('formatUnlock', () => {
  const now = Date.parse('2026-11-20T12:00:00Z')
  it('counts down in days, hours or minutes', () => {
    expect(formatUnlock('2026-11-27T12:00:00Z', now)).toBe('in 7 days')
    expect(formatUnlock('2026-11-21T17:00:00Z', now)).toBe('in 29 h')
    expect(formatUnlock('2026-11-20T12:12:00Z', now)).toBe('in 12 min')
    expect(formatUnlock('2026-11-20T11:00:00Z', now)).toBe('any moment now')
  })
})
