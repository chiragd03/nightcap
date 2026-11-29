// The watch party's small part, always in the TV app (as the Android TV's Party object, before a party):
// the server's party settings from the profile list, what the side menu shows ("Join party" / "Party · N"),
// whether Watch together shows, and loading the rest (party/store.ts) only when it's needed: a party kept
// from before (rejoined at start, when the app is shown again, back online), Join party, Watch together.

import { useSyncExternalStore } from 'react'
import { parseSettings, relaysOf, type Settings } from '../../../src/party/settings'
import type { PartyNow } from '../../../src/party/hub'
import * as store from '../store'
// (Listening for presses from the start: the party's sounds may play after the first.)
import '../../../src/pressed'

type Store = typeof import('./store')

/** The TV app's own keys for a party (the web app's share this address in a desktop browser). */
export const PARTY_PREFIX = 'nightcap.tv.party.'

let settings: Settings | null = null
/** What the menu shows: in a party, and how many are in it. */
type Summary = { inParty: boolean; count: number }
let summary: Summary = { inParty: false, count: 0 }
let now: PartyNow = { inParty: false, host: false, open: null, live: false }

const listeners = new Set<() => void>()
const changed = () => listeners.forEach(l => l())
const watch = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }

/** The profile list's "party" (cleaned as the TV cleans it, Profiles.kt), or none. */
function readSettings() {
  try {
    const got = JSON.parse(store.profileList.get() ?? '{}') as { party?: unknown }
    return parseSettings(got.party)
  } catch { return null }
}
/** The server's party settings, as the profile list last said them. */
export const partySettings = () => settings
// (Read again whenever the profile list kept here changes: each download.)
settings = readSettings()
store.onStoreChange(() => {
  const s = readSettings()
  if (JSON.stringify(s) !== JSON.stringify(settings)) { settings = s; changed() }
})

/** Asks the server's party settings again (a start found them changed: NO_PARTIES), Party.kt:322-324. */
export function refreshParty() {
  return import('../profiles').then(p => p.download()).catch(() => {})
}

/** Whether "Join party" shows: a relay to look codes up on is known, or this TV is in a party (Party.kt:257). */
export const canJoin = () => (!!settings && relaysOf(settings).length > 0) || summary.inParty
/** Whether "Watch together" shows: the server has a relay to start parties on, or this TV hosts a party
 * (Party.kt:254). */
export const canHost = () => !!settings?.host || (now.inParty && now.host)
export const useCanHost = () => useSyncExternalStore(watch, canHost)

export function setSummary(s: { inParty: boolean; count: number }) {
  if (s.inParty === summary.inParty && s.count === summary.count) return
  summary = { inParty: s.inParty, count: s.count }
  changed()
}
export function setPartyNow(n: PartyNow) {
  if (n.inParty === now.inParty && n.host === now.host && n.open === now.open && n.live === now.live) return
  now = n
  changed()
}
/** This TV's party, as title pages need it (hosting it, the title open in it, a live channel's). */
export const usePartyNow = () => useSyncExternalStore(watch, () => now)
export const partyNow = () => now

/** The side menu's entry: whether it shows, and its words (Nav.kt:46-49). */
let lastEntry = { show: false, label: 'Join party' }
function entryOf() {
  const show = canJoin(), label = summary.inParty ? `Party · ${Math.max(1, summary.count)}` : 'Join party'
  if (show !== lastEntry.show || label !== lastEntry.label) lastEntry = { show, label }
  return lastEntry
}
export const usePartyEntry = () => useSyncExternalStore(watch, entryOf)

/** What the app does when the host starts (its room opened, or a notice in a player), set by the app's
 * watchers (App.tsx). */
let onStarted: (words: string) => void = () => {}
export const whenPartyStarted = (f: (words: string) => void) => { onStarted = f }
export const partyStarted = (words: string) => onStarted(words)

// ---------- The rest of the party's code ----------

let loading: Promise<Store> | null = null
let loaded: Store | null = null
/** The party's own code (the client, the store): loaded once, when first needed. */
export function loadParty(): Promise<Store> {
  if (!loading) loading = import('./store').then(m => { loaded = m; m.boot(); return m }, e => { loading = null; throw e })
  return loading
}

const kept = (k: string) => { try { return localStorage.getItem(PARTY_PREFIX + k) !== null } catch { return false } }
/** A party this TV was in (to rejoin), or an End still on its way. */
const somethingKept = () => kept('saved') || kept('pendingEnd')
/** A party kept to rejoin (the live player asks: it may be this party's host's). */
export const partyKept = () => kept('saved')

/** Picks a kept party up (the app shown again, back online), or an End still to deliver. */
function pickUp() {
  if (loaded) return void loaded.wake()
  if (somethingKept()) loadParty().then(m => m.wake(), () => {})
}

if (typeof window !== 'undefined') {
  // A party kept from before (the app closed and opened again) is rejoined at once, as Party.kt:223-240.
  if (somethingKept()) loadParty().catch(() => {})
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') pickUp() })
  addEventListener('online', pickUp)
}
