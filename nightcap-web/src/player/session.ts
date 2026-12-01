/**
 * The web player's play: which file is opened, how its link is asked about, how it fails, waits and gives
 * up, and what the viewer is told. The Android TV's player, rule for rule,
 * without the drawing: the page (screens/Player.tsx)
 * draws the view this keeps, plays the file it asks for, and tells it what the video does.
 *
 * Every ask, check and wait carries an attempt number (opening): once another file is being opened, its
 * answer is dropped, so a late answer never starts the wrong file. Before a card, a wait or an ask, the
 * video stops, so nothing plays behind the screen.
 *
 * What a browser can't do, it doesn't: it looks at a file's address as the TV does only as far as the host
 * lets a page read its answer, and tells the server a file is gone only on a 404 or 410 it read (a video
 * error doesn't prove it).
 */

import type { LinkAnswer } from './link'
import * as PlayOrder from '../playOrder'
import { suspect, type Play, type Stream, type Subtitle } from '../types'
import { SPOKEN, languageName } from './languages'
import { SkipTimes, type AskSkips, type Skips } from './skips'

export { SPOKEN, languageName, namedLanguage, trackLanguages } from './languages'

// ---------- Words ----------

export const NOTHING_YET = 'No sources found for this one yet. Try again later.'
export const COULDNT_FIND = "Couldn't find sources right now. Try again in a moment."
export const BEING_PREPARED = 'This one is being prepared. Try again in a few minutes.'
export const COULDNT_PLAY = "Couldn't play this right now. Try again in a moment."
export const COULDNT_PLAY_NOW = "Couldn't play this right now."
export const GETTING_READY = 'Getting it ready…'
export const STILL_GETTING_READY = 'Still getting it ready…'
export const ALMOST_THERE = 'Almost there…'
export const TOO_MANY_REQUESTS = 'Too many requests right now. Try again in a few minutes.'
export const ACCOUNT_PROBLEM = "There's a problem with your streaming account."
export const RECONNECTING = 'Reconnecting…'
export const SWITCHING = 'Switching…'
export const SWITCHING_BACK = 'Switching back…'
export const STILL_LOOKING = 'Still looking for sources…'
export const TRY_ANOTHER = 'Try another version'
export const MAY_NOT_BE_RIGHT = 'May not be right'
export const OTHER_EPISODES = 'Only other episodes were found. Play one anyway?'
export const NO_CONNECTION = "Lost the connection. Try again once it's back."
/** Web only: nothing here plays in a browser (the viewer can act on it: the TV app). Not "plays on the
 * TV app": the files weren't tried, so whether they play anywhere isn't known. */
export const NOT_IN_BROWSER = "Doesn't play in this browser · Try the TV app"
/** Samsung/LG only: nothing here plays on this TV (a sound or picture it can't decode). */
export const NOT_ON_THIS_TV = "Doesn't play on this TV"
/** YouTube's answer for a video it won't play, ever, here: gone (100, or no such id: 2), or not allowed in
 * another site's player (101, 150, and 152/153: it didn't accept where it's embedded from). (150 is also
 * what it says today for a video that's gone or blocked where the viewer is: the words don't say which.) */
export const YOUTUBE_GONE = "This YouTube video isn't available any more."
export const YOUTUBE_REFUSED = "YouTube won't play this video here."
const YOUTUBE_LASTING: Record<number, string> = { 2: YOUTUBE_GONE, 100: YOUTUBE_GONE, 101: YOUTUBE_REFUSED, 150: YOUTUBE_REFUSED, 152: YOUTUBE_REFUSED, 153: YOUTUBE_REFUSED }

// ---------- Times ----------

const BUDGET_START_MS = 180_000
const BUDGET_AFTER_MS = 120_000
const START_TIMEOUT_MS = 30_000
const PICK_START_TIMEOUT_MS = 15_000
const LINKS_MARGIN_MS = 60_000
const PREPARING_AFTER_ANSWER_MS = 60_000
const PREPARING_AGAIN_MS = 61_000
const BUSY_WAIT_HERE_MS = 15_000
const WAIT_MARGIN_MS = 250
const MAX_FOLLOWED_OPENS = 15
const FEW_LEFT = 3
const MAX_RECONNECTS = 3
const KEEP_BEFORE_MS = 15_000
/** How long a note that something went wrong (or a version was gone back from) stays: long enough to read. */
export const BACK_NOTE_MS = 5_000
const NOTE_MS = 1_800
/** Where a play resumes counts from this far in (earlier: from the start, nothing said). */
const START_GRACE_MS = 5_000
const CLEAN_PLAY_MS = 10 * 60_000
const STILL_AFTER_MS = 8_000
const ALMOST_AFTER_MS = 60_000
const OFFLINE_WAIT_MS = 120_000
const OFFLINE_LOOKBACK_MS = 30_000
/** How long a link ask waits for the server's answer (it follows the add-on itself, 15 s at most). */
const ASK_TIMEOUT_MS = 25_000
/** The look at a debrid host's address: one byte asked, this long a call. */
const HOST_CHECK_MS = 8_000
/** After a look that got nothing back: a plain ask (no preflight), this long more. */
const PLAIN_CHECK_MS = 4_000
const SHORTEST_PART = 0.4
const MIN_UNKNOWN_LENGTH_MS = 90_000
const DROPPED_BEFORE_END_MS = 3 * 60_000
/** Versions whose own track lists are read in one ask (the server's limit per call): a round. */
const VERSIONS_CHECKED = 4
/** Back on the one before after a version tried for a language pick: this long playing before the next. */
const HUNT_RESUME_MS = 1_500
/** A track switched to in a file: "Switching to Hindi…" goes once it's heard, or after this at most. */
const SWITCH_MOST_MS = 5_000
/** A failed ask again is asked again after this, this many times in a row at most. */
const ASK_AGAIN_AFTER_FAIL_MS = 5_000
const ASK_AGAIN_TRIES = 3
/** An ask again the server holds (until one more add-on has answered, 25 s at most) is given up on after this
 * (Android's play call's own timeout: a slow TV or a server waking takes a while). */
const ASK_AGAIN_TIMEOUT_MS = 90_000
/** No switch to a better version this close to the end. */
const SWITCH_NOT_NEAR_END_MS = 5 * 60_000
/** How long after the player switches by itself a failure of that file still goes back quietly. */
const AUTO_BACK_MS = 3 * 60_000
/** The last stretch of an episode (where Up next shows): left there, it counts as finished. */
const CREDITS_MS = 25_000
const QUALITY_STEP: Record<string, number> = { '480p': 1, '720p': 2, '1080p': 3, '4K': 4 }
/** The file whose download was started for a title (its first open had only files not downloaded yet) is
 * remembered this long, so the next open tries it first (as the Android TV does). In memory only. */
const PREPARING_KEPT_MS = 30 * 60_000
const preparingStarted = new Map<string, { key: string; at: number }>()
function preparingKey(videoId: string) {
  const p = preparingStarted.get(videoId)
  if (!p) return null
  if (Date.now() - p.at > PREPARING_KEPT_MS) { preparingStarted.delete(videoId); return null }
  return p.key
}
const TOKEN = /\/s\/([A-Za-z0-9_-]{16,64})\/\d+/

export const QUALITIES = ['4K', '1080p', '720p', '480p']
export const QUALITY_NAMES: Record<string, string> = { '4K': '4K', '1080p': '1080p', '720p': '720p', '480p': 'SD' }


// ---------- What the page sees ----------

/** A file to play: its address (already asked about), from where, for how long it may take to start. */
export type Open = { attempt: number; index: number; url: string; at: number; timeoutMs: number; youtube?: string }
export type Card = 'keepTrying' | 'otherEpisodes'
export type View = {
  play?: Play
  /** The loading screen is up (before the first picture, or mid-film while a file changes). */
  loading: boolean
  /** Its one line, breathing while it waits; null: nothing to say yet. */
  line: string | null
  /** Something has played this play (the loading screen shows over the picture, not the art). */
  everStarted: boolean
  /** The file to play now, or null (stopped: nothing plays behind a card or a wait). */
  open: Open | null
  card: Card | null
  /** The play is over: these words, and Back (and Play on TV where it can). */
  ended: string | null
  /** A note over the picture ("Hindi audio is available now"), and one held until let go ("Switching to Hindi…"). */
  note: { text: string; n: number; ms: number } | null
  held: string | null
  current: number
}

/** What the page says of the moment, for a switch to a better version: whether the video plays, whether
 * a menu (a panel, Up next) or a jump is under way, and where it is in how long (ms; 0: not known). */
export type Moment = { playing: boolean; busy: boolean; timeMs: number; lengthMs: number }

/** What the page can tell about the audio of the file playing (the smart way reads its tracks): each
 * track's language, the one playing, and which the page can switch to. */
export type Tracks = { languages: (string | null)[]; playing: number; switchable?: boolean[]; names?: (string | null)[] } | null

const commentary = (name: string | null | undefined) => !!name && /comment/i.test(name)


// The next episode's play answer, asked for in this one's last minutes so it starts without the wait for
// sources (as the Android TV does): one at a time, for its path; every source too when it hasn't the picked language.
const AHEAD_MAX_AGE_MS = 15 * 60_000
let ahead: { path: string; at: number; answer: Promise<Play>; more?: Promise<Play> } | null = null

export type Carry = {
  /** The audio pick (a code, "" cleared, undefined none), the quality, a language a binge lacks, the
   * "isn't available" line said, the subtitles. */
  pick?: string; quality?: string; wantMissing?: string; lineSaid?: boolean; subs?: string
  /** A picked track that doesn't say its language: its release (bingeGroup) and number, "group|n". */
  track?: string
}

type Where =
  | { t: 'at'; url: string; direct: boolean } | { t: 'expired' } | { t: 'gone' } | { t: 'notNow' } | { t: 'preparing' }
  | { t: 'busy'; service: string; kind: string | null; until: number }
  | { t: 'refused'; service: string; kind: string | null; why: string } | { t: 'offline' }
type Asked = { where: Where; pausedMs: number; wentOffline: number }
type Before = { index: number; at: number; want: string | null; language: string | null; heard: string | null
  quality: string | null; wasQuality: string | null; qualityWant: string | null
  /** Switched to by the player itself (the wanted version came late): back quietly. */
  auto?: boolean }
type More = 'none' | 'offered' | 'looking'
/** A version's fresh check (the server's /launcher/audio-languages): its tracks' languages, how long it runs,
 * and why it couldn't be read ("busy", "gone"…; "failed": the ask itself), each null when not known. */
type VersionRead = { languages: string[] | null; seconds: number | null; why: string | null }
/** A language picked in Audio that only other versions list, being looked for: what each version's check found
 * and which were tried and didn't do (by key), how many switches, the one being tried, whether it waits to be
 * back on the one it left ([origin]) before the next, and whether the links were renewed for it (once). */
type Hunt = { code: string; name: string; until: number; reads: Map<string, VersionRead>; failed: Set<string>; switches: number
  trying: string | null; resuming: boolean; origin: string | null; renewed: boolean }

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

type Check = 'open' | 'dead' | 'afresh' | 'notNow' | 'silent'

/** A busy file (429, or a 503 saying when to ask again) is asked again this many times before the next copy. */
const BUSY_TRIES = 3

/** When a busy answer says to ask again (seconds): its Retry-After, else (a 429 or 503) its JSON's
 * retry_after, as a service says it: {"error": "…", "retry_after": 5}. Null: not said. */
export async function retryAfterOf(r: { status: number; headers: Headers; text?: () => Promise<string> }): Promise<number | null> {
  const h = (r.headers.get('Retry-After') || '').trim()
  if (/^[+-]?\d+$/.test(h)) return Number(h)
  if ((r.status !== 429 && r.status !== 503) || !r.text) return null
  try {
    const o = JSON.parse((await r.text()).slice(0, 2_048)) as { retry_after?: unknown }
    const n = typeof o.retry_after === 'number' ? Math.trunc(o.retry_after) : typeof o.retry_after === 'string' && /^\d+$/.test(o.retry_after) ? Number(o.retry_after) : 0
    return n > 0 ? n : null
  } catch { return null }
}

/** One look at an address: its status when the page may read it (cors), and when a busy one says to ask
 * again; else only whether it answered in [ms] (no-cors: no preflight, nothing read, the download stopped at
 * once). */
async function look(url: string, cors: boolean, ms: number): Promise<{ status: number; retryAfter: number | null } | 'silent' | 'unreadable' | 'unreachable'> {
  const abort = new AbortController()
  const t = setTimeout(() => abort.abort(), ms)
  try {
    const r = await fetch(url, {
      signal: abort.signal, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
      ...(cors ? { headers: { Range: 'bytes=0-0' } } : { mode: 'no-cors' }),
    })
    if (r.type === 'opaque') return 'unreadable'
    return { status: r.status, retryAfter: await retryAfterOf(r) }
  } catch {
    // (A plain ask that fails outright: the host can't be found or refuses; a page's own ask, maybe only
    // not let read.)
    return abort.signal.aborted ? 'silent' : cors ? 'unreadable' : 'unreachable'
  } finally {
    clearTimeout(t)
    // (Only the answer's start was wanted.)
    abort.abort()
  }
}

/** A play ask: [more] every source; [all] every add-on's (a watch party's); [again] the answer asked again
 * under its links' token while [pending] add-ons are still answering (the server holds it until one more
 * has); [signal] calls it off. */
export type PlayAsk = { binge?: string | null; more?: boolean; audio?: string | null; all?: boolean; again?: string; pending?: number; signal?: AbortSignal }

/**
 * What the session needs from the app it runs in: the web app or the Samsung/LG app (one session, two
 * apps). Everything else in here is the same for both. The TV app
 * relies on every member as written.
 */
export type Host = {
  /** The play answer. Throws on any failure. */
  play(type: string, videoId: string, o: PlayAsk): Promise<Play>
  /** Where a playback link leads (link.ts's askLink): AbortError when [signal] fires, TypeError offline. */
  askLink(link: string, signal: AbortSignal): Promise<LinkAnswer>
  /** New links for the same files. TypeError when there's no connection, and only then (a timeout isn't). */
  renewLinks(token: string, runtimeMs: number): Promise<{ token: string; linksExpireAt: number }>
  /** Each version's audio languages, read from its own tracks (null: unread). */
  audioLanguages(links: string[], o?: { fresh?: boolean }): Promise<{ languages: (string[] | null)[]; seconds?: (number | null)[]; why?: (string | null)[] }>
  sourceFailed(id: string, addon: string, why: string, filename?: string): void
  sourcePlayed(id: string, key: string): void
  sourceGone(id: string, addon: string, key: string): void
  /** Whether this app can play the stream at all. */
  canPlay(s: Stream): boolean
  /** Whether this app can switch among a file's own audio tracks (before its service's files proved
   * unreadable: see unreadable()). */
  tracksSwitchable(s: Stream): boolean
  /** The ending when nothing found can play here. */
  nothingPlaysHere: string
  /** "Not out yet. Comes out 8 Nov 2026" for a release date ("2026-11-08", "" when not known). */
  notOutYet(releases: string): string
  /** Whether a file may be opened in a track by its place in the server's reading of its header, when
   * the counts agree (as the Android TV does). */
  headerIndexes: boolean
  /** Who's watching (a profile's id): the next episode's answer asked ahead is theirs only. */
  profileKey(): string
  /** An episode's skip times for a file [lengthMs] long (/launcher/skips): throws on any failure. Absent: never asked. */
  skips?: AskSkips
  /** A watch party's film (the web app only; absent, or null when there's none): which file to try next.
   * [open]: the untried files it may try now, by the usual rules (never one named as another title's, or
   * seen gone); [tryable]: the untried files it may try now at all. Null: the usual order. While a party
   * is on, its file comes before a language swap or wait. [language]: the party's ("": not known); once none of
   * its files is left, this device's own files in it come first. */
  party?(): { next(streams: Stream[], open: number[], tryable: number[]): number | null; language(): string
    /** How [s] stands against the party's file ("exact": its very file), null when there's no party file. */
    copy?(s: Stream): string | null } | null
}

