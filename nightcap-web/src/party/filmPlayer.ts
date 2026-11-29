// The player in a watch party (the Android TV's PartyPlayer, rule for rule): follows the room's timeline
// (party/sync.ts) through a few controls the player gives it (PlayerPort), and turns the viewer's own
// play, pause and jumps into the party's.
//
// Every (re)open of the film in a party: from the party's spot, and held on its first picture. From
// there: a party already playing is joined at a moment planned just ahead (in place, then played exactly
// then); otherwise the timeline decides as it goes: play at the host's time, a little faster or slower,
// a jump, or a note that a member is behind. Nothing is done to the player while a file is being opened
// or swapped (opening() until firstPicture()).
//
// What a browser adds (its own events, which a TV's remote never makes):
// - Every play, pause and jump the viewer makes comes in as an intent (intent()); a pause, play, speed or
//   jump the video makes by itself (headphones unplugged, Safari's picture-in-picture, a browser pausing
//   a hidden tab's video) is told as an event and put right quietly: no command for it.
// - A pause by the device itself while its tab is shown (headphones out, Safari's picture-in-picture) is
//   the viewer's: the host's pauses the party, a member's is for that member (its next play lines up with
//   the party). While the tab is hidden, the party plays on (its clock is the host's command) and the film
//   lines up on return. Holding everyone (a stall) is only for a host falling behind (buffering).
// - After a sleep, a frozen tab or the tab shown again: a full re-sync, the clock first, then the film
//   lines up with the party (a host far behind never holds everyone back to its own spot).
// - The end of the file is the end, never an interruption.

import type { State } from './client'
import type { Timings } from './settings'
import { lifeWords } from './words'
import { deviceWords } from './deviceWords'
import { CHECK_MS, DEAD_BAND_MS, FAST, SETTLE_MS, SLOW, SPEED_BAND_MS, decide, stallOver, stallResumeAt, target, underCap } from './sync'

type Json = Record<string, unknown>

/** What the film player gives the party: its video, and a few things of its own. */
export type PlayerPort = {
  timeMs(): number
  /** The file's length (0 unknown). */
  lengthMs(): number
  /** The video is playing (not paused). */
  isPlaying(): boolean
  /** Refilling its buffer (stalled), not playing on. */
  buffering(): boolean
  /** Plays: settled once the browser has played it (with sound, or muted), rejected when it wouldn't
   * at all (it then waits for a click). */
  play(): PromiseLike<void> | void
  pause(): void
  seekTo(ms: number): void
  setRate(rate: number): void
  /** Whether it plays a little faster or slower when asked (YouTube's player doesn't: absent, it does). */
  canRate?(): boolean
  /** The party's own mute (while a file opens), on top of the viewer's. */
  setMuted(muted: boolean): void
  note(text: string): void
  /** The title playing, as the party names it: {kind: "vod", id, …}. */
  title(): Json
  /** (A member) the host moved the party to another title, or took its start back: this player closes. */
  otherTitle(): void
}

/** The party, as the film player needs it (party/client.ts through the store). */
export type PartyLink = {
  state(): State | null
  relayNow(): number | null
  /** The host's command. */
  command(c: { title: Json; pick: Json | null; playing: boolean; pos: number; at: number; open: boolean; stall?: boolean }): boolean
  status(s: Json): void
  startedTitle(): string | null
  setStarted(titleId: string): void
  /** Bumped when a host command was given up on after a long reconnect. */
  droppedCmds(): number
  /** This device's party timings (the host's own). */
  timings(): Pick<Timings, 'jumpWaitMs' | 'countdownMs' | 'stallWaitMs' | 'behindMs'>
  subscribe(l: () => void): () => void
  /** A line for the debug log (only kept while it's switched on). */
  log?(text: string): void
}

/** Where the party's latest command says the film is at relay time [now] (ms): its spot, plus the time
 * since its "at" while playing (never before it). */
export const commandSpot = (c: { playing: boolean; pos: number; at: number }, now: number) => (c.playing ? c.pos + Math.max(0, now - c.at) : c.pos)

export type FilmEnv = {
  setTimeout: (f: () => void, ms: number) => unknown
  clearTimeout: (t: unknown) => void
  /** A steady clock (ms). */
  mono: () => number
  /** The page is hidden (another tab, the browser minimised). */
  hidden: () => boolean
}

/** A command as the timeline reads it (the room's, or the host's own not yet back from the relay). */
type Cmd = { playing: boolean; pos: number; at: number; titleId: string; n: number; stall: boolean; jumpWait: number }

/** A viewer's own press: play/pause, a jump, a nudge, Catch up. */
export type Intent =
  | { kind: 'toggle' } | { kind: 'play' } | { kind: 'pause' }
  | { kind: 'seekTo'; ms: number } | { kind: 'seekBy'; ms: number }
  | { kind: 'nudge'; ms: number } | { kind: 'catchUp' }

/** Said while a playing film waits a moment to line up again. */
const LINE_UP = 'Lining up with the party…'
/** A nudge this big or bigger is made by a short pause; smaller ones by speed. */
const BIG_NUDGE_MS = 5_000
/** A small nudge is done once the picture is this close to its spot. */
const NUDGE_DONE_MS = 150
/** A member this far behind at most catches up by itself. */
const AUTO_CATCH_UP_MS = 30_000
/** countdown(): everyone's getting ready, no start yet. */
export const WAITING = -1
/** How far ahead a start or jump is set, so every device is in place for it. */
export const START_LEAD_MS = 1_500
/** A film opened into a playing party opens this far ahead: it then waits on its first picture for the
 * party to get there, never a jump. */
export const OPEN_LEAD_MS = 6_000
/** A file this far ahead of the party at most waits, paused, for the party to reach it. */
const MAX_WAIT_AHEAD_MS = 12_000
/** The host waits at most this long for everyone to be ready. */
export const START_WAIT_MS = 10_000
const UNMUTE_AFTER_MS = 300
/** The viewer's jumps on a timeline (a drag, keys held) are sent once they go quiet this long. */
export const SEEK_QUIET_MS = 550
/** A jump the video made by itself smaller than this (a stream's own small fix) isn't put back. */
const STRAY_SEEK_MS = 1_000
/** A pause this near the file's end is its end. */
const END_MS = 500
/** Checks this far apart (they run every 2 s): the page slept or was frozen meanwhile. */
const SLEPT_MS = 10_000
/** A player that can't change speed is lined up again only past this (its jumps land about this well). */
const JUMP_ONLY_BAND_MS = 1_000

