// Saving the household's party relays (Settings › Watch parties): what's sent, and a refusal in words.

import { ApiError, errorWords } from './errors'

export const SAVE_FAILED = "Couldn't save the relays. Try again."
export const TOO_SLOW = 'The server took too long. Try again.'

/** The whole list as the server reads it: each relay's address, and its name only when it has one. */
export const relaysBody = (list: { url: string; name?: string }[]) =>
  ({ relays: list.map(r => (r.name ? { url: r.url, name: r.name } : { url: r.url })) })

/** Why a save was refused, for people, and the entry at fault (0-based; null for the list itself).
 * [added]: where the relay being added is in the list sent (its refusal needs no number). */
export function relayRefusal(e: unknown, added?: number): { why: string; index: number | null } {
  if (e instanceof DOMException && e.name === 'TimeoutError') return { why: TOO_SLOW, index: null }
  if (!(e instanceof ApiError)) return { why: errorWords(e), index: null }
  if (e.status === 413) return { why: SAVE_FAILED, index: null }
  const data = e.data && typeof e.data === 'object' ? e.data as { index?: unknown } : undefined
  // (A refusal about the list or one entry: the server's own words, written for people, whatever
  // their first letter; its raw "bad request" answers aren't.)
  if (e.status === 400 && data && 'index' in data) {
    if (/^bad request/.test(e.message)) return { why: SAVE_FAILED, index: null }
    const index = typeof data.index === 'number' ? data.index : null
    return { why: index === null || index === added ? e.message : `Relay ${index + 1}: ${e.message}`, index }
  }
  return { why: errorWords(e), index: null }
}