export class Session {
  view: View = { loading: true, line: null, everStarted: false, open: null, card: null, ended: null, note: null, held: null, current: -1 }
  private listener: (v: View) => void = () => {}
  private gone = false
  private noteN = 0

  // The play.
  private type: string; private videoId: string; private binge: string | null
  private play_?: Play
  private streams: Stream[] = []
  private keys: string[] = []
  private subtitles: Subtitle[] = []
  private current = -1
  private resumeAt = 0
  private expectedMs = 0
  private notice: string | null = null
  private profileAudio: string[] = []
  private linksExpireAt = 0
  private answeredAt = 0
  private skipTimes: SkipTimes | null = null

  // The walk through the files.
  private tried = new Set<string>()
  private played = new Set<string>()
  private broke = new Set<string>()
  private ruledOut = new Set<string>()
  private rejected = new Set<string>()
  private failedAt = new Map<string, number>()
  private preparingAt = new Map<string, number>()
  private trips: PlayOrder.Trip[] = []
  private followedOpens = 0
  private opening = 0
  private budgetEnd = Date.now() + BUDGET_START_MS
  private readonly openedAt = Date.now()
  private started = false
  private everStarted = false
  private lastGood = -1
  private reconnects = 0
  private renewedFor: string | null = null
  private lookedAgainFor: string | null = null
  private carryOn: { key: string; at: number; beforeKey: string | null } | null = null
  private triedDeadWant = false
  private resumedSaid = false
  private unreadableFiles = new Map<string, Set<string>>()
  private prefetched: string | null = null
  private switchedAnyway?: ReturnType<typeof setTimeout>
  /** The file whose download was started on an earlier open of this title (tried first), if any. */
  private preparing: string | null = null
  private switching = false
  private waitedForWant = false
  private preparedOnce = false
  private otherAsked = false
  private otherOk = false
  private more: More = 'none'
  private askedMore = false
  private moreWaiters: ((added: number) => void)[] = []
  /** Every source for this episode, asked for in the last one's last minutes (the picked language missing). */
  private aheadMore: Promise<Play> | null = null
  private before: Before | null = null
  private wentBack: string | null = null
  private startNote: string | null = null
  private startTimeout = START_TIMEOUT_MS
  private timers = new Set<ReturnType<typeof setTimeout>>()
  private stalled?: ReturnType<typeof setTimeout>
  private stillTimer?: ReturnType<typeof setTimeout>
  private versionLook = 0
  private lookingFor: string | null = null

  // Add-ons still answering.
  /** How many of the household's add-ons were still answering at the last answer: asked again (the server
   * holds the ask until one more has answered) until none is. */
  private pending = 0
  /** The play's links' token (the same for every answer of this play: the links keep their numbers). */
  private linksToken: string | null = null
  private switchWithinMs = 0
  private switchLengthDiffMs = 0
  /** When the first picture showed (the switch window runs from it). */
  private firstPictureAt = 0
  /** The viewer picked something by hand this play (a track, a version): never switched for them. */
  private handPicked = false
  /** Nothing could play yet, add-ons still answering: the next answer's files are tried. */
  private waitingForMore = false
  /** The ask again under way (one at a time), and how many failed in a row. */
  private asking: AbortController | null = null
  private againFailed = 0
  /** "Hindi not found yet" was said this play (and, should it never come, that it wasn't found). */
  private notFoundSaid: string | null = null
  private notFoundEnded = false
  /** The page's moment (none: never switched). */
  private page: { moment(): Moment | null; switched?(): void } | null = null

  // Language and quality.
  /** The language picked in the player (null: none); the pick as carried (code, "" cleared, null none). */
  audioWant: string | null = null
  private pickState: string | null = null
  private pickToSave: string | null = null
  private pickHeard = false
  private pendingPick: string | null = null
  qualityWant: string | null = null
  private wantMissing: string | null = null
  private lineSaid = false
  private availableSaid = false
  private tracks: Tracks = null
  /** The audio track playing (its file's key, its place among the file's audio tracks), so the same file
   * opened again (a reconnect) carries on in it; and a picked track that doesn't say its language, carried
   * through the binge in the same release ("group|n"). */
  private pickedTrack: { key: string; index: number } | null = null
  private carriedTrack: string | null = null
  /** The subtitles wanted for this show ("eng", "off"), and a pick not yet saved. */
  subsPick: string | null = null
  private subsToSave: string | null = null
  private profileSubs: string | null = null

  private host: Host

  constructor(type: string, videoId: string, binge: string | null, carried: Carry, profileSubs: string | null, host: Host) {
    this.host = host
    this.type = type
    this.videoId = videoId
    this.binge = binge
    this.pickState = carried.pick ?? null
    this.audioWant = carried.pick ? carried.pick : null
    this.qualityWant = carried.quality ?? null
    this.wantMissing = carried.wantMissing ?? null
    this.lineSaid = !!carried.lineSaid
    this.subsPick = carried.subs ?? null
    this.carriedTrack = carried.track ?? null
    this.profileSubs = profileSubs
    // A minute in with nothing played, still waiting: "Almost there…".
    this.later(() => { if (!this.everStarted && this.view.line === STILL_GETTING_READY) this.set({ line: ALMOST_THERE }) }, ALMOST_AFTER_MS)
  }

  onChange(fn: (v: View) => void) { this.listener = fn; fn(this.view) }

  isClosed = () => this.gone

  /** The page is closing: nothing more is done or said. */
  close() {
    this.gone = true
    this.opening++
    this.skipTimes?.close()
    // (An ask again the server is holding: called off.)
    this.asking?.abort()
    this.asking = null
    for (const t of this.timers) clearTimeout(t)
    clearTimeout(this.stalled)
    clearTimeout(this.stillTimer)
  }

  private set(change: Partial<View>) {
    if (this.gone) return
    this.view = { ...this.view, ...change, current: this.current, everStarted: this.everStarted }
    this.listener(this.view)
  }

  private later(fn: () => void, ms: number) {
    const t = setTimeout(() => { this.timers.delete(t); if (!this.gone) fn() }, Math.max(0, ms))
    this.timers.add(t)
    return t
  }

  // ---------- Loading ----------

  /** Asks for the play answer (and, after links ran out that couldn't be renewed, carries on). */
  async load() {
    // (After links ran out mid-film, the screen already says "Reconnecting…".)
    if (!this.carryOn) this.say(GETTING_READY)
    const attempt = this.opening
    let p: Play | null = null
    // (Asked for in the last episode's last minutes: taken at once, unless it failed or found nothing, then
    // asked again. Not for links that ran out mid-film: that's this episode's own answer.)
    if (!this.carryOn) {
      const path = aheadPath(this.type, this.videoId, this.binge, this.pickState, this.host.profileKey())
      const taken = ahead && ahead.path === path && Date.now() - ahead.at < AHEAD_MAX_AGE_MS ? ahead : null
      if (taken) ahead = null
      const got = taken ? await taken.answer.catch(() => null) : null
      // (No files yet but add-ons still answering: taken too, and asked again.)
      if (got && (got.streams.length || got.releases != null || (got.pending ?? 0) > 0)) { p = got; this.aheadMore = taken?.more ?? null }
    }
    try {
      // (A reload after the links expired asks for every source again when this play had them all. A party's
      // player asks for every add-on's (all), as the party's check did: the party's file is there even when it
      // came from a slower add-on.)
      const more = !!this.carryOn && this.askedMore
      p ??= await this.host.play(this.type, this.videoId, { binge: this.binge, audio: this.pickState ?? '*', more, ...(!more && this.inParty() ? { all: true } : {}) })
    } catch {
      if (this.gone || attempt !== this.opening) return
      return this.end(COULDNT_FIND)
    }
    // (Another file was started meanwhile, a pick from a panel left open: this answer is dropped.)
    if (this.gone || attempt !== this.opening) return
    this.answer(p)
    this.answeredAt = Date.now()
    // New links after the old ones expired: the same source again (or the one in its place), from where it was.
    const carry = this.carryOn
    if (carry) {
      this.carryOn = null
      // (The one to go back to, in the new list by its key; gone from it: none.)
      const b = this.before
      const bi = carry.beforeKey != null ? this.keys.indexOf(carry.beforeKey) : -1
      this.before = b && bi >= 0 ? { ...b, index: bi } : null
      // (The same file by its key; gone from the new list: the next by the usual order, never whatever
      // sits at the same place.)
      const same = this.keys.indexOf(carry.key)
      const i = same >= 0 ? same : this.nextToTry()
      if (i >= 0) return this.playFile(i, carry.at)
    }
    if (p.releases != null) return this.set({ loading: true, line: null, ended: this.host.notOutYet(p.releases) })
    this.startPlaying()
  }

  /** The answer's first file played (or, while add-ons are still answering and nothing can play yet, the
   * loading screen kept, and played when one comes: see answerCame). */
  private startPlaying() {
    if (!this.streams.length) return this.nothingToPlay()
    // The file whose download was started on an earlier open of this title: tried first.
    this.preparing = preparingKey(this.videoId)
    const first = this.nextToTry(this.preparing)
    if (first < 0) return this.nothingToPlay()
    // The wanted language isn't among these files: more are asked for straight away.
    const want = this.audioWant
    if (want && this.wantMissing !== want && !this.streams.some((_, i) => this.speaks(i, want))) {
      this.lookForMoreQuietly(() => {
        if (this.more === 'none' && !this.streams.some((_, i) => this.speaks(i, want))) this.wantMissing = want
      })
    }
    // (A file asked for first, one being prepared, is kept. In a party the host's file comes before a
    // language swap.)
    this.playFile((this.preparing || this.inParty() ? null : this.deadWantInstead(first)) ?? first, this.resumeAt)
  }

  private answer(p: Play) {
    this.play_ = p
    // (Skip intro's times: asked as the file plays, once per source; skips.ts. A later answer keeps them.)
    if (!this.skipTimes && this.host.skips) {
      this.skipTimes = new SkipTimes({ steadyMs: p.skipsSteadyMs, episode: this.videoId, ask: this.host.skips, changed: () => this.set({}) })
    }
    this.streams = p.streams
    this.keys = keysOf(p.streams)
    this.subtitles = p.subtitles
    this.resumeAt = p.resume > 5_000 ? p.resume : 0
    this.expectedMs = p.runtimeMs ?? 0
    this.notice = p.notice ?? null
    this.linksExpireAt = p.linksExpireAt ?? 0
    // (A new answer (links that ran out, renewed by a fresh one): an ask again for the old one is called off.)
    this.asking?.abort()
    this.asking = null
    this.againFailed = 0
    this.gathering(p)
    // (A look for more under way keeps going: its answer is still merged.)
    if (this.more !== 'looking') this.more = p.moreSources ? 'offered' : 'none'
    // The profile's audio language (the server ranked by it), then the title's own.
    this.profileAudio = [...new Set([p.audioLanguage, p.originalLanguage].filter((x): x is string => !!x))]
    // What this profile picked for this show before (none carried over): wanted again. The same for subtitles.
    if (this.subsPick == null) this.subsPick = p.titleSubtitles ?? null
    if (this.pickState == null && p.titleAudio) { this.pickState = p.titleAudio; this.audioWant = p.titleAudio }
    this.set({ play: p })
  }

  // ---------- Add-ons still answering ----------

  /** Reads what an answer says about add-ons still answering, and keeps asking while some are. */
  private gathering(p: Play) {
    this.pending = Math.max(0, Math.trunc(p.pending ?? 0))
    if (p.linksToken) this.linksToken = p.linksToken
    if ((p.switchWithinMs ?? 0) > 0) this.switchWithinMs = p.switchWithinMs!
    if ((p.switchLengthDiffMs ?? 0) > 0) this.switchLengthDiffMs = p.switchLengthDiffMs!
    if ((p.audioPickSwitches ?? 0) > 0) this.huntSwitches = p.audioPickSwitches!
    if ((p.audioPickChecks ?? 0) > 0) this.huntChecks = p.audioPickChecks!
    if ((p.audioPickMs ?? 0) > 0) this.huntMs = p.audioPickMs!
    this.askAgain()
  }

  /** The play asked again under its links' token (the server holds it until one more add-on has answered):
   * one at a time, until none is left, three failures in a row, or the player closes. */
  private askAgain() {
    if (this.asking || this.pending <= 0 || this.gone) return
    const token = this.linksToken
    if (!token) return
    const ctl = new AbortController()
    this.asking = ctl
    const timer = this.later(() => ctl.abort(), ASK_AGAIN_TIMEOUT_MS)
    this.host.play(this.type, this.videoId, { binge: this.binge, audio: this.pickState ?? '*', ...(this.inParty() ? { all: true } : {}),
      again: token, pending: this.pending, signal: ctl.signal })
      .then(p => p, () => null).then(p => {
        clearTimeout(timer)
        this.timers.delete(timer)
        // (Called off: the player closed, or a new answer came in its place.)
        if (this.asking !== ctl || this.gone) return
        this.asking = null
        if (!p || typeof p !== 'object' || 'error' in p || !Array.isArray(p.streams)) {
          // (Not the end, a few times in a row: asked again in a moment. Then nothing more is waited for.)
          if (++this.againFailed < ASK_AGAIN_TRIES) { this.later(() => this.askAgain(), ASK_AGAIN_AFTER_FAIL_MS); return }
          this.pending = 0
          if (this.waitingForMore) {
            this.waitingForMore = false
            if (this.everStarted || this.current >= 0) this.outOfFiles(); else this.nothingToPlay()
          }
          return
        }
        this.againFailed = 0
        this.answerCame(p)
      })
  }

  /** Nothing to try now but add-ons still answering: the loading screen stays, and what they bring is tried. */
  private holdForMore(): boolean {
    if (this.pending <= 0 || !this.linksToken) return false
    this.waitingForMore = true
    // (What failed stops: should it open late, it isn't played meanwhile and then cut off.)
    this.stopQuietly()
    this.showLoading()
    this.say(this.everStarted ? RECONNECTING : STILL_LOOKING)
    this.askAgain()
    return true
  }

  /** An answer asked for again: its files merged in (the one playing, and anything learned about the others,
   * kept), then played if nothing was yet, or switched to when it's what the viewer wants. */
  private answerCame(p: Play) {
    const want = this.audioWant
    const wantBefore = want ? this.hasWant(want) : null
    this.mergeIn(p)
    this.gathering(p)
    if (this.waitingForMore) {
      const next = this.nextToTry()
      if (next >= 0 || this.pending <= 0) {
        this.waitingForMore = false
        if (this.current < 0 && !this.everStarted) return this.startPlaying()
        this.showLoading()
        return next >= 0 ? this.playFile(next, this.resumeFrom()) : this.outOfFiles()
      }
    }
    if (this.inParty()) return this.partyFileCame()
    if (this.maybeSwitch()) return
    this.notFoundYet()
    if (want && this.started && wantBefore === false && this.hasWant(want) && this.heardCode() !== want) this.sayAvailable(want)
  }

