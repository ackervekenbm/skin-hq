// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { useEffect, useRef, useState, type ReactNode } from 'react'

/** A modal <dialog>: the browser keeps focus inside and closes it on Escape. */
export function Dialog({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  const [opener] = useState(() => globalThis.document?.activeElement as HTMLElement | null | undefined)
  useEffect(() => {
    const dialog = ref.current!
    if (!dialog.open) dialog.showModal()
    return () => {
      if (!dialog.isConnected) opener?.focus()
    }
  }, [opener])
  return (
    <dialog ref={ref} className="settings-card ledger-dialog" aria-label={label} onClose={onClose}>
      {children}
      {/* Last in the page order, so the first field gets the focus. */}
      <button type="button" className="btn btn-icon card-close" aria-label="Close" onClick={onClose}>
        ×
      </button>
    </dialog>
  )
}

export type Currency = 'eur' | 'usd'

export function CurrencySwitch({ value, onChange }: { value: Currency; onChange: (c: Currency) => void }) {
  return (
    <div className="currency-switch" role="group" aria-label="Paid in">
      {(['eur', 'usd'] as const).map((c) => (
        <button
          key={c}
          type="button"
          className={`btn btn-sm ${value === c ? 'btn-primary' : 'btn-ghost'}`}
          aria-pressed={value === c}
          onClick={() => onChange(c)}
        >
          {c === 'eur' ? '€ euro' : '$ dollar'}
        </button>
      ))}
    </div>
  )
}
