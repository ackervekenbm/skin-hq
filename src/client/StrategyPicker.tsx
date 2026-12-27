// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useState } from 'react'
import { postJson } from './api'
import { STRATEGIES, STRATEGY_LABEL, type Strategy } from '../shared/strategy'

interface Props {
  assetid: string
  strategy: Strategy | null
  scope: 'asset' | 'name' | null
  /** Copies of this skin you own, this one included. */
  copies: number
  /** How many of those copies have their own pick, which "all copies" replaces. */
  overrides: number
  onSaved: () => void
}

/** None | Dump | Premium | Trader for this copy, or (ticked) for every copy of the skin. */
export function StrategyPicker({ assetid, strategy, scope, copies, overrides, onSaved }: Props) {
  // Unticked by default, so a click never wipes the other copies' own picks unasked.
  const [allCopies, setAllCopies] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  async function pick(next: Strategy | null) {
    setSaving(true)
    setError(null)
    try {
      await postJson('/api/strategy', {
        assetid,
        strategy: next,
        // One copy: its pick may be a skin-wide row, which only all_copies clears.
        all_copies: copies === 1 || allCopies,
      })
      onSaved()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  // None on one copy only drops that copy's own pick, so it can't clear a skin-wide one.
  const noneIsNoop = copies > 1 && scope === 'name' && !allCopies
  return (
    <div className="strategy-picker">
      <span className="muted">
        Strategy
        {copies > 1 && scope ? (scope === 'asset' ? ' (this copy only)' : ' (all copies)') : ''}
      </span>
      <div className="segmented" role="group" aria-label="Strategy">
        {([null, ...STRATEGIES] as Array<Strategy | null>).map((s) => (
          <button
            key={s ?? 'none'}
            type="button"
            className="btn btn-ghost btn-sm"
            aria-pressed={strategy === s}
            disabled={saving || (s === null && noneIsNoop)}
            onClick={() => void pick(s)}
          >
            {s ? STRATEGY_LABEL[s] : 'None'}
          </button>
        ))}
      </div>
      {copies > 1 && (
        <label className="muted">
          <input type="checkbox" checked={allCopies} onChange={(e) => setAllCopies(e.target.checked)} /> all {copies} copies
          {overrides > 0 && ` (replaces ${overrides} per-copy ${overrides > 1 ? 'strategies' : 'strategy'})`}
        </label>
      )}
      {noneIsNoop && <span className="muted">Follows the skin's pick: tick all {copies} copies to clear it.</span>}
      {error && (
        <span className="hint hint-warn" role="alert">
          {error}
        </span>
      )}
    </div>
  )
}
