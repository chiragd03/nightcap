// This browser's connection to a party room on a relay (nightcap-party/PROTOCOL.md), as the Android
// TV's (Party.kt): the same messages, timings and rules, so TVs and browsers share one room. Where a
// browser can't do what the TV does, it does the nearest thing:
// - A socket the relay refused shows no HTTP status here (the TV ends the party on a 404): after two
//   refusals in a row while the relay itself answers, the relay is asked whether the room is open
//   (GET /v1/rooms/{roomId}/state). A relay known to answer that (it said "open" for this room once)
//   is believed when it says not found; an older relay without it, or one not known yet: the room's
//   code is asked for, and not found (or found for another room: a home relay that restarted) means
//   the room is gone.
// - A link that died quietly (a sleep, a Wi-Fi change) is found by its ping going unanswered, as there
//   are no socket-level pings.
// - Nothing is said on closing the tab: a reload must rejoin, not leave. Leave and End are buttons.
// - An End that hasn't reached the relay yet is kept, and finished when Nightcap is next opened.
// Everything is injected (storage, sockets, fetch, timers, clocks), so the rules can be tested.

import { Clock, GOOD_RTT_MS, measure, type Measure, type Sample } from './clock'
import { createRoom, lookupCode, PartyError, decide, relayFetch, relayTime, roomSocket, type Fetch, type Lookup, type Problem, type Ticket } from './relayHttp'
import { relayHome } from './address'
import { relaysOf, type Settings, type Timings } from './settings'
import { buildCmd, buildHello, isLive, LIMITS, limitsOf, MAX_COPIES, MAX_FRAME, MAX_PEOPLE, MAX_STATUS, membersOf, memberOf, PING, sameSnap, snapOf, wireSize,
  type Command, type Limits, type Member, type Snap } from './wire'

type Json = Record<string, unknown>

export type Link = 'connecting' | 'connected' | 'reconnecting'

/** Where this browser's party stands. [ended]: why it ended (then it's the last state until forget). */
export type State = {
  code: string
  host: boolean
  link: Link
  me: string | null
  members: Member[]
  snap: Snap | null
  hostHere: boolean
  ended: string | null
}

export type Sock = {
  readyState: number
  send(text: string): void
  close(code?: number, reason?: string): void
  onopen: ((e: unknown) => void) | null
  onmessage: ((e: { data: unknown }) => void) | null
  onclose: ((e: unknown) => void) | null
  onerror: ((e: unknown) => void) | null
}

export type ClientEnv = {
  storage: { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }
  fetch: Fetch
  socket: (url: string) => Sock
  setTimeout: (f: () => void, ms: number) => unknown
  clearTimeout: (t: unknown) => void
  /** A steady clock (performance.now) and the wall clock (Date.now). */
  mono: () => number
  wall: () => number
  online: () => boolean
  randomBytes: (n: number) => Uint8Array
  /** This browser's name and picture in rooms, and its client string ("web/<build>"). */
  identity: () => { name: string; avatar: string }
  client: string
  /** Whether this tab may connect (it holds the party: tabs.ts). Asked before every connect. */
  mayConnect: () => boolean
  /** Every frame in and out, its tokens taken out, when the debug log is on. */
  log?: (dir: 'in' | 'out' | 'http', text: string) => void
}

type Room = {
  relay: string
  roomId: string
  code: string
  hostToken: string | null
  /** When it was started or joined (wall clock). */
  since: number
  /** The party's timings, as of its start or join: kept with it. */
  timings: Timings
  /** The room had welcomed this browser before (a saved party, rejoined after a reload). */
  welcomed: boolean
  limits: Limits
}

/** An End on its way to the relay (kept across a reload: the host's friends mustn't wait half an hour). */
type PendingEnd = { relay: string; roomId: string; code: string; hostToken: string; since: number }

export const KEYS = {
  session: 'nightcap.party.session',
  saved: 'nightcap.party.saved',
  hosts: 'nightcap.party.hosts',
  started: 'nightcap.party.started',
  pendingEnd: 'nightcap.party.pendingEnd',
  /** Relays that have answered a room's state (kept across reloads: their "not found" is believed). */
  stateRelays: 'nightcap.party.stateRelays',
}

// (Refused "full" this many times in a row: over.)
const MAX_FULL = 3
/** A title's copies are sent at most this many times (they're sent again as more files come). */
export const COPIES_PER_TITLE = 20
// (A host command not back after this long is from another moment: not sent again on reconnect.)
const CMD_STALE_MS = 2 * 60_000
export const PING_MS = 30_000
/** A ping not answered (nothing heard since) in this long: the link is taken as dead. */
export const PING_ANSWER_MS = 20_000
/** Nothing heard for this long: the link may have died unnoticed (a leave goes on a short socket too). */
export const SILENT_MS = PING_MS + 5_000
/** The clock is asked again this often while in a party: clocks drift apart over a long film. */
const CLOCK_AGAIN_MS = 20 * 60_000
// (An End is tried again, quietly, until the relay has it, for at most this long.)
export const END_TRY_MS = 30 * 60_000
const END_TRY_EACH_MS = 20_000
/** An End sent on the open socket waits this long for the relay's "ended" before short sockets try. */
const END_MAIN_WAIT_MS = 5_000
/** A socket not open in this long is given up on (as refused). */
const OPEN_MS = 10_000
/** Back on screen after a quiet spell: a ping answered in this long shows the link still works. */
export const WAKE_ANSWER_MS = 5_000
/** A reconnect at once (back online, the tab shown again) at most this often: TVs don't hear "is back"
 * over and over, and the household's socket opens a minute (12 on Cloudflare) aren't used up. */
export const NOW_AGAIN_MS = 10_000
/** The room's code is asked (is the room still there?) at most this often. */
export const PROBE_MS = 60_000

/** Reconnect waits: 1, 2, 4, 8, then 15 s (as the TV). [attempt] counts from 1. */
export const backoff = (attempt: number) => Math.min(15_000, 1000 * 2 ** Math.min(attempt - 1, 4))
/** End retry waits: 1 s, doubling to 30 s. [tries] counts from 0. */
export const endBackoff = (tries: number) => Math.min(30_000, 1000 * 2 ** Math.min(tries, 5))

