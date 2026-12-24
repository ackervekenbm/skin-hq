// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { useEffect, useId, useRef, useState, type ReactNode } from 'react'

/**
 * A modal <dialog> with a fixed head: the browser keeps focus inside and closes it on Escape, unless `locked`.
 * Children are a `.dlg-main` holding `.dlg-body` (the only part that scrolls) and `.dlg-foot`.
 */
export function Dialog({
  title,
  sub,
  size,
  onClose,
  locked = false,
  children,
}: {
  title: string
  sub?: ReactNode
  size?: 'tall' | 'wide'
  onClose: () => void
  locked?: boolean
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const [opener] = useState(() => globalThis.document?.activeElement as HTMLElement | null | undefined)
  useEffect(() => {
    const dialog = ref.current!
    if (!dialog.open) {
      dialog.showModal()
      // Else the browser picks the first control, and a phone may pop up its keyboard.
      ;(dialog.querySelector<HTMLElement>('[data-focus]') ?? dialog.querySelector('h2'))?.focus()
    }
    return () => {
      if (!dialog.isConnected) opener?.focus()
    }
  }, [opener])
  return (
    <dialog
      ref={ref}
      className={`dlg dlg-${size ?? 'fixed'}`}
      aria-labelledby={titleId}
      onKeyDown={(e) => {
        if (locked && e.key === 'Escape') e.preventDefault()
      }}
      // A second Escape can close past preventDefault: open it again.
      onClose={() => (locked ? ref.current?.showModal() : onClose())}
    >
      <header className="dlg-head">
        <h2 id={titleId} tabIndex={-1}>
          {title}
        </h2>
        {sub && <p>{sub}</p>}
      </header>
      {children}
      {/* Last in the page order, so it is never the first thing Tab reaches. */}
      <button type="button" className="btn btn-icon dlg-close" aria-label="Close" disabled={locked} onClick={onClose}>
        ×
      </button>
    </dialog>
  )
}