/** The ended words in the player (PartyPlayer.endedLine). */
export function endedLine(reason: string, host: string, mine: boolean, lifeWords: string): string {
  switch (reason) {
    case 'host': return mine ? 'You ended the party. You keep watching on your own.' : `${host} ended the party. You keep watching on your own.`
    case 'left': return 'You left the party. You keep watching on your own.'
    case 'full': return 'The party is full. You keep watching on your own.'
    case 'host_gone': return `${host} was away too long, so the party ended. You keep watching on your own.`
    case 'expired': return `Parties last ${lifeWords}, so this one ended. You keep watching on your own.`
    case 'stopped': return 'The party server restarted, so the party ended. You keep watching on your own.'
    case 'budget': return 'The party reached its limit, so it ended. You keep watching on your own.'
    default: return 'The party ended. You keep watching on your own.'
  }
}

export class FilmPlayer {
  private port: PlayerPort
  private party: PartyLink
  private env: FilmEnv
  /** A file is open and paused on (or past) its first picture: the timeline may act on the player. */
  private ready = false
  /** Paused by this device for the party (on a first picture, or before a timed start), not by the viewer. */
  private held = false
  private readySince = 0
  private openSerial = 0
  private settleUntil = 0
  private gaps: number[] = []
  private rate = 1
  private behindSaid = 0
  /** The timed start planned (its command), so it's planned once. */
  private planned: string | null = null
  /** Bumped by every plan: an older plan's play, still waiting, is dropped. */
  private planSerial = 0
  /** The host's own jump (its command, as planned keys it): its player has moved itself there. */
  private ownJump: string | null = null
  private planWait = 0
  private liningUp = false
  private nudging = false
  private filmEnded = false
  /** The host's own last command until the relay sends it back (acted on meanwhile). */
  private mine: Cmd | null = null
  private mineDrops = 0
  /** The paused command last moved to (so a new one from the host is followed at once). */
  private pausedFor: string | null = null
  /** Started together on this device: no more countdown card for this film. */
  private begun = false
  private gone = false
  /** A member who paused for themselves: the party plays on without them until they play again. */
  pausedByMe = false
  /** A member watching at their own pace, this far behind the party (ms); null: in step. */
  ownPaceMs: number | null = null
  /** The member's nudge (ms; positive = later in the film). */
  nudgeMs = 0
  private copyWord: string | null = null
  /** The browser wouldn't play the film, even muted (the viewer's click starts it): not ready meanwhile. */
  private blockedNow = false

  // The host's device holding everyone while it catches up (or its film was paused by itself).
  private stallParty: number | null = null
  private stallCmdAt = 0
  private stallSince = 0
  private stallLastTime = -1
  private stalls: number[] = []
  private autoCatchUps: number[] = []

  // What the video does by itself (web): the pauses and plays this player made, still to be heard of; a
  // jump made here lately; the host's film paused by itself while its tab was hidden.
  private expectPauses = 0
  private expectPlays = 0
  private seekedAt = -Infinity
  private hiddenPause = false
  /** A member's film paused by the device itself (not a press): its next play lines up with the party. */
  private devicePause = false
  /** The host's film paused by the device while the clock was being measured again: sent once it's back. */
  private pauseLater = false
  /** This player's own plays the browser hasn't answered yet, and a pause that came meanwhile (the browser
   * refusing the play, or the viewer's: told apart once the play is answered). */
  private playsPending = 0
  private pauseMeanwhile = false
  private hiddenSince = -1
  /** A sleep, a frozen tab or the page shown again: the next check lines the film up with the party. */
  private resync = false
  private lastCheckAt = -1
  private wasConnected = true

  private timers = new Set<unknown>()
  private checkTimer: unknown = null
  private seekTimer: unknown = null
  private seekTo: number | null = null
  private unwatch: () => void = () => {}

  constructor(port: PlayerPort, party: PartyLink, env: FilmEnv) {
    this.port = port
    this.party = party
    this.env = env
  }

  get host() { return this.party.state()?.host === true }
  get inParty() { const s = this.party.state(); return !this.gone && !!s && s.ended === null }
  /** Whether Catch up has anything to do: paused for themselves, at their own pace, or fallen behind. */
  get canCatchUp() { return !this.host && (this.pausedByMe || this.ownPaceMs !== null || this.behindSaid > 0) }
  /** Held by the party (a first picture, a timed start): the play button means nothing here meanwhile. */
  get isHeld() { return this.held }
  get isReady() { return this.ready }

  /** The title this player plays. */
  titleId(): string { const id = this.port.title().id; return typeof id === 'string' ? id : '' }

  /** This device's copy for the room (its word); said when it changes. */
  get copy() { return this.copyWord }
  set copy(v: string | null) { if (this.copyWord !== v) { this.copyWord = v; this.say() } }

  /** Whether [m] watches this film with the party: the host, this device, or one that says it's ready for it. */
  watching(m: State['members'][number], st: State): boolean {
    return m.here && (m.host || m.id === st.me || (m.status?.title === this.titleId() && m.status?.ready === true))
  }

  begin() {
    this.unwatch = this.party.subscribe(() => this.onParty())
    // (Until a file opens, the copy the room's check found for this title: the others keep seeing it.)
    if (this.copyWord === null) {
      const st = this.party.state()
      const own = st?.members.find(m => m.id === st.me)?.status
      const c = own && own.title === this.titleId() && typeof own.copy === 'string' && own.copy && own.copy !== 'checking' ? own.copy : null
      this.copyWord = c
    }
    // (Not ready for this title yet: a status left from the last one must not start it.)
    this.say()
    this.checkLater(CHECK_MS)
  }

  /** The party is over for this player (it ended, or the player closed): the film plays on alone.
   * [closing]: the player is closing; [takeBack]: a host's start not begun yet goes back to "picked". */
  /** The player closed (Back, another page, the tab): the room is told this device isn't watching the film. */
  private left = false

  end(closing = false, takeBack = true) {
    if (this.gone) return
    const wasHeldForStart = this.ready && this.held && !this.pausedByMe && this.cmd()?.playing === true
    // (The host's player closing before this title's first start, or during its 3-2-1: back to "picked",
    // so the others' players don't wait on a still picture, or start without the host.)
    const title = this.titleId()
    const c = this.cmd()
    const counting = !this.begun && !!c && c.titleId === title && c.playing && (this.relayNow() ?? Number.MAX_SAFE_INTEGER) < c.at
    const snap = this.party.state()?.snap
    if (closing && takeBack && this.host && this.inParty && (this.party.startedTitle() !== title || counting) && snap && snap.open && snap.title.id === title) {
      this.party.command({ title: snap.title, pick: snap.pick, playing: false, pos: counting ? c!.pos : snap.pos, at: this.relayNow() ?? 0, open: false })
    }
    this.ready = false
    this.left = closing
    this.say()
    this.gone = true
    this.unwatch()
    this.clearAll()
    if (closing) return
    this.port.setMuted(false)
    if (this.rate !== 1) { this.rate = 1; this.port.setRate(1) }
    // (Held by the party for a start, not paused by the viewer or the host: it carries on.)
    if (wasHeldForStart) this.playVideo()
  }

