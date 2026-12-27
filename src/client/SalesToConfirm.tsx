// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// The sales that are not counted until you answer, in one list above the table.

import { formatEuro, formatFloat } from './format'
import { euroOrDash, formatDay, isNotBought, type Answer, type Question, type ViewRow } from './ledgerView'

const SHOWN = 3

const hint = (r: ViewRow): string =>
  r.qty > 1
    ? `There is a ${r.qty}× row of this item (sold ${euroOrDash(r.sold_cents)}). If this sale is part of it, delete that row first and then confirm these as separate sales.`
    : `This looks like the sale of ${euroOrDash(r.sold_cents)} on your list${r.sold_at ? ` (${formatDay(r.sold_at)})` : ''}, but the two rows have different details. If it is the same sale, delete that row first.`

/** What a "same as" button shows of a sale on your list. */
function lines(r: ViewRow): [string, string] {
  const sold = [`Sold ${euroOrDash(r.sold_cents)}`, r.sold_at && `on ${formatDay(r.sold_at)}`, r.sold_on && `on ${r.sold_on}`]
  const bought = isNotBought(r)
    ? `Not bought${r.source ? `, from ${r.source}` : ''}`
    : r.bought_cents != null &&
      [`Bought ${formatEuro(r.bought_cents)}`, r.bought_at && `on ${formatDay(r.bought_at)}`, r.source && `from ${r.source}`].filter(Boolean).join(' ')
  return [sold.filter(Boolean).join(' '), [bought, r.float_value && `float ${formatFloat(r.float_value)}`, r.notes].filter(Boolean).join(', ')]
}

export function SalesToConfirm({
  questions,
  showAll,
  busy,
  refused,
  onShowAll,
  onAnswer,
}: {
  questions: Question[]
  showAll: boolean
  busy: boolean
  /** The question whose answer was refused, and why. */
  refused?: { id: string; text: string } | null
  onShowAll: (all: boolean) => void
  onAnswer: (id: string, answer: Answer) => void
}) {
  if (!questions.length) return null
  const steam = questions.some((q) => q.market === 'asked on Steam')
  return (
    <section className="asks" aria-labelledby="asks-title">
      <div className="asks-head">
        <div>
          <h3 id="asks-title">
            {questions.length} sale{questions.length === 1 ? '' : 's'} to confirm
          </h3>
          <p>
            Not counted until you answer.
            {steam && ' For Steam sales the amount is what you asked: if you got something else, change it on the row afterwards.'}
          </p>
        </div>
        {questions.length > SHOWN && (
          <button type="button" className="btn btn-ghost btn-sm" aria-expanded={showAll} onClick={() => onShowAll(!showAll)}>
            {showAll ? 'Show fewer' : `Show all ${questions.length}`}
          </button>
        )}
      </div>
      <ul>
        {questions.filter((q, i) => showAll || i < SHOWN || q.id === refused?.id).map((q) => (
          <li key={q.id}>
            <div className="ask" role="group" aria-label={q.title} data-ask={q.id} tabIndex={-1}>
              <div>
                <strong>{q.name}</strong>
                <span className="ledger-sub">
                  {[q.float ? `Float ${formatFloat(q.float)}` : null, q.date && formatDay(q.date)].filter(Boolean).join(', ')}
                </span>
              </div>
              <div className="ask-amount">
                <strong>{formatEuro(q.cents)}</strong>
                <span className="ledger-sub">{q.market}</span>
              </div>
              <div className="ask-buttons">
                {q.buttons.map((b) => (
                  <button key={b.label} type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => onAnswer(q.id, b)}>
                    {b.label}
                  </button>
                ))}
              </div>
              {q.hints.map((r) => (
                <p key={r.id} className="ask-more">
                  {hint(r)}
                </p>
              ))}
              {q.same.length > 0 && (
                <>
                  <p className="ask-more">Is it a sale already on your list?</p>
                  <div className="ask-same">
                    {q.same.map((s) => {
                      const [sold, rest] = lines(s.row)
                      return (
                        <button
                          key={s.row.id}
                          type="button"
                          className="btn btn-ghost btn-sm"
                          aria-label={s.full}
                          disabled={busy}
                          onClick={() => onAnswer(q.id, s)}
                        >
                          <span>
                            {sold}
                            {s.nth && ` (${s.nth})`}
                          </span>
                          {s.row.name !== q.name && <small>{s.row.name}</small>}
                          {rest && <small>{rest}</small>}
                        </button>
                      )
                    })}
                  </div>
                </>
              )}
              {refused?.id === q.id && (
                <p className="ask-more ask-error" role="alert">
                  {refused.text}
                </p>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}