/** Takes the tokens out of a frame or request for the debug log. */
export const redact = (text: string) =>
  text.replace(/("(?:hostToken|ticket|session)"\s*:\s*")[^"]*"/g, '$1…"').replace(/(Bearer )\S+/g, '$1…')

export class PartyClient {
  state: State | null = null
  limits: Limits = { ...LIMITS }
  /** The title the host has started for everyone (its first play), kept with the party. */
  startedTitle: string | null = null
  /** Bumped when a host command is given up on (too old to send again after a reconnect). */
  droppedCmds = 0
  readonly clock: Clock
  /** Told whenever [state] (or the clock) changed. */
  onChange: () => void = () => {}

  private env: ClientEnv
  private room: Room | null = null
  private socket: Sock | null = null
  /** The current socket has said hello (things may go on it). */
  private helloSent = false
  private attempt = 0
  private lastStatus: string | null = null
  private lastCopies: string | null = null
  /** The files last sent (sorted, with their title), the title they were for and how many sends it's had. */
  private lastCopiesSet: string | null = null
  private copiesTitle: string | null = null
  private copiesSent = 0
  private unconfirmedCmd: Json | null = null
  private unconfirmedAt = 0
  /** A playing command made before the clock was known: sent once it is. */
  private heldPlay: Omit<Command, 'at'> | null = null
  private welcomedAt = 0
  private lostAt = 0
  private heardAt = 0
  private pingAt = 0
  private fullsInRow = 0
  private welcomed = false
  private everWelcomed = false
  /** Sockets to this room refused in a row (no answer to the handshake), and when its code was last asked. */
  private refusals = 0
  private probedAt = -Infinity
  private nowAgainAt = -Infinity
  private generation = 0
  private startGen = 0
  private joinGen = 0
  private starting: AbortController | null = null
  private joinCancel: () => void = () => {}
  private timers = { reconnect: null as unknown, ping: null as unknown, answer: null as unknown, giveUp: null as unknown,
    clockRetry: null as unknown, clockAgain: null as unknown }
  private clockRetryFor: Room | null = null
  private clockAgainFor: Room | null = null
  /** Rooms whose End is on its way (their host token is kept until it has arrived), and the open
   * socket an End was said on, waiting for its "ended". */
  private ending = new Set<string>()
  /** Relays that have answered a room's state (so their "not found" for one means it's gone), kept in the
   * browser; and the room this page has asked the state of. */
  private stateAnswers: Set<string> | null = null
  private askedOpen: string | null = null
  private endSocket: Sock | null = null

  constructor(env: ClientEnv) {
    this.env = env
    this.clock = new Clock({ mono: env.mono, wall: env.wall })
    // (A sleep dropped the clock: asked again at once, and the screens told.)
    this.clock.onReset = () => {
      const r = this.room
      if (r) this.measureSoon(r)
      this.changed()
    }
  }

  // ---------- Kept in this browser ----------

  private get(k: string) { try { return this.env.storage.getItem(k) } catch { return null } }
  private set(k: string, v: string | null) {
    try { if (v === null) this.env.storage.removeItem(k); else this.env.storage.setItem(k, v) } catch { /* storage blocked */ }
  }

  /** This browser's id in rooms, kept for good: after a reload it takes its own place again rather than
   * coming back as a second person (or finding the room full). One per browser, as one per TV. */
  get session(): string {
    const kept = this.get(KEYS.session)
    if (kept && /^[a-z0-9]{24}$/.test(kept)) return kept
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
    const id = Array.from(this.env.randomBytes(24), b => chars[b % 36]).join('')
    this.set(KEYS.session, id)
    return id
  }

  private hosts(): Record<string, string> {
    try { return JSON.parse(this.get(KEYS.hosts) ?? '{}') ?? {} } catch { return {} }
  }
  private hostTokenFor(roomId: string): string | null { return this.hosts()[roomId] ?? null }
  private keepToken(roomId: string, token: string | null) {
    const h = this.hosts()
    if (token) h[roomId] = token; else delete h[roomId]
    this.set(KEYS.hosts, Object.keys(h).length ? JSON.stringify(h) : null)
  }

  private setStarted(id: string | null) {
    this.startedTitle = id
    this.set(KEYS.started, id)
  }

  private save(r: Room) {
    if (r.hostToken) this.keepToken(r.roomId, r.hostToken)
    this.set(KEYS.saved, JSON.stringify({ relay: r.relay, roomId: r.roomId, code: r.code, host: r.hostToken !== null, since: r.since,
      welcomed: this.everWelcomed, limits: this.limits, timings: r.timings }))
  }

  private saved(): Room | null {
    try {
      const o = JSON.parse(this.get(KEYS.saved) ?? 'null')
      if (!o) return null
      const t = o.timings ?? {}
      const ms = (n: string) => { if (!(typeof t[n] === 'number' && t[n] > 0)) throw new Error(n); return t[n] as number }
      const timings = { countdownMs: ms('countdownMs'), jumpWaitMs: ms('jumpWaitMs'), stallWaitMs: ms('stallWaitMs'), behindMs: ms('behindMs'),
        joinGiveUpMs: ms('joinGiveUpMs'), goodMatchMs: ms('goodMatchMs') }
      // (Its relay as kept: checked again, as the profile list's are.)
      if (typeof o.relay !== 'string' || relayHome(o.relay) === null) return null
      if (typeof o.roomId !== 'string' || typeof o.code !== 'string' || typeof o.since !== 'number') return null
      return { relay: o.relay, roomId: o.roomId, code: o.code, hostToken: this.hostTokenFor(o.roomId), since: o.since, timings,
        welcomed: o.welcomed === true, limits: limitsOf(o.limits) ?? { ...LIMITS } }
    } catch { return null }
  }

  /** Whether a party this browser was in is kept (and so may be rejoined), or an End still on its way. */
  hasSaved(): boolean { return this.get(KEYS.saved) !== null }

  /** Rejoins the party this browser was in (a reload, a tab closed and opened again), on its own relay
   * with its own timings, if it may still be on. Whether there was one. */
  rejoin(): boolean {
    if (this.room) return true
    const r = this.saved()
    // (Host tokens of parties this browser is no longer in go.)
    const h = this.hosts()
    for (const id of Object.keys(h)) if (id !== r?.roomId && !this.ending.has(id)) delete h[id]
    this.set(KEYS.hosts, Object.keys(h).length ? JSON.stringify(h) : null)
    if (!r) {
      this.set(KEYS.saved, null)
      this.set(KEYS.started, null)
      return false
    }
    // (What it was on isn't known yet: the longer of the two lives; the relay says if it's gone.)
    if (this.env.wall() - r.since >= Math.max(r.limits.lifeMs, r.limits.liveLifeMs)) {
      this.keepToken(r.roomId, null)
      this.set(KEYS.saved, null)
      this.set(KEYS.started, null)
      return false
    }
    // (Read before connecting: a connect to a room not yet known clears it.)
    const started = this.get(KEYS.started)
    this.connect(r)
    this.setStarted(started)
    return true
  }

  // ---------- Starting and joining ----------

  /** No answer at all: this browser offline, or (its internet working) the relay not answering. */
  private noAnswer(): Problem { return this.env.online() ? 'UNREACHABLE' : 'OFFLINE' }

  /** Starts a party as its host: a ticket from this browser's server ([ticket]), then a room on the
   * relay the ticket is for. The code, or a PartyError saying why not. */
  async start(settings: Settings | null, ticket: (signal: AbortSignal) => Promise<Ticket>): Promise<string> {
    if (!settings) throw new PartyError('NO_PARTIES')
    if (this.starting) throw new PartyError('CANCELLED')
    const ctl = new AbortController()
    this.starting = ctl
    const mine = ++this.generation
    const mineStart = ++this.startGen
    let r: Room
    try {
      const t = await ticket(ctl.signal)
      if (ctl.signal.aborted) throw new PartyError('CANCELLED')
      this.log('http', `POST ${t.relay.url}/v1/rooms Authorization: Bearer ${t.ticket}`)
      const made = await createRoom(this.env.fetch, t.relay.url, t.ticket, ctl.signal)
      // (The room keeps the ticket's relay: the profile list's may be older.)
      r = { relay: t.relay.url, roomId: made.roomId, code: made.code, hostToken: made.hostToken, since: this.env.wall(), timings: settings.timings,
        welcomed: false, limits: { ...LIMITS } }
    } catch (e) {
      if (mineStart === this.startGen) this.starting = null
      const problem = e instanceof PartyError ? e.problem : this.noAnswer()
      throw new PartyError(problem === 'UNREACHABLE' && !this.env.online() ? 'OFFLINE' : problem)
    }
    if (mineStart === this.startGen) this.starting = null
    // (Left, or started or joined another, meanwhile: this answer is for nobody. A room made after all,
    // for nobody, is left alone: the relay ends it in 2 minutes, and it doesn't count against the hour.)
    if (mine !== this.generation || mineStart !== this.startGen) throw new PartyError('CANCELLED')
    this.leaveQuietly()
    this.connect(r)
    return r.code
  }

  /** A start on its way is dropped (Cancel): its request is cancelled, and its answer is for nobody. */
  cancelStart() {
    this.startGen++
    this.starting?.abort()
    this.starting = null
  }

  /** Joins the party with this 6-digit [code]: every relay known is asked at once, and the first that
   * has it is joined (the others are called off). Resolves once joined (connecting); a PartyError says why not. */
  join(code: string, settings: Settings | null): Promise<void> {
    const relays = settings ? relaysOf(settings) : []
    if (!settings || relays.length === 0) return Promise.reject(new PartyError('NO_PARTIES'))
    if (!/^\d{6}$/.test(code)) return Promise.reject(new PartyError('NOT_FOUND'))
    // (A join on its way is called off: this one replaces it.)
    this.joinCancel()
    const mine = ++this.generation
    const mineJoin = ++this.joinGen
    const ctl = new AbortController()
    return new Promise<void>((done, fail) => {
      const arrived: [number, Lookup][] = []
      let settled = false
      const finishJoin = (result: { roomId: string; index: number } | Problem) => {
        if (settled) return
        settled = true
        ctl.abort()
        if (mineJoin === this.joinGen) this.joinCancel = () => {}
        if (mine !== this.generation || mineJoin !== this.joinGen) return fail(new PartyError('CANCELLED'))
        if (typeof result === 'string') return fail(new PartyError(result))
        // (The code of the party this browser is already in: nothing changes.)
        if (result.roomId === this.room?.roomId && this.state?.ended === null) return done()
        // (Joining the party you host, from the same browser: you're its host.)
        const token = this.hostTokenFor(result.roomId)
        this.leaveQuietly()
        this.connect({ relay: relays[result.index].url, roomId: result.roomId, code, hostToken: token, since: this.env.wall(),
          timings: settings.timings, welcomed: false, limits: { ...LIMITS } })
        done()
      }
      const answered = (i: number, lookup: Lookup) => {
        if (settled) return
        arrived.push([i, lookup])
        const d = decide(arrived, relays.length)
        if (d.kind === 'join') finishJoin({ roomId: d.roomId, index: d.index })
        else if (d.kind === 'fail') finishJoin(d.problem ?? this.noAnswer())
      }
      relays.forEach((relay, i) => { lookupCode(this.env.fetch, relay.url, code, ctl.signal).then(l => answered(i, l)) })
      // (Called off (its screen left): the lookups go, and the answer is for nobody.)
      this.joinCancel = () => finishJoin('CANCELLED')
    })
  }

  /** A join on its way is dropped (its screen was left). */
  cancelJoin() {
    this.joinGen++
    const c = this.joinCancel
    this.joinCancel = () => {}
    c()
  }

  // ---------- In a party ----------

  /** The title the host has just picked, before the room has sent it back (null otherwise). */
  get pendingTitle(): Json | null {
    const snap = this.state?.host ? (this.unconfirmedCmd?.snap as Json | undefined) : undefined
    return (snap?.title as Json | undefined) ?? null
  }

  /** The relay the party is on (its address, as the code card shows it); null outside one. */
  get relayUrl(): string | null { return this.room?.relay ?? null }

  /** The room's id (null outside a party). */
  get roomId(): string | null { return this.room?.roomId ?? null }

  /** The party's timings (its start's or join's). */
  get timings(): Timings | null { return this.room?.timings ?? null }

  /** The host's command: everyone, this browser included, follows it when the relay sends it back.
   * While the room hasn't welcomed this browser the latest waits and goes then. [at] defaults to now on
   * the relay's clock; a playing one waits for the clock ("Connecting to the party…"), any other goes
   * with 0 meanwhile, as on the TV. Whether it was taken. */
  command(c: Omit<Command, 'at'> & { at?: number }): boolean {
    const s = this.state, r = this.room
    if (!s?.host || s.ended !== null || !r) return false
    let at = c.at
    if (at === undefined) {
      const now = this.clock.relayNow()
      if (c.playing && now === null) { this.heldPlay = c; return true }
      at = now ?? 0
    }
    this.heldPlay = null
    if (!c.open) this.setStarted(null)
    const titleId = typeof c.title.id === 'string' ? c.title.id : null
    const built = buildCmd({ ...c, at }, r.timings, this.startedTitle !== null && this.startedTitle === titleId)
    if (!built) return false
    // (Before the welcome it waits: the welcome sends it, unless the room has it. Never twice.)
    if (this.welcomed) this.send(built.text)
    // (Kept until the relay sends this very command back.)
    this.unconfirmedCmd = built.cmd
    this.unconfirmedAt = this.env.mono()
    this.changed()
    return true
  }

  /** The title has had its first start here (its countdown passed): kept with the party. */
  markStarted(titleId: string) { this.setStarted(titleId) }

  /** This browser's status for the others: sent only when it changed; kept, and sent after the welcome. */
  status(status: Json) {
    const s = this.state
    if (!s || s.ended !== null) return
    const text = JSON.stringify(status)
    if (text === this.lastStatus || wireSize(text) > MAX_STATUS) return
    this.lastStatus = text
    if (this.welcomed) this.send(JSON.stringify({ t: 'status', status }))
    // (The relay tells everyone else; this browser's own seat is updated here.)
    this.ownSeat({ status: JSON.parse(text) })
  }

  /** This browser's copies of [title] for the room: sent only when they changed, and after every welcome. */
  copies(title: string, list: unknown[]) {
    const s = this.state
    if (!s || s.ended !== null) return
    const text = JSON.stringify({ title, list })
    if (text === this.lastCopies || wireSize(text) > MAX_COPIES) return
    // (Sent again as more files come, but only when they changed (not their order), and at most
    // COPIES_PER_TITLE times a title: the relay counts every member's copies messages.)
    const set = title + '\n' + list.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).sort().join('\n')
    if (set === this.lastCopiesSet) return
    if (title !== this.copiesTitle) { this.copiesTitle = title; this.copiesSent = 0 }
    if (this.copiesSent >= COPIES_PER_TITLE) return
    this.copiesSent++
    this.lastCopiesSet = set
    this.lastCopies = text
    if (this.welcomed) this.send(JSON.stringify({ t: 'copies', copies: JSON.parse(text) }))
    this.ownSeat({ copies: JSON.parse(text) })
  }

  private ownSeat(change: Partial<Member>) {
    const s = this.state
    if (!s || !s.me) return
    this.state = { ...s, members: s.members.map(m => (m.id === s.me ? { ...m, ...change } : m)) }
    this.changed()
  }

  /** Leaves the party (playback goes on). */
  leave() {
    if (!this.state || this.state.ended !== null) return
    this.generation++
    this.sendLast('leave')
    this.finish('left')
  }

  /** Ends the party for everyone (the host only; anyone else leaves). */
  end() {
    if (!this.state?.host) return this.leave()
    if (this.state.ended !== null) return
    this.generation++
    this.sendLast('end')
    this.finish('host')
  }

  /** Forgets an ended party (after its screen has said so). */
  forget() {
    if (this.room) this.keepToken(this.room.roomId, null)
    this.stopAll()
    this.room = null
    this.state = null
    this.lastStatus = null
    this.lastCopies = null
    this.lastCopiesSet = null
    this.copiesTitle = null
    this.set(KEYS.saved, null)
    this.changed()
  }

  /** Lets go of the room here, without leaving it (another tab holds the party now): no socket, no
   * timers; what's kept in the browser stays for that tab. */
  detach() {
    const ws = this.socket
    this.socket = null
    this.helloSent = false
    if (ws) this.closeQuietly(ws)
    this.stopAll()
    this.room = null
    this.state = null
    this.attempt = 0
    this.welcomed = false
    // (What was said and commanded here is the holding tab's now: a tab that holds the party again later
    // says its own afresh, never these old ones.)
    this.lastStatus = null
    this.lastCopies = null
    this.lastCopiesSet = null
    this.copiesTitle = null
    this.unconfirmedCmd = null
    this.heldPlay = null
    this.changed()
  }

  /** Whether this browser is in a party now (not one that has ended). */
  get inParty() { return this.state !== null && this.state.ended === null }

  // ---------- The connection ----------

  private connect(r: Room) {
    if (!this.env.mayConnect()) return this.detach()
    // (Another room: the last one's clock, what was said and commanded there, don't count.)
    if (this.room?.roomId !== r.roomId) {
      this.clock.reset()
      this.everWelcomed = r.welcomed
      this.clearTimer('giveUp')
      // (A party that never lets this browser in (its relay down or unreachable) isn't waited on for
      // half an hour: given up on after a while, with its own reason.)
      if (!r.welcomed) this.timers.giveUp = this.env.setTimeout(() => {
        if (this.room === r && !this.everWelcomed && this.state?.ended === null) this.finish('unreachable')
      }, r.timings.joinGiveUpMs)
      this.limits = r.limits
      this.setStarted(null)
      this.lastStatus = null
      this.lastCopies = null
    this.lastCopiesSet = null
    this.copiesTitle = null
      this.unconfirmedCmd = null
      this.heldPlay = null
      this.welcomedAt = this.env.wall()
      this.lostAt = 0
      this.fullsInRow = 0
      this.refusals = 0
      this.probedAt = -Infinity
    }
    this.room = r
    this.save(r)
    // (Reconnecting keeps what's known of the room, members and the latest command, meanwhile.)
    const s = this.state
    this.state = s && this.attempt > 0 && s.code === r.code && s.ended === null ? { ...s, link: 'reconnecting' }
      : { code: r.code, host: r.hostToken !== null, link: 'connecting', me: null, members: [], snap: null, hostHere: true, ended: null }
    this.changed()
    // A reconnect opens the room at once (its clock is known) and asks the clock again, quietly; a first
    // connect asks the relay's clock first.
    if (this.clock.relayNow() !== null) {
      this.open(r)
      this.measureClock(r.relay).then(m => { if (m && this.room === r) this.takeClock(m, true) })
      return
    }
    this.measureClock(r.relay).then(m => {
      if (this.room !== r || this.socket) return
      if (m) this.takeClock(m, false)
      if (!this.env.mayConnect()) return this.detach()
      this.open(r)
    })
  }

  private open(r: Room) {
    this.welcomed = false
    this.helloSent = false
    let ws: Sock
    try {
      ws = this.env.socket(roomSocket(r.relay, r.roomId))
    } catch {
      // (Refused by the page itself (a home relay's ws: on an https page): as a refused socket.)
      this.env.setTimeout(() => { if (this.room === r && !this.socket) this.dropped(true) }, 0)
      return
    }
    let opened = false
    // (A socket not open in this long isn't going to: as refused.)
    const giveUp = this.env.setTimeout(() => {
      if (this.socket !== ws || opened) return
      this.closeQuietly(ws)
      this.dropped(true)
    }, OPEN_MS)
    ws.onopen = () => {
      this.env.clearTimeout(giveUp)
      if (this.socket !== ws) return
      opened = true
      this.heardAt = this.env.mono()
      this.helloSent = true
      this.sendOn(ws, JSON.stringify(this.hello(r)))
    }
    ws.onmessage = e => { if (this.socket === ws && typeof e.data === 'string') this.receive(e.data) }
    ws.onclose = () => {
      this.env.clearTimeout(giveUp)
      if (this.socket === ws) this.dropped(!opened)
    }
    ws.onerror = () => {}
    this.socket = ws
    this.schedulePing()
    // (No clock from the first asks: asked again, quietly, until it comes; the party waits for it.)
    if (this.clock.offset === null) this.retryClock(r, Infinity)
  }

  private hello(r: { hostToken: string | null }) {
    const me = this.env.identity()
    return buildHello({ client: this.env.client, session: this.session, name: me.name, avatar: me.avatar, hostToken: r.hostToken })
  }

  private receive(text: string) {
    this.heardAt = this.env.mono()
    // (More than any relay sends: not read, as a relay's limits would never let it through.)
    if (text.length > MAX_FRAME) return
    this.log('in', text)
    let m: Json
    try { m = JSON.parse(text) } catch { return }
    if (!m || typeof m !== 'object') return
    const s = this.state
    if (!s) return
    const id = typeof m.id === 'string' ? m.id : ''
    switch (m.t) {
      case 'welcome': {
        this.attempt = 0
        this.welcomed = true
        this.refusals = 0
        this.clearTimer('reconnect')
        const r = this.room!
        // (Kept with the saved party: rejoined after a reload, it's not a first join.)
        if (!this.everWelcomed) { this.everWelcomed = true; this.save(r) }
        // (Once a page: a relay that answers its rooms' states is known to, after a reload too, so a room
        // gone is found by its state, never by asking its code.)
        if (this.askedOpen !== r.roomId) { this.askedOpen = r.roomId; void this.roomOpen(r) }
        const l = limitsOf(m.limits)
        if (l && JSON.stringify(l) !== JSON.stringify(this.limits)) { this.limits = l; r.limits = l; this.save(r) }
        this.clockAgainLater(r)
        this.welcomedAt = this.env.wall()
        this.lostAt = 0
        this.fullsInRow = 0
        if (this.unconfirmedCmd && this.env.mono() - this.unconfirmedAt > CMD_STALE_MS) {
          this.unconfirmedCmd = null
          this.droppedCmds++
        }
        const fresh = snapOf(m.n, m.snap)
        const me = typeof m.you === 'string' ? m.you : null
        let members = membersOf(m.members)
        // (This browser's own seat: what it last said, which the relay may not have yet.)
        if (this.lastStatus) members = members.map(x => (x.id === me ? { ...x, status: JSON.parse(this.lastStatus!) } : x))
        if (this.lastCopies) members = members.map(x => (x.id === me ? { ...x, copies: JSON.parse(this.lastCopies!) } : x))
        const snap = fresh && fresh.n > (s.snap?.n ?? 0) ? fresh : s.snap
        this.state = { ...s, link: 'connected', me, host: m.host === true, members, snap, hostHere: members.some(x => x.host && x.here) }
        // (Said again after every reconnect: the room may have dropped it while away. A host command
        // made meanwhile goes now, unless the room already has it.)
        if (this.lastStatus) this.send(`{"t":"status","status":${this.lastStatus}}`)
        if (this.lastCopies) this.send(`{"t":"copies","copies":${this.lastCopies}}`)
        const cmd = this.unconfirmedCmd
        if (cmd) {
          if (this.state.host && !sameSnap(cmd.snap as Json, snap)) this.send(JSON.stringify(cmd))
          else this.unconfirmedCmd = null
        }
        break
      }
      case 'snap': {
        const snap = snapOf(m.n, m.snap)
        if (!snap) return
        // (The host's own command came back: that one arrived. An older one's echo doesn't count.)
        if (sameSnap(this.unconfirmedCmd?.snap as Json | undefined, snap)) this.unconfirmedCmd = null
        if (snap.n > (s.snap?.n ?? 0)) this.state = { ...s, snap }
        break
      }
      case 'joined': {
        if (!m.member || typeof m.member !== 'object') return
        const member = memberOf(m.member as Json)
        const others = s.members.filter(x => x.id !== member.id)
        // (A room never holds more than a relay lets in.)
        if (others.length >= MAX_PEOPLE) return
        // (A member back again moves to the end, in the order they came, as on the TV.)
        this.state = { ...s, members: [...others, member] }
        break
      }
      case 'status':
        this.state = { ...s, members: s.members.map(x => (x.id === id ? { ...x, status: isObject(m.status) ? m.status : null } : x)) }
        break
      case 'copies':
        this.state = { ...s, members: s.members.map(x => (x.id === id ? { ...x, copies: isObject(m.copies) ? m.copies : null } : x)) }
        break
      case 'away':
        this.state = { ...s, members: s.members.map(x => (x.id === id ? { ...x, here: false } : x)) }
        break
      case 'left':
        this.state = { ...s, members: s.members.filter(x => x.id !== id) }
        break
      case 'host':
        this.state = { ...s, hostHere: m.here === true }
        break
      case 'ended':
        return this.finish(typeof m.reason === 'string' && m.reason ? m.reason : 'host')
      case 'error': {
        // (Before the welcome, the room refused this browser (full, or its hello): the party is over for
        // it. After, an error is about one message, which is dropped.)
        const code = m.code
        if (!this.welcomed && (code === 'bad' || (code === 'full' && !this.everWelcomed))) return this.finish(code as string)
        // (Let go by the room while away, and it's full now: after a few tries, over for this browser.)
        if (!this.welcomed && code === 'full' && ++this.fullsInRow >= MAX_FULL) return this.finish('full')
        return
      }
      default:
        return // (A type this app doesn't know yet.)
    }
    this.changed()
  }

  /** The connection went: tried again, a little later each time, unless the room is gone. [refused]:
   * the socket never opened (the relay refused it, or it wasn't reached). */
  private dropped(refused: boolean) {
    this.socket = null
    this.helloSent = false
    this.welcomed = false
    this.clearTimer('ping'); this.clearTimer('answer')
    const r = this.room
    if (!r || this.state?.ended !== null) return
    // (Another tab holds the party now: this one lets go, never reconnecting on its own.)
    if (!this.env.mayConnect()) return this.detach()
    if (refused) {
      this.refusals++
      if (this.refusals >= 2) this.probe(r)
    } else this.refusals = 0
    // (Past the party's longest life, or away longer than the room keeps anyone: it's over for this
    // browser, whatever the relay's address now answers. Away counts from when the link was lost;
    // before any welcome, from the connect.)
    const now = this.env.wall()
    if (this.lostAt === 0) this.lostAt = this.everWelcomed ? now : this.welcomedAt
    const life = isLive(this.state?.snap?.title) ? this.limits.liveLifeMs : this.limits.lifeMs
    if (now - r.since > life || now - this.lostAt > this.limits.awayMs) return this.finish('gone')
    if (this.state) this.state = { ...this.state, link: 'reconnecting' }
    this.changed()
    this.attempt++
    this.clearTimer('reconnect')
    this.timers.reconnect = this.env.setTimeout(() => { if (this.room === r && !this.socket) this.connect(r) }, backoff(this.attempt))
  }

  /** Whether room [r] is gone, asked of its relay: it answers its clock (so it's reached), and its code
   * isn't found, or is found for another room (a home relay restarted). At most once a minute. */
  private probe(r: Room) {
    const now = this.env.mono()
    if (now - this.probedAt < PROBE_MS) return
    this.probedAt = now
    this.roomGone(r).then(gone => { if (gone && this.room === r && this.state?.ended === null) this.finish('gone') })
  }

  /** Whether the relay says room [r] is open (and so answers rooms' states: its "not found" is believed
   * from then on); null when it doesn't say (an older relay, no answer). */
  private async roomOpen(r: { relay: string; roomId: string }): Promise<boolean | null> {
    const a = await relayFetch(this.env.fetch, `${r.relay}/v1/rooms/${r.roomId}/state`, 3000)
    let open = false
    try { open = a.status === 200 && JSON.parse(a.body).open === true } catch { /* not an answer */ }
    const known = this.stateRelays()
    if (open) {
      if (!known.has(r.relay)) { known.add(r.relay); this.set(KEYS.stateRelays, JSON.stringify([...known].slice(-20))) }
      return true
    }
    return a.status === 404 && known.has(r.relay) ? false : null
  }

  private stateRelays(): Set<string> {
    if (!this.stateAnswers) {
      let list: unknown = null
      try { list = JSON.parse(this.get(KEYS.stateRelays) ?? '[]') } catch { /* not ours */ }
      this.stateAnswers = new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [])
    }
    return this.stateAnswers
  }

  private async roomGone(r: { relay: string; roomId: string; code: string }): Promise<boolean> {
    if (await relayTime(this.env.fetch, r.relay) === null) return false
    const open = await this.roomOpen(r)
    if (open !== null) return !open
    const a = await relayFetch(this.env.fetch, `${r.relay}/v1/codes/${r.code}`, 3000)
    if (a.status === 404) return true
    if (a.status !== 200) return false
    try { return JSON.parse(a.body).roomId !== r.roomId } catch { return false }
  }

  private finish(reason: string) {
    const ws = this.socket
    const r = this.room
    this.socket = null
    this.stopAll()
    // (An End sent on the open socket: the socket waits a moment for the relay's "ended"; the host
    // token stays until the End has arrived.)
    if (ws && ws !== this.endSocket) this.closeQuietly(ws)
    if (r && !this.ending.has(r.roomId)) this.keepToken(r.roomId, null)
    this.room = null
    this.unconfirmedCmd = null
    this.heldPlay = null
    this.lastStatus = null
    this.lastCopies = null
    this.lastCopiesSet = null
    this.copiesTitle = null
    this.attempt = 0
    this.welcomed = false
    this.setStarted(null)
    this.set(KEYS.saved, null)
    if (this.state) this.state = { ...this.state, ended: reason, link: 'connected' }
    this.changed()
  }

  /** Leaving one party to start or join another: no "ended" for the screen. A party this browser hosts
   * is ended, not left without a host. */
  private leaveQuietly() {
    const r = this.room
    if (!r) return
    this.sendLast(this.state?.host ? 'end' : 'leave')
    const ws = this.socket
    this.socket = null
    this.stopAll()
    if (ws && ws !== this.endSocket) this.closeQuietly(ws)
    if (!this.ending.has(r.roomId)) this.keepToken(r.roomId, null)
    this.room = null
    this.attempt = 0
    this.lastStatus = null
    this.lastCopies = null
    this.lastCopiesSet = null
    this.copiesTitle = null
    this.unconfirmedCmd = null
    this.heldPlay = null
  }

  private closeQuietly(ws: Sock) {
    ws.onclose = null
    ws.onmessage = null
    try { ws.close(1000, 'bye') } catch { /* closed already */ }
  }

  private stopAll() {
    for (const k of Object.keys(this.timers) as (keyof typeof this.timers)[]) this.clearTimer(k)
    this.clockRetryFor = null
    this.clockAgainFor = null
  }

  private clearTimer(k: keyof typeof this.timers) {
    if (this.timers[k] !== null) this.env.clearTimeout(this.timers[k])
    this.timers[k] = null
  }

  /** On the current socket, once it has said hello (nothing goes before: a browser can't queue). */
  private send(text: string) {
    if (this.socket && this.helloSent) this.sendOn(this.socket, text)
  }

  private sendOn(ws: Sock, text: string) {
    try {
      ws.send(text)
      this.log('out', text)
    } catch { /* closing */ }
  }

  /** A last word (leave, end) that must reach the room even with no socket right now (reconnecting). */
  private sendLast(t: 'leave' | 'end') {
    const r = this.room
    if (!r) return
    const text = `{"t":"${t}"}`
    const ws = this.socket
    const open = !!ws && this.helloSent
    if (open) this.sendOn(ws!, text)
    // (An end must reach the room, or the others wait half an hour on a host who's gone: on short
    // connections of its own until the relay has it. Said on an open socket heard from lately, the
    // relay's "ended" comes back on it; if it doesn't in a moment, the short connections try.)
    if (t === 'end') {
      if (!r.hostToken) return
      const pending: PendingEnd = { relay: r.relay, roomId: r.roomId, code: r.code, hostToken: r.hostToken, since: this.env.wall() }
      this.set(KEYS.pendingEnd, JSON.stringify(pending))
      this.ending.add(r.roomId)
      if (open && this.env.mono() - this.heardAt < SILENT_MS) this.endOnMain(ws!, pending)
      else {
        if (ws) this.closeQuietly(ws)
        this.deliverEnd(pending)
      }
      return
    }
    // (A link quiet for longer than a ping may have died unnoticed: said on a short one too; the relay
    // takes a second leave as nothing.)
    if (open && this.env.mono() - this.heardAt < SILENT_MS) return
    this.sayOnce(r, text)
  }

  /** [text] on a short connection of its own to room [r]: hello, it, then closed. */
  private sayOnce(r: Room, text: string) {
    let ws: Sock
    try { ws = this.env.socket(roomSocket(r.relay, r.roomId)) } catch { return }
    const hello = JSON.stringify(this.hello(r))
    const give = this.env.setTimeout(() => this.closeQuietly(ws), 10_000)
    ws.onopen = () => {
      this.sendOn(ws, hello)
      this.sendOn(ws, text)
      this.env.clearTimeout(give)
      this.closeQuietly(ws)
    }
    ws.onmessage = ws.onclose = ws.onerror = null
  }

  /** The End said on the open socket: delivered when its "ended" comes back; else, after a moment (or
   * the socket closing first), on short connections. */
  private endOnMain(ws: Sock, p: PendingEnd) {
    let settled = false
    this.endSocket = ws
    const settle = (delivered: boolean) => {
      if (settled) return
      settled = true
      this.env.clearTimeout(wait)
      if (this.endSocket === ws) this.endSocket = null
      this.closeQuietly(ws)
      if (delivered) this.endDelivered(p)
      else this.deliverEnd(p)
    }
    ws.onmessage = e => {
      if (typeof e.data !== 'string') return
      this.log('in', e.data)
      try { if (JSON.parse(e.data).t === 'ended') settle(true) } catch { /* not JSON */ }
    }
    ws.onclose = () => settle(false)
    const wait = this.env.setTimeout(() => settle(false), END_MAIN_WAIT_MS)
  }

  private endDelivered(p: PendingEnd) {
    this.ending.delete(p.roomId)
    this.keepToken(p.roomId, null)
    try {
      const kept = JSON.parse(this.get(KEYS.pendingEnd) ?? 'null')
      if (!kept || kept.roomId === p.roomId) this.set(KEYS.pendingEnd, null)
    } catch { this.set(KEYS.pendingEnd, null) }
  }

  /** An End on short connections of its own (hello, then the end): tried again, quietly and a little
   * later each time, until the relay has it (it says "ended", or the room is found gone), for at most
   * [END_TRY_MS] from when it was pressed. */
  private deliverEnd(p: PendingEnd, tries = 0, refusals = 0) {
    if (this.env.wall() - p.since > END_TRY_MS) return this.endDelivered(p)
    this.ending.add(p.roomId)
    let settled = false
    let opened = false
    let ws: Sock | null = null
    const outcome = (done: boolean) => {
      if (settled) return
      settled = true
      this.env.clearTimeout(give)
      if (ws) this.closeQuietly(ws)
      if (done) return this.endDelivered(p)
      const refused = opened ? 0 : refusals + 1
      const again = () => this.env.setTimeout(() => this.deliverEnd(p, tries + 1, refused), endBackoff(tries))
      // (Refused twice in a row while the relay answers: is the room still there?)
      if (refused >= 2) this.roomGone(p).then(gone => (gone ? this.endDelivered(p) : again()))
      else again()
    }
    const give = this.env.setTimeout(() => outcome(false), END_TRY_EACH_MS)
    try { ws = this.env.socket(roomSocket(p.relay, p.roomId)) } catch { return void this.env.setTimeout(() => outcome(false), 0) }
    const sock = ws
    sock.onopen = () => {
      opened = true
      this.sendOn(sock, JSON.stringify(this.hello({ hostToken: p.hostToken })))
      this.sendOn(sock, '{"t":"end"}')
    }
    sock.onmessage = e => {
      if (typeof e.data !== 'string') return
      this.log('in', e.data)
      try { if (JSON.parse(e.data).t === 'ended') outcome(true) } catch { /* not JSON */ }
    }
    sock.onclose = () => outcome(false)
    sock.onerror = () => {}
  }

  /** An End that hadn't reached the relay when the page last closed: tried again now. */
  resumeEnd() {
    try {
      const p = JSON.parse(this.get(KEYS.pendingEnd) ?? 'null') as PendingEnd | null
      if (!p || typeof p.relay !== 'string' || relayHome(p.relay) === null || typeof p.hostToken !== 'string') return this.set(KEYS.pendingEnd, null)
      if (this.ending.has(p.roomId)) return
      this.deliverEnd(p)
    } catch { this.set(KEYS.pendingEnd, null) }
  }

  // ---------- Keeping the link alive ----------

  private schedulePing() {
    this.clearTimer('ping')
    this.timers.ping = this.env.setTimeout(() => this.pingNow(), PING_MS)
  }

  private pingNow(answerMs = PING_ANSWER_MS) {
    const ws = this.socket
    if (!ws) return
    this.clock.checkSleep()
    if (this.helloSent) {
      this.sendOn(ws, PING)
      this.pingAt = this.env.mono()
      this.clearTimer('answer')
      // (No answer to the ping, nothing heard at all: the link died unnoticed.)
      this.timers.answer = this.env.setTimeout(() => this.watchdog(answerMs), answerMs)
    }
    this.schedulePing()
  }

  /** The link is taken as dead when a ping sent a while ago has had no answer (nothing heard since). */
  private watchdog(answerMs = PING_ANSWER_MS): boolean {
    const ws = this.socket
    if (!ws || !this.helloSent || this.pingAt === 0) return false
    const now = this.env.mono()
    if (this.heardAt >= this.pingAt || now - this.pingAt < answerMs) return false
    this.closeQuietly(ws)
    this.dropped(false)
    return true
  }

  /** The page is back (shown again, back online, restored from the back-forward cache): a sleep drops
   * the clock; a link that died meanwhile is found now (a link quiet for a while is pinged, and given a
   * moment to answer); one reconnecting tries again at once (at most every 10 s). */
  wake() {
    const r = this.room
    if (!r || this.state?.ended !== null) return
    if (!this.env.mayConnect()) return this.detach()
    this.clock.checkSleep()
    if (this.watchdog()) return
    const now = this.env.mono()
    if (this.socket) {
      if (this.helloSent && now - this.heardAt > SILENT_MS) this.pingNow(WAKE_ANSWER_MS)
      if (this.clock.offset === null) this.measureSoon(r)
      return
    }
    if (now - this.nowAgainAt < NOW_AGAIN_MS) return
    this.nowAgainAt = now
    this.clearTimer('reconnect')
    this.connect(r)
  }

  // ---------- The relay's clock ----------

  /** Relay time now, once the clock has been measured (and not since a sleep). */
  relayNow(): number | null { return this.clock.relayNow() }

  /** Five quick asks, one after another, the fastest kept; null if none came back. */
  private async measureClock(relay: string): Promise<Measure | null> {
    const samples: Sample[] = []
    for (let i = 0; i < 5; i++) {
      const sent = this.env.mono()
      const now = await relayTime(this.env.fetch, relay, 3000)
      if (now !== null) samples.push({ sent, relayNow: now, received: this.env.mono() })
    }
    return measure(samples)
  }

  private takeClock(m: Measure, fresh: boolean, retries = true) {
    const had = this.clock.offset !== null
    if (this.clock.take(m, fresh)) this.changed()
    // (A playing command made before the clock was known goes now.)
    if (!had && this.clock.offset !== null && this.heldPlay) this.command(this.heldPlay)
    // (A few more asks after a slow one; the asks themselves don't start new rounds.)
    const r = this.room
    if (retries && r && this.clock.rtt > GOOD_RTT_MS) this.retryClock(r, 3)
  }

  /** The clock was dropped (a sleep): asked again now. */
  private measureSoon(r: Room) {
    this.measureClock(r.relay).then(m => {
      if (this.room !== r) return
      if (m) this.takeClock(m, false)
      if (this.clock.offset === null) this.retryClock(r, Infinity)
    })
  }

  /** Asks the relay's clock again in a while: until there's one ([tries] unlimited), or a few times for
   * a faster answer. One at a time. */
  private retryClock(r: Room, tries: number) {
    if (this.clockRetryFor === r || tries <= 0) return
    this.clockRetryFor = r
    this.timers.clockRetry = this.env.setTimeout(() => {
      if (this.clockRetryFor === r) this.clockRetryFor = null
      if (this.room !== r || (this.clock.offset !== null && this.clock.rtt <= GOOD_RTT_MS)) return
      this.measureClock(r.relay).then(m => {
        if (this.room !== r) return
        if (m) this.takeClock(m, false, false)
        if (this.clock.offset === null) this.retryClock(r, Infinity)
        else if (this.clock.rtt > GOOD_RTT_MS && tries > 1) this.retryClock(r, tries - 1)
      })
    }, this.clock.offset === null ? 5000 : 20_000)
  }

  /** Asks the clock again in 20 minutes, quietly, while in room [r]: a closer answer replaces it. */
  private clockAgainLater(r: Room) {
    if (this.clockAgainFor === r) return
    this.clockAgainFor = r
    this.timers.clockAgain = this.env.setTimeout(() => {
      if (this.clockAgainFor === r) this.clockAgainFor = null
      if (this.room !== r || this.state?.ended !== null) return
      this.measureClock(r.relay).then(m => {
        if (this.room !== r) return
        if (m) this.takeClock(m, true, false)
        this.clockAgainLater(r)
      })
    }, CLOCK_AGAIN_MS)
  }

  private changed() { this.onChange() }

  private log(dir: 'in' | 'out' | 'http', text: string) { this.env.log?.(dir, redact(text)) }
}

const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)