  /** An answer merged into the list (an ask again's, or every source's: more=1), never in its place: the new
   * order first, then the files it no longer has (an add-on's answer may have run out, its files not gone),
   * the one playing and the one to go back to kept by key, and what this play learned of a file (its tracks,
   * seen/dead cleared once it played). Late subtitles added by address. Answers landing in any order merge
   * alike. How many files it added. */
  private mergeIn(p: Play): number {
    const old = this.streams, oldKeys = this.keys
    const fresh = Array.isArray(p.streams) ? p.streams : [], freshKeys = keysOf(fresh)
    const byKey = new Map(oldKeys.map((k, i) => [k, old[i]] as [string, Stream]))
    const merged = [
      ...fresh.map((f, i) => {
        const o = byKey.get(freshKeys[i])
        return o ? { ...f, fileAudio: f.fileAudio ?? o.fileAudio, seen: !!f.seen && !!o.seen, dead: !!f.dead && !!o.dead } : f
      }),
      ...old.filter((_, i) => freshKeys.indexOf(oldKeys[i]) < 0),
    ]
    const mergedKeys = keysOf(merged)
    const added = mergedKeys.filter(k => !byKey.has(k)).length
    const now = this.current >= 0 ? this.keyAt(this.current) : null
    const b = this.before
    this.streams = merged
    this.keys = mergedKeys
    this.current = now != null ? mergedKeys.indexOf(now) : -1
    const back = b ? mergedKeys.indexOf(oldKeys[b.index] ?? '') : -1
    this.before = b && back >= 0 ? { ...b, index: back } : null
    // (Subtitles that came late: added; the page picks them as it would have, when none is showing.)
    const newSubs = (Array.isArray(p.subtitles) ? p.subtitles : []).filter(n => !this.subtitles.some(x => x.url === n.url))
    if (newSubs.length) this.subtitles = [...this.subtitles, ...newSubs]
    if (p.linksExpireAt) this.linksExpireAt = this.linksExpireAt > 0 ? Math.min(this.linksExpireAt, p.linksExpireAt) : p.linksExpireAt
    if (this.play_) this.set({ play: { ...this.play_, streams: this.streams, subtitles: this.subtitles } })
    return added
  }

  /** The wanted version came after another started (it wasn't found in time): switched to, from the same
   * moment, unless the viewer chose something by hand, it isn't a good moment, or it's another cut. */
  private maybeSwitch(): boolean {
    const s = this.streams[this.current]
    if (!s || !this.started || this.handPicked || this.inParty() || this.before || this.lookingFor || this.switching || this.autoSwitchFailed) return false
    if (!this.firstPictureAt || Date.now() - this.firstPictureAt > this.switchWithinMs) return false
    const m = this.page?.moment() ?? null
    if (!m || !m.playing || m.busy || this.reconnects > 0) return false
    if (m.lengthMs > 0 && m.lengthMs - m.timeMs < SWITCH_NOT_NEAR_END_MS) return false
    const open = new Set(this.switchable(this.broke))
    const step = (r: string) => QUALITY_STEP[r] ?? 0
    const sameLangs = (a: Stream, b: Stream) => JSON.stringify(a.languages ?? []) === JSON.stringify(b.languages ?? [])
    const target = this.streams.findIndex((t, i) =>
      // (A match when this isn't one; or, when it is, a sharper one in the same language: the best one wanted.
      // A quality the viewer picked (here, or carried from the last episode) holds: only that quality.)
      open.has(i) && !!t.match && (this.qualityWant == null || t.resolution === this.qualityWant) &&
      (!s.match || (this.qualityWant == null && step(t.resolution) > step(s.resolution) && sameLangs(t, s) &&
        (!s.bingeGroup || s.bingeGroup !== this.binge))) &&
      t.verified !== false && t.cached !== false && !suspect(t) && !t.seen && !t.dead &&
      !this.broke.has(this.keyAt(i)) && (!(t.seconds! > 0) || !(s.seconds! > 0) || Math.abs(t.seconds! - s.seconds!) * 1000 <= this.switchLengthDiffMs))
    if (target < 0) return false
    const w = this.audioWant ?? this.profileAudio[0] ?? null
    const name = s.match ? (this.streams[target].resolution || 'Better') : w ? SPOKEN[w] ?? w.toUpperCase() : this.streams[target].resolution
    this.page?.switched?.()
    this.startNote = `${name} version found – switched`
    // (Wanted as the profile's when none is picked: a file that turns out not to be in it is left.)
    this.switchTo(target, `Switching to ${name}…`, { want: this.audioWant ?? (s.match ? null : this.profileAudio[0] ?? null), language: name,
      byHand: false, auto: true })
    // (Set by switchTo just now.)
    const b = this.before as Before | null
    this.autoBack = b ? { target: this.keyAt(target), back: this.keyAt(b.index), b, at: Date.now() } : null
    return true
  }

  /** The wanted language (picked, else the profile's) isn't what's playing: said once while add-ons are still
   * answering ("Hindi not found yet – playing English"), and once more if none of them had it. */
  private notFoundYet() {
    if (!this.started || this.inParty()) return
    const s = this.streams[this.current]
    if (!s) return
    const want = this.audioWant ?? this.profileAudio[0] ?? null
    if (!want) return
    // (By its language only, once its tracks are known: the quality isn't what this says.)
    const heard = this.heardCode()
    const known = this.tracks ? this.tracks.languages.length > 0 : heard != null
    if (!known || heard === want || !!s.fileAudio?.includes(want) || (s.languages ?? []).includes(want)) return
    const name = SPOKEN[want]
    if (!name) return
    if (this.pending > 0 && this.notFoundSaid == null) {
      this.notFoundSaid = want
      this.note(`${name} not found yet – playing ${(heard && SPOKEN[heard]) || 'this version'}`, BACK_NOTE_MS)
    } else if (this.pending <= 0 && this.notFoundSaid === want && !this.notFoundEnded && !this.hasWant(want)) {
      this.notFoundEnded = true
      this.note(`${name} wasn't found for this one`, BACK_NOTE_MS)
    }
  }

  /** In a party: the party's file came after this device started on another copy: switched to it, from where
   * it is (the party's film player puts it at the party's time). */
  private partyFileCame() {
    const party = this.inParty()
    if (!party || !this.started || this.current < 0 || !party.copy) return
    const want = this.partyNext(party, false, new Set())
    if (want == null || want === this.current || this.broke.has(this.keyAt(want))) return
    // (Only to the party's very file, from a copy that isn't it: never between near copies; never mid-menu or near the end.)
    if (party.copy(this.streams[this.current]) === 'exact' || party.copy(this.streams[want]) !== 'exact') return
    const m = this.page?.moment() ?? null
    if (!m || m.busy) return
    if (m.lengthMs > 0 && m.lengthMs - m.timeMs < SWITCH_NOT_NEAR_END_MS) return
    this.showLoading()
    this.say(SWITCHING)
    this.playFile(want, this.resumeFrom())
  }

  /** The page's moment, for a switch to a better version (none given: never switched). */
  setPage(page: { moment(): Moment | null; switched?(): void } | null) { this.page = page }

  // ---------- The order ----------

  private keyAt = (i: number) => this.keys[i] ?? ''
  private original = () => this.profileAudio[this.profileAudio.length - 1] ?? null

  /** Whether a browser can play stream [i] at all (as it is, or the smart way). */
  /** A file's languages as this browser can play them: every track the smart way can pick, else the first
   * (a browser's own player plays the first). From its header when read, else its name. */
  private fileLangs(s: Stream): string[] {
    // (Without the smart way, a browser plays the first track: a file counts for its first language only.)
    return PlayOrder.playableLanguages(s, this.host.tracksSwitchable(s), this.unreadableOf(s))
  }

  /** Whether this app can switch among the file's own tracks (it can at all, and its service's files could be read). */
  private smartPossible(s: Stream) {
    return PlayOrder.tracksPlayable(s, this.host.tracksSwitchable(s), this.unreadableOf(s))
  }

  /** How many of this file's service's files couldn't be read this play. */
  private unreadableOf(s: Stream) {
    const seen = s.service ? this.unreadableFiles.get(s.service) : undefined
    return seen ? seen.size : 0
  }

  /** The file being opened couldn't be read by this browser (its host sends no CORS headers): after two of a
   * service's files, this play counts that service's files for their first track only. */
  unreadable(attempt: number) {
    const st = this.streams[this.current]
    if (attempt !== this.opening || !st?.service) return
    const seen = this.unreadableFiles.get(st.service) ?? new Set<string>()
    seen.add(this.keyAt(this.current))
    this.unreadableFiles.set(st.service, seen)
  }

  private browserOk = (s: Stream) => this.host.canPlay(s)

  /** The play answer's sources as the order sees them. */
  private orderFiles(): PlayOrder.File[] {
    const now = Date.now()
    // (A busy window that has ended: its files are tried in their places again.)
    const live = this.trips.filter(t => t.type !== 'busy' || t.until > now)
    return PlayOrder.apply(this.streams.map((s, i) => ({
      key: this.keyAt(i), verified: s.verified !== false, suspect: suspect(s), notDownloaded: s.cached === false,
      openable: (!!s.youtube || !!s.url) && this.browserOk(s),
      languages: this.fileLangs(s), fromHeader: !!s.fileAudio?.length, resolution: s.resolution,
      service: s.service ?? null, kind: s.kind ?? null, seen: !!s.seen, dead: !!s.dead,
      preparingUntil: (() => { const t = this.preparingAt.get(this.keyAt(i)); return t != null && t > now ? t : null })(),
    })), live)
  }

  private speaks = (i: number, lang: string | null) => PlayOrder.speaks(this.orderFiles()[i], lang, this.original())

  /** A source whose link the server follows (a debrid call), unlike a direct file, a plugin's or YouTube. */
  private followed = (i: number) => { const s = this.streams[i]; return !!s && !s.direct && !s.plugin && !s.youtube }

  /** The files not to try now: those tried, and at the cap every followed one (direct, plugins, YouTube go on). */
  private skip(capped = true) {
    if (!capped || this.followedOpens < MAX_FOLLOWED_OPENS) return this.tried
    return new Set([...this.tried, ...this.streams.map((_, i) => i).filter(this.followed).map(this.keyAt)])
  }

  private nextToTry(first: string | null = null, capped = true) {
    const party = this.inParty()
    if (party) {
      const i = this.partyNext(party, capped)
      if (i !== null) return i
    }
    // (In a party with none of its files left: this device's own, in the party's language first.)
    return PlayOrder.next(this.orderFiles(), this.skip(capped), {
      want: (party && party.language()) || this.audioWant, quality: this.qualityWant, original: this.original(),
      allowed: new Set(first ? [first] : []), first, now: Date.now(),
    })
  }

  /** The watch party this film plays in, if any (web). */
  private inParty() { return this.host.party ? this.host.party() : null }

  /** In a party: its file among the untried ones the order may try now (the Android TV's partyFirst and
   * partyNext), or null for the usual order. */
  private partyNext(party: NonNullable<ReturnType<NonNullable<Host['party']>>>, capped: boolean, skip = this.skip(capped)): number | null {
    const files = this.orderFiles()
    const now = Date.now()
    const tryable: number[] = []
    const open: number[] = []
    for (let i = 0; i < this.streams.length; i++) {
      const s = this.streams[i], f = files[i]
      // (Its service isn't refusing it, and it isn't busy or being prepared: those wait their time.)
      if (skip.has(this.keyAt(i)) || !(s.url || s.youtube) || !this.browserOk(s) || f.skipped || (f.busyUntil || 0) > now || (f.preparingUntil || 0) > now) continue
      tryable.push(i)
      if (!suspect(s) && !s.dead) open.push(i)
    }
    const i = party.next(this.streams, open, tryable)
    return i !== null && tryable.indexOf(i) >= 0 ? i : null
  }

  // ---------- Opening a file ----------

  /** Whether a source's link is asked about first: the server's playback links, not a plugin's. */
  private asksFirst = (s: Stream) => !s.plugin && !!s.url && TOKEN.test(s.url)

  /** Plays source [index] from [at] ms. [address]: where its link leads, already asked (a reconnect). */
  private playFile(index: number, at: number, address?: string, timeout = START_TIMEOUT_MS) {
    this.waitingForMore = false
    this.startTimeout = timeout
    if (index !== this.current) {
      this.reconnects = 0
      // (A file's own track order: the wanted language's place in this one is worked out again.)
      if (this.current >= 0) this.pickedTrack = null
    }
    this.current = index
    // (Its own tracks, once the page reads them: never the last file's.)
    this.tracks = null
    this.tried.add(this.keyAt(index))
    // (A followed link costs a debrid call: at most so many per play.)
    if (this.followed(index)) this.followedOpens++
    this.started = false
    const s = this.streams[index]
    const attempt = ++this.opening
    clearTimeout(this.stalled)
    this.stalled = setTimeout(() => this.stall(attempt), START_TIMEOUT_MS)
    if (s.youtube) return this.open(index, '', at, s.youtube)
    if (address != null || !this.asksFirst(s)) return this.open(index, address ?? s.url!, at)
    // Where its link leads is asked first, so a file that's gone, busy or being prepared is told in a
    // second, not in 30. What was playing stops meanwhile.
    clearTimeout(this.stalled)
    this.set({ open: null })
    this.whereItLeads(s.url!, attempt).then(asked => {
      if (!this.gone && attempt === this.opening) this.whereCame(asked, at, true)
    })
  }

  private open(index: number, url: string, at: number, youtube?: string) {
    const attempt = this.opening
    // (Skip times are one file's: another source's are asked for once it plays.)
    this.skipTimes?.newSource(index)
    clearTimeout(this.stalled)
    this.stalled = setTimeout(() => this.stall(attempt), this.startTimeout)
    this.set({ open: { attempt, index, url, at, timeoutMs: this.startTimeout, youtube } })
  }

  private stall(attempt: number) {
    if (attempt === this.opening && !this.started && !this.gone) this.failed("didn't start")
  }

  /** The page gave the video its source (after looking into the file): its time to start counts from now. */
  begin(attempt: number) {
    if (attempt !== this.opening || this.started) return
    clearTimeout(this.stalled)
    this.stalled = setTimeout(() => this.stall(attempt), this.startTimeout)
  }

  /** Which file is being opened (the page drops a video's events once another is). */
  attemptNow = () => this.opening

  /** The video waits for a click to start (the browser blocked playing by itself): it isn't stuck. */
  blocked(attempt: number) {
    if (attempt === this.opening) clearTimeout(this.stalled)
  }
  unblocked(attempt: number) {
    if (attempt !== this.opening || this.started) return
    clearTimeout(this.stalled)
    this.stalled = setTimeout(() => this.stall(attempt), this.startTimeout)
  }

