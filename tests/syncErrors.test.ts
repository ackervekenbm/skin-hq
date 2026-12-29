// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest'
import { dismissError, shownErrors } from '../src/client/syncErrors'

describe('closed sync errors', () => {
  const run = (completedRuns: number, running: boolean, errors = ['inventory: fetch failed', 'listings: 429']) => ({ completedRuns, running, errors })

  it('stay closed until their run is over and seen, and return when the next run fails the same way', () => {
    let closed = dismissError({ run: 0, errors: [] }, run(4, true), 'inventory: fetch failed')
    expect(shownErrors(run(4, true), closed)).toEqual(['listings: 429'])
    expect(shownErrors(run(5, false), closed)).toEqual(['listings: 429'])
    closed = dismissError(closed, run(5, false), 'listings: 429')
    expect(shownErrors(run(5, false), closed)).toEqual([])
    // The first look at the next run already has the error.
    expect(shownErrors(run(5, true), closed)).toEqual(['inventory: fetch failed', 'listings: 429'])
  })
})
