// The watch party's small part, always in the app: the server's party settings (from the profile
// list), what the menu shows ("Join party" / "Party · N"), and starting the rest (the party's own
// code, loaded only when it's needed: a party kept from before, the party page, another tab's party
// handed over). The rest is in party/store.ts.

import { useSyncExternalStore } from 'react'
import { beforeSignOut, device, onIdentityChange, profile, profiles } from '../api'
import { scopedKey } from './scope'
import { profilesKey, readKept } from '../kept'
import type { Profile } from '../types'
import { parseSettings, relaysOf, type Settings } from './settings'
import type { PartyNow } from './hub'
// (Listening for presses from the start: the party's sounds may play after the first.)
import '../pressed'

type Store = typeof import('./store')

let settings: Settings | null = null
/** What the menu shows: in a party (this tab's, or another tab's as it says), and how many are in it. */
type Summary = { inParty: boolean; count: number; mine: boolean }
let summary: Summary = { inParty: false, count: 0, mine: false }
let me: Pick<Profile, 'id' | 'name' | 'avatar'> | null = null

const listeners = new Set<() => void>()
const changed = () => listeners.forEach(l => l())
const watch = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }

/** The profile list's "party" (cleaned as the TV cleans it), or none. */
export function setPartySettings(o: unknown) {
  settings = parseSettings(o)
  changed()
}
export const partySettings = () => settings

let asked = 0
/** Asks the server's party settings again (a start found them changed, the relays were saved), and
 * (unless [quietly]) tells the other tabs to. Only the latest answer counts. */
export function refreshParty(quietly = false) {
  const n = ++asked
  if (!quietly) channel?.postMessage({ t: 'news', kind: 'relays' })
  return profiles().then(r => { if (n === asked) setPartySettings(r.party) }, () => {})
}

/** The profile watching, for this browser's seat in a room. */
export function setPartyMe(p: Pick<Profile, 'id' | 'name' | 'avatar'> | undefined) { me = p ?? null }
/** The profile watching: as the session knows it, else as kept in this browser (a party rejoined on
 * load may say hello before the profiles are in). */
export function partyMe() {
  if (me) return me
  const id = profile.get()
  return readKept<Profile[]>(profilesKey())?.find(p => p.id === id) ?? null
}

/** Whether "Join party" shows: a relay to look codes up on is known, or this browser is in a party. */
export const canJoin = () => (!!settings && relaysOf(settings).length > 0) || summary.inParty
/** Whether "Watch together" shows: the server has a relay to start parties on, or this tab hosts a party (Party.kt canHost). */
export const canHost = () => !!settings?.host || (now.inParty && now.host)
/** canHost, kept up to date. */
export const useCanHost = () => useSyncExternalStore(watch, canHost)

/** The party store's news for the menu (this tab's party). */
export function setSummary(s: Summary) {
  if (s.inParty === summary.inParty && s.count === summary.count && s.mine === summary.mine) return
  summary = s
  changed()
}

/** This tab's party, as title pages need it (hosting it, the title open in it). */
let now: PartyNow = { inParty: false, host: false, open: null, live: false }
export function setPartyNow(n: PartyNow) {
  if (n.inParty === now.inParty && n.host === now.host && n.open === now.open && n.live === now.live) return
  now = n
  changed()
}
/** This tab's party, for a title page's "Watch together". */
export const usePartyNow = () => useSyncExternalStore(watch, () => now)

/** The menu's entry: shown, and its words. */
export function usePartyEntry() {
  return useSyncExternalStore(watch, () => entryOf())
}
let lastEntry: { show: boolean; label: string; count: number | null } = { show: false, label: 'Join party', count: null }
function entryOf() {
  const show = canJoin(), label = summary.inParty ? `Party · ${summary.count}` : 'Join party'
  if (show !== lastEntry.show || label !== lastEntry.label) lastEntry = { show, label, count: summary.inParty ? summary.count : null }
  return lastEntry
}

/** Whether this tab is in a party (the quiet reload after a deploy, and a reload for a screen's
 * code, must not drop it). */
export const partyActive = () => summary.mine && summary.inParty

// ---------- The rest of the party's code ----------