  /** Where a playback link leads now (X-Where: 2), waiting while the connection is down (2 min) or the file's
   * service is briefly busy (once, 15 s at most). */
  private async whereItLeads(link: string, attempt: number): Promise<Asked> {
    let paused = 0, offlineSince = 0, wentOffline = 0, waitedBusy = false, waitedOnce = false
    while (attempt === this.opening && !this.gone) {
      const abort = new AbortController()
      const t = setTimeout(() => abort.abort(), ASK_TIMEOUT_MS)
      let a: LinkAnswer | undefined
      try {
        a = await this.host.askLink(link, abort.signal)
      } catch (e) {
        // A slow answer isn't no connection: not this file now, the next.
        if ((e as Error).name === 'AbortError') return { where: { t: 'notNow' }, pausedMs: paused, wentOffline }
      } finally {
        clearTimeout(t)
      }
      const now = Date.now()
      if (a) offlineSince = 0
      const service = a?.header('X-Service') || null
      const kind = a?.header('X-Kind') || null
      const sleepMs = Math.min(15_000, Math.max(1_000, (a?.retryAfter ?? 5) * 1000))
      const done = (where: Where): Asked => ({ where, pausedMs: paused, wentOffline })
      if (!a) {
        // No answer at all: no connection (or the server can't be reached). Waited out a while.
        if (!offlineSince) offlineSince = now
        if (!wentOffline) wentOffline = now
        if (now - offlineSince > OFFLINE_WAIT_MS) return done({ t: 'offline' })
        paused += sleepMs
      } else if (a.status === 200) {
        return done(a.where?.url ? { t: 'at', url: a.where.url, direct: !!a.where.direct } : { t: 'notNow' })
      } else if (a.status === 410) {
        return done({ t: 'expired' })
      } else if (a.status === 502) {
        if (a.header('X-Dead') === 'file') return done({ t: 'gone' })
        if (a.header('X-Dead') === 'account' && service) return done({ t: 'refused', service, kind, why: a.header('X-Why') || 'key' })
        if (a.header('X-Preparing') != null) return done({ t: 'preparing' })
        return done({ t: 'notNow' })
      } else if (a.status === 503 && a.header('X-Busy') != null && service) {
        // The household's service is busy: a short wait on the same file, once; a longer one, its files wait.
        const wait = (a.retryAfter ?? 5) * 1000
        if (waitedBusy || wait > BUSY_WAIT_HERE_MS) return done({ t: 'busy', service, kind, until: now + wait })
        waitedBusy = true
      } else if (a.status === 503) {
        // Busy about this one file: once more in a moment.
        if (waitedOnce) return done({ t: 'notNow' })
        waitedOnce = true
      } else {
        return done({ t: 'notNow' })
      }
      await sleep(sleepMs)
    }
    return { where: { t: 'notNow' }, pausedMs: paused, wentOffline }
  }

  /** What the server said about the link of the file being opened ([fromPlay]: from playFile, whose
   * bookkeeping is done; otherwise a reconnect's). */
  private whereCame(asked: Asked, at: number, fromPlay: boolean, afresh = false) {
    // (The server waking or the connection down: that time isn't the play's.)
    if (this.budgetEnd !== Infinity) this.budgetEnd += asked.pausedMs
    // The connection was down: files that failed just before it went were the connection's, and are tried again.
    if (asked.wentOffline > 0) {
      for (const [k, t] of [...this.failedAt]) {
        if (k !== this.keyAt(this.current) && asked.wentOffline - t >= 0 && asked.wentOffline - t <= OFFLINE_LOOKBACK_MS) {
          this.tried.delete(k)
          this.failedAt.delete(k)
        }
      }
    }
    const key = this.keyAt(this.current)
    const w = asked.where
    switch (w.t) {
      case 'at':
        return this.checkThenOpen(w.url, w.direct, at, fromPlay, afresh)
      case 'expired': {
        // (No debrid call was made for it.)
        if (fromPlay && this.followed(this.current)) this.followedOpens--
        // Renewed once for this file: expired again, a fresh play answer instead.
        if (this.renewedFor === key) return this.lookAgainOnce(key, at)
        this.renewedFor = key
        const attempt = this.opening
        return void this.renewLinks().then(ok => {
          if (this.gone || attempt !== this.opening) return
          if (!ok) return this.lookAgainOnce(key, at)
          if (fromPlay) this.playFile(this.current, at)
          else { this.reconnects--; this.reconnect(at) }
        })
      }
      case 'gone': return this.failed('gone', { retry: false, network: false })
      case 'notNow': return this.failed("couldn't be had just now", { retry: false })
      case 'preparing':
        // Being prepared: tried once more, a minute on (the second time, it stays tried).
        if (!this.preparingAt.has(key)) {
          this.preparingAt.set(key, Math.max(this.answeredAt + PREPARING_AFTER_ANSWER_MS, Date.now() + PREPARING_AGAIN_MS))
          this.tried.delete(key)
        } else this.preparingAt.delete(key)
        // (Not ruled out for good: on Keep trying it may be ready.)
        return this.failed('being prepared', { retry: false, report: false, network: false, ruleOut: false })
      case 'busy':
        // The household's service is busy: its files of this type wait for its time; the others go on.
        this.trips.push({ type: 'busy', service: w.service, kind: w.kind, until: w.until })
        this.tried.delete(key)
        if (fromPlay && this.followed(this.current)) this.followedOpens--
        this.lookForMoreQuietly()
        return this.failed('busy', { retry: false, report: false, network: false })
      case 'refused':
        this.trips.push(w.why === 'limit' ? { type: 'sink', service: w.service }
          : w.why === 'plan' && w.kind ? { type: 'notInPlan', service: w.service, kind: w.kind }
            : { type: 'badKey', service: w.service })
        this.lookForMoreQuietly()
        return this.failed('refused', { retry: false, report: false, network: false })
      case 'offline':
        return this.giveUp(NO_CONNECTION)
    }
  }

  /**
   * The page's own look at the address before the video opens it (one byte asked, 8 s a call), as the TV's:
   * dead on a 404/410 (a followed link's asked afresh once instead, also on a 401/403); a busy file (429, or a
   * 503 saying when to ask again) asked again up to 3 times; a host failing twice
   * (5xx) or not answering at all the next copy, now, not after 30 s of waiting. (A direct file's
   * free host or a usenet file being fetched may well be slow and still play: never skipped for that.)
   * Where the host doesn't let a page read its answer, only whether it answers at all. Not for live (HLS).
   */
  private checkThenOpen(url: string, direct: boolean, at: number, fromPlay: boolean, afresh: boolean) {
    const go = () => (fromPlay ? this.open(this.current, url, at) : this.playFile(this.current, at, url))
    if (/\.m3u8/i.test(url)) return go()
    // (Skipped for its silent host earlier, now opened anyway, without the look: the video's own 30 s.)
    if (this.openAnyway === this.keyAt(this.current)) { this.openAnyway = null; return go() }
    const attempt = this.opening
    const s = this.streams[this.current]
    // (A usenet file asked afresh would start a new download: never.)
    const canAskAfresh = !direct && !afresh && s.kind !== 'usenet' && this.followedOpens < MAX_FOLLOWED_OPENS
    void this.checkAddress(url, direct, attempt, direct || s.kind === 'usenet').then(check => {
      if (this.gone || attempt !== this.opening) return
      if (check === 'open') return go()
      // (A silent host: the next copy, and this one opened anyway once nothing else is left.)
      if (check === 'silent' && fromPlay) {
        this.silentSkipped.add(this.keyAt(this.current))
        return this.failed("its host isn't answering", { retry: false, report: false })
      }
      // (Its host isn't answering now: not dead, the next copy; it may be tried again later. Mid-film, one
      // of the reconnects: a short hiccup doesn't lose the file being watched.)
      // (Silent then too: still one to open anyway, with the video's 30 s, once the reconnects are spent and
      // nothing else is left; it was known to play.)
      if (check === 'silent') this.silentSkipped.add(this.keyAt(this.current))
      if (check === 'notNow' || check === 'silent') return this.failed("its host isn't answering", { retry: !fromPlay, report: false })
      if (check === 'afresh' && canAskAfresh) {
        this.followedOpens++
        const link = s.url + (s.url!.includes('?') ? '&' : '?') + 'fresh=1'
        return void this.whereItLeads(link, attempt).then(asked => {
          if (!this.gone && attempt === this.opening) this.whereCame(asked, at, fromPlay, true)
        })
      }
      // (A direct file's address gone: written down as seen gone, for the household.)
      if (check === 'dead' && s.key) this.host.sourceGone(this.videoId, s.addon, s.key)
      this.failed('its address is dead', { retry: false, report: false, network: check !== 'dead' })
    })
  }

  private async checkAddress(url: string, direct: boolean, attempt: number, slowIsNormal: boolean): Promise<Check> {
    for (let waited = 0; attempt === this.opening && !this.gone;) {
      const r = await look(url, true, HOST_CHECK_MS)
      if (typeof r === 'string') {
        if (slowIsNormal) return 'open'
        // (Not let read, or perhaps a preflight never answered: whether the host answers a plain ask at all.)
        if (attempt !== this.opening || this.gone) return 'open'
        const plain = await look(url, false, r === 'silent' ? PLAIN_CHECK_MS : HOST_CHECK_MS)
        if (plain === 'silent') return 'silent'
        // (A followed link's host that can't be reached: asked afresh, as the TV does. Not an http address
        // on an https page, which the browser blocks itself.)
        const blocked = url.startsWith('http:') && location.protocol === 'https:'
        return plain === 'unreachable' && !direct && !blocked ? 'afresh' : 'open'
      }
      const code = r.status
      if (code === 404 || code === 410) return direct ? 'dead' : 'afresh'
      if (code === 401 || code === 403) return direct ? 'open' : 'afresh'
      // (A busy host, or a service still getting the file (a 503 saying when to ask again): the same file
      // again in a moment, BUSY_TRIES times; then a busy host's is opened anyway. The host itself failing
      // (a 503 and the like): once more in a moment, then another copy.)
      if (code === 429 && waited < BUSY_TRIES) waited++
      else if (code === 503 && r.retryAfter !== null && waited < BUSY_TRIES) waited++
      else if (code >= 500 && waited === 0) waited++
      else return code >= 500 ? 'notNow' : 'open'
      await sleep(Math.min(10_000, Math.max(1_000, (r.retryAfter !== null ? r.retryAfter : 2) * 1000)))
    }
    return 'open'
  }

  /** New links for the same files (the server's token renewed, no new lookup): true once in. */
  private renewing: Promise<boolean> | null = null
  private renewLinks(): Promise<boolean> {
    // (One at a time: a second ask while one waits for the connection shares its answer.)
    return (this.renewing ??= this.renew().finally(() => { this.renewing = null }))
  }

  private async renew(): Promise<boolean> {
    const token = this.streams.map(s => s.url && TOKEN.exec(s.url)?.[1]).find(Boolean)
    if (!token) return false
    try {
      // (No connection yet, after a long pause say: waited for, a while, before giving up on renewing.)
      const begun = Date.now()
      let fresh: { token: string; linksExpireAt: number } | null = null
      while (!fresh) {
        try {
          fresh = await this.host.renewLinks(token, this.expectedMs)
        } catch (e) {
          if (!(e instanceof TypeError) || this.gone || Date.now() - begun > OFFLINE_WAIT_MS) throw e
          await sleep(5_000)
          if (this.gone) return false
        }
      }
      if (!fresh.token) return false
      if (this.linksToken === token) this.linksToken = fresh.token
      const swap = (u: string) => u.replace(`/s/${token}/`, `/s/${fresh.token}/`)
      this.streams = this.streams.map(s => (s.url ? { ...s, url: swap(s.url) } : s))
      this.subtitles = this.subtitles.map(s => ({ ...s, url: swap(s.url) }))
      this.linksExpireAt = fresh.linksExpireAt
      if (this.play_) this.set({ play: { ...this.play_, streams: this.streams, subtitles: this.subtitles } })
      return true
    } catch {
      return false
    }
  }

  private lookAgainOnce(key: string, at: number) {
    if (this.lookedAgainFor === key) return this.failed('its link keeps expiring', { retry: false, network: false })
    this.lookedAgainFor = key
    this.lookAgain(at)
  }

  /** The links ran out and couldn't be renewed: a fresh play answer, on with the same source. */
  private lookAgain(at: number) {
    if (!this.streams[this.current]) return this.giveUp(COULDNT_PLAY)
    this.carryOn = { key: this.keyAt(this.current), at, beforeKey: this.before ? this.keyAt(this.before.index) : null }
    void this.load()
  }

  /** The same file again from [at], once the server says where its link leads now. From the second try it
   * asks the add-on afresh (fresh=1), but never for a usenet file. */
  private reconnect(at: number) {
    const s = this.streams[this.current]
    if (!s) return
    this.reconnects++
    this.showLoading()
    this.say(RECONNECTING)
    if (s.youtube || !this.asksFirst(s)) return this.playFile(this.current, at)
    // (The dropped one is stopped first: its late error doesn't use up the next tries.)
    clearTimeout(this.stalled)
    const attempt = ++this.opening
    this.set({ open: null })
    // (Asked afresh from the second try: the debrid link itself may have died. Never for usenet, where
    // asking again starts a new download.)
    const afresh = this.reconnects > 1 && s.kind !== 'usenet' && !s.direct
    const link = afresh ? s.url + (s.url!.includes('?') ? '&' : '?') + 'fresh=1' : s.url!
    this.whereItLeads(link, attempt).then(asked => {
      if (!this.gone && attempt === this.opening) this.whereCame(asked, at, false, afresh)
    })
  }

  // ---------- What the video says ----------

  /** The file's first picture is up: it plays. */
  startedPlaying(attempt: number, at = -1) {
    if (attempt !== this.opening || this.started) return
    this.started = true
    if (!this.firstPictureAt) this.firstPictureAt = Date.now()
    this.everStarted = true
    clearTimeout(this.stalled)
    clearTimeout(this.stillTimer)
    const s = this.streams[this.current]
    // A file this household saw gone lately, playing after all (for a little while): the server stops holding it back.
    if (s && (s.seen || s.dead) && s.key) {
      const key = s.key
      this.later(() => {
        if (attempt !== this.opening || !this.started || this.streams[this.current]?.key !== key) return
        this.streams = this.streams.map(x => (x.key === key ? { ...x, seen: false, dead: false } : x))
        this.host.sourcePlayed(this.videoId, key)
      }, KEEP_BEFORE_MS)
    }
    this.budgetEnd = Infinity
    this.renewedFor = null
    this.lookedAgainFor = null
    this.played.add(this.keyAt(this.current))
    if (this.tracks) this.pickedTrack = { key: this.keyAt(this.current), index: this.tracks.playing }
    this.checkAudio()
    this.notFoundYet()
    // The source you picked works: after a little while (an error clip "plays" a moment before it's caught),
    // there's nothing to go back to. (By the file, not the Before: a merge of the list rebuilds it. Still on
    // this file this long after: a language pick's hunt is over.)
    if (this.before && this.current >= 0) {
      const key = this.keyAt(this.current)
      this.later(() => {
        if (!this.started || this.current < 0 || this.keyAt(this.current) !== key) return
        this.before = null
        if (this.hunt?.trying === key) this.hunt = null
      }, KEEP_BEFORE_MS)
    }
    // Back on the one before after a version tried for a language pick: the next one, once it plays.
    const h = this.hunt
    if (h && h.resuming && this.current >= 0 && this.keyAt(this.current) !== h.trying) {
      h.resuming = false
      // (Only back on the one it left: should that one have failed too and another be playing, the hunt is
      // over, and said so.)
      if (this.keyAt(this.current) !== h.origin) this.huntEnd(h, false)
      else {
        this.lookingFor = h.name
        this.hold(`Switching to ${h.name}…`)
        this.later(() => {
          if (this.hunt !== h) return
          // (Not playing just then (reconnecting): its next start goes on.)
          if (this.started) this.huntNext(); else h.resuming = true
        }, HUNT_RESUME_MS)
      }
    }
    // (Picked up where this play began: said once, plainly.)
    if (!this.resumedSaid) {
      this.resumedSaid = true
      const where = at >= 0 ? at : this.resumeAt
      if (where > START_GRACE_MS && !this.wentBack && !this.startNote) this.note(`Resumed at ${clock(where)}`)
    }
    if (this.wentBack) { this.note(this.wentBack, BACK_NOTE_MS); this.wentBack = null }
    if (this.startNote) { this.note(this.startNote, BACK_NOTE_MS); this.startNote = null }
    this.set({ loading: false, line: null })
    // A good while playing well: its reconnects are behind it.
    this.later(() => { if (this.started && attempt === this.opening) { this.reconnects = 0; this.followedOpens = 0 } }, CLEAN_PLAY_MS)
  }

