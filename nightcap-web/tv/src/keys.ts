// The remote's keys as the app's own words. Samsung sends Back as 10009 and LG as 461; a desktop
// browser uses Escape (or Backspace outside a text field). The media keys: Samsung's codes once
// registered (platform.registerKeys), LG's and the browser's names.

export type Key = 'up' | 'down' | 'left' | 'right' | 'ok' | 'back'
  | 'playpause' | 'play' | 'pause' | 'stop' | 'ff' | 'rw' | 'next' | 'prev' | 'chup' | 'chdown'
  | Digit
/** The remote's number keys (and a keyboard's, the number pad's too): a watch party's code. */
export type Digit = '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9'
export const isDigit = (k: Key | null): k is Digit => k !== null && k.length === 1 && k >= '0' && k <= '9'

const BY_CODE: Record<number, Key> = {
  37: 'left', 38: 'up', 39: 'right', 40: 'down', 13: 'ok',
  10009: 'back', 461: 'back', 27: 'back',
  10252: 'playpause', 415: 'play', 19: 'pause', 413: 'stop', 417: 'ff', 412: 'rw', 10233: 'next', 10232: 'prev',
  // (Channel up and down: LG's page keys, Samsung's own once registered.)
  33: 'chup', 34: 'chdown', 427: 'chup', 428: 'chdown',
  // (Some Samsung on-screen keyboards finish with Done.)
  65376: 'ok',
}
const BY_NAME: Record<string, Key> = {
  ArrowLeft: 'left', ArrowUp: 'up', ArrowRight: 'right', ArrowDown: 'down', Enter: 'ok', Escape: 'back',
  MediaPlayPause: 'playpause', MediaPlay: 'play', MediaPause: 'pause', MediaStop: 'stop',
  MediaFastForward: 'ff', MediaRewind: 'rw', MediaTrackNext: 'next', MediaTrackPrevious: 'prev',
}

const typing = (el: Element | null) => el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement

export function keyOf(e: KeyboardEvent): Key | null {
  if (e.key === 'Backspace') return typing(document.activeElement) ? null : 'back'
  const named = BY_NAME[e.key] ?? BY_CODE[e.keyCode]
  if (named) return named
  // (Digits: in a text field they're the field's; else the number row's 48-57, the number pad's 96-105.)
  if (typing(document.activeElement)) return null
  if (e.keyCode >= 48 && e.keyCode <= 57) return String(e.keyCode - 48) as Digit
  if (e.keyCode >= 96 && e.keyCode <= 105) return String(e.keyCode - 96) as Digit
  if (/^[0-9]$/.test(e.key)) return e.key as Digit
  return null
}