  /** Where to open the film: the party's spot for this title now, or null (the player's own start; also
   * once the party is over). */
  openAt(): number | null {
    if (!this.inParty || this.pausedByMe) return null
    const c = this.cmd()
    if (!c || c.titleId !== this.titleId()) return null
    const now = this.relayNow()
    if (now === null) return c.pos
    return this.target(c, now + OPEN_LEAD_MS)
  }

  /** Whether a file whose picture is at [ms] is in place for the party now: a playing party a little behind
   * it (it waits in place, as a start does), a paused one right there. Not in a party, or no command: no. */
  opensNear(ms: number): boolean {
    const c = this.cmd()
    const now = this.relayNow()
    if (!this.inParty || this.pausedByMe || !c || c.titleId !== this.titleId() || now === null) return false
    const ahead = ms - this.target(c, now)
    return c.playing ? ahead >= -DEAD_BAND_MS && ahead <= MAX_WAIT_AHEAD_MS : Math.abs(ahead) <= DEAD_BAND_MS
  }

  /** A file is being opened or swapped (a failover, a reconnect, renewed links): hands off until its first
   * picture; muted until then. */
  opening() {
    if (!this.inParty) return
    this.ready = false
    this.held = false
    this.planned = null
    this.liningUp = false
    this.nudging = false
    this.blockedNow = false
    this.expectPauses = 0
    this.expectPlays = 0
    this.openSerial++
    this.port.setMuted(true)
    this.say()
  }

  /** The film's first picture is up (held there, not played): sound back, then the timeline. */
  firstPicture() {
    if (!this.inParty) return this.port.setMuted(false)
    this.pauseVideo()
    this.held = true
    this.ready = true
    this.readySince = this.env.mono()
    const serial = this.openSerial
    this.later(() => { if (this.openSerial === serial) this.port.setMuted(false) }, UNMUTE_AFTER_MS)
    this.gaps = []
    this.planned = null
    this.say()
    // A party already playing: joined at a moment just ahead, in place by then.
    const c = this.cmd()
    const now = this.relayNow()
    if (c && now !== null && c.playing && !this.pausedByMe && c.titleId === this.titleId()) this.planStart(c, Math.max(now + START_LEAD_MS, c.at))
    else this.checkNow()
  }

  /** A jump the player made itself (an audio-track fix): settle again. */
  jumped() {
    this.settleUntil = this.env.mono() + SETTLE_MS
    this.gaps = []
  }

  /** The film reached its end: nothing more to follow (the host picks what's next). */
  ended() {
    this.filmEnded = true
    if (this.checkTimer !== null) { this.env.clearTimeout(this.checkTimer); this.checkTimer = null }
  }

  // ---------- What the video does (web) ----------

  /** The video plays (its "playing" event): any pause still counted as this player's isn't coming. (A
   * late "playing" for a video paused since isn't news.) */
  playing() {
    if (!this.port.isPlaying()) return
    this.expectPauses = 0
    // (It plays after all (a start only slow, taken for a refusal): no longer waiting for a click.)
    if (this.blockedNow) { this.blockedNow = false; this.say() }
  }

  /** The video's "play": one this player didn't make is put back (the party says it waits); one that
   * ends a pause the device made itself (Safari's picture-in-picture Play) is the viewer's play. */
  played() {
    if (this.expectPlays > 0) { this.expectPlays--; return }
    if (!this.inParty || !this.ready || this.filmEnded) return
    if (this.hiddenPause || this.devicePause) { this.pauseVideo(); return this.togglePause(true) }
    const c = this.cmd()
    const ours = !!c && c.titleId === this.titleId()
    if (this.held || this.pausedByMe || !ours || !c!.playing) this.pauseVideo()
  }

  /** The video's "pause" ([atEnd]: it reached the end). One this player didn't make: the video paused by
   * itself (an interruption), handled as the party needs. (Buffering never says "pause": the video stays
   * playing and says "waiting".) */
  paused(atEnd: boolean) {
    if (!this.inParty || !this.ready) { this.expectPauses = Math.max(0, this.expectPauses - 1); return }
    // (One this player made, near the end too: counted first, so the count stays right.)
    if (this.expectPauses > 0) { this.expectPauses--; return }
    if (atEnd || this.nearEnd()) return this.ended()
    if (this.filmEnded || this.pausedByMe) return
    // (This player's own play not answered yet: maybe the browser refusing it (an autoplay rule; WebKit may
    // say "pause" then), decided once it's answered. Said after the answer while the film plays (the muted
    // try worked), or while it waits for a click: about the refused play, not a pause.)
    if (this.playsPending > 0) { this.pauseMeanwhile = true; return }
    if (this.port.isPlaying() || this.blockedNow) return
    const c = this.cmd()
    // (The host's device paused while it holds everyone (a stall): the stall ends as the host's pause, at
    // the spot everyone waits at; nothing resumes by itself.)
    if (this.host && this.stallParty !== null && c && c.titleId === this.titleId() && !this.env.hidden()) {
      const now = this.relayNow()
      const spot = this.stallParty
      this.stallParty = null
      if (now !== null) this.send(false, spot, now)
      this.devicePause = true
      return
    }
    if (!c || c.titleId !== this.titleId() || !c.playing) return
    // (Hidden (a browser pausing a hidden tab's video, say): the party plays on (its clock is the host's
    // command, never this pause); this film lines up once the tab is shown, or on the viewer's play.)
    if (this.env.hidden()) { this.hiddenPause = true; this.held = true; return }
    // (Shown: the viewer's own (headphones out, picture-in-picture's pause). The host's pauses the party;
    // a member's is for that member, said on its seat, and its next play lines up with the party.)
    if (this.host) {
      const now = this.relayNow()
      // (The clock being measured again just now (a wake): the pause is sent once it's back.)
      if (now === null) { this.pauseLater = true; return }
      return this.pauseParty(c, now)
    }
    this.pausedByMe = true
    this.devicePause = true
    this.say()
  }

  /** The host's device paused its film (shown): the party pauses there, at the film's own spot when it's
   * near the party's (a speed correction's distance), else at the party's (after a sleep the host's own spot
   * is minutes behind: everyone would be taken back). */
  private pauseParty(c: Cmd, now: number) {
    const spot = this.target(c, now), own = this.port.timeMs()
    const pos = Math.abs(own - spot) <= SPEED_BAND_MS ? own : spot
    this.stallParty = null
    this.pauseVideo()
    this.send(false, pos, now)
    this.offline('pause')
    this.devicePause = true
  }

