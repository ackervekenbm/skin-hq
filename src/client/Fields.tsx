// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// The form fields: a visible label above a box, the currency and the calendar inside it.

import { useId, useRef, useState, type InputHTMLAttributes, type ReactNode } from 'react'
import { NOT_BOUGHT } from '../shared/ledger'
import { parseDay, typedDay } from './ledgerView'

const icon = (path: string) => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={path} />
  </svg>
)
export const PencilIcon = () => icon('M4 20h4L19 9l-4-4L4 16v4zM13 7l4 4')
export const BinIcon = () => icon('M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5')
const CalendarIcon = () => icon('M6 5h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM4 10h16M9 3v4M15 3v4')

type FieldProps = {
  label: string
  value: string
  onText: (v: string) => void
  prefix?: string
  /** Sits before the text, inside the box. */
  start?: ReactNode
  /** Extra class on the whole field: its width in a .form-grid. */
  cls?: string
} & InputHTMLAttributes<HTMLInputElement>

/** With a `prefix` (€, $) the label must name the currency for screen readers: pass `aria-label`. */
export function Field({ label, value, onText, prefix, start, cls = '', id: given, ...input }: FieldProps) {
  const own = useId()
  const id = given ?? own
  return (
    <div className={`field ${cls}`}>
      <label htmlFor={id}>{label}</label>
      <span className="field-box">
        {start}
        {prefix && (
          <span className="field-prefix" aria-hidden="true">
            {prefix}
          </span>
        )}
        <input {...input} id={id} value={value} onChange={(e) => onText(e.target.value)} />
      </span>
    </div>
  )
}

const canPick = () => 'showPicker' in (globalThis.HTMLInputElement?.prototype ?? {})

/**
 * A date typed day first. `value` and `onValue` are ISO or ''; the typed text stays here.
 * A wrong date makes the input invalid, so a form cannot be submitted over it.
 * With `errorId` the parent shows the message there; else it shows under the box.
 */
export function DateField({
  label,
  value,
  onValue,
  onBlur,
  errorId,
  invalid = false,
  cls = '',
  id: given,
  ...input
}: {
  label: string
  value: string
  onValue: (iso: string, error: string | null) => void
  errorId?: string
  invalid?: boolean
  cls?: string
} & InputHTMLAttributes<HTMLInputElement>) {
  const own = useId()
  const id = given ?? own
  const [text, setText] = useState(() => (value ? typedDay(value) : ''))
  const [shown, setShown] = useState<string | null>(null)
  const ref = useRef<HTMLInputElement>(null)
  const native = useRef<HTMLInputElement>(null)

  const type = (next: string) => {
    const day = next.trim() ? parseDay(next) : { iso: '' }
    const error = 'error' in day ? day.error : null
    setText(next)
    setShown(null)
    ref.current?.setCustomValidity(error ?? '')
    onValue('iso' in day ? day.iso : '', error)
  }

  const wrong = invalid || shown != null
  return (
    <div className={`field ${cls}`}>
      <label htmlFor={id}>{label}</label>
      <span className="field-box">
        <input
          {...input}
          ref={ref}
          id={id}
          inputMode="numeric"
          placeholder="dd/mm/yyyy"
          autoComplete="off"
          value={text}
          aria-invalid={wrong || undefined}
          aria-describedby={errorId ?? (shown ? `${own}-error` : undefined)}
          onChange={(e) => type(e.target.value)}
          onBlur={(e) => {
            const day = text.trim() ? parseDay(text) : null
            if (day && 'iso' in day) setText(typedDay(day.iso))
            else if (day && !errorId) setShown(day.error)
            onBlur?.(e)
          }}
        />
        {canPick() && (
          <>
            {/* Only there for its calendar. */}
            <input
              ref={native}
              type="date"
              className="date-native"
              tabIndex={-1}
              aria-hidden="true"
              max={new Date().toISOString().slice(0, 10)}
              onChange={(e) => {
                if (!e.target.value) return
                type(typedDay(e.target.value))
                ref.current?.focus()
              }}
            />
            <button
              type="button"
              className="btn btn-icon date-pick"
              aria-label="Open the calendar"
              disabled={input.disabled}
              onClick={() => {
                const day = parseDay(text)
                native.current!.value = 'iso' in day ? day.iso : ''
                try {
                  native.current!.showPicker()
                } catch {
                  /* not allowed here (an iframe, no gesture): typing still works */
                }
              }}
            >
              <CalendarIcon />
            </button>
          </>
        )}
      </span>
      {shown && !errorId && (
        <span id={`${own}-error`} className="hint hint-err" role="alert">
          {shown}
        </span>
      )}
    </div>
  )
}

export type Currency = 'eur' | 'usd'

/** An amount with the currency chosen inside its box. */
export function MoneyField({ currency, onCurrency, ...field }: FieldProps & { currency: Currency; onCurrency: (c: Currency) => void }) {
  const euro = currency === 'eur'
  return (
    <Field
      inputMode="decimal"
      placeholder="0,00"
      aria-label={`${field.label}, in ${euro ? 'euros' : 'dollars'}`}
      {...field}
      start={
        <span className="field-switch" role="group" aria-label="Paid in">
          {(['eur', 'usd'] as const).map((c) => (
            <button key={c} type="button" aria-label={c === 'eur' ? 'Euro' : 'Dollar'} aria-pressed={currency === c} onClick={() => onCurrency(c)}>
              {c === 'eur' ? '€' : '$'}
            </button>
          ))}
        </span>
      }
    />
  )
}

function Choice({ label, options, value, onValue, focus }: { label: string; options: string[]; value: string; onValue: (v: string) => void; focus?: boolean }) {
  return (
    <div className="field full">
      <span aria-hidden="true">{label}</span>
      <div className="seg" role="group" aria-label={label}>
        {options.map((o) => (
          <button key={o} type="button" className="btn btn-ghost btn-sm" aria-pressed={value === o} data-focus={(focus && value === o) || undefined} onClick={() => onValue(o)}>
            {o}
          </button>
        ))}
      </div>
    </div>
  )
}

export function HowYouGotIt({ notBought, onNotBought, focus }: { notBought: boolean; onNotBought: (v: boolean) => void; focus?: boolean }) {
  return (
    <Choice
      label="How you got it"
      options={['Bought it', "Didn't buy it"]}
      value={notBought ? "Didn't buy it" : 'Bought it'}
      onValue={(v) => onNotBought(v !== 'Bought it')}
      focus={focus}
    />
  )
}

/** Where an item you didn't buy came from. */
export function CameFrom({ got, other, onChange }: { got: string; other: string; onChange: (patch: { got?: string; other?: string }) => void }) {
  return (
    <>
      <Choice label="Came from" options={[...NOT_BOUGHT, 'Other']} value={got} onValue={(v) => onChange({ got: v })} />
      {got === 'Other' && <Field label="Other (optional)" cls="half" maxLength={100} value={other} onText={(v) => onChange({ other: v })} />}
    </>
  )
}
