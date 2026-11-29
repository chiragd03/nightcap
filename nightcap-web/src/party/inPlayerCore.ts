// The watch party inside the film player (loaded by the player only when it opens for a party): the
// player's own rules made the party's (the Android TV's WatchActivity in a party), and its film player
// (party/filmPlayer.ts) given the party as this page holds it. Shared by the web app (party/inPlayer.ts) and
// the Samsung/LG app (tv/src/party/inPlayer.ts): each sets its own party and languages up first (setUp).
//
// - The play answer the room's check just had is used for the first ask (so the file the room found is
//   the one opened first), unless its links run out within half an hour; later asks go to the server.
// - The party's file first, then its backups in the pick's order (so every device fails over to the same
//   one), then a close copy, then the usual order (session.ts's party hook: PartyMatch.choose, as the TV).
// - The party's film plays as the browser plays it (its own <video>, hls.js) or the smart way (SmartPlayer:
//   it opens and jumps on keyframes, so it lands where it's asked); not YouTube's player yet (stage S3c).
//   The room's check counts the same files (store.ts facts).

/** What this app gives the film's party: its party (core.ts), its code loaded, and a source's languages as
 * it plays it ([smart]: how the file playing now is played, when that's known). */
type Store = { [K in 'ready' | 'peek' | 'subscribe' | 'room' | 'filmLink' | 'markPlayer' | 'film' | 'pickTitle']: Party[K] }
let store: Store
let load: () => Promise<unknown> = async () => {}
let languagesOf: (s: Stream, smart?: boolean) => string[] = () => []
export function setUp(o: { store: Store; load: () => Promise<unknown>; languagesOf: (s: Stream, smart?: boolean) => string[] }) {
  store = o.store
  load = o.load
  languagesOf = o.languagesOf
}

import type { Host } from '../player/session'
import type { Play, Stream } from '../types'
import { afterOpening, choose, copyFor, type Copy, type Pick, type Source } from './match'
import { pickOf } from './check'
import type { Party } from './core'
import { FilmPlayer, type PlayerPort } from './filmPlayer'

export { FilmPlayer, endedLine, WAITING, OPEN_LEAD_MS } from './filmPlayer'
export type { Intent, PlayerPort } from './filmPlayer'

type Json = Record<string, unknown>

/** An answer whose links run out sooner than this isn't used for the first ask: the player asks afresh. */
const FRESH_ENOUGH_MS = 30 * 60_000

/** A party picked up on load (a reload in its player) is waited for this long to say what it's on. */
const WELCOME_MS = 8_000

/** The party, made ready: its code loaded, a party kept from before picked up, and (one being picked up
 * again) its room's command in, which comes with the relay's welcome. */
export async function prepare() {
  await load()
  await store.ready()
  await new Promise<void>(done => {
    const waiting = () => { const { state: st, where } = store.peek(); return where === 'mine' && !!st && st.ended === null && !st.snap }
    if (!waiting()) return done()
    const off = store.subscribe(() => { if (!waiting()) finish() })
    const timer = setTimeout(() => finish(), WELCOME_MS)
    function finish() { off(); clearTimeout(timer); done() }
  })
}

/** Whether this tab is in a party that plays [vid] (its title open in the room): the player opens in it. */
export function playsIn(vid: string): boolean {
  const { state: st, where } = store.peek()
  return where === 'mine' && !!st && st.ended === null && !!st.snap && st.snap.title.id === vid && st.snap.title.kind !== 'live'
}

/** Whether a file plays in this browser for a party: as the player plays it (as it is, the smart way, or
 * YouTube's player). */
export const partyCanPlay = (s: Stream, base: Host) => base.canPlay(s)

/** A source as the party's matching reads it (PartyMatch.Source). Its languages as this browser plays it:
 * every track only when it can switch among them (the smart way, and its kind of file known to be readable
 * here), else the first. [smart]: how the file playing now is played, when that's known. */
function sourceOf(s: Stream, smart?: boolean): Source {
  return { filename: s.filename ?? '', size: s.size ?? 0, sizeExact: s.sizeExact === true, infoHash: s.infoHash ?? null, resolution: s.resolution ?? '',
    cached: s.cached ?? null, plugin: s.plugin === true, youtube: s.youtube ?? null, seconds: s.seconds ?? 0,
    languages: languagesOf(s, smart), service: s.service ?? null, kind: s.kind ?? null }
}

/** The party's file for [vid] (its ids and its backups', length, language), or null. */
function pickNow(vid: string): Pick | null {
  const st = store.peek().state
  const snap = st?.snap
  if (!snap || snap.title.id !== vid) return null
  return pickOf(snap.pick)
}

/** The party for one player: its film player, the session's host made the party's, and the rules the
 * player follows in it. */
