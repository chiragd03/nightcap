// The web app's watch party belongs to the household this page is on: its storage keys carry that
// household's id ("nightcap.party.@{id}.saved"), and its tabs talk on that household's channel, so a tab on
// another household never picks up, leaves or clears it. Fixed for the page's life: a switch of household
// reloads the page (api.ts reloadAt).

import { signIns } from '../signIns'

const read = () => { try { return signIns(localStorage, sessionStorage).activeId() ?? '' } catch { return '' } }

/** The household this page's party state is kept under ("": none: a page signed out). */
export const partyScope = typeof localStorage === 'undefined' ? '' : read()

const PARTY = 'nightcap.party.'
/** Where [key] is kept for household [scope]: a party key under its household; the debug switch, and any
 * other key, as it is. */
export function scopedKey(key: string, scope = partyScope): string {
  if (!key.startsWith(PARTY) || key === `${PARTY}debug` || key.startsWith(`${PARTY}@`)) return key
  return `${PARTY}@${scope}.${key.slice(PARTY.length)}`
}

/** Every party key of household [scope] starts with this. */
export const scopePrefix = (scope = partyScope) => `${PARTY}@${scope}.`

/** A Storage whose party keys are household [scope]'s. */
export function scopedStorage(base: { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }, scope = partyScope) {
  return {
    getItem: (k: string) => base.getItem(scopedKey(k, scope)),
    setItem: (k: string, v: string) => base.setItem(scopedKey(k, scope), v),
    removeItem: (k: string) => base.removeItem(scopedKey(k, scope)),
  }
}