  /** Where the file playing is up to (ms). */
  time(attempt: number, ms: number) {
    if (attempt === this.opening && this.started) this.lastGood = ms
  }

  /** A tick of the file [attempt] playing at [timeMs], [lengthMs] long (0: not known): skip times are asked
   * for once its length has stayed the same a while (once per source; never when the server has them off). */
  skipsTick(attempt: number, timeMs: number, lengthMs: number) {
    if (attempt !== this.opening || !this.started || this.gone || this.current < 0) return
    this.skipTimes?.tick(this.current, timeMs, lengthMs)
  }

  /** Skip intro's and Next Up's times for the file playing, [lengthMs] long; null when not known for it. */
  skips(lengthMs: number): Skips | null { return this.skipTimes?.for(lengthMs) ?? null }

  /** The file's length is known: one far too short is an error clip, not the video. */
  length(attempt: number, ms: number) {
    if (attempt === this.opening && this.notTheVideo(ms)) this.failed("wasn't the video", { retry: false, network: false })
  }

  /** The file ended at [at] of [len] ms: true when it really did (else it's dealt with here). */
  ended(attempt: number, at: number, len: number): boolean {
    if (attempt !== this.opening) return false
    if (this.notTheVideo(len, true)) { this.failed("wasn't the video", { retry: false, network: false }); return false }
    // The connection dropped well before the end: the same source again from where it was.
    if (len > 0 && at >= 0 && at < len - DROPPED_BEFORE_END_MS) { this.failed('dropped'); return false }
    return true
  }

  /** The video stopped with an error ([why]: for the server, never the viewer). */
  error(attempt: number, why: string, o: { retry?: boolean; network?: boolean } = {}) {
    if (attempt === this.opening && !this.gone) this.failed(why, o)
  }

  /** YouTube's player said no, with its code (null: none, or its player didn't load). The code goes with
   * the failure, so the server's log says why. One it will always give (gone, not allowed embedded) rules the
   * video out for this play, with no "Keep trying" for it: when nothing else is left, its plain words end
   * the play. Another (5: its player's own error) may be a moment's: tried as any failure is. */
  youTubeError(attempt: number, code: number | null) {
    if (attempt !== this.opening || this.gone) return
    const lasting = code != null ? YOUTUBE_LASTING[code] : undefined
    if (lasting) this.youTubeEnding = lasting
    this.failed(`couldn't be opened${code != null ? ` (error ${code})` : ''}`, lasting ? { retry: false, network: false } : {})
  }
  /** The words for a YouTube video ruled out by its code (see youTubeError). */
  private youTubeEnding: string | null = null

  private notTheVideo(len: number, ended = false) {
    const tooShort = this.expectedMs > 0 ? this.expectedMs * SHORTEST_PART : MIN_UNKNOWN_LENGTH_MS
    return (len > 0 || ended) && (len < tooShort || (this.expectedMs <= 0 && len < this.resumeAt))
  }

  /** Where to carry on from: the last moment that played, in whichever file, or where tonight began. */
  resumeFrom = () => (this.lastGood >= 0 ? this.lastGood : this.resumeAt)

  // ---------- Failing ----------

  /**
   * A source failed. One that had been playing gets the same file again first, from where it was:
   * reconnect. Otherwise the next one; when none is left, more are looked for, then it gives up.
   * [retry] false: this file is wrong, never again. [network]: it may have been the connection's.
   */
  private failed(why: string, o: { retry?: boolean; report?: boolean; network?: boolean; ruleOut?: boolean } = {}) {
    const { retry = true, report = true, network = true, ruleOut = true } = o
    clearTimeout(this.stalled)
    this.openAnyway = null
    // (The note was about that copy.)
    this.startNote = null
    const key = this.keyAt(this.current)
    if (this.streams[this.current]) this.broke.add(key)
    // (A track switch under way ends with the file: its "Switching to…" goes now.)
    if (this.switching) { this.switching = false; clearTimeout(this.switchedAnyway); this.letGo() }
    // (A failure mid-film: 120 s from now to get going again.)
    if (this.budgetEnd === Infinity) this.budgetEnd = Date.now() + BUDGET_AFTER_MS
    // A language look under way while the film drops: called off.
    if (this.lookingFor) {
      const name = this.lookingFor
      this.lookingFor = null
      this.versionLook++
      this.letGo()
      this.hunt = null
      this.note(this.notAvailableNow(name), BACK_NOTE_MS)
    }
    const at = this.resumeFrom()
    // The links for this answer have expired (a long pause, say): not this source's fault. Renewed, and on.
    // (Only for the video's own failures: an answer the server or the page's look just gave stands.)
    if (retry && report && this.linksExpireAt > 0 && Date.now() > this.linksExpireAt - LINKS_MARGIN_MS) {
      this.showLoading()
      this.say(this.everStarted ? RECONNECTING : GETTING_READY)
      const attempt = ++this.opening
      this.set({ open: null })
      return void this.renewLinks().then(ok => {
        if (this.gone || attempt !== this.opening) return
        if (ok) this.playFile(this.current, at); else this.lookAgain(at)
      })
    }
    if (retry && this.played.has(key) && this.reconnects < MAX_RECONNECTS) return this.reconnect(at)
    // A source you picked yourself didn't play: back to the one you were watching, where you were.
    const b = this.before
    if (b) {
      this.before = null
      // (A version tried for a language pick: back, and the next one tried once this plays.)
      if (!this.huntTryFailed()) this.backTo(b)
      this.goneBack(b)
      this.showLoading()
      this.say(SWITCHING_BACK)
      return this.playFile(b.index, b.at)
    }
    // A file the player switched to by itself failing later (an error clip that "ends" after a while): back
    // to the one it was playing, from here, as quietly.
    const a = this.autoBack
    if (a && this.current >= 0 && this.keyAt(this.current) === a.target && Date.now() - a.at < AUTO_BACK_MS) {
      this.autoBack = null
      // (No other switch of its own this play, the old file found or not.)
      this.autoSwitchFailed = true
      const index = this.keys.findIndex((k, i) => k === a.back && i !== this.current)
      if (index >= 0) {
        this.backTo(a.b)
        this.goneBack(a.b)
        this.showLoading()
        this.say(SWITCHING_BACK)
        return this.playFile(index, this.resumeFrom())
      }
    }
    // (One the server judged isn't the connection's: never put back. Ruled out only when it stays tried.)
    if (network) this.failedAt.set(key, Date.now())
    else if (ruleOut && this.tried.has(key)) this.ruledOut.add(key)
    const s = this.streams[this.current]
    if (report && s?.addon) this.host.sourceFailed(this.videoId, s.addon, why, s.filename)
    const next = this.nextToTry()
    if (next < 0) return this.moreOrGiveUp(at)
    // Out of time, with files left: plain words.
    if (Date.now() > this.budgetEnd) return this.giveUp(COULDNT_PLAY)
    // About to leave the wanted language: its busy or preparing file may be worth a wait first. (Not in a
    // party: there the host's file, or the closest, comes first.)
    const party = this.inParty()
    const wait = party ? null : this.wantWait(next)
    if (wait != null) return this.waitThen(wait)
    // Or, the wanted language only in files seen dead: the best of them, once.
    const dead = party ? null : this.deadWantInstead(next)
    if (dead != null) { this.showLoading(); return this.playFile(dead, at) }
    // Few left of the ones that could play: more are asked for meanwhile.
    if (PlayOrder.mainLeft(this.orderFiles(), this.tried) <= FEW_LEFT) this.lookForMoreQuietly()
    this.showLoading()
    this.playFile(next, at)
  }

  private wantWait(next: number): number | null {
    const want = this.audioWant ?? this.profileAudio[0]
    if (!want || this.speaks(next, want)) return null
    const ms = PlayOrder.waitBeforeLeaving(this.orderFiles(), this.skip(), want, this.original(), Date.now(), this.budgetEnd, this.waitedForWant)
    if (ms == null) return null
    this.waitedForWant = true
    return ms
  }

  private deadWantInstead(next: number): number | null {
    if (this.triedDeadWant) return null
    const want = this.audioWant ?? this.profileAudio[0]
    if (!want || this.speaks(next, want)) return null
    const i = PlayOrder.deadWant(this.orderFiles(), this.skip(), want, this.original())
    if (i < 0) return null
    this.triedDeadWant = true
    return i
  }

  /** Waits [ms] on the loading screen ("Still getting it ready…"), then tries the next file. */
  private waitThen(ms: number) {
    // (The file that failed is stopped: should it open late, it isn't played and then cut off.)
    clearTimeout(this.stalled)
    this.showLoading()
    this.say(this.stillLine())
    const attempt = ++this.opening
    this.set({ open: null })
    this.later(() => {
      if (attempt !== this.opening) return
      const next = this.nextToTry()
      if (next >= 0) this.playFile(next, this.resumeFrom()); else this.outOfFiles()
    }, ms + WAIT_MARGIN_MS)
  }

  // ---------- More sources ----------

  /** Every source tried failed: if the server has more to ask, they're asked for and tried. Once per play. */
  private moreOrGiveUp(at: number) {
    if (this.more === 'none' || (this.more === 'offered' && this.askedMore)) return this.outOfFiles()
    this.askedMore = true
    this.showLoading()
    // (The same calm line: looking for more is the player's business, not the viewer's.)
    this.say(this.everStarted ? RECONNECTING : GETTING_READY)
    // (The file that failed stops: should it open late, it isn't played meanwhile and then cut off.)
    this.stopQuietly()
    this.lookForMore(() => {
      const next = this.nextToTry()
      if (next < 0) return this.outOfFiles()
      this.playFile(next, at)
    })
  }

  /** More sources asked for in the background (few left, the wanted language missing, Audio opened). Once. */
  lookForMoreQuietly(then: () => void = () => {}) {
    if (this.more !== 'offered' || this.askedMore) return
    this.askedMore = true
    this.lookForMore(() => then())
  }

  /** Asks the server for every source (once per play), and merges the answer into the list. */
  private lookForMore(then: (added: number) => void) {
    // (Already being asked: this waits for that answer too.)
    if (this.more === 'looking') { this.moreWaiters.push(then); return }
    if (this.more !== 'offered') return then(0)
    this.more = 'looking'
    this.moreWaiters.push(then)
    const asked = this.aheadMore ?? this.host.play(this.type, this.videoId, { binge: this.binge, audio: this.pickState ?? '*', more: true })
    this.aheadMore = null
    asked.then(p => this.moreCame(p), () => this.moreCame(null))
  }

  /** Every source arrived (or null): merged without stopping what's playing; whoever waited is told. */
  private moreCame(p: Play | null) {
    if (this.gone) return
    const done = (added: number) => {
      const waiters = this.moreWaiters
      this.moreWaiters = []
      waiters.forEach(w => w(added))
      // (The wanted language may have come with them.)
      this.checkAudio()
    }
    if (!p) { this.more = 'offered'; return done(0) }
    this.more = 'none'
    const want = this.audioWant
    const wantBefore = want ? this.hasWant(want) : null
    // (Merged, as an ask again's answer is: files that came by asking again aren't lost, whichever lands first.)
    const added = this.mergeIn(p)
    if (added <= 0) return done(0)
    // The wanted language came with them while another plays: it's in Audio now, and said so (once).
    if (want && this.started && wantBefore === false && this.hasWant(want) && this.heardCode() !== want) this.sayAvailable(want)
    done(added)
  }

  // ---------- Nothing left ----------

  private nothingToPlay() {
    // (Add-ons still answering: their answers first.)
    if (this.holdForMore()) return
    // (The server has more to ask: those first, before saying there's nothing.)
    if (this.more === 'offered' && !this.askedMore) return this.moreOrGiveUp(this.resumeAt)
    this.outOfFiles()
  }

  private outOfFiles() {
    if (this.holdForMore()) return
    // (Every source still being asked for: its answer first.)
    if (this.more === 'looking') {
      this.stopQuietly()
      return this.lookForMore(() => { const n = this.nextToTry(); if (n >= 0) this.playFile(n, this.resumeFrom()); else this.outOfFiles() })
    }
    // Only files named as other episodes: asked whether to play one anyway; once said yes, the next in turn.
    const other = this.otherEpisodeLeft()
    if (other != null) {
      if (this.otherOk) return this.playFile(other, this.resumeFrom())
      if (!this.otherAsked && !this.everStarted) return this.askOtherEpisode()
    }
    if (!this.streams.length || this.streams.every(s => suspect(s))) return this.giveUp(this.notice ?? NOTHING_YET)
    // (Web: nothing here a browser can play.)
    if (!this.streams.some(s => !suspect(s) && this.browserOk(s))) return this.giveUp(this.host.nothingPlaysHere)
    // Only busy or being-prepared files left: their time waited for, when it fits in what's left.
    const soon = PlayOrder.soonest(this.orderFiles(), this.skip())
    if (soon != null) {
      const now = Date.now()
      if (Math.max(soon, now) + PlayOrder.TRY_MS <= this.budgetEnd) return this.waitThen(soon - now)
    }
    // The best file skipped for its silent host, now that nothing else is left: opened without the look,
    // with the video's 30 s (some hosts are just slow to start). One a round, while time is left.
    const silent = this.silentToOpen()
    if (silent != null) {
      this.silentSkipped.clear()
      this.openAnyway = silent
      this.showLoading()
      return this.playFile(this.keys.indexOf(silent), this.resumeFrom())
    }
    // Ended by a cap (the debrid calls, the time) while files that could play are left: plain words.
    if (this.nextToTry(null, false) >= 0) return this.giveUp(COULDNT_PLAY)
    // The file whose download was started last time still isn't ready: still being prepared (no other
    // download is started for it).
    if (this.preparing && this.tried.has(this.preparing)) {
      preparingStarted.set(this.videoId, { key: this.preparing, at: Date.now() })
      return this.giveUp(BEING_PREPARED)
    }
    const ending = PlayOrder.ending(this.orderFiles(), this.tried)
    if (ending === 'account') return this.giveUp(ACCOUNT_PROBLEM)
    if (ending === 'busy') return this.giveUp(TOO_MANY_REQUESTS)
    if (this.preparedOnce || ending !== 'prepare') return this.giveUp(COULDNT_PLAY)
    // Not-downloaded files left: one is started (its link asked once starts the download), and said so.
    this.preparedOnce = true
    const order = this.orderFiles()
    const waiting = this.streams.findIndex((s, i) => s.cached === false && !suspect(s) && !!s.url && this.browserOk(s) &&
      !order[i].skipped && !this.tried.has(this.keyAt(i)))
    if (waiting < 0) return this.giveUp(COULDNT_PLAY)
    this.showLoading()
    this.say(this.everStarted ? RECONNECTING : GETTING_READY)
    const attempt = ++this.opening
    this.set({ open: null })
    const key = this.keyAt(waiting)
    this.whereItLeads(this.streams[waiting].url!, attempt).then(asked => {
      if (this.gone || attempt !== this.opening) return
      // (The list may have changed meanwhile: the same file, by its key.)
      const now = this.keys.indexOf(key)
      if (now >= 0 && asked.where.t === 'at') return this.playFile(now, this.resumeFrom(), asked.where.url)
      preparingStarted.set(this.videoId, { key, at: Date.now() })
      this.giveUp(BEING_PREPARED)
    })
  }