  /** The member paused by the device itself (not a press): what the strip and panel say. */
  get pausedByDevice() { return !this.host && this.pausedByMe && this.devicePause }

  /** The video's speed changed: one this player didn't set is put back. */
  rateChanged(rate: number) {
    if (!this.inParty || !this.ready) return
    if (Math.abs(rate - this.rate) > 0.001) this.port.setRate(this.rate)
  }

  /** The video jumped ([fromMs] → [toMs]): one this player didn't make, more than a small fix, is put
   * right (a playing party lines up; a paused one is moved back at the next check). */
  sought(fromMs: number, toMs: number) {
    if (!this.inParty || !this.ready || this.filmEnded) return
    if (this.env.mono() - this.seekedAt < 1_000 || Math.abs(toMs - fromMs) < STRAY_SEEK_MS) return
    const now = this.relayNow()
    const c = this.cmd()
    if (now === null || !c || c.titleId !== this.titleId() || this.pausedByMe) return
    if (c.playing) this.lineUp(c, now)
    else { this.pausedFor = null; this.checkNow() }
  }

  /** The page is shown again (or back from a sleep): a full re-sync, the clock first (the next check
   * waits for it), then the film lines up with the party. */
  wake() {
    if (!this.inParty) return
    if (this.hiddenPause && !this.env.hidden()) { this.hiddenPause = false; this.gaps = []; this.planned = null }
    // (Away long enough for timers to have been held back: a full re-sync. A short look elsewhere: the
    // usual check, so a small correction by speed isn't interrupted.)
    if (this.hiddenSince >= 0 && this.env.mono() - this.hiddenSince > SLEPT_MS) this.resync = true
    this.hiddenSince = -1
    this.checkNow()
  }

  /** The page was hidden (another tab, a closed lid): when, for wake(). */
  hid() { if (this.hiddenSince < 0) this.hiddenSince = this.env.mono() }

  /** The browser wouldn't start the film even muted: the viewer's click starts it ([unblocked]). */
  blocked() { this.blockedNow = true; this.expectPlays = 0; this.say() }
  /** The viewer's click played the film (inside the click, which a browser needs): lined up from here. */
  unblocked() {
    if (!this.blockedNow) return
    this.blockedNow = false
    this.say()
    const now = this.relayNow()
    const c = this.cmd()
    if (now === null || !c || c.titleId !== this.titleId()) return
    this.pauseVideo()
    this.held = true
    this.planned = null
    if (c.playing && !this.pausedByMe) this.planStart(c, now + START_LEAD_MS)
    else this.checkNow()
  }
  get isBlocked() { return this.blockedNow }

  // ---------- The viewer's own presses ----------

  /** Everything the viewer does to playback comes here. Whether the player should make the jump itself
   * (seekTo / seekBy: the host's moves at once; a member's only behind the party). */
  intent(i: Intent): void {
    // (The party over, or held in another tab: nothing of the party's. The player plays as itself.)
    if (!this.inParty) return
    switch (i.kind) {
      case 'toggle': return this.togglePause(null)
      case 'play': return this.togglePause(true)
      case 'pause': return this.togglePause(false)
      case 'nudge': return this.nudge(i.ms)
      case 'catchUp': return this.catchUp()
      case 'seekBy': return this.seekSoon((this.seekTo ?? this.port.timeMs()) + i.ms)
      case 'seekTo': return this.seekSoon(i.ms)
    }
  }

  /** The jump the viewer is making (a drag, keys held), not sent yet; null: none. */
  get seeking() { return this.seekTo }

  /** A jump sent once the viewer stops moving (one command, one "skipped to" on the others' screens). */
  private seekSoon(ms: number) {
    const len = this.port.lengthMs()
    this.seekTo = Math.max(0, len > 0 ? Math.min(ms, len) : ms)
    if (this.seekTimer !== null) this.env.clearTimeout(this.seekTimer)
    this.seekTimer = this.env.setTimeout(() => {
      this.seekTimer = null
      const to = this.seekTo
      this.seekTo = null
      if (to === null || this.gone) return
      if (this.seek(to)) { this.seekVideo(to) }
    }, SEEK_QUIET_MS)
  }

  /** Play / pause: [play] true for play, false for pause, null to toggle. The host's goes to the party; a
   * member's pause is for them alone. */
  togglePause(play: boolean | null) {
    const now = this.relayNow()
    if (now === null) return this.port.note('Connecting to the party…')
    const title = this.titleId()
    // (Held since the browser paused it in a hidden tab: a press to play lines it up with the party now.)
    if (this.hiddenPause && play !== false) {
      this.hiddenPause = false
      this.held = true
      this.planned = null
      this.gaps = []
      return this.checkNow()
    }
    if (this.host) {
      this.devicePause = false
      this.pauseLater = false
      const c = this.cmd()
      // (Holding everyone while this device catches up, its own film plays on: a press is a pause.)
      const playing = this.stallParty !== null ? true : c?.playing ?? this.port.isPlaying()
      const wantPlay = play ?? !playing
      if (wantPlay === playing && c) return
      this.stallParty = null
      const pos = c && c.titleId === title ? this.target(c, now) : this.port.timeMs()
      if (!wantPlay) this.pauseVideo()
      // (Play: everyone, the host too, starts together a moment from now. A pause while this device waits a
      // little ahead for the party is at the party's spot, not its own.)
      this.send(wantPlay, wantPlay || this.held ? pos : this.port.timeMs(), wantPlay ? now + START_LEAD_MS : now)
      this.offline(wantPlay ? 'play' : 'pause')
      return
    }
    const c = this.cmd()
    // (The host has paused, or a start is on its way: nothing to do for this device alone.)
    if (!this.pausedByMe && c && c.titleId === title) {
      if (!c.playing) return this.port.note(this.heldWords(c))
      if (this.held) return this.port.note(this.liningUp ? LINE_UP : 'Starting with the party…')
    }
    const playingNow = this.port.isPlaying() && !this.held
    const wantPlay = play ?? !playingNow
    if (!wantPlay) {
      if (!playingNow && this.pausedByMe) return
      this.pausedByMe = true
      this.devicePause = false
      this.pauseVideo()
      this.port.note('Paused just for you. The party plays on: Catch up from the party.')
    } else {
      if (!this.pausedByMe && playingNow) return
      // (Paused by the device itself, not a press: back with the party, not at an own pace.)
      if (this.devicePause) { this.devicePause = false; return this.catchUp() }
      // (The host has paused, or is picking something else: back with the party, paused.)
      if (!c || c.titleId !== title || !c.playing) {
        this.pausedByMe = false
        this.ownPaceMs = null
        this.say()
        this.checkNow()
        return this.port.note(this.heldWords(c))
      }
      this.pausedByMe = false
      // (Playing on from here: the party's this far ahead now, kept as this member's pace.)
      const behind = this.partyAt(now) - this.port.timeMs()
      this.ownPaceMs = behind > DEAD_BAND_MS ? behind : null
      this.held = false
      this.playVideo()
      this.jumped()
    }
    this.say()
  }

