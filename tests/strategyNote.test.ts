// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { StrategyNote, StrategyTags, type StrategyItem } from '../src/client/StrategyNote'
import { StrategyPicker } from '../src/client/StrategyPicker'

const now = new Date().toISOString()
const listSuggestion = { kind: 'list', buyer_cents: 1150, net_cents: 1000, confidence: 'medium', reason: 'basis', clamped: null } as const
const item = (over: Partial<StrategyItem>): StrategyItem => ({ listing: null, pricesSyncedAt: now, ...over })
const note = (i: StrategyItem, listed = false) => renderToStaticMarkup(createElement(StrategyNote, { item: i, listed, onFill: () => {} }))
const tags = (i: StrategyItem) => renderToStaticMarkup(createElement(StrategyTags, { item: i }))
const picker = (over: Partial<Parameters<typeof StrategyPicker>[0]> = {}) =>
  renderToStaticMarkup(createElement(StrategyPicker, { assetid: '1', strategy: null, scope: null, copies: 1, overrides: 0, onSaved: () => {}, ...over }))

describe('StrategyNote', () => {
  it('offers the Trader suggestion as a fill, never a sell', () => {
    const html = note(item({ strategy: 'trader', suggestion: listSuggestion }))
    expect(html).toContain('Suggested €11.50 · you get €10.00 in Steam wallet money · medium confidence')
    expect(html).toContain('Use suggestion')
    expect(html).toContain('Prices from')
  })

  it('compares a listed Trader item with the suggestion, and fills only when the net differs', () => {
    const off = note(item({ strategy: 'trader', suggestion: listSuggestion, listing: { price_cents: 1100 } }), true)
    expect(off).toContain('Fill €10.00')
    expect(off).toContain('vs suggested €11.50 (+')
    expect(note(item({ strategy: 'trader', suggestion: listSuggestion, listing: { price_cents: 1000 } }), true)).not.toContain('Fill')
    expect(note(item({ strategy: 'trader', suggestion: listSuggestion, listing: { price_cents: 900 } }), true)).toContain('(−')
  })

  it('shows hold and none as a muted line with the price age', () => {
    const html = note(item({ strategy: 'trader', suggestion: { kind: 'hold', floor_buyer_cents: 1150, reason: 'Hold it.' } }))
    expect(html).toContain('Hold it. Prices from')
    expect(html).not.toContain('<button')
    expect(note(item({ strategy: 'trader', suggestion: { kind: 'none', reason: 'Nothing.' }, pricesSyncedAt: null }))).toContain('Nothing.</p>')
  })

  it('reads Premium and Dump candidates', () => {
    expect(note(item({ strategy: 'premium' }))).toContain('Not listed. Premium lists once and stays.')
    expect(note(item({ strategy: 'premium', premium_gap: { pct: 18, vs: 'sold', ref_cents: 1000 } }), true)).toContain(
      '+18.0% over recent sales (€10.00).',
    )
    expect(note(item({ strategy: 'premium', premium_gap: { pct: -5, vs: 'lowest', ref_cents: 900 } }), true)).toContain(
      '−5.0% under the lowest listing (€9.00).',
    )
    expect(note(item({ strategy: 'premium' }), true)).toBe('')
    expect(note(item({ dump_candidate: true }))).toContain('a Dump candidate')
    expect(note(item({ strategy: 'dump' }))).toBe('')
  })
})

describe('StrategyTags', () => {
  it('labels the card and warns on a drift of 3% or more while prices are fresh', () => {
    expect(tags(item({ strategy: 'premium' }))).toContain('Premium')
    expect(tags(item({ dump_candidate: true }))).toContain('Dump candidate')
    // Seller €10.31 = buyers €11.85, 3% over €11.50.
    const listed = { strategy: 'trader' as const, suggestion: listSuggestion, listing: { price_cents: 1031 } }
    expect(tags(item(listed))).toContain('3% over suggestion')
    expect(tags(item({ ...listed, listing: { price_cents: 950 } }))).toContain('under suggestion')
    expect(tags(item({ ...listed, pricesSyncedAt: '2020-01-01T00:00:00Z' }))).not.toContain('suggestion')
    expect(tags(item({ ...listed, listing: { price_cents: 1000 } }))).not.toContain('suggestion')
  })
})

describe('StrategyPicker', () => {
  it('marks the pick, and offers all copies only with several', () => {
    const one = picker({ strategy: 'trader', scope: 'name' })
    expect(one).toContain('aria-pressed="true"')
    expect(one).not.toContain('copies')
    const many = picker({ strategy: 'premium', scope: 'asset', copies: 3, overrides: 2 })
    expect(many).toContain('(this copy only)')
    expect(many).toContain('all 3 copies (replaces 2 per-copy strategies)')
    expect(picker({ copies: 2, overrides: 1 })).toContain('(replaces 1 per-copy strategy)')
  })

  it("disables None on a copy that follows the skin's pick", () => {
    const html = picker({ strategy: 'dump', scope: 'name', copies: 2 })
    expect(html).toContain('(all copies)')
    expect(html).toContain("Follows the skin&#x27;s pick: tick all 2 copies to clear it.")
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>None<\/button>/)
  })
})