  /** Files skipped this round because their host sent nothing in 8 s; opened anyway once nothing else is
   * left ([openAnyway]: the one being opened so, without the look). */
  private silentSkipped = new Set<string>()
  private openAnyway: string | null = null

  /** The best file skipped for its silent host this round, if it's still here and there's time for it. */
  private silentToOpen(): string | null {
    const key = [...this.silentSkipped].find(k => !this.ruledOut.has(k) && this.keys.indexOf(k) >= 0)
    return key != null && Date.now() + START_TIMEOUT_MS <= this.budgetEnd ? key : null
  }

  private otherEpisodeLeft(): number | null {
    // (The right episode's file skipped for its silent host goes first.)
    const silent = this.silentToOpen()
    if (silent != null && !suspect(this.streams[this.keys.indexOf(silent)])) return null
    if (this.streams.some(s => !suspect(s)) && this.nextToTry(null, false) >= 0) return null
    if (this.streams.some((s, i) => !suspect(s) && !this.tried.has(this.keyAt(i)) && this.browserOk(s))) return null
    const i = this.streams.findIndex((s, i) => !!s.otherEpisode && s.cached !== false && (!!s.youtube || !!s.url) &&
      this.browserOk(s) && !this.tried.has(this.keyAt(i)))
    return i >= 0 ? i : null
  }

  private askOtherEpisode() {
    this.otherAsked = true
    this.stopForCard()
    this.set({ card: 'otherEpisodes' })
  }

  /** "Play one anyway?" answered Play. */
  playOtherEpisodes() {
    this.otherOk = true
    this.set({ card: null })
    this.showLoading()
    this.say(GETTING_READY)
    this.outOfFiles()
  }

  private giveUp(message: string) {
    this.openAnyway = null
    // Every source a YouTube video YouTube won't play here, said so: never "Keep trying" for those.
    if (message === COULDNT_PLAY && this.youTubeEnding && !this.canKeepTrying() &&
      this.streams.every((s, i) => suspect(s) || (!!s.youtube && this.ruledOut.has(this.keyAt(i))))) return this.end(this.youTubeEnding)
    // Nothing played this time: asked whether to keep trying.
    if (message === COULDNT_PLAY && this.canKeepTrying()) return this.askKeepTrying()
    this.end(message)
  }

  private end(message: string) {
    this.opening++
    clearTimeout(this.stalled)
    clearTimeout(this.stillTimer)
    this.set({ open: null, loading: true, line: null, card: null, ended: message })
  }

  private canKeepTrying() {
    return (this.more === 'offered' && !this.askedMore) ||
      PlayOrder.next(this.orderFiles(), new Set([...this.ruledOut, ...this.rejected]), {
        want: this.audioWant, quality: this.qualityWant, original: this.original(),
        now: Date.now() + BUDGET_AFTER_MS - PlayOrder.TRY_MS,
      }) >= 0
  }

  /** What was opening stops (nothing plays behind a wait), the screen as it is. */
  private stopQuietly() {
    this.opening++
    clearTimeout(this.stalled)
    this.set({ open: null })
  }

  /** Nothing plays, or is tried, behind a card. */
  private stopForCard() {
    this.opening++
    clearTimeout(this.stalled)
    clearTimeout(this.stillTimer)
    this.set({ open: null, loading: true, line: null })
  }

  private askKeepTrying() {
    this.stopForCard()
    this.set({ card: 'keepTrying' })
  }

  /** Another go: 2 more minutes; the files found gone, refused, or left by the viewer stay out. */
  keepTrying() {
    this.set({ card: null })
    this.budgetEnd = Date.now() + BUDGET_AFTER_MS
    this.tried = new Set([...this.ruledOut, ...this.rejected].filter(k => this.tried.has(k)))
    this.silentSkipped.clear()
    this.openAnyway = null
    this.failedAt.clear()
    this.followedOpens = 0
    this.reconnects = 0
    this.waitedForWant = false
    this.showLoading()
    this.say(this.everStarted ? RECONNECTING : GETTING_READY)
    const next = this.nextToTry()
    if (next >= 0) this.playFile(next, this.resumeFrom()); else this.moreOrGiveUp(this.resumeFrom())
  }

  // ---------- The loading screen ----------

  private showLoading() {
    this.set({ loading: true, ended: null })
  }

  /** The loading screen's one line, breathing while it waits; "Still getting it ready…" after a while. */
  private say(line: string) {
    // (A minute in with nothing played yet: it stays "Almost there…".)
    this.set({ line: line === GETTING_READY && this.stillLine() === ALMOST_THERE ? ALMOST_THERE : line })
    clearTimeout(this.stillTimer)
    if (line === GETTING_READY) this.stillTimer = setTimeout(() => { if (!this.started && !this.gone) this.set({ line: this.stillLine() }) }, STILL_AFTER_MS)
  }

  private stillLine() {
    return !this.everStarted && Date.now() - this.openedAt > ALMOST_AFTER_MS ? ALMOST_THERE : STILL_GETTING_READY
  }

  note(text: string, ms = NOTE_MS) {
    this.set({ note: { text, n: ++this.noteN, ms }, held: null })
  }
  private hold(text: string) { this.set({ held: text }) }
  private letGo() { if (this.view.held) this.set({ held: null }) }

  // ---------- Audio ----------

  /** The page says which audio tracks the file playing has and which plays (null: it can't tell). */
  setTracks(attempt: number, tracks: Tracks) {
    if (attempt !== this.opening) return
    this.tracks = tracks
    // (Only once it plays: what's playing then is the track to come back to.)
    if (tracks && this.started) this.pickedTrack = { key: this.keyAt(this.current), index: tracks.playing }
    if (this.started) { this.checkAudio(); this.notFoundYet() }
  }

  /** "Hindi isn't available right now. Still in English." (the second part when another is heard). */
  private notAvailableNow(name: string) {
    const code = this.heardCode()
    const now = code ? SPOKEN[code] ?? null : null
    return `${name} isn't available right now.${now && now !== name ? ` Still in ${now}.` : ''}`
  }

  /** The language heard now, as a code, or null when it can't be told. */
  heardCode(): string | null {
    if (this.tracks) return this.tracks.languages[this.tracks.playing] ?? null
    const s = this.streams[this.current]
    if (!s) return null
    // (Played as it is, a browser plays the first track: its header's, else the one its name says when it names one.)
    if (s.fileAudio?.length) return s.fileAudio[0] === 'und' ? null : s.fileAudio[0]
    return s.languages?.length === 1 ? s.languages[0] : null
  }

  /** The file's own languages, as far as they're known (null: not known). */
  private hereCodes(): (string | null)[] | null {
    if (this.tracks) return this.tracks.languages
    // (Not read here yet: with the smart way it may switch to any of them once it is; otherwise the browser
    // plays its first track.)
    const s = this.streams[this.current]
    if (!s) return null
    const langs = this.fileLangs(s)
    return langs.length ? langs : null
  }

  /** The audio languages other files the player could switch to now name (Audio lists them). */
  languagesElsewhere(except: Set<string> = new Set()): string[] {
    const out: string[] = []
    for (const i of this.switchable(except)) for (const l of this.knownLanguages(i)) if (l !== 'und' && !out.includes(l)) out.push(l)
    return out
  }

  /** The other files the player could switch to now: not another's, downloaded, playable here, not failed
   * or left this play, not refused by their account, busy or being prepared. (Audio's list and a language
   * pick go by the same set.) */
  private switchable(except: Set<string> = new Set()): number[] {
    const order = this.orderFiles()
    const now = Date.now()
    return this.streams.map((_, i) => i).filter(i => {
      const s = this.streams[i], k = this.keyAt(i), f = order[i]
      if (i === this.current || suspect(s) || s.cached === false || s.youtube || !s.url || !this.browserOk(s)) return false
      if ((this.tried.has(k) && !this.played.has(k)) || this.ruledOut.has(k) || this.rejected.has(k) || except.has(k)) return false
      return !f.skipped && (f.busyUntil ?? 0) <= now && (f.preparingUntil ?? 0) <= now
    })
  }

  /** Whether Audio lists [want] from another file (not from one that broke this play, even after it played). */
  private hasWant = (want: string) => !!SPOKEN[want] && this.languagesElsewhere(this.broke).includes(want)

  private sayAvailable(want: string) {
    // (Not while a picked language is being looked for: that says its own.)
    if (this.availableSaid || this.hunt) return
    this.availableSaid = true
    this.wantMissing = null
    this.note(`${languageName(want)} audio is available now`, BACK_NOTE_MS)
  }

  /**
   * Once a file plays: the language picked, now heard, holds (kept for the show); a picked language this
   * file hasn't: back to the one before a pick, more sources asked, "available now", or said once a binge.
   */
  private checkAudio() {
    if (!this.started) return
    const picked = this.audioWant
    if (!picked) return
    const heard = this.heardCode()
    if (heard === picked) {
      // (A track just switched to isn't heard yet: once playback is past the switch, switched() looks again.)
      if (this.switching) return
      // A version switched to for a language, now heard in it: the pick holds (kept for the show).
      if (this.pendingPick === picked) { this.pendingPick = null; this.picked(picked) }
      if (this.pickToSave != null) this.pickHeard = true
      return
    }
    // A version switched to for a language whose tracks don't say theirs (found as a maybe): once it plays
    // and its tracks were read (not before: they may yet show it hasn't), the pick holds as one heard (it
    // can't be told otherwise), so it's kept and carried.
    if (heard == null && this.tracks && this.pendingPick === picked && !this.switching) {
      this.pendingPick = null
      this.picked(picked)
      if (this.pickToSave != null) this.pickHeard = true
      return
    }
    // A version tried for a language pick: what its tracks say here wins over what was read of it (its name,
    // its header), once all of them are listed. (A track that says nothing of its language may be it: only
    // when each says, is it known not there.)
    const key = this.current >= 0 ? this.keyAt(this.current) : ''
    const tryingIt = !!key && this.hunt?.trying === key
    if (tryingIt) {
      const t = this.tracks
      const readN = this.hunt!.reads.get(key)?.languages?.length ?? 0
      if (!t || !t.languages.length || t.languages.length < readN || t.languages.some(l => l == null || l === 'und' || l === picked)) return
      this.readAudio.set(key, t.languages.filter((l): l is string => !!l))
    } else {
      const here = this.hereCodes()
      if (!here || here.includes(picked) || here.some(l => l == null || l === 'und')) return
    }
    const name = languageName(picked)
    const b = this.before
    if (b) {
      this.before = null
      const hunting = this.huntTryFailed(false)
      this.goneBack(b)
      this.showLoading()
      this.say(SWITCHING_BACK)
      if (!hunting) this.backTo(b)
      this.playFile(b.index, this.resumeFrom())
    } else if (this.more === 'offered' && !this.askedMore && this.wantMissing !== picked) {
      // (More sources may have it: asked first; this is looked at again when they're in.)
      this.lookForMoreQuietly(() => {
        if (this.more === 'none' && !this.streams.some((_, i) => this.speaks(i, picked))) this.wantMissing = picked
      })
    } else if (this.availableSaid) {
      // (Already said it's in Audio now.)
    } else if (this.more !== 'looking' && this.hasWant(picked)) {
      this.sayAvailable(picked)
    } else if (this.pending > 0) {
      // (Add-ons still answering: it may come yet, and is switched to if it does: see notFoundYet.)
    } else if (this.more !== 'looking' && !this.lineSaid) {
      // Said once in a binge. A file in it that was there but couldn't play now: "right now".
      this.lineSaid = true
      const there = this.streams.some((s, i) => this.speaks(i, picked) && !suspect(s))
      this.note(there ? this.notAvailableNow(name) : `${name} isn't available for this episode`, BACK_NOTE_MS)
    }
  }

  /** The viewer picked [code] in Audio: wanted from now on, through the binge, and kept for the show. */
  private picked(code: string) {
    this.autoBack = null
    this.audioWant = code
    // (A language now: no longer a track by its number.)
    this.carriedTrack = null
    // (The profile's own, picked over another kept for the show, is kept as itself: that choice stays.)
    this.pickState = code === this.profileAudio[0] && !this.pickState ? '' : code
    this.pickToSave = this.pickState
    this.pickHeard = false
    this.lineSaid = false
  }

  /** What's said once back on [b]: a viewer's pick that didn't work is told; a switch the player made by
   * itself that didn't (a late "English" file that wasn't the episode) goes back without a word, and its
   * "version found – switched" isn't said either. (The file is in broke: not switched to again.) */
  private backTo(b: Before) {
    if (!b.auto) { this.wentBack = backLine(b); return }
    this.wentBack = null
    this.startNote = null
    // (Not tried again, nor another late one this play: one flip back and forth is enough.)
    if (this.streams[this.current]) this.broke.add(this.keyAt(this.current))
    this.autoSwitchFailed = true
  }

  /** A switch the player made by itself didn't work this play: it makes no other. */
  private autoSwitchFailed = false
  /** The file the player switched to by itself and the one it left (by their keys: the list is merged and
   * re-ranked as answers come), and when: gone back to, quietly, should it fail within AUTO_BACK_MS (an error
   * clip that "ends" after a while). A file failing after playing well is just a failure. */
  private autoBack: { target: string; back: string; b: Before; at: number } | null = null

  private goneBack(b: Before) {
    // (A pick that didn't hold isn't sent.)
    this.pickHeard = false
    this.audioWant = b.want
    this.qualityWant = b.qualityWant
    this.pendingPick = null
  }

  /** A new pick: any language look under way is called off, and its "Switching to…" note goes. */
  private cancelPick() {
    this.versionLook++
    this.hunt = null
    if (this.lookingFor) { this.lookingFor = null; this.letGo() }
  }