  /** A jump the viewer asked for (to [to] ms). The host's moves the party; a member may move about behind
   * the party (at their own pace), never ahead of it. Whether to jump. */
  seek(to: number): boolean {
    const now = this.relayNow()
    if (now === null) { this.port.note('Connecting to the party…'); return false }
    if (this.host) {
      const c = this.cmd()
      // (Before the first start of this title, the host just moves its own start point.)
      if (!c || c.titleId !== this.titleId()) return true
      // (Holding everyone while this device catches up: the film is still playing, and plays on from there.)
      const playing = c.playing || this.stallParty !== null
      this.stallParty = null
      // (Playing: everyone, the host too, lands there and starts a few seconds later, buffers full.)
      const at = now + (playing ? this.party.timings().jumpWaitMs : START_LEAD_MS)
      this.ownJump = `${playing}|${Math.max(0, Math.round(to))}|${at}`
      this.send(playing, to, at)
      this.offline('jump')
      return true
    }
    const behind = this.partyAt(now) - to
    // (A jump while paused by the device: the viewer's own now, kept as their pace on play, as on a TV.)
    this.devicePause = false
    if (behind < -DEAD_BAND_MS) {
      this.port.note('The host controls playback')
      return false
    }
    this.ownPaceMs = behind > DEAD_BAND_MS ? behind : null
    this.jumped()
    this.say()
    return true
  }

  // ---------- What the strip, the card and the panel show ----------

  /** The countdown card: null for none, WAITING while everyone gets ready (before the first start), else
   * the ms left until the start everyone counts down to. */
  countdown(): number | null {
    if (!this.inParty || !this.ready || this.begun || this.pausedByMe) return null
    const title = this.titleId()
    const c = this.cmd()
    const now = this.relayNow()
    if (now === null) return null
    if (c && c.titleId === title && c.playing) {
      if (now < c.at) return c.at - now
      this.begun = true
      this.party.setStarted(title)
      return null
    }
    // (Not started yet: everyone's getting ready. Started already (paused now, or joined late): no card.)
    const snap = this.party.state()?.snap
    const started = this.host ? this.party.startedTitle() === title : snap?.started === true && snap.title.id === title
    if (!started) return WAITING
    this.begun = true
    return null
  }

  /** How far behind the party this device is now (ms), while it's paused for itself, at its own pace or
   * fallen behind; null when it's in step. */
  behindNow(): number | null {
    if (!this.inParty || this.host || !(this.pausedByMe || this.ownPaceMs !== null || this.behindSaid > 0)) return null
    const now = this.relayNow()
    if (now === null) return this.ownPaceMs ?? this.behindSaid
    return Math.max(0, this.partyAt(now) - this.port.timeMs())
  }

  /** Back in step with the party. */
  catchUp() {
    if (!this.inParty) return
    this.devicePause = false
    this.ownPaceMs = null
    this.behindSaid = 0
    this.pausedByMe = false
    const now = this.relayNow()
    const c = this.cmd()
    if (now === null || !c || c.titleId !== this.titleId()) return this.say()
    // (A new plan, even for the command it last started with; said while the picture waits.)
    if (c.playing) this.lineUp(c, now)
    else { this.seekVideo(this.target(c, now)); this.jumped() }
    this.say()
  }

  /** The member's nudge (−5/−1/+1/+5 s), kept for the title. */
  nudge(byMs: number) {
    if (!this.inParty) return
    this.nudgeMs += byMs
    // (Paused just for you: the nudge waits for Catch up. A file still opening: its first picture opens
    // at the nudged spot.)
    if (this.pausedByMe || !this.ready) return
    const now = this.relayNow()
    const c = this.cmd()
    if (now === null || !c || c.titleId !== this.titleId()) return
    if (!c.playing) { this.seekVideo(this.target(c, now)); this.jumped(); return }
    // (Waiting for a start already: planned again for the new spot, no extra wait.)
    if (this.held) { this.planned = null; this.planStart(c, now + START_LEAD_MS); return }
    // (A small one: by speed, unseen and unheard. A big one: paused a moment and played in step.)
    // (A player that can't change speed (YouTube's): every nudge a line-up.)
    if (Math.abs(byMs) < BIG_NUDGE_MS && this.canRate()) { this.gaps = []; this.settleUntil = 0; this.nudging = true } else this.lineUp(c, now)
  }

  /** Whether this title has had its first start (on this device, or in the room). */
  started(): boolean {
    const snap = this.party.state()?.snap
    return this.begun || (!!snap && snap.started && snap.title.id === this.titleId())
  }

  // ---------- Following the timeline ----------

  /** The relay's clock now, in whole ms (as the TV's Longs: a command's at and pos compare exactly), or
   * null until it's known. */
  private relayNow(): number | null {
    const t = this.party.relayNow()
    return t === null ? null : Math.round(t)
  }

  /** The command to follow: the host's own until the relay sends it back, else the room's latest. */
  private cmd(): Cmd | null {
    const s = this.party.state()?.snap
    const room: Cmd | null = s ? { playing: s.playing, pos: s.pos, at: s.at, titleId: typeof s.title.id === 'string' ? s.title.id : '', n: s.n, stall: s.stall, jumpWait: s.jumpWait } : null
    // (Given up on by the room after a long reconnect: the room's is the one now, and the host is told.)
    const lost = this.mine
    if (lost && this.mineDrops !== this.party.droppedCmds()) {
      this.mine = null
      if (!lost.stall) this.port.note(lost.playing ? "Your play didn't reach the party." : "Your pause didn't reach the party.")
    }
    const m = this.mine
    if (!m) return room
    // (Back from the relay: the room's is the one now.)
    if (room && room.pos === m.pos && room.at === m.at && room.playing === m.playing) {
      this.mine = null
      return room
    }
    return m
  }

  /** Where this device should be: the party's spot, less its own pace, plus its nudge. */
  private target(c: Cmd, now: number) {
    return target(c.playing, c.pos, c.at, now, this.pausedByMe ? 0 : this.ownPaceMs ?? 0, this.nudgeMs, this.port.lengthMs())
  }

  /** Where the party is (its pace, not this member's; the nudge kept). */
  private partyAt(now: number) {
    const c = this.cmd()
    if (!c) return this.port.timeMs()
    return target(c.playing, c.pos, c.at, now, 0, this.nudgeMs, this.port.lengthMs())
  }

