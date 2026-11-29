// The watch party for one app (the web app's party/store.ts, the Samsung/LG app's tv/src/party/store.ts): the
// hub (party/hub.ts) set up with the page's storage, sockets and timers, the room's check, the party's film,
// and what the screens use. What differs between the apps comes in as [PartyDeps].

import { useSyncExternalStore } from 'react'
import type { Facts, PlayAnswer } from './check'
import type { Sock, State } from './client'
import type { PartyLink } from './filmPlayer'
import { createHub, type Hub, type HubEnv, type PartyNow } from './hub'
import { PartyError, ticketOf, ticketProblem, type Problem, type Ticket } from './relayHttp'
import { choices, RoomCheck } from './roomCheck'
import type { Settings } from './settings'
import type { Channel } from './tabs'
import { PartyWatcher, START_TAIL } from './watcher'
import { isLive } from './wire'
import { closeWhenOver } from '../pressed'

type Json = Record<string, unknown>
type Storage = { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }

export type PartyDeps = {
  storage: Storage
  /** An app with one page (the TV app): no tabs to elect. */
  oneTab?: boolean
  /** A party picked up at the app's start is news again (the Android TV's memory of the start seen doesn't
   * outlive the app: its room opens again). Else (a browser's reload) what it's on was seen already. */
  newsOnRejoin?: boolean
  /** "web/<build>", "webos/<build>", "tizen/<build>". */
  client: string
  /** The profile watching now: its name and picture for its seat. */
  identity: () => { name: string; avatar: string }
  joined: () => boolean
  signedIn: () => boolean
  visible: () => boolean
  settings: () => Settings | null
  setSummary: HubEnv['setSummary']
  setNow?: (n: PartyNow) => void
  refreshParty: () => void
  /** The server's ticket answer; an error answer thrown as one [httpError] can read. */
  ticketCall: (signal: AbortSignal) => Promise<unknown>
  /** An error answer's status and code (null: not an answer: no connection). */
  httpError: (e: unknown) => { status: number; error: string | null } | null
  /** The server's play answer for a title (the one the player uses). */
  lookup: (type: string, id: string, signal: AbortSignal, again?: { token: string; pending: number }) => Promise<PlayAnswer>
  /** What this app can play, in which languages. */
  facts: () => Facts
  /** The party's own screen is open (it says the start and end itself). */
  onPartyScreen: () => boolean
  /** The host started (a guest elsewhere is taken to the room, or told); the party ended (told). */
  started: (words: string) => void
  told: (words: string) => void
  /** In a party: what its players may need, fetched ahead. */
  prefetch: () => void
}

const DEBUG_KEY = 'nightcap.party.debug'
/** The host's choices for the party's title (its language, Match my copy), kept across a reload. */
const CHOICES_KEY = 'nightcap.party.choices'
/** The title the watcher last saw started, for its room (a reload compares with it). */
const OPEN_SEEN_KEY = 'nightcap.party.openSeen'
/** The server's ticket may take a while: a server asleep in the cloud wakes first. */
const TICKET_MS = 20_000

export type Party = ReturnType<typeof createParty>