export function forPlayer(vid: string, base: Host, port: PlayerPort) {
  const st0 = store.peek().state
  // (The room's own check of this title: its answer, and the file it found for this browser.)
  const checked = st0 ? store.room.answerFor(st0, vid) : null
  let cached: Play | null = checked && (checked.play as Play).streams ? checked.play as Play : null
  if (cached && cached.linksExpireAt && cached.linksExpireAt - Date.now() < FRESH_ENOUGH_MS) cached = null
  // (The room's file, by its id (its link's token changes when the answer is asked afresh): tried first, and
  // kept until it has been (a file busy or being prepared just now is tried when it may be).)
  const streamsOf = (p: unknown) => (Array.isArray((p as { streams?: unknown })?.streams) ? (p as { streams: Stream[] }).streams : [])
  let first: string | null = (checked && streamsOf(checked.play).find(x => (x.youtube ?? x.url) === checked.link)?.key) ?? null
  /** The profile's own saved place for the title: a party never moves it back. */
  let resumeAt = 0
  let on = true
  let begun = false
  let closing: ReturnType<typeof setTimeout> | null = null
  let unmark = () => {}
  const sayers = new Set<(text: string) => void>()

  const host: Host = {
    ...base,
    play: async (type, videoId, o) => {
      // (Every add-on's, as the room's check asked: the party's file is there even from a slower add-on.)
      const p = cached ?? await base.play(type, videoId, on && !o.more ? { ...o, all: true } : o)
      cached = null
      resumeAt = p.resume ?? 0
      // (The party's spot, never the profile's own: no "Resumed at".)
      return { ...p, resume: 0 }
    },
    // (In the party, the party's rules; once it's over, the player's own (YouTube too) for the files it opens
    // from then on.)
    canPlay: s => (on && film.inParty ? partyCanPlay(s, base) : base.canPlay(s)),
    party: () => (on && film.inParty ? order : null),
  }

  /** The party's file first (the room's), then the party's file or its first backup untried here, in the
   * pick's order, so everyone fails over the same way (PartyMatch.choose). */
  const order = {
    /** The party's language ("": not known): this browser's own files in it come first once none of the
     * party's files is left. */
    language: () => pickNow(vid)?.language ?? '',
    /** How [s] stands against the party's file ("exact": its very file); null without one. */
    copy(s: Stream): string | null {
      const pick = pickNow(vid)
      const code = store.peek().state?.code
      return pick && code && pick.files.length ? copyFor(code, sourceOf(s), pick) : null
    },
    next(streams: Stream[], open: number[], tryable: number[]): number | null {
      if (first !== null) {
        const at = tryable.find(i => streams[i].key === first)
        if (at !== undefined) { first = null; return at }
        // (Not in this answer at all: not looked for again. Not tryable just now: kept for its turn.)
        if (!streams.some(x => x.key === first)) first = null
      }
      const pick = pickNow(vid)
      const code = store.peek().state?.code
      if (!pick || !code || !open.length) return null
      const r = choose(code, open.map(i => sourceOf(streams[i])), pick)
      // (The host's file not downloaded yet: the usual order, with its waits for files being prepared.)
      if (!r || r[1] === 'notReady') return null
      return open[r[0]]
    },
  }

  const film = new FilmPlayer(port, store.filmLink(), {
    setTimeout: (f, ms) => setTimeout(f, ms),
    clearTimeout: t => clearTimeout(t as ReturnType<typeof setTimeout>),
    mono: () => performance.now(),
    hidden: () => document.visibilityState === 'hidden',
  })
  film.lifeMs = store.peek().lifeMs
  // (With the debug log on: the film player, to look at from the console.)
  try { if (localStorage.getItem('nightcap.party.debug') === '1') (window as unknown as Record<string, unknown>).nightcapFilm = film } catch { /* storage blocked */ }

  // (The tab closing or reloading under the player: as the player closing, a host's start not begun yet is
  // taken back, best effort, so the others' players don't wait on a still picture: the TV's
  // PartyPlayer.end(closing). Nothing else is said on the way out.)
  const onHide = (e: Event) => { if (!(e as PageTransitionEvent).persisted && on) film.end(true) }
  const pageEvents = typeof addEventListener === 'function'

  return {
    film,
    host,
    /** The profile's own saved place (ms), once the answer is in. */
    resumeAt: () => resumeAt,
    /** How this browser's file [s] stands against the party's file (its word for the room), [lengthMs] once open;
     * [smart]: whether it plays the smart way (every track) or as it is (its first), once that's known. */
    copyOf(s: Stream | undefined, lengthMs: number, smart?: boolean): Copy | null {
      const pick = pickNow(vid)
      const code = store.peek().state?.code
      if (!s || !pick || !code) return null
      return afterOpening(copyFor(code, sourceOf(s, smart), pick), lengthMs, pick.lengthMs)
    },
    /** Whether [s] is the party's file, a backup or a close copy of it (Quality lists only those: owner decision D17). */
    inVersion(s: Stream): boolean {
      const pick = pickNow(vid)
      const code = store.peek().state?.code
      if (!pick || !code) return true
      const c = copyFor(code, sourceOf(s), pick)
      return c === 'exact' || c === 'close' || c === 'notReady' || c === 'unsure'
    },
    /** The party's language (everyone hears it), or null. */
    language: () => pickNow(vid)?.language || null,
    /** A party line from the player ("The host paused"): the overlay's toast. */
    say(text: string) { sayers.forEach(f => f(text)) },
    onSay(f: (text: string) => void) { sayers.add(f); return () => { sayers.delete(f) } },
    /** The player is on the page: the film follows the party. (React may take a page off and put it back
     * at once while developing: a closing is only done if it isn't put back straight away.) */
    mount() {
      if (closing !== null) { clearTimeout(closing); closing = null; return }
      if (begun) return
      begun = true
      unmark = store.markPlayer()
      // (Its film counts as opened: back in the room (after a reload too), it isn't opened again by itself.)
      store.film.openedFor = vid
      film.begin()
      if (pageEvents) addEventListener('pagehide', onHide)
    },
    /** The player has closed (Back, another title): the party lets go of it; a host's start not begun yet
     * is taken back. */
    unmount(takeBack = true) {
      if (closing !== null) return
      closing = setTimeout(() => {
        closing = null
        on = false
        film.end(true, takeBack)
        unmark()
        if (pageEvents) removeEventListener('pagehide', onHide)
      }, 0)
    },
  }
}

export type PlayerParty = ReturnType<typeof forPlayer>

/** The host picks another episode in the player: the party moves to it (its room checks and starts it). */
export function moveTo(title: Json) { store.pickTitle(title) }

export const peek = () => store.peek()
export const subscribe = (l: () => void) => store.subscribe(l)
export const markPlayer = () => store.markPlayer()
