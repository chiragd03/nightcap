import { useEffect, type RefObject } from 'react'

// The watch party's dialogs over a player (its panel, the code card, the screens over a channel), for the
// keyboard: focus goes in when one opens (its [first] button, else its first), Tab and Shift+Tab stay in it,
// and focus goes back to where it was when it closes.

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** The buttons Tab moves between in [box], in order. */
export const focusables = (box: ParentNode) => [...box.querySelectorAll<HTMLElement>(FOCUSABLE)]

/** Where Tab (or Shift+Tab, [back]) goes from [at] among [list]: round, so it stays in the dialog. */
export function nextFocus<T>(list: T[], at: T | null, back: boolean): T | null {
  if (!list.length) return null
  const i = at === null ? -1 : list.indexOf(at)
  if (i < 0) return back ? list[list.length - 1] : list[0]
  return list[(i + (back ? list.length - 1 : 1)) % list.length]
}

/** [fallback]: where focus goes on close when where it was is gone (the player's Pause, say). */
export function useDialogFocus(box: RefObject<HTMLElement | null>, first?: string, fallback?: string) {
  useEffect(() => {
    const el = box.current
    if (!el) return
    const before = document.activeElement as HTMLElement | null
    ;(first ? el.querySelector<HTMLElement>(first) : null)?.focus() ?? focusables(el)[0]?.focus()
    if (!el.contains(document.activeElement)) focusables(el)[0]?.focus()
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return
      const to = nextFocus(focusables(el), document.activeElement as HTMLElement | null, e.shiftKey)
      if (!to) return
      e.preventDefault()
      to.focus()
    }
    el.addEventListener('keydown', key)
    return () => {
      el.removeEventListener('keydown', key)
      // (Back where it was, if that's still on the page.)
      if (before && before.isConnected && before !== document.body) before.focus({ preventScroll: true })
      else if (fallback) document.querySelector<HTMLElement>(fallback)?.focus({ preventScroll: true })
    }
  }, [box, first, fallback])
}
