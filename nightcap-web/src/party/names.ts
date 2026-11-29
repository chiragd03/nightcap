// People's names in a party: what this browser says it's called, and how a name is shown.

/** At most this many letters of a name are shown (seats, notes), as on the TV (Party.kt NAME_SHOWN). */
export const NAME_SHOWN = 14
/** The relay keeps at most this many letters of a name (core.ts MAX_NAME). */
const NAME_MOST = 40

/** A name as it may be shown: no control, invisible or direction-changing characters (the relay
 * doesn't take them out, and they could hide or reorder text), as the relay cleans its own name. */
export const cleanName = (name: string) => name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')

/** A person's name as the screens show it: at most 14 letters (not UTF-16 halves), else cut with
 * "…", so a 40-letter name never breaks a line or a button. */
export function shortName(name: string): string {
  const t = cleanName(name).trim()
  const letters = Array.from(t)
  if (letters.length <= NAME_SHOWN) return t
  return letters.slice(0, NAME_SHOWN - 1).join('').trimEnd() + '…'
}

/** This browser's name in the room: the profile's, at most 40 letters, or "Guest". */
export function helloName(profileName: string | null | undefined): string {
  const t = Array.from((profileName ?? '').trim()).slice(0, NAME_MOST).join('').trim()
  return t || 'Guest'
}