export function createParty(deps: PartyDeps) {
  const storage = deps.storage
  const watcher = new PartyWatcher({ get: () => storage.getItem(OPEN_SEEN_KEY), set: v => (v === null ? storage.removeItem(OPEN_SEEN_KEY) : storage.setItem(OPEN_SEEN_KEY, v)) })

  // ---------- The debug log (off unless switched on: localStorage nightcap.party.debug = 1) ----------
  const ring: string[] = []
  const debugOn = () => storage.getItem(DEBUG_KEY) === '1'
  function log(dir: string, text: string) {
    if (!debugOn()) return
    const line = `${new Date().toISOString()} ${dir} ${text}`
    ring.push(line)
    if (ring.length > 2000) ring.shift()
    console.debug('[party]', line)
  }
  /** The debug log so far (tokens taken out), for a bug report or a recording. */
  const debugLog = () => ring.join('\n')

  let hub: Hub

  /** A ticket from this device's own server. No answer from it: its words (offline, or the server), never
   * the relay's. */
  async function ticket(signal: AbortSignal): Promise<Ticket> {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), TICKET_MS)
    const cancel = () => ctl.abort()
    signal.addEventListener('abort', cancel, { once: true })
    let answer: unknown
    try {
      answer = await deps.ticketCall(ctl.signal)
    } catch (e) {
      if (signal.aborted) throw new PartyError('CANCELLED')
      const h = deps.httpError(e)
      if (h) throw new PartyError(ticketProblem(h.status, h.error))
      throw new PartyError(navigator.onLine === false ? 'OFFLINE' : 'SERVER')
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
    }
    const t = ticketOf(answer)
    if (!t) throw new PartyError('SERVER')
    log('http', 'ticket for ' + t.relay.url)
    return t
  }

  /** Sets the party up (once, as its code loads). [port]: the tabs' channel (none for a one-page app). */
  function boot(port: Channel | null) {
    hub = createHub({
      storage,
      channel: port,
      random: Math.random,
      fetch: (...a) => fetch(...a),
      socket: url => new WebSocket(url) as unknown as Sock,
      setTimeout: (f, ms) => setTimeout(f, ms),
      clearTimeout: t => clearTimeout(t as ReturnType<typeof setTimeout>),
      mono: () => performance.now(),
      wall: () => Date.now(),
      online: () => navigator.onLine !== false,
      randomBytes: n => crypto.getRandomValues(new Uint8Array(n)),
      // (The profile watching now: after a switch, the next hello carries its name and picture.)
      identity: deps.identity,
      client: deps.client,
      log,
      joined: deps.joined,
      signedIn: deps.signedIn,
      visible: deps.visible,
      settings: deps.settings,
      ticket,
      setSummary: deps.setSummary,
      setNow: deps.setNow,
      rejoined: () => { if (!deps.newsOnRejoin) watcher.quiet() },
      refreshParty: deps.refreshParty,
      oneTab: deps.oneTab,
    })
    addEventListener('pagehide', e => { if (!(e as PageTransitionEvent).persisted) hub.pagehide() })
    // The rest of the app is told of the party's start and end; the room's check follows the party.
    // (The party over, or left, or gone to another tab: its sound is closed, so the device's audio is free.)
    const soundFollows = closeWhenOver()
    hub.subscribe(() => {
      const st = hub.peek().state
      soundFollows(!!st && st.ended === null)
      room.follow(st)
      film.follow(st)
      const words = watcher.changed(st, deps.onPartyScreen() || playerOn > 0, hub.client.roomId)
      // (The host started: a guest browsing is taken to the room (which opens the film), as on a TV; one in
      // a player, or busy with something, is told.)
      if (words && words.endsWith(START_TAIL)) deps.started(words)
      else if (words) deps.told(words)
      if (hub.peek().where === 'mine' && st && st.ended === null) prefetchOnce()
    })
    if (debugOn()) (window as unknown as Record<string, unknown>).nightcapParty = { start, debugLog }
    hub.boot()
  }

  let prefetched = false
  function prefetchOnce() {
    if (prefetched) return
    prefetched = true
    deps.prefetch()
  }

  // ---------- What the screens do ----------
  const peek = () => hub.peek()
  const subscribe = (l: () => void) => hub.subscribe(l)
  const useParty = () => useSyncExternalStore(subscribe, peek)
  const start = () => hub.start()
  const status = (s: Json) => hub.status(s)
  const copies = (title: string, list: unknown[]) => hub.copies(title, list)

  // ---------- The room's check, and Watch together ----------

  /** Party film players on the page (the room's check says nothing over one; the end is said by it). */
  let playerOn = 0
  const roomListeners = new Set<() => void>()
  /** The room's check and the host's version (one for the page: kept while the room is left and opened again). */
  const room = new RoomCheck({
    status, copies,
    command: c => hub.command(c),
    pendingTitle: () => hub.client.pendingTitle,
    state: () => hub.client.state,
    roomId: () => hub.client.roomId,
    kept: { get: () => storage.getItem(CHOICES_KEY), set: v => (v === null ? storage.removeItem(CHOICES_KEY) : storage.setItem(CHOICES_KEY, v)) },
    lookup: deps.lookup,
    facts: deps.facts,
    now: () => performance.now(),
    // (Never over the party's player's own status.)
    mayReport: () => playerOn === 0,
    onChange: () => roomListeners.forEach(l => l()),
  })

  /** A title picked in the party this device hosts (Watch together): the room checks it afresh. An episode
   * picked keeps the show's poster from the title it came from. */
  function pickTitle(title: Json) {
    const snap = hub.client.state?.snap
    const same = (a: unknown, b: unknown) => typeof a === 'string' && typeof b === 'string' && a.split(':')[0] === b.split(':')[0]
    const t = { ...title }
    if (t.poster == null && snap && same(snap.title.id, t.id) && typeof snap.title.poster === 'string' && snap.title.poster && snap.title.poster !== 'null') {
      t.poster = snap.title.poster
    }
    choices.freshPick = true
    return hub.command({ title: t, pick: null, playing: false, pos: 0, open: false })
  }

  // ---------- The party's film ----------

  /** The party as the film player follows it (party/filmPlayer.ts). */
  function filmLink(): PartyLink {
    const c = hub.client
    return {
      state: () => c.state,
      relayNow: () => c.relayNow(),
      command: cmd => c.command(cmd),
      status: st => c.status(st),
      startedTitle: () => c.startedTitle,
      setStarted: id => c.markStarted(id),
      droppedCmds: () => c.droppedCmds,
      timings: () => {
        const t = c.timings ?? deps.settings()?.timings
        return { jumpWaitMs: t?.jumpWaitMs ?? 6000, countdownMs: t?.countdownMs ?? 3000, stallWaitMs: t?.stallWaitMs ?? 20_000, behindMs: t?.behindMs ?? 3000 }
      },
      subscribe,
      log: text => log('sync', text),
    }
  }

  /** Opening the party's film from the room: once per start (a later Start opens it again), and a second
   * open within 3 s is the same one (PartyActivity openedFor / openedAt). */
  const film = {
    openedFor: null as string | null,
    openedAt: -Infinity,
    /** Not started (picked again, or its start taken back): the next Start opens it again. */
    follow(st: State | null) {
      if (!st || st.ended !== null || (st.snap && !st.snap.open && !st.snap.playing)) this.openedFor = null
    },
    /** Whether to open the player for [id] now (and it's counted as opened). */
    open(id: string): boolean {
      const now = performance.now()
      if (now - this.openedAt < 3_000) return false
      this.openedAt = now
      this.openedFor = id
      return true
    },
  }

  return {
    boot, debugLog, log,
    /** What the screens show now (outside React), and in React; the client's changes. */
    peek, useParty, subscribe,
    wake: () => hub.wake(),
    join: (code: string) => hub.join(code),
    start,
    cancelJoin: () => hub.cancelJoin(),
    cancelStart: () => hub.cancelStart(),
    leave: () => hub.leave(),
    end: () => hub.end(),
    forget: () => hub.forget(),
    command: (c: Parameters<Hub['command']>[0]) => hub.command(c),
    status, copies,
    signOut: () => hub.signOut(),
    ready: () => hub.whenReady(),
    /** Why a start or join failed. */
    problemOf: (e: unknown): Problem => (e instanceof PartyError ? e.problem : 'OFFLINE'),
    room,
    /** Called when the room's check changes (its answer came, the version was picked). */
    onRoomChange: (l: () => void) => { roomListeners.add(l); return () => { roomListeners.delete(l) } },
    /** This device's files worked out again (a kind of file found readable here, or not). */
    refreshCopies: () => { const st = hub?.client.state; if (st) room.refreshCopies(st) },
    pickTitle,
    /** Hosting a film's party (never a live channel's). */
    hostsFilmParty: () => {
      const st = hub.client.state
      return !!st && st.ended === null && st.host && !isLive(st.snap?.title)
    },
    markPlayer: () => { playerOn++; return () => { playerOn-- } },
    /** How long the host's Start says "still finding a good match" (the party's timings, else a minute). */
    goodMatchMs: () => hub?.client.timings?.goodMatchMs ?? 60_000,
    filmLink, film,
  }
}
