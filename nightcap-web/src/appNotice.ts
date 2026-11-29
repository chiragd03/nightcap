// A notice for the whole app, not one page's (the TV's Notice.later): kept here until components/AppNotice
// says it, once the tab is shown, on whatever page is open then. Only the latest waits.

let pending: string | null = null
const listeners = new Set<() => void>()
const tell = () => listeners.forEach(l => l())

/** Says [text] in the app's corner, now if the tab is shown, else when it next is. */
export function noticeLater(text: string) {
  pending = text
  tell()
}

/** Says [text] once the app has opened again in this tab (after the reload a join or a switch makes). */
const NEXT = 'nightcap.notice.next'
export function noticeAfterReload(text: string) {
  try { sessionStorage.setItem(NEXT, text) } catch { noticeLater(text) }
}
try {
  const next = typeof sessionStorage === 'undefined' ? null : sessionStorage.getItem(NEXT)
  if (next) { sessionStorage.removeItem(NEXT); pending = next }
} catch { /* storage blocked */ }

/** The notice waiting, and taking it (once said). */
export const pendingNotice = () => pending
export function takeNotice() {
  pending = null
  tell()
}
/** Forgets the notice waiting (signing out). */
export function clearNotice() {
  if (pending === null && room === null) return
  pending = null
  room = null
  tell()
}
/** Whether a change of this browser's storage (made in another tab) is its sign-out: everything cleared.
 * (A household's sign-in gone in another tab is told as a sign-in change: api.ts onIdentityChange.) */
export const signedOutBy = (e: { key: string | null; newValue: string | null }) => e.key === null

export const watchNotice = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }

/** The watch party's room to open (the host started it), with what to say instead when it can't be
 * opened now (a player on screen, a dialog open, something being written). Held until the tab is shown. */
let room: string | null = null
export function openPartyRoom(words: string) {
  room = words
  tell()
}
export const pendingRoom = () => room
export function takeRoom() {
  room = null
  tell()
}
