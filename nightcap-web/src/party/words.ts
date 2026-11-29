// The watch party's words, as the Android TV says them (PartyActivity.kt), except where a browser
// isn't a TV: lines about this device say "browser" or what was pressed ("Click again…"), lines about
// the others keep "TV".

import type { Problem } from './relayHttp'

export const JOIN_HINT = 'It joins when you enter the last digit'
export const JOINING = 'Joining…  (Esc to cancel)'
export const ALL_DIGITS = 'Enter all 6 digits.'
export const TYPE_OR_PASTE = 'You can type or paste the code'
export const ELSEWHERE = 'Your watch party is open in another tab.'

/** Why a code didn't work, on the join screen. */
export function joinProblemWords(p: Problem): string {
  switch (p) {
    case 'NOT_FOUND': return "No party with that code. Check the six digits with the host, or add the host's party relay in Nightcap on the web."
    case 'BUSY': return 'Watch parties are busy. Try again in a minute.'
    case 'WRONG_CODES': return 'Too many wrong codes. Wait a minute, then try again.'
    case 'SERVER': return "Can't look up party codes right now. Try again in a minute."
    case 'NO_PARTIES': return "Watch parties aren't set up on this Nightcap server."
    case 'CANCELLED': return JOIN_HINT
    case 'UNREACHABLE': return "Can't reach the party relay. Make sure it's running, then try again."
    default: return "You're offline. Check your internet, then try again."
  }
}

/** Why a party couldn't start. */
export function startProblemWords(p: Problem): string | null {
  switch (p) {
    case 'BUSY': return 'Watch parties are busy. Try again in a minute.'
    case 'TOO_MANY': return 'Too many parties were started here this hour. Try again later.'
    case 'SERVER': return 'The party server had a problem. Try again in a minute.'
    case 'NO_PARTIES': return "Watch parties aren't set up on this Nightcap server."
    case 'UNREACHABLE': return "Can't reach the party relay. Make sure it's running, then try again."
    case 'CANCELLED': return null
    default: return "You're offline. Check your internet, then try again."
  }
}

/** How long this party lasts: a live channel's longer (its relay's liveLifeMs), as the relay keeps it. */
export const lifeOf = (limits: { lifeMs: number; liveLifeMs: number }, title: Record<string, unknown> | null | undefined) =>
  title?.kind === 'live' ? limits.liveLifeMs : limits.lifeMs

/** How long a party lasts, in words ("6 hours"). */
export const lifeWords = (lifeMs: number) => { const h = Math.floor(lifeMs / 3_600_000); return h === 1 ? '1 hour' : `${h} hours` }

/** Why the party ended, as the room says it. */
export function endedWords(ended: string, host: boolean, hostName: string, maxPeople: number, lifeMs: number): string {
  switch (ended) {
    case 'host': return host ? 'You ended the party.' : `${hostName} ended the party.`
    case 'bad': return "Couldn't join the party."
    case 'full': return `The party is full (${maxPeople} TVs).`
    case 'left': return 'You left the party.'
    case 'host_gone': return `${hostName} was away too long, so the party ended.`
    case 'unreachable': return host ? "Couldn't reach the party. Try again in a moment." : "Couldn't reach the party. Check the code with the host, or try again."
    case 'expired': return `Parties last ${lifeWords(lifeMs)}, so this one ended.`
    case 'stopped': return 'The party server restarted, so the party ended.'
    case 'budget': return 'The party reached its limit, so it ended.'
    default: return 'The party has ended.'
  }
}

/** How the second press was asked for: by what made the first (a mouse, a touch, a key; a TV's remote). */
export type Press = 'mouse' | 'touch' | 'key' | 'remote'
const verb = (p: Press) => (p === 'mouse' ? 'Click' : p === 'touch' ? 'Tap' : p === 'remote' ? 'Press OK' : 'Press')
/** The End or Leave button while it asks for a second press. */
export const confirmButton = (p: Press, host: boolean) => `${verb(p)} again to ${host ? 'end it' : 'leave'}`
/** The room's line meanwhile. */
export const confirmLine = (p: Press, host: boolean) =>
  host ? `${verb(p)} again to end the party for everyone` : `${verb(p)} again to leave the party`

/** An edit of the code: the field's new text (typed, a digit deleted), a key pressed on the keypad, or
 * text pasted. */
export type Edit = { value: string } | { key: string } | { paste: string }

/** The code in pasted text: a run of exactly six digits standing alone ("Code 123 456", or "…on
 * 2026-11-25, code 123456"), else the first six digits; "" when it has none. */
export function codeIn(text: string): string {
  const alone = /(?:^|\D)(\d{6})(?!\d)/.exec(text)?.[1] ?? /(?:^|\D)(\d{3})[ -](\d{3})(?!\d)/.exec(text)?.slice(1).join('')
  return alone ?? text.replace(/\D/g, '').slice(0, 6)
}

/** The code after an edit, and whether it joins now. A paste (or an autofill: six or more digits at
 * once) is the whole code; one with no digits changes nothing. The sixth digit typed joins. After a
 * code that didn't work ([failed]), a digit typed (wherever the caret was) starts a new code; Delete
 * keeps the rest for fixing one digit, and the same code is never joined again by itself (Join, or
 * Enter, tries it again). */
export function codeAfter(prev: string, failed: boolean, edit: Edit): { code: string; join: boolean } {
  const d = 'value' in edit ? edit.value.replace(/\D/g, '') : ''
  if ('paste' in edit || ('value' in edit && d.length - prev.length >= 6)) {
    // (Filled in after digits typed already: the new ones are the code.)
    const code = codeIn('paste' in edit ? edit.paste : d.startsWith(prev) ? d.slice(prev.length) : d)
    if (!code) return { code: prev, join: false }
    return { code, join: code.length === 6 }
  }
  let code: string
  if ('key' in edit) code = failed ? edit.key : prev.length < 6 ? prev + edit.key : prev
  else if (failed && d.length === prev.length + 1) {
    // (The digit typed: where the new text first differs from the old.)
    let i = 0
    while (i < prev.length && d[i] === prev[i]) i++
    code = d[i]
  } else code = d.slice(0, 6)
  return { code, join: code.length === 6 && code !== prev }
}