  private heldWords(c: Cmd | null): string {
    if (!c) return 'Waiting for the host to start'
    if (c.titleId !== this.titleId()) return 'The host is picking something else to watch'
    if (c.stall) return `Waiting for ${this.hostName() ?? 'the host'}'s TV…`
    if (!this.started()) return 'Waiting for the host to start'
    return 'The host paused'
  }

  private hostName(): string | null {
    const n = this.party.state()?.members.find(m => m.host)?.name
    return n && n.trim() ? n : null
  }

  /** A note for the host whose command was kept for later: the link to the party is down just now. */
  private offline(what: string) {
    if (this.party.state()?.link !== 'connected') this.port.note(`Not connected. Your ${what} will reach the others when you're back.`)
  }

  private send(playing: boolean, pos: number, at: number, stall = false) {
    // (The room's title, poster and facts kept, while it's the same film; the player's own for a new one.)
    const own = this.port.title()
    const snap = this.party.state()?.snap
    const title = snap && snap.title.id === own.id ? snap.title : own
    // (The party's version, picked in the room and kept from Start on.)
    const pick = snap && snap.title.id === title.id ? snap.pick : null
    this.party.command({ title, pick, playing, pos, at, open: true, stall })
    this.mine = { playing, pos: Math.max(0, Math.round(pos)), at: Math.round(at), titleId: typeof title.id === 'string' ? title.id : '', n: Number.MAX_SAFE_INTEGER, stall,
      jumpWait: this.party.timings().jumpWaitMs }
    this.mineDrops = this.party.droppedCmds()
    this.planned = null
    this.checkNow()
  }

  /** A playing film paused and planned again (a correction, a big nudge, catching up): said while the
   * picture waits ([words]; null when the caller says its own). */
  private lineUp(c: Cmd, now: number, jump = false, words: string | null = LINE_UP) {
    this.planned = null
    this.planStart(c, now + START_LEAD_MS, jump)
    if (!this.held) return
    this.liningUp = true
    if (words !== null && this.begun && this.planWait > 2_000) this.port.note(words)
  }

  /** In place for [c] at relay time [at], then played exactly then (once per command). [jump]: moved even
   * when near, paused and a little ahead. */
  private planStart(c: Cmd, at: number, jump = false) {
    // (Planned once per command: party messages meanwhile don't plan it again.)
    const key = `${c.playing}|${c.pos}|${c.at}`
    if (this.planned === key) return
    this.planned = key
    const now = this.relayNow()
    if (now === null) return
    const plan = ++this.planSerial
    this.liningUp = false
    this.nudging = false
    this.pauseVideo()
    this.held = true
    // A jump on a paused file drops its buffer, and loading it again starts late. So: a file a little ahead
    // of the spot stays where it is and plays when the party gets there; one behind it, or far off, jumps.
    const spot = this.target(c, at)
    const ahead = this.port.timeMs() - spot
    let startAt = at
    // (The host's own jump: its player moves itself there; it starts on time, never waits.)
    const own = this.host && this.ownJump === key
    if (own) { /* on time */ }
    else if (!jump && c.playing && ahead > DEAD_BAND_MS && ahead <= MAX_WAIT_AHEAD_MS) startAt = at + ahead
    else if (jump || Math.abs(ahead) > DEAD_BAND_MS) {
      // (A jump drops the buffer: it lands a few seconds ahead and waits there for the party.)
      if (c.playing) { startAt = Math.max(at, now + c.jumpWait); this.seekVideo(this.target(c, startAt)) } else this.seekVideo(spot)
    }
    const serial = this.openSerial
    this.planWait = Math.max(0, startAt - now)
    let landedOnce = false
    const go = () => {
      // (A newer plan since: this one's play is dropped.)
      if (plan !== this.planSerial) return
      const cc = this.cmd()
      // (Where the jump really landed (a stream lands on its next keyframe, a little later in the film):
      // waited for in place once, so it plays in step rather than ahead. The host's own jump too: the smart
      // way lands it on a keyframe after the spot it asked for.)
      const t = this.relayNow()
      const landed = t === null || !cc?.playing ? 0 : this.port.timeMs() - this.target(cc, t)
      if (!landedOnce && landed > DEAD_BAND_MS && landed <= MAX_WAIT_AHEAD_MS) {
        landedOnce = true
        return this.later(go, landed)
      }
      if (this.inParty && this.ready && this.openSerial === serial && !this.pausedByMe && cc && cc.playing && cc.pos === c.pos && cc.at === c.at
        && !this.hiddenPause) {
        this.held = false
        this.liningUp = false
        if (this.rate !== 1) { this.rate = 1; this.port.setRate(1) }
        this.playVideo()
        this.jumped()
        if (this.ownPaceMs === null && this.behindSaid > 0) { this.behindSaid = 0; this.say() }
      } else if (this.planned === key) this.planned = null
    }
    this.later(go, Math.max(0, startAt - now))
  }

  private onParty() {
    const st = this.party.state()
    if (!st) return
    if (st.ended !== null) {
      if (!this.gone) this.port.note(endedLine(st.ended, this.hostName() ?? 'The host', st.host, lifeWords(this.lifeMs)))
      return this.end()
    }
    // (Connected again (a reconnect, or this tab holding the party again): its seat said afresh.)
    const connected = st.link === 'connected'
    if (connected && !this.wasConnected) this.say()
    this.wasConnected = connected
    // (A new command: acted on now, not at the next check.)
    this.checkNow()
  }

  /** The party's life (for the "Parties last …" words). */
  lifeMs = 6 * 3_600_000