let loading: Promise<Store> | null = null
/** The party's own code (the client, the store): loaded once, when first needed. */
export function loadParty(): Promise<Store> {
  if (!loading) {
    loading = import('./store').then(m => { loaded = m; m.boot(channelPort); return m }, e => { loading = null; throw e })
  }
  return loading
}
let loaded: Store | null = null

type Listener = ((e: { data: unknown }) => void) | null
/** The tabs' news: one BroadcastChannel (a tab's own messages never come back to it on the same
 * object); where there's none (Safari before 15.4), a key in localStorage, whose changes every other
 * tab hears as a storage event. */
const channel: { postMessage(m: unknown): void; onmessage: Listener } | null = (() => {
  // (This household's tabs only: scope.ts.)
  if (typeof BroadcastChannel === 'function') return new BroadcastChannel(scopedKey('nightcap.party.channel')) as unknown as { postMessage(m: unknown): void; onmessage: Listener }
  if (typeof window === 'undefined') return null
  const KEY = scopedKey('nightcap.party.message')
  const c = {
    onmessage: null as Listener,
    postMessage(m: unknown) {
      try { localStorage.setItem(KEY, JSON.stringify({ m, r: Math.random() })); localStorage.removeItem(KEY) } catch { /* storage blocked */ }
    },
  }
  addEventListener('storage', e => {
    if (e.key !== KEY || !e.newValue) return
    try { c.onmessage?.({ data: JSON.parse(e.newValue).m }) } catch { /* not ours */ }
  })
  return c
})()
/** The store's end of the channel, once it's loaded. */
const channelPort = {
  postMessage: (m: unknown) => channel?.postMessage(m),
  onmessage: null as Listener,
  close: () => {},
}
export type ChannelPort = typeof channelPort

const kept = (k: string) => { try { return localStorage.getItem(scopedKey(k)) !== null } catch { return false } }
const signedIn = () => !!device.get() && !!profile.get()
/** A party this browser is in, kept to rejoin (the live player asks: it may be this party's host's). */
export const partyKept = () => kept('nightcap.party.saved')
/** A party this browser was in (to rejoin), or an End still on its way. */
const somethingKept = () => kept('nightcap.party.saved') || kept('nightcap.party.pendingEnd')

/** Loads the party's code when there's a party to pick up (this tab in use: shown, back online), or
 * an End still to deliver (signed out or not). */
function pickUp() {
  if (loaded) return void loaded.wake()
  if (signedIn() ? somethingKept() : kept('nightcap.party.pendingEnd')) loadParty().then(m => m.wake(), () => {})
}

if (channel) {
  channel.onmessage = e => {
    // (The relays saved in another tab: asked again here too.)
    if ((e.data as { kind?: string })?.kind === 'relays') refreshParty(true)
    if (channelPort.onmessage) return channelPort.onmessage(e)
    // (Before the party's code is here: another tab's summary for the menu; its party handed over
    // (the holding tab closed) picked up if this tab is the one being used.)
    const m = e.data as { t?: string; kind?: string; inParty?: boolean; count?: number }
    if (m?.t === 'news' && m.kind === 'summary') setSummary({ inParty: !!m.inParty, count: m.count ?? 0, mine: false })
    if (m?.t === 'bye' && document.visibilityState === 'visible') pickUp()
  }
}

if (typeof window !== 'undefined') {
  // A party kept from before (a reload, a tab closed and opened again) is rejoined at once; an End
  // still on its way goes on.
  if (signedIn() ? somethingKept() : kept('nightcap.party.pendingEnd')) loadParty().catch(() => {})
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') pickUp() })
  addEventListener('pageshow', e => { if ((e as PageTransitionEvent).persisted) pickUp() })
  addEventListener('online', pickUp)
  addEventListener('focus', pickUp)
  // Signing out leaves the party (ends it, for its host) first, from whichever tab holds it.
  beforeSignOut(() => (loaded || somethingKept() ? loadParty().then(m => m.signOut()) : Promise.resolve()))
  // Another profile watching here: the party stays, as on the TV; its next hello carries the new
  // name and picture.
  // (A profile just chosen: a party kept from before is picked up now.)
  onIdentityChange(() => { me = null; pickUp() })
}
