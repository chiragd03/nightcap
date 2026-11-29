import { useEffect, useRef, useState } from 'react'
import type { IconName } from '../icons'
import { focus, focusFirst } from '../focus'
import { useKeys } from '../nav'
import Icon from './Icon'
import './Sheet.css'

// The glass menu: a title, a line under it, and choices. Up and Down move (and
// stop at the ends), Left and Right do nothing, OK picks, Back closes it. Focus goes back to what
// opened it before it's gone. As Android's Sheet.show: [busy] puts a spinner by the title (a wait),
// [backCloses] false leaves Back doing nothing (only a choice closes it), [lines] is how many lines the
// line under the title may take, and [onCancel] runs when Back closes it.

/** [now]: runs the moment it's picked, not once the card has faded (a Cancel racing an answer). */
export type Choice = { icon: IconName; label: string; run: () => void; now?: boolean }

/** What opened the card last shown. */
let lastOpener: HTMLElement | null = null

export default function Sheet({ title, subtitle, choices, onClose, onCancel, busy, backCloses = true, lines }: {
  title: string; subtitle?: string; choices: Choice[]; onClose: () => void
  onCancel?: () => void; busy?: boolean; backCloses?: boolean; lines?: number
}) {
  // (Opened from another card (an answer after a wait): focus goes back to what opened that one.)
  const opener = useRef<HTMLElement | null>(null)
  if (!opener.current) {
    const at = document.activeElement as HTMLElement | null
    opener.current = at && at.closest('.sheet') ? lastOpener : at
    lastOpener = opener.current
  }
  const box = useRef<HTMLDivElement>(null)
  const [closing, setClosing] = useState(false)
  useEffect(() => { focusFirst(box.current) }, [])
  // (Taken away without closing (the wait's answer came): focus isn't left on nothing.)
  useEffect(() => () => {
    const at = document.activeElement
    if (!at || at === document.body || !at.isConnected || (box.current && box.current.contains(at))) {
      const o = opener.current
      setTimeout(() => { const now = document.activeElement; if (!now || now === document.body || !now.isConnected) focus(o) }, 0)
    }
  }, [])

  const close = (then?: () => void) => {
    if (closing) return
    focus(opener.current)
    setClosing(true)
    setTimeout(() => { onClose(); then?.() }, 150)
  }
  useKeys(key => {
    if (key === 'back') { if (backCloses) close(onCancel); return true }
    if (key === 'left' || key === 'right') return true
  })

  return (
    <div className={`sheet-dim${closing ? ' closing' : ''}`}>
      <div ref={box} className="sheet" data-scope="" role="menu" aria-label={title}>
        {busy ? <b className="sheet-title busy"><i className="sheet-spin" aria-hidden />{title}</b> : <b className="sheet-title">{title}</b>}
        {subtitle && <span className={`sheet-sub${lines ? ' clamp' : ''}`} style={lines ? { WebkitLineClamp: lines } : undefined}>{subtitle}</span>}
        {choices.map(c => (
          <button key={c.label} className="sheet-item" data-f="" role="menuitem" onClick={() => { if (c.now) { c.run(); close() } else close(c.run) }}>
            <Icon name={c.icon} size={16} /> {c.label}
          </button>
        ))}
      </div>
    </div>
  )
}