  private follow() {
    if (!this.inParty || !this.ready || this.filmEnded) return
    // (Checks that came far apart (a sleep, a frozen tab), or a clock being measured again: a full re-sync
    // once the clock is back.)
    const steady = this.env.mono()
    if (this.lastCheckAt >= 0 && steady - this.lastCheckAt > SLEPT_MS) this.resync = true
    this.lastCheckAt = steady
    const now = this.relayNow()
    if (now === null) { this.resync = true; return }
    // (The host's device pause from while the clock was away: sent now, rather than undone.)
    if (this.pauseLater) {
      this.pauseLater = false
      this.resync = false
      const c = this.cmd()
      if (this.host && !this.port.isPlaying() && c && c.titleId === this.titleId() && c.playing) return this.pauseParty(c, now)
    }
    // (Its 3-2-1 passed, whether or not its card is drawn: the title has started here.)
    this.countdown()
    // (The host's film paused by itself in a hidden tab: nothing until the tab is shown.)
    if (this.hiddenPause) { if (this.env.hidden()) return; this.hiddenPause = false; this.gaps = []; this.planned = null }
    const c = this.cmd()
    const title = this.titleId()
    const snap = this.party.state()?.snap
    // (The host's start was taken back, its player closed before the film began: back to the room.)
    if (!this.host && c && c.titleId === title && !c.playing && snap?.open === false) return this.port.otherTitle()
    if (!c || c.titleId !== title) {
      if (this.rate !== 1) { this.rate = 1; this.port.setRate(1) }
      if (c && !this.host && snap?.open === true) return this.port.otherTitle()
      // (The host is picking something else: this film waits, paused, rather than run on alone.)
      if (c && !this.host && this.port.isPlaying() && !this.held) {
        this.pauseVideo()
        this.held = true
        this.port.note('The host is picking something else to watch')
      }
      // (The host's own title, with no command yet: started here.)
      if (!c) this.startIfHost()
      return
    }
    // (With the debug log on, every check: where the latest command says the film is, and where it is.)
    if (this.party.log) {
      const want = commandSpot(c, now), here = this.port.timeMs()
      this.party.log(`${this.host ? 'host' : 'guest'} want ${Math.round(want)} here ${Math.round(here)} gap ${Math.round(here - want)} ${this.port.isPlaying() ? 'playing' : 'paused'}${this.held ? ' held' : ''} rate ${this.rate}`)
    }
    // (The title picked and opened, not started yet: the host starts it once everyone's ready.)
    if (this.host && !c.playing && this.party.startedTitle() !== c.titleId && this.mine === null) return this.startIfHost()
    if (this.pausedByMe) return
    // (The host's device holding everyone: it plays on to them, then all play on together.)
    if (this.host && this.stallParty !== null && this.stallFollow(c, now)) return
    // (Paused for everyone and somewhere else: moved now, so its picture refills during the pause.)
    if (!c.playing && !(this.port.isPlaying() && !this.held)) {
      const off = this.port.timeMs() - this.target(c, now)
      // (A new command from the host is followed at once; the settle wait is for this device's own jumps.)
      const fresh = this.pausedFor !== `${c.pos}|${c.at}` || this.resync
      this.resync = false
      // (Moved there already for this pause and landed a little after it (the smart way lands on the next
      // keyframe): left there. Played, it waits in place for the party; moving it again would land there again.)
      const landedAhead = !fresh && off > 0 && off <= MAX_WAIT_AHEAD_MS
      if (Math.abs(off) > DEAD_BAND_MS && !landedAhead && (fresh || this.env.mono() >= this.settleUntil)) {
        this.pausedFor = `${c.pos}|${c.at}`
        this.seekVideo(this.target(c, now))
        this.jumped()
        if (this.ownPaceMs === null && this.behindSaid > 0) { this.behindSaid = 0; this.say() }
      }
      return
    }
    if (c.playing && now < c.at) return this.planStart(c, c.at)
    if (c.playing && this.held) return this.planStart(c, now + START_LEAD_MS)
    // (The re-sync: far off, lined up with the party at once (never everyone held back to this one).)
    if (this.resync) {
      this.resync = false
      // (Within the speed band, speed corrects it, unseen; beyond, it lines up.)
      if (c.playing && Math.abs(this.port.timeMs() - this.target(c, now)) > SPEED_BAND_MS) return this.lineUp(c, now)
    }
    const settling = this.env.mono() < this.settleUntil
    this.gaps.push(this.port.timeMs() - this.target(c, now))
    while (this.gaps.length > 3) this.gaps.shift()
    // (Back in step: no longer "behind" on anyone's screen.)
    if (this.behindSaid > 0 && this.ownPaceMs === null && !settling && this.gaps.every(g => Math.abs(g) <= DEAD_BAND_MS)) { this.behindSaid = 0; this.say() }
    // (A small nudge: by speed all the way, so the full second moves.)
    if (this.nudging && c.playing && this.port.isPlaying() && !this.held) {
      const g = this.gaps[this.gaps.length - 1]
      if (Math.abs(g) < NUDGE_DONE_MS) this.nudging = false
      else if (Math.abs(g) <= SPEED_BAND_MS) {
        const want = g < 0 ? FAST : SLOW
        if (want !== this.rate) { this.rate = want; this.port.setRate(want) }
        return
      } else this.nudging = false
    }
    const a = decide(c.playing, this.port.isPlaying() && !this.held, this.gaps, settling, this.ownPaceMs !== null, this.party.timings().behindMs)
    switch (a.kind) {
      case 'nothing': return
      // (Paused while the party plays, nobody's pause in force, no start waiting: planned afresh, so no
      // path can leave it stuck on a plan already used.)
      case 'play': if (!this.blockedNow) this.planned = null; return this.planStart(c, now + START_LEAD_MS)
      case 'pause': {
        // (The host's own pause is on its way already: not paused twice.)
        if (this.port.isPlaying() && !(this.host && this.mine?.playing === false)) this.pauseVideo()
        this.held = true
        const spot = this.target(c, now)
        if (Math.abs(this.port.timeMs() - spot) > DEAD_BAND_MS) this.seekVideo(spot)
        if (this.ownPaceMs === null && this.behindSaid > 0) { this.behindSaid = 0; this.say() }
        return
      }
      case 'rate':
        if (!this.canRate()) return this.byJump(c, now, a.rate, settling)
        if (a.rate !== this.rate) { this.rate = a.rate; this.port.setRate(a.rate) }
        return
      // (Never a jump on a playing film: paused, moved there if it must be, then played when the party
      // gets there; a device ahead just waits in place.)
      case 'jump': return this.lineUp(c, now)
      case 'behind': {
        // (The host a little behind (within the speed band, with a "behind" setting below it): caught up by
        // speed, never everyone held.)
        if (this.host && a.byMs <= SPEED_BAND_MS) {
          if (!this.canRate()) return this.byJump(c, now, FAST, settling)
          if (this.rate !== FAST) { this.rate = FAST; this.port.setRate(FAST) }
          return
        }
        if (this.host) return this.hold(c, now, a.byMs)
        if (this.rate !== 1) { this.rate = 1; this.port.setRate(1) }
        const steady = this.env.mono()
        this.autoCatchUps = this.autoCatchUps.filter(t => steady - t < 5 * 60_000)
        // (A few seconds behind: back in step by itself, a couple of times in a few minutes at most.
        // Further behind, or again and again: the member chooses.)
        if (a.byMs <= AUTO_CATCH_UP_MS && underCap(this.autoCatchUps, steady)) {
          this.autoCatchUps.push(steady)
          if (this.behindSaid > 0) { this.behindSaid = 0; this.say() }
          this.lineUp(c, now, false, null)
          this.port.note('Catching up with the party…')
        } else if (this.behindSaid === 0 || a.byMs - this.behindSaid > 15_000) {
          this.behindSaid = a.byMs
          this.port.note(`You're ${Math.floor(a.byMs / 1000)}s behind. Catch up from the party, or keep watching at your pace.`)
          this.say()
        }
        return
      }
    }
  }