  /** What Audio lists: this file's languages (by track, when the page can switch tracks), then those only
   * other versions have. */
  audioChoices(): { here: { code: string | null; track: number; on: boolean }[]; elsewhere: string[] } {
    this.lookForMoreQuietly()
    const tracks = this.tracks
    const here: { code: string | null; track: number; on: boolean }[] = []
    if (tracks) {
      // One row per language: its first track, a commentary only when there's no other; each track that
      // doesn't say, by its number (as the Android TV does).
      const seen = new Set<string>()
      const order = tracks.languages.map((_, i) => i).sort((a, b) => Number(commentary(tracks.names?.[a])) - Number(commentary(tracks.names?.[b])) || a - b)
      for (const i of order) {
        const code = tracks.languages[i]
        if (i !== tracks.playing && tracks.switchable && !tracks.switchable[i]) continue
        const id = code ?? `#${i}`
        if (seen.has(id)) continue
        seen.add(id)
        here.push({ code, track: i, on: i === tracks.playing || (code != null && code === tracks.languages[tracks.playing]) })
      }
      here.sort((a, b) => a.track - b.track)
    } else {
      const heard = this.heardCode()
      if (heard) here.push({ code: heard, track: 0, on: true })
    }
    const hereCodes = here.map(h => h.code)
    // (Not from a version that wouldn't play for a pick this play: picking it would only fail again.)
    const elsewhere = this.languagesElsewhere(this.huntBad).filter(c => !hereCodes.includes(c) && !!SPOKEN[c])
    return { here, elsewhere }
  }

  /** A track of this file picked in Audio ([code]: its language, if it says): [switchTrack] switches it. */
  pickTrack(code: string | null, on: boolean, track: number, switchTrack: () => boolean, seekable = true) {
    this.cancelPick()
    if (on) {
      // The one playing, picked while another is wanted: this one is wanted now, and kept for the show.
      if (code && this.audioWant && code !== this.audioWant) { this.picked(code); this.checkAudio() }
      return
    }
    const name = code ? languageName(code) : `Audio ${track + 1}`
    // Where the file can't seek (it can't drop what's buffered in the old one): switched, and said.
    if (!seekable) {
      if (!switchTrack()) return this.note(`Couldn't switch to ${name} right now`)
      if (code) this.picked(code)
      this.pickedTrack = { key: this.keyAt(this.current), index: track }
      this.handPicked = true
      this.autoBack = null
      const group = this.streams[this.current]?.bingeGroup
      this.carriedTrack = code == null && group ? `${group}|${track}` : null
      return this.note(`Audio: ${name}`)
    }
    // (Switching from here: not heard until playback is past it.)
    this.switching = true
    this.hold(`Switching to ${name}…`)
    if (!switchTrack()) {
      this.switching = false
      this.letGo()
      return this.note(`Couldn't switch to ${name} right now`)
    }
    if (code) this.picked(code)
    this.pickedTrack = { key: this.keyAt(this.current), index: track }
    this.handPicked = true
    this.autoBack = null
    // (A track that doesn't say its language goes on, by its number, in the same release.)
    const group = this.streams[this.current]?.bingeGroup
    this.carriedTrack = code == null && group ? `${group}|${track}` : null
    clearTimeout(this.switchedAnyway)
    this.switchedAnyway = this.later(() => this.switched(), SWITCH_MOST_MS)
  }

  /** The file's wanted language turned out to be another of its tracks (read late): switched to, as the TV
   * puts it right once its tracks are listed ("Switching to Hindi…" until heard). */
  switchTo_(code: string, switchTrack: () => boolean) {
    this.switching = true
    this.hold(`Switching to ${languageName(code)}…`)
    if (!switchTrack()) { this.switching = false; this.letGo(); return }
    clearTimeout(this.switchedAnyway)
    this.switchedAnyway = this.later(() => this.switched(), SWITCH_MOST_MS)
  }

  /** The audio track switched to is heard now (playback moved on), or it's been long enough. */
  switched() {
    if (!this.switching) return
    this.switching = false
    clearTimeout(this.switchedAnyway)
    this.letGo()
    this.checkAudio()
  }

  /** A language picked in Audio that only other versions list, being looked for (see huntNext). */
  private hunt: Hunt | null = null
  /** The server's limits for a hunt (the play answer's audioPick*). */
  private huntSwitches = 3
  private huntChecks = 8
  private huntMs = 90_000
  /** The tracks' languages read from a version's own file this play, by key (they outlive a merge of the
   * list): Audio and a pick go by them. */
  private readAudio = new Map<string, string[]>()
  /** Versions a language pick's hunt switched to this play that wouldn't play: not offered in Audio, nor
   * tried, again this play. (Other breaks are as before: a busy or dropped one may well play now.) */
  private huntBad = new Set<string>()

  /** The languages a version's tracks are known to be in, for Audio's list and a pick: what was read of its
   * file this play (a read with a track that doesn't say isn't enough to rule one out), else as before. */
  private knownLanguages(i: number): string[] {
    const s = this.streams[i]
    const r = this.readAudio.get(this.keyAt(i))
    return r && r.indexOf('und') < 0 ? this.fileLangs({ ...s, fileAudio: r }) : this.fileLangs(s)
  }

  /**
   * A language only other versions list: every version that claims it, best first, is checked afresh on the
   * server just before it's switched to (its link followed again: still the file, not an error clip; its own
   * track list; its length), a few at a time (VERSIONS_CHECKED) while what's playing carries on, saying so.
   * The first that has it is switched to, from the same moment. If that one won't play, or isn't in it after
   * all, the player goes back to the one it was on and tries the next, within the server's limits (switches,
   * checks, time). Only then is it said not to be there: "for this one" when every version was read and none
   * has it, "right now" when some couldn't be read or wouldn't play. One the check couldn't confirm is only
   * switched to when none is confirmed, and only as the first try. Called off by another pick, the file
   * playing failing, or the player closing.
   */
  findVersion(code: string) {
    this.cancelPick()
    this.hunt = { code, name: languageName(code), until: Date.now() + this.huntMs, reads: new Map(), failed: new Set(), switches: 0,
      trying: null, resuming: false, origin: null, renewed: false }
    this.huntNext()
  }

  /** The versions still worth looking at for [h], best first: not broken this play, not tried in it, not read
   * to be without it; dead and lately seen ones last, then by how sure it is, then verified first. */
  private huntCandidates(h: Hunt): number[] {
    const files = this.orderFiles()
    const original = this.original()
    const rank = (i: number) => {
      const s = this.streams[i]
      return [PlayOrder.level(files[i], h.code, original), s.dead ? 1 : 0, s.seen ? 1 : 0, s.verified === false ? 1 : 0, i]
    }
    return this.switchable(new Set([...this.huntBad, ...h.failed]))
      .filter(i => PlayOrder.speaks(files[i], h.code, original))
      .filter(i => { const r = this.readAudio.get(this.keyAt(i)); return !r || r.indexOf('und') >= 0 || r.indexOf(h.code) >= 0 })
      .map(i => ({ i, r: rank(i) }))
      .sort((a, b) => { for (let k = 0; k < a.r.length; k++) if (a.r[k] !== b.r[k]) return a.r[k] - b.r[k]; return 0 })
      .map(x => x.i)
  }

  /** A read length far too short for this title (an error clip or a sample); unknown isn't. */
  private tooShort = (seconds: number | null) => seconds != null && seconds > 0 && this.expectedMs > 0 && seconds * 1000 < this.expectedMs * SHORTEST_PART

  /** Whether a read of version [i] has [code] as this app plays it (without the smart way, its first track). */
  private readHas = (i: number, languages: string[], code: string) =>
    (this.smartPossible(this.streams[i]) ? languages.indexOf(code) >= 0 : languages[0] === code)

  /** The hunt's next step: switch to a version shown to have it; else read the next few; else one that may
   * have it; else said not to be there. */
  private huntNext() {
    const h = this.hunt
    if (!h || this.gone) return
    const most = this.inParty() ? 1 : this.huntSwitches
    if (h.switches >= most || Date.now() > h.until) return this.huntEnd(h, false)
    const candidates = this.huntCandidates(h)
    const sure = candidates.find(i => {
      const r = h.reads.get(this.keyAt(i))
      return !!r && r.why == null && !!r.languages && this.readHas(i, r.languages, h.code) && !this.tooShort(r.seconds)
    })
    if (sure != null) return this.huntSwitch(h, sure)
    // (Links too old to follow: renewed first, then on.)
    if (!h.renewed && this.linksExpireAt > 0 && Date.now() > this.linksExpireAt - LINKS_MARGIN_MS) {
      h.renewed = true
      this.lookingFor = h.name
      this.hold(`Switching to ${h.name}…`)
      const look = this.versionLook
      return void this.renewLinks().then(ok => {
        if (this.hunt !== h || look !== this.versionLook || this.gone) return
        if (ok && this.started) this.huntNext(); else this.huntEnd(h, false)
      })
    }
    const toRead = candidates.filter(i => !h.reads.has(this.keyAt(i)))
    const checksLeft = this.huntChecks - h.reads.size
    if (toRead.length && checksLeft > 0) return this.huntRead(h, toRead.slice(0, Math.min(VERSIONS_CHECKED, checksLeft)))
    // (One that may have it: a track that doesn't say its language, in a file named for it, or a file whose
    // header said it; one with no track language only when its header was read. One the check couldn't settle
    // when its name or its header says so, as before the check. Never one read as gone, refused or being
    // prepared, nor one far too short.)
    const maybe = candidates.find(i => {
      const r = h.reads.get(this.keyAt(i))
      const s = this.streams[i]
      const claimed = (s.languages ?? []).indexOf(h.code) >= 0 || (s.fileAudio ?? []).indexOf(h.code) >= 0
      if (!r) return claimed
      if (r.why === 'gone' || r.why === 'refused' || r.why === 'preparing') return false
      if (this.tooShort(r.seconds)) return false
      if (r.why != null || !r.languages) return claimed
      return claimed ? r.languages.indexOf('und') >= 0 : JSON.stringify(r.languages) === '["und"]'
    })
    // (Only as the hunt's first try: one not confirmed to have it is tried once, as a pick always was; the
    // next ones are only those a check showed to have it.)
    if (maybe != null && h.switches === 0) return this.huntSwitch(h, maybe)
    // ("For this one" only when every other version claiming it was read without it: not when one was busy,
    // broke, or left out for another reason.)
    const files = this.orderFiles()
    const original = this.original()
    const definite = h.failed.size === 0 && this.streams.map((_, i) => i).filter(i => i !== this.current && PlayOrder.speaks(files[i], h.code, original))
      .every(i => {
        const r = h.reads.get(this.keyAt(i))
        return !!r && r.why == null && !!r.languages && r.languages.indexOf('und') < 0 && r.languages.indexOf(h.code) < 0
      })
    this.huntEnd(h, definite)
  }

  private huntEnd(h: Hunt, definite: boolean) {
    if (this.hunt !== h) return
    this.hunt = null
    this.lookingFor = null
    this.letGo()
    this.note(definite ? `${h.name} isn't available for this one` : this.notAvailableNow(h.name), BACK_NOTE_MS)
  }

  /** Reads [indices]' files afresh on the server (one ask, at most its 4), then the next step. */
  private huntRead(h: Hunt, indices: number[]) {
    this.lookingFor = h.name
    this.hold(`Switching to ${h.name}…`)
    const look = this.versionLook
    // (By key: more sources may be merged while they're read, which moves the list.)
    const round = indices.map(i => ({ key: this.keyAt(i), url: this.streams[i].url! }))
    this.host.audioLanguages(round.map(r => r.url), { fresh: true }).then(r => r, () => null).then(found => {
      if (this.gone || look !== this.versionLook || this.hunt !== h) return
      round.forEach(({ key }, k) => {
        const languages = found && Array.isArray(found.languages) ? found.languages[k] ?? null : null
        const read: VersionRead = !found ? { languages: null, seconds: null, why: 'failed' }
          : { languages, seconds: typeof found.seconds?.[k] === 'number' ? found.seconds[k] as number : null, why: found.why?.[k] ?? null }
        h.reads.set(key, read)
        if (read.languages) this.readAudio.set(key, read.languages)
      })
      this.huntNext()
    })
  }

  private huntSwitch(h: Hunt, index: number) {
    const key = this.keyAt(index)
    if (h.origin == null && this.current >= 0) h.origin = this.keyAt(this.current)
    h.switches++
    h.trying = key
    h.resuming = false
    this.lookingFor = null
    this.pendingPick = h.code
    // What its file said, in order: it's opened straight in that track.
    const read = h.reads.get(key)?.languages
    if (read) this.streams = this.streams.map((s, i) => (i === index ? { ...s, fileAudio: read } : s))
    this.letGo()
    this.switchTo(index, `Switching to ${h.name}…`, { want: h.code, language: h.name })
  }

  /** The version being tried for the hunt didn't do (wouldn't play, or isn't in it): back to the one before,
   * quietly, and on to the next once that plays again. False when it isn't the hunt's. */
  private huntTryFailed(wontPlay = true): boolean {
    const h = this.hunt
    if (!h || this.current < 0 || h.trying !== this.keyAt(this.current)) return false
    const key = this.keyAt(this.current)
    h.failed.add(key)
    // (One that played, in other languages, keeps those in Audio: what it was heard in is in readAudio.)
    if (wontPlay) this.huntBad.add(key)
    h.trying = null
    // (In a party: one try, as the party's file changes for everyone with it.)
    if (this.inParty()) { this.hunt = null; return false }
    h.resuming = true
    this.wentBack = null
    this.startNote = null
    return true
  }

  /** Plays source [i] from where this one is, saying [status] while it opens. */
  private switchTo(i: number, status: string, o: { want?: string | null; language?: string | null; quality?: string | null
    previousQuality?: string | null; canGoBack?: boolean; byHand?: boolean; auto?: boolean } = {}) {
    const { want = this.audioWant, language = null, quality = null, previousQuality = this.qualityWant, canGoBack = true, byHand = true, auto = false } = o
    if (byHand) this.handPicked = true
    if (!auto) this.autoBack = null
    const at = this.resumeFrom()
    if (!canGoBack) this.before = null
    if (this.started && canGoBack) {
      const heard = this.heardCode()
      const res = this.streams[this.current]?.resolution
      this.before = { index: this.current, at, want: this.audioWant, language, heard: heard ? SPOKEN[heard] ?? null : null,
        quality, wasQuality: res ? QUALITY_NAMES[res] ?? null : null, qualityWant: previousQuality, ...(auto ? { auto: true } : {}) }
    }
    this.audioWant = want
    this.showLoading()
    this.say(status)
    // (A picked version gets less time to start: if it doesn't, straight back to the one before.)
    this.playFile(i, at, undefined, this.started || this.before ? PICK_START_TIMEOUT_MS : START_TIMEOUT_MS)
  }

  /** Which audio track to open the file being opened in, when it's known: the one that was playing in this
   * very file (a reconnect), else a carried track of the same release; else null (by language). */
  trackToOpen(): number | null {
    const k = this.keyAt(this.current)
    if (this.pickedTrack?.key === k) return this.pickedTrack.index
    const group = this.streams[this.current]?.bingeGroup
    if (this.carriedTrack && group && this.carriedTrack.slice(0, this.carriedTrack.lastIndexOf('|')) === group) {
      const n = Number(this.carriedTrack.slice(this.carriedTrack.lastIndexOf('|') + 1))
      if (Number.isInteger(n)) return n
    }
    return null
  }

