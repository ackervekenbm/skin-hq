// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react'

/** Opens the <dialog> on its [data-focus] or heading, and gives the focus back when it goes. */
function useModal(ref: RefObject<HTMLDialogElement | null>) {
  const [opener] = useState(() => globalThis.document?.activeElement as HTMLElement | null | undefined)
  // The opener may be gone after a save ("Add buy price" becomes an amount): its row stays.
  const [row] = useState(() => opener?.closest?.('tr'))
  useEffect(() => {
    const dialog = ref.current!
    if (!dialog.open) {
      dialog.showModal()
      // Else the browser picks the first control, and a phone may pop up its keyboard.
      ;(dialog.querySelector<HTMLElement>('[data-focus]') ?? dialog.querySelector('h2'))?.focus()
    }
    return () => {
      if (dialog.isConnected) return
      if (opener?.isConnected) opener.focus()
      else ((row?.isConnected && row.querySelector<HTMLElement>('.acts button')) || document.querySelector<HTMLElement>('.workspace h2'))?.focus()
    }
  }, [ref, opener, row])
}

/**
 * The item details and Settings: a modal whose card scrolls as a whole. The <dialog> is the dimmed area around it,
 * and closes on a click that also started there: selecting text in the card and letting go outside is not one.
 */
export function Overlay({ label, className, onClose, children }: { label: string; className: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  const pressed = useRef(false)
  useModal(ref)
  return (
    <dialog
      ref={ref}
      className={className}
      aria-label={label}
      onClose={onClose}
      onPointerDown={(e) => {
        pressed.current = e.target === e.currentTarget
      }}
      onClick={(e) => {
        if (pressed.current && e.target === e.currentTarget) onClose()
      }}
    >
      {children}
    </dialog>
  )
}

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
  useModal(ref)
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
