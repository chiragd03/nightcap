// The watch party set up for this page (party/core.ts, given the web app's own server, notices and screens),
// and what the screens use. Loaded only when needed (party/lite.ts).

import * as api from '../api'
import { BUILD } from '../appUpdate'
import { avatarOf } from '../avatars'
import { ApiError } from '../errors'
import { createParty } from './core'
import { partyMe, partySettings, refreshParty, setPartyNow, setSummary, type ChannelPort } from './lite'
import { helloName } from './names'
import { smartSupported } from '../compat'
import { onReadable, provenReadable } from '../smartReadable'
import { webHost } from '../player/webHost'
import { playableLanguages, type Facts, type PlayAnswer } from './check'
import { scopedStorage } from './scope'
import { noticeLater, openPartyRoom } from '../appNotice'

export type { Where } from './hub'

// (Its party keys this household's: scope.ts.)
const storage = scopedStorage({
  getItem: (k: string) => { try { return localStorage.getItem(k) } catch { return null } },
  setItem: (k: string, v: string) => { try { localStorage.setItem(k, v) } catch { /* storage full or blocked */ } },
  removeItem: (k: string) => { try { localStorage.removeItem(k) } catch { /* storage blocked */ } },
})

/** This browser's facts for the check: what it plays, in which languages (the party player's own rules:
 * as the browser plays it, the smart way, or YouTube's player). */
function facts(): Facts {
  const smart = smartSupported()
  return {
    canPlay: s => webHost.canPlay(s),
    // (Its other tracks only once this page is known to read files of its kind: else, as played as it is,
    // its first; the copies are said again when that becomes known: onReadable below.)
    langsOf: s => playableLanguages(s, smart && webHost.tracksSwitchable(s) && provenReadable(s)),
  }
}

const party = createParty({
  storage,
  client: `web/${BUILD}`,
  // (The profile watching now: after a switch, the next hello carries its name and picture.)
  identity: () => {
    const p = partyMe()
    return { name: helloName(p?.name), avatar: avatarOf(p?.avatar, p?.id ?? '').key }
  },
  joined: () => !!api.device.get(),
  signedIn: () => !!api.device.get() && !!api.profile.get(),
  visible: () => document.visibilityState === 'visible',
  settings: partySettings,
  setSummary,
  setNow: setPartyNow,
  refreshParty,
  ticketCall: signal => api.partyTicket(signal),
  httpError: e => {
    if (!(e instanceof ApiError)) return null
    const data = e.data as { error?: unknown } | undefined
    return { status: e.status, error: typeof data?.error === 'string' ? data.error : null }
  },
  lookup: (type, id, signal, again) => api.play(type, id, { signal, all: true, ...(again ? { again: again.token, pending: again.pending } : {}) }) as Promise<PlayAnswer>,
  facts,
  onPartyScreen: () => location.pathname.endsWith('/party'),
  // (The host started: a guest browsing is taken to the room (which opens the film), as on a TV; one in a
  // player, or busy with something, is told.)
  started: words => openPartyRoom(words),
  told: words => noticeLater(words),
  // In a party: what its player may need is fetched ahead (a deploy later can't take it away mid-party).
  prefetch: () => {
    const quietly = (p: Promise<unknown>) => { p.catch(() => {}) }
    quietly(import('../screens/Player'))
    quietly(import('./inPlayer'))
    quietly(import('../screens/LiveTv'))
    quietly(import('hls.js'))
    if (smartSupported()) quietly(import('../smartplay'))
  },
})

/** Sets the party up for this page (once, as its code loads). */
export const boot = (port: ChannelPort) => party.boot(port)
// (A kind of file found readable here, or not: this browser's copies worked out again and said.)
onReadable(() => party.refreshCopies())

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
export { ELSEWHERE, startProblemWords } from './words'
export const problemOf = party.problemOf
export const room = party.room
export const onRoomChange = party.onRoomChange
export const pickTitle = party.pickTitle
export const hostsFilmParty = party.hostsFilmParty
export const markPlayer = party.markPlayer
export const goodMatchMs = party.goodMatchMs
export const filmLink = party.filmLink
export const film = party.film

/** The live channel this browser hosts a party on, as its player had it (an event's card keeps its
 * sources when the player is opened again from the party's page; the TV's hostChannel). */
export const liveHost: { card: api.LiveCard | null } = { card: null }