  /**
   * The track the file being opened should play, once the app has its tracks' languages ([languages],
   * in the file's order), as the Android TV picks it: the one that was playing in this very file,
   * a carried track of the same release, the wanted language's place in the server's reading of the
   * header (where the app allows it and the counts agree), then by language: the wanted one, the
   * profile's, the title's own. Null: the file's own default.
   */
  openTrack(languages: (string | null)[], names: (string | null)[] = []): number | null {
    const known = this.trackToOpen()
    if (known != null && known >= 0 && known < languages.length) return known
    const want = [this.audioWant, ...this.profileAudio].filter((x, i, all): x is string => !!x && all.indexOf(x) === i)
    if (!want.length) return null
    const header = this.streams[this.current]?.fileAudio
    if (this.host.headerIndexes && header && header.length === languages.length) {
      const at = header.indexOf(want[0])
      if (at >= 0) return at
    }
    for (const w of want) {
      const at = languages.findIndex((l, i) => l === w && !commentary(names[i]))
      if (at >= 0) return at
    }
    return null
  }

  /**
   * Once the file's tracks are listed: the track to switch to where the one playing isn't the wanted
   * language but another, by its name, is (as the Android TV does). Not when the file was opened in
   * a track by number (picked here, or the server's header lists the language), never by a guess. Null:
   * nothing to put right. Asked with the tracks just listed, before setTracks records them (Android
   * puts it right first, then keeps what plays).
   */
  lateCorrection(t: NonNullable<Tracks>): number | null {
    const want = this.audioWant ?? this.profileAudio[0] ?? null
    if (!want) return null
    const s = this.streams[this.current]
    // (Opened by the header's place only where the app opens files so.)
    const byNumber = this.pickedTrack?.key === this.keyAt(this.current) || (this.host.headerIndexes && !!s?.fileAudio?.includes(want))
    if (byNumber || t.languages[t.playing] === want) return null
    const better = t.languages.findIndex((l, i) => l === want && !commentary(t.names?.[i]))
    return better >= 0 ? better : null
  }

  // ---------- Quality ----------

  private languageNow = () => this.audioWant ?? this.heardCode() ?? this.profileAudio[0] ?? null

  /** What Quality lists: Auto (with what's playing), each quality there's a file of in the language playing,
   * and whether "Try another version" is there. */
  qualityChoices(only?: (s: Stream) => boolean): { auto: string | null; qualities: string[]; another: boolean } {
    const lang = this.languageNow()
    const failedHere = this.failedHere()
    const usable = this.streams.map((_, i) => i).filter(i => {
      const s = this.streams[i]
      return !suspect(s) && s.cached !== false && (!!s.youtube || !!s.url) && this.browserOk(s) && !failedHere.has(this.keyAt(i)) && (!only || only(s))
    })
    const speakers = usable.filter(i => this.speaks(i, lang))
    const inLang = speakers.length ? speakers : usable
    const res = this.streams[this.current]?.resolution
    const qualities = QUALITIES.filter(q => inLang.some(i => this.streams[i].resolution === q) || res === q)
    return { auto: res ? QUALITY_NAMES[res] ?? null : null, qualities, another: usable.length > 0 || this.nearMiss().length > 0 }
  }

  private failedHere() {
    const out = new Set([...this.tried].filter(k => !this.played.has(k)))
    for (const k of this.rejected) out.add(k)
    out.add(this.keyAt(this.current))
    return out
  }

  /** Copies that run far from the title's length (may be cut, or another episode): after the good ones. */
  private nearMiss() {
    const order = this.orderFiles()
    const now = Date.now()
    const failedHere = this.failedHere()
    return this.streams.map((_, i) => i).filter(i => {
      const s = this.streams[i], f = order[i]
      return !!s.otherLength && !s.otherEpisode && s.cached !== false && (!!s.youtube || !!s.url) && this.browserOk(s) &&
        !failedHere.has(this.keyAt(i)) && !f.skipped && (f.busyUntil ?? 0) <= now && (f.preparingUntil ?? 0) <= now
    })
  }

  /** Auto picked in Quality. */
  pickAuto() { this.cancelPick(); this.qualityWant = null }

  /** A quality picked: the best file of it in the language playing, from the same moment. [only]: the
   * files it may be (a watch party's version). */
  pickQuality(q: string, only?: (s: Stream) => boolean) {
    if (this.qualityWant === q) return
    this.cancelPick()
    const previous = this.qualityWant
    const name = QUALITY_NAMES[q] ?? q
    this.qualityWant = q
    if (this.streams[this.current]?.resolution === q) return
    const lang = this.languageNow()
    const failedHere = this.failedHere()
    const speakers = this.streams.map((_, i) => i).filter(i => !failedHere.has(this.keyAt(i)) && this.speaks(i, lang))
    const langKnown = speakers.length > 0
    // (Only files of that quality, in the language playing when there are any: a quality pick never quietly changes the language.)
    const other = this.streams.map((_, i) => i).filter(i => this.streams[i].resolution !== q || (langKnown && !this.speaks(i, lang))
      || (!!only && !only(this.streams[i]))).map(this.keyAt)
    const pick = PlayOrder.next(this.orderFiles(), new Set([...failedHere, ...other]), { want: lang, quality: q, original: this.original() })
    if (pick < 0) { this.qualityWant = previous; return this.note(`${name} isn't available for this one`, BACK_NOTE_MS) }
    // (A quality picked isn't a version picked: it only limits a switch to a better one to that quality.)
    this.switchTo(pick, `Switching to ${name}…`, { quality: name, previousQuality: previous, byHand: false })
  }

  /** "Try another version": the next copy in the same language and quality, from the same moment; this one
   * isn't tried again in this play, and there's no going back to it. */
  tryAnother() {
    this.cancelPick()
    const lang = this.languageNow()
    const here = this.streams[this.current]?.resolution || null
    const good = PlayOrder.next(this.orderFiles(), this.failedHere(), { want: lang, quality: here, original: this.original() })
    let pick = good
    if (pick < 0) {
      const near = this.nearMiss().sort((a, b) => ((this.speaks(a, lang) ? 0 : 1) - (this.speaks(b, lang) ? 0 : 1)) ||
        ((this.streams[a].resolution === here ? 0 : 1) - (this.streams[b].resolution === here ? 0 : 1)) || a - b)
      pick = near[0] ?? -1
    }
    if (pick < 0) return this.note("There isn't another version of this one", BACK_NOTE_MS)
    this.rejected.add(this.keyAt(this.current))
    this.startNote = good < 0 ? MAY_NOT_BE_RIGHT : null
    this.switchTo(pick, SWITCHING, { canGoBack: false })
  }

  // ---------- Subtitles ----------

  /** The profile's own subtitle language ("eng", "off"), once read. */
  setProfileSubs(code: string | null) { this.profileSubs = code }

  /** The subtitles wanted: picked for this show (here or before), else the profile's. */
  subsWant = () => this.subsPick ?? this.profileSubs ?? 'off'

  /** Subtitles picked in the player: for this show (and its next episodes), sent with the next save. */
  pickSubtitles(code: string) {
    // (One bad code never stops a save: picks are checked loosely, and a code the server won't take isn't sent.)
    const clean = code.toLowerCase()
    this.subsPick = clean
    if (/^(off|[a-z]{2,3}(-[a-z0-9]{2,4})?)$/.test(clean)) this.subsToSave = clean
  }

  // ---------- Saving ----------

  /** A save is being made ([positionMs] of [durationMs]; [finished]: the end reached): an episode watched to
   * the end, or left in the credits, in another language than the profile's keeps it as the show's (see
   * keepHeardLanguage), sent with this very save. */
  saving(positionMs: number, durationMs: number, finished = false) {
    if (!this.everStarted) return
    // (The language heard, while it plays: at the very end its tracks may be gone. None when they don't say.)
    // (Not cleared when no track is said to play: kept from the last time one was, as on the Android TV.)
    if (this.started && !finished && this.heardKnown()) { const now = this.heardCode(); if (now) this.lastHeard = now }
    const credits = this.started && durationMs > 0 && !this.notTheVideo(durationMs) && durationMs - positionMs <= CREDITS_MS
    if (finished || credits) this.keepHeardLanguage()
  }
  private lastHeard: string | null = null

  /** On to the next episode, however early (the Next episode button mid-way too): the language heard is kept as
   * the show's, as at the end (keepHeardLanguage), sent with the save that follows. Not while the profile's is
   * still being looked for (add-ons still answering, more sources, a language looked through or tried): it may
   * yet be found. Called before that save. */
  leavingForNext() {
    if (this.pending <= 0 && this.more !== 'looking' && !this.lookingFor && !this.hunt) this.keepHeardLanguage()
  }

  /** Whether the language heard is known from the file itself: its tracks as read here, else its header as
   * the server read it (a browser playing it as it is plays its first track). */
  private heardKnown() {
    if (this.tracks) return this.tracks.languages.length > 0
    return !!this.streams[this.current]?.fileAudio?.length
  }

  /** The language keepHeardLanguage would keep now, or null: a series, outside a party, nothing picked or kept
   * for it, no version picked by hand, heard in a language that isn't the profile's (which only happens when no
   * file in the profile's played: none found, or the ones said to be in it broke). */
  private keptLanguage(): string | null {
    if (this.type !== 'series' || this.inParty() || this.pickState != null || this.handPicked) return null
    // (At the very end a player may say no track plays: the one heard last, then.)
    const heard = (this.started && this.heardKnown() ? this.heardCode() : null) ?? this.lastHeard
    const profile = this.profileAudio[0]
    if (!heard || !profile || heard === profile) return null
    // (A file the server has in the profile's language, its track merely tagged otherwise (a tool's default
    // "English" on every track): not a reason.)
    const s = this.streams[this.current]
    if (s && (s.match || s.fileAudio?.includes(profile))) return null
    return heard
  }

  /** An episode watched to the end in another language than the profile's (its own wasn't found: a Hindi
   * show, English wanted), with no language picked for the show: that language is kept as the show's, so its
   * next episodes start in it (from Up next, Home or its page) with no look for the profile's. A language
   * picked in Audio (or kept before) is left as it is; picking one changes it. */
  private keepHeardLanguage() {
    const heard = this.keptLanguage()
    if (!heard) return
    this.pickState = heard
    this.audioWant = heard
    this.pickToSave = heard
    this.pickHeard = true
  }

  /** The picks to send with a save (the audio one only once heard), until a save goes through. */
  picksToSend(): { audioPick?: string; subtitlePick?: string } {
    return {
      ...(this.pickToSave != null && this.pickHeard ? { audioPick: this.pickToSave } : {}),
      ...(this.subsToSave != null ? { subtitlePick: this.subsToSave } : {}),
    }
  }

  /** A pick waiting to be sent (then a save goes out even while paused). */
  pickWaiting = () => this.subsToSave != null || (this.pickToSave != null && this.pickHeard)

  /** A save carrying these picks went through: they're kept now. */
  saved(sent: { audioPick?: string; subtitlePick?: string }) {
    if (sent.audioPick != null && this.pickToSave === sent.audioPick) this.pickToSave = null
    if (sent.subtitlePick != null && this.subsToSave === sent.subtitlePick) this.subsToSave = null
  }

  /** What the next episode starts with. */
  carry(): Carry {
    return {
      ...(this.pickState != null ? { pick: this.pickState } : {}),
      ...(this.qualityWant ? { quality: this.qualityWant } : {}),
      ...(this.wantMissing ? { wantMissing: this.wantMissing } : {}),
      ...(this.lineSaid ? { lineSaid: true } : {}),
      ...(this.subsPick ? { subs: this.subsPick } : {}),
      ...(this.carriedTrack ? { track: this.carriedTrack } : {}),
    }
  }

  // ---------- The next episode, ahead ----------

  /** In this episode's last minutes: the next one's play answer asked for (once), with every source too when
   * it hasn't the picked language and the server has more; the next episode takes them. */
  prefetchNext(nextId: string) {
    const binge = this.streams[this.current]?.bingeGroup ?? null
    // (With the language this episode would keep, so the next one's ask is the same.)
    const kept = this.pickState == null ? this.keptLanguage() : null
    const pick = this.pickState ?? kept
    const path = aheadPath('series', nextId, binge, pick, this.host.profileKey())
    // (Once per path, however it went: the TV asks once an episode.)
    if (this.prefetched === path || ahead?.path === path) return
    this.prefetched = path
    const answer = this.host.play('series', nextId, { binge, audio: pick ?? '*' })
    const entry: NonNullable<typeof ahead> = { path, at: Date.now(), answer }
    ahead = entry
    answer.catch(() => { if (ahead === entry) ahead = null })
    const want = this.audioWant ?? kept
    answer.then(p => {
      const missing = want != null && this.wantMissing !== want && p.moreSources &&
        !p.streams.some(x => PlayOrder.speaks({ key: '', verified: x.verified !== false, languages: x.fileAudio ?? x.languages ?? [] }, want, p.originalLanguage))
      if (missing && ahead === entry) {
        entry.more = this.host.play('series', nextId, { binge, audio: pick ?? '*', more: true })
        entry.more.catch(() => {})
      }
    }, () => {})
  }

  // ---------- For the page ----------

  stream = (i = this.current) => this.streams[i]
  isStarted = () => this.started
  /** A track switch under way ("Switching to Hindi…" until heard). */
  isSwitching = () => this.switching

  /** Back while switching to a version you picked: back on the one you were watching, where you were
   * (true), as the TV's Back before the picture. False: nothing to go back to. */
  cancelSwitch(): boolean {
    const b = this.before
    if (this.started || !b) return false
    this.before = null
    this.hunt = null
    this.wentBack = null
    this.goneBack(b)
    this.showLoading()
    this.say(SWITCHING_BACK)
    this.playFile(b.index, b.at)
    return true
  }

  /** New links now (the page's subtitles expired): true once in. */
  freshLinks = () => this.renewLinks()
  hasStarted = () => this.everStarted
  subtitleList = () => this.subtitles
  wantedAudio = () => this.audioWant ?? this.profileAudio[0] ?? null
  originalAudio = () => this.original()
}

/** The play request a next episode makes, as a key for one asked ahead. */
/** (Keyed by who's watching too: another profile's answer has their resume point and picks.) */
const aheadPath = (type: string, id: string, binge: string | null, pick: string | null, profile: string) => `${type}/${id}?audio=${pick ?? '*'}&binge=${binge ?? ''}&p=${profile}`

/** "1:02:13", "4:05". */
function clock(ms: number) {
  const t = Math.floor(ms / 1000)
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), x = t % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`
}

/** Each source's key in a list: the server's (the same file whatever the list's order, one per debrid
 * service), or add-on, file name and label for a plugin's (its key comes from its link, which may change
 * from one lookup to the next); numbered when the same appears again. */
function keysOf(list: Stream[]): string[] {
  const seen = new Map<string, number>()
  return list.map(s => {
    const base = (!s.plugin && s.key) || `${s.addon}|${s.filename}|${s.label}`
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    return `${base}#${n}`
  })
}

/** What's said once back on the one you were watching. */
function backLine(b: Before) {
  if (b.language) return `${b.language} isn't available right now.${b.heard && b.heard !== b.language ? ` Still in ${b.heard}.` : ''}`
  if (b.quality) return `${b.quality} isn't available right now.${b.wasQuality ? ` Still in ${b.wasQuality}.` : ''}`
  return "That one isn't available right now. You're back where you were."
}