  private canRate() { return this.port.canRate ? this.port.canRate() : true }

  /** A speed correction ([rate]) on a player that can't change speed (YouTube's): none for a small gap, or
   * while settling after a jump (its own landing is a little off); a line-up past a second, when the last two
   * checks agree, as a jump is. */
  private byJump(c: Cmd, now: number, rate: number, settling: boolean) {
    if (rate === 1 || settling || this.gaps.length < 2) return
    const [a, b] = this.gaps.slice(-2)
    if (Math.abs(a) > JUMP_ONLY_BAND_MS && Math.abs(b) > JUMP_ONLY_BAND_MS && Math.sign(a) === Math.sign(b)) this.lineUp(c, now)
  }

  /** The host's device fell behind ([paused] false), or its film paused by itself ([paused] true): everyone
   * pauses where they are while it gets going again, then all play on together. A couple of times in a few
   * minutes at most, and only with the others listening: else it lines up on its own. */
  private hold(c: Cmd, now: number, byMs: number) {
    const steady = this.env.mono()
    this.stalls = this.stalls.filter(t => steady - t < 5 * 60_000)
    // (Further behind than a slow moment (a sleep, a frozen tab): never everyone held back to its spot; it
    // lines up with them, as a member's device does.)
    if (byMs <= AUTO_CATCH_UP_MS && underCap(this.stalls, steady) && this.party.state()?.link === 'connected') {
      this.stalls.push(steady)
      const party = Math.round(this.partyAt(now))
      this.stallParty = party
      this.stallCmdAt = now
      this.stallSince = steady
      this.stallLastTime = -1
      this.send(false, party, now, true)
      this.port.note(deviceWords().fellBehindHeld)
    } else {
      this.lineUp(c, now, false, null)
      this.port.note(deviceWords().fellBehindCatching)
    }
  }

  /** During a stall ([c] its pause): true while it still holds everyone. Once this device really plays again
   * and has reached the others (or has held them long enough, or was reopened and waits on a first
   * picture), everyone plays on together a moment later. */
  private stallFollow(c: Cmd, now: number): boolean {
    const party = this.stallParty
    if (party === null) return false
    // (Anything the host did itself meanwhile (play, pause, a jump, another title): the stall is over.)
    if (c.playing || c.at !== this.stallCmdAt || c.pos !== party) { this.stallParty = null; return false }
    const t = this.port.timeMs()
    const moving = this.port.isPlaying() && !this.held && !this.port.buffering() && this.stallLastTime >= 0 && t > this.stallLastTime
    this.stallLastTime = t
    if (!this.held && !stallOver(moving, t, party, this.env.mono() - this.stallSince, this.party.timings().stallWaitMs)) return true
    this.stallParty = null
    this.pauseVideo()
    this.held = true
    // (From the earlier of the two spots: the one ahead waits there a moment, nobody jumps.)
    this.send(true, stallResumeAt(t, party), now + START_LEAD_MS)
    return true
  }

  /** The host's first start: once this device and everyone here is ready (at most 10 s after this one). */
  private startIfHost() {
    const title = this.titleId()
    if (!this.host || this.party.startedTitle() === title) return
    const now = this.relayNow()
    if (now === null) return
    const st = this.party.state()
    // (Not waited for: those whose Nightcap found nothing, or couldn't check.)
    const others = (st?.members ?? []).filter(m => m.here && !m.host && !(m.status?.title === title && (m.status?.copy === 'none' || m.status?.copy === 'unknown')))
    const allReady = others.every(m => m.status?.ready === true && m.status?.title === title)
    if (!allReady && this.env.mono() - this.readySince < START_WAIT_MS) return
    this.party.setStarted(title)
    // (The first start: counted down, 3-2-1, on every device at once.)
    this.send(true, this.port.timeMs(), now + this.party.timings().countdownMs)
  }

  /** This device's status for the room: ready, and how far behind (sent only when it changed). */
  private say() {
    const s: Json = { ready: this.ready && !this.blockedNow, title: this.titleId() }
    if (this.copyWord !== null) s.copy = this.copyWord
    const behind = this.ownPaceMs ?? (this.behindSaid > 0 ? this.behindSaid : null)
    if (behind !== null) s.behindMs = behind
    if (this.pausedByMe) s.paused = true
    if (this.left) s.watching = false
    this.party.status(s)
  }

  // ---------- The video, as this player moves it ----------

  private pauseVideo() { if (this.port.isPlaying()) { this.expectPauses++; this.port.pause() } }
  private playVideo() {
    if (!this.port.isPlaying()) this.expectPlays++
    const p = this.port.play()
    if (!p || typeof p.then !== 'function') return
    this.playsPending++
    // (Answered: played, or cut short by a pause (AbortError): a pause that came meanwhile, with the film
    // paused now, was the viewer's. Refused (NotAllowedError, muted too): the pause was the browser's, and
    // the film waits for a click.)
    const answered = (refused: boolean) => {
      this.playsPending = Math.max(0, this.playsPending - 1)
      if (this.playsPending > 0 || !this.pauseMeanwhile) return
      this.pauseMeanwhile = false
      if (!refused && !this.port.isPlaying()) this.paused(false)
    }
    p.then(() => answered(false), e => answered((e as { name?: string } | null)?.name === 'NotAllowedError'))
  }
  private seekVideo(ms: number) { this.seekedAt = this.env.mono(); this.port.seekTo(ms) }
  private nearEnd() { const len = this.port.lengthMs(); return len > 0 && this.port.timeMs() >= len - END_MS }

  // ---------- Timers ----------

  private later(f: () => void, ms: number) {
    const t = this.env.setTimeout(() => { this.timers.delete(t); if (!this.gone) f() }, ms)
    this.timers.add(t)
  }
  /** The check now (a party change, a press), then every 2 s. */
  private checkNow() { this.checkLater(0) }
  private checkLater(ms: number) {
    if (this.gone || this.filmEnded) return
    if (this.checkTimer !== null) this.env.clearTimeout(this.checkTimer)
    this.checkTimer = this.env.setTimeout(() => {
      this.checkTimer = null
      this.follow()
      this.checkLater(CHECK_MS)
    }, ms)
  }
  private clearAll() {
    for (const t of this.timers) this.env.clearTimeout(t)
    this.timers.clear()
    if (this.checkTimer !== null) this.env.clearTimeout(this.checkTimer)
    if (this.seekTimer !== null) this.env.clearTimeout(this.seekTimer)
    this.checkTimer = null
    this.seekTimer = null
  }
}

