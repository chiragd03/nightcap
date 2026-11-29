// The watch party set up for the Samsung/LG app (the web's party/core.ts, given this TV's server, profile,
// notices and screens), and what the screens use. Loaded only when needed (party/lite.ts). Words about this
// device are the Android TV's (deviceWords TV).

import { createParty } from '../../../src/party/core'
import { playableLanguages, type Facts, type PlayAnswer } from '../../../src/party/check'
import { setDeviceWords, TV } from '../../../src/party/deviceWords'
import { START_TAIL } from '../../../src/party/watcher'
import { helloName } from '../../../src/party/names'
import * as api from '../api'
import { kind } from '../platform'
import * as profiles from '../profiles'
import * as appStore from '../store'
import { canPlay, playPath, tvHost } from '../player/tvHost'
import { notify, later } from '../ui/Notice'
import { partySettings, partyStarted, PARTY_PREFIX, refreshParty, setPartyNow, setSummary } from './lite'

export type { Where } from '../../../src/party/hub'

/** The shared code's keys ("nightcap.party.saved"…) under this app's own ("nightcap.tv.party.saved"…). */
const own = (k: string) => (k.indexOf('nightcap.party.') === 0 ? PARTY_PREFIX + k.slice('nightcap.party.'.length) : k)
const storage = {
  getItem: (k: string) => { try { return localStorage.getItem(own(k)) } catch { return null } },
  setItem: (k: string, v: string) => { try { localStorage.setItem(own(k), v) } catch { /* storage full or blocked */ } },
  removeItem: (k: string) => { try { localStorage.removeItem(own(k)) } catch { /* storage blocked */ } },
}

/** The host's start, as the Android TV says it (NightcapApp.kt:80): its menu is the side menu. */
const ANDROID_START_TAIL = 'started the watch party. Open Party in the side menu to join in.'

/** The app's build, as the server stamped it (the web app's meta), for the hello's client string. */
const BUILD = (document.querySelector('meta[name="nightcap-build"]') as HTMLMetaElement | null)?.content || 'dev'

/** What this TV plays, in which languages: as its player plays it (every track where it can switch them,
 * else the first). */
const facts = (): Facts => ({ canPlay: s => canPlay(s), langsOf: s => playableLanguages(s, tvHost.tracksSwitchable(s)) })

/** The party's own screens open (the room, the Join screen, the party's players): they say the start and
 * end themselves. */
let partyScreens = 0
export function markPartyScreen() { partyScreens++; return () => { partyScreens-- } }

const party = createParty({
  storage,
  oneTab: true,
  newsOnRejoin: true,
  client: `${kind}/${BUILD}`,
  // (The profile watching now: after a switch, the next hello carries its name and picture.)
  identity: () => {
    const p = profiles.current()
    return { name: helloName(p?.name), avatar: p ? profiles.avatar(p).key : '' }
  },
  joined: () => !!appStore.deviceKey.get(),
  signedIn: () => !!appStore.deviceKey.get() && !!appStore.currentProfile.get(),
  visible: () => document.visibilityState === 'visible',
  settings: partySettings,
  setSummary: s => setSummary(s),
  setNow: setPartyNow,
  refreshParty: () => { void refreshParty() },
  ticketCall: () => api.call('/launcher/party/ticket', { method: 'POST', timeout: 20_000 }),
  httpError: e => (e instanceof api.ServerError && e.status > 0 ? { status: e.status, error: e.message } : null),
  lookup: (type, id, signal, again) =>
    api.call<PlayAnswer>(playPath(type, id, { all: true, ...(again ? { again: again.token, pending: again.pending } : {}) }), { timeout: 90_000, signal }),
  facts,
  onPartyScreen: () => partyScreens > 0,
  // (The app's watchers: the room opened, or told in a player; NightcapApp.kt:80-86.)
  started: words => partyStarted(words.replace(START_TAIL, ANDROID_START_TAIL)),
  // (Said now, over whatever's in front; Nightcap hidden, on the next screen it shows: NightcapApp.kt:56-70.)
  told: words => (document.visibilityState === 'visible' ? notify(words) : later(words)),
  // In a party: what its player may need is fetched ahead (a server deploy later can't take it away mid-party).
  prefetch: () => {
    const quietly = (p: Promise<unknown>) => { p.catch(() => {}) }
    quietly(import('../player/Player'))
    quietly(import('hls.js'))
  },
})

/** Sets the party up (once, as its code loads), with the Android TV's words. */
export function boot() {
  setDeviceWords(TV)
  party.boot(null)
}

export const debugLog = party.debugLog
export const peek = party.peek
export const useParty = party.useParty
export const subscribe = party.subscribe
export const wake = party.wake
export const join = party.join
export const start = party.start
export const cancelJoin = party.cancelJoin
export const cancelStart = party.cancelStart
export const leave = party.leave
export const end = party.end
export const forget = party.forget
export const command = party.command
export const status = party.status
export const copies = party.copies
export const signOut = party.signOut
export const ready = party.ready
export const problemOf = party.problemOf
export const room = party.room
export const onRoomChange = party.onRoomChange
export const pickTitle = party.pickTitle
export const hostsFilmParty = party.hostsFilmParty
export const markPlayer = party.markPlayer
export const goodMatchMs = party.goodMatchMs
export const filmLink = party.filmLink
export const film = party.film
export { startProblemWords, joinProblemWords, endedWords } from '../../../src/party/words'
