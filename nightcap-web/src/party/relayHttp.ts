// Asking party relays (and reading the server's ticket): the answers read as the TV reads them
// (Party.kt PartyAnswers), and the requests themselves. Relay requests never go through api.ts: they
// carry nothing of Nightcap's (no device key, no profile), no cookie, no referrer, and never follow a
// redirect (a relay can't send this browser on to an address the check wouldn't allow).

import { relayOf, type Relay } from './settings'

/** Why a party couldn't start or be joined (Party.Problem). */
export type Problem = 'NO_PARTIES' | 'NOT_FOUND' | 'BUSY' | 'OFFLINE' | 'UNREACHABLE' | 'CANCELLED' | 'TOO_MANY' | 'WRONG_CODES' | 'SERVER'

export class PartyError extends Error {
  problem: Problem
  constructor(problem: Problem) { super(problem); this.problem = problem }
}

const ROOM_ID = /^[0-9a-f]{32}$/
const CODE = /^[0-9]{6}$/

const parse = (body: string): Record<string, unknown> | null => {
  try {
    const o = JSON.parse(body)
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null
  } catch { return null }
}
const errorOf = (body: string) => { const e = parse(body)?.error; return typeof e === 'string' ? e : null }

// ---------- Answers (pure) ----------

export type Ticket = { ticket: string; expiresAt: number; relay: Relay }

/** The server's ticket answer; null when it isn't one (or its relay fails the check). */
export function ticketOf(o: unknown): Ticket | null {
  if (!o || typeof o !== 'object') return null
  const r = o as Record<string, unknown>
  const ticket = typeof r.ticket === 'string' ? r.ticket : ''
  // (Printable, with no spaces: it goes in a header as it is.)
  if (!ticket || !/^[!-~]+$/.test(ticket)) return null
  const relay = relayOf(r.relay)
  if (!relay) return null
  return { ticket, expiresAt: typeof r.expiresAt === 'number' ? r.expiresAt : 0, relay }
}

/** Why the server gave no ticket. */
export function ticketProblem(status: number, error: string | null): Problem {
  // (Checked before any other 503: this one doesn't pass by itself.)
  if (error === 'not_setup') return 'NO_PARTIES'
  if (status === 429) return 'TOO_MANY'
  if (status === 503) return 'BUSY'
  return 'SERVER'
}

export type Made = { roomId: string; code: string; hostToken: string }

/** The relay's new room; null when the answer isn't one. */
export function roomOf(body: string): Made | null {
  const o = parse(body)
  if (!o) return null
  const { roomId, code, hostToken } = o
  if (typeof roomId !== 'string' || !ROOM_ID.test(roomId)) return null
  if (typeof code !== 'string' || !CODE.test(code)) return null
  if (typeof hostToken !== 'string' || !hostToken.trim()) return null
  return { roomId, code, hostToken }
}

/** Why the relay made no room. */
export function roomProblem(status: number, body: string): Problem {
  switch (errorOf(body)) {
    // (The relay makes no rooms: its setup, not this server's.)
    case 'not_setup': return 'SERVER'
    case 'too_many': return 'TOO_MANY'
    case 'busy': return 'BUSY'
    // (A ticket refused (a clock off, or the setup's ids not matching), a bad setting, something unexpected.)
    case 'ticket': case 'ticket_time': case 'settings': case 'failed': return 'SERVER'
    // (Not the relay's words: a tunnel or proxy in front of a relay that isn't answering.)
    case null: return status >= 500 ? 'UNREACHABLE' : status === 429 ? 'TOO_MANY' : 'SERVER'
    default: return status === 429 ? 'TOO_MANY' : status === 503 ? 'BUSY' : 'SERVER'
  }
}

/** One relay's answer to a code. */
export type Lookup = { kind: 'found'; roomId: string } | { kind: 'notFound' | 'tooMany' | 'busy' | 'failed' | 'noAnswer' }

export function lookupOf(status: number, body: string): Lookup {
  const error = errorOf(body)
  if (status === 200) {
    const id = parse(body)?.roomId
    // (An answer that isn't a room is ignored: as not there.)
    return typeof id === 'string' && ROOM_ID.test(id) ? { kind: 'found', roomId: id } : { kind: 'notFound' }
  }
  if (status === 404) return { kind: 'notFound' }
  if (status === 429) return { kind: error === 'busy' ? 'busy' : 'tooMany' }
  if (error === null && status >= 500) return { kind: 'noAnswer' }
  return { kind: 'failed' }
}

export type Decision = { kind: 'join'; index: number; roomId: string } | { kind: 'wait' } | { kind: 'fail'; problem: Problem | null }

/** What to do with the answers [arrived] so far (relay index, answer; in the order they came) from
 * [total] relays: the first that has the room is joined. A fail with no problem: no relay answered,
 * this browser's own connection says why. */
export function decide(arrived: [number, Lookup][], total: number): Decision {
  const found = arrived.find(([, l]) => l.kind === 'found')
  if (found) return { kind: 'join', index: found[0], roomId: (found[1] as { roomId: string }).roomId }
  if (arrived.length < total) return { kind: 'wait' }
  const all = arrived.map(([, l]) => l.kind)
  if (all.includes('tooMany')) return { kind: 'fail', problem: 'WRONG_CODES' }
  if (all.includes('busy')) return { kind: 'fail', problem: 'BUSY' }
  if (all.every(k => k === 'noAnswer')) return { kind: 'fail', problem: null }
  if (all.includes('failed')) return { kind: 'fail', problem: 'SERVER' }
  // (Not on the relays that answered, the rest silent: most often the host's relay has moved (a quick
  // tunnel started again), which the not-found words help with.)
  return { kind: 'fail', problem: 'NOT_FOUND' }
}

// ---------- Requests ----------

export type Fetch = typeof fetch

/** A relay request: no credentials, nothing cached, no referrer, no redirects; given up after [ms]
 * or when [signal] aborts. The answer's status and text (status 0: no answer). */
export async function relayFetch(f: Fetch, url: string, ms: number, init: RequestInit = {}, signal?: AbortSignal):
    Promise<{ status: number; body: string }> {
  const ctl = new AbortController()
  const stop = () => ctl.abort()
  const timer = setTimeout(stop, ms)
  signal?.addEventListener('abort', stop, { once: true })
  try {
    const res = await f(url, { ...init, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: ctl.signal })
    return { status: res.status, body: await res.text() }
  } catch {
    // (Not reached, refused by the page (an http relay on an https page), timed out, or cancelled.)
    return { status: 0, body: '' }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
}

/** The relay's clock (relay ms), or null without an answer. */
export async function relayTime(f: Fetch, relay: string, ms = 3000, signal?: AbortSignal): Promise<number | null> {
  const r = await relayFetch(f, `${relay}/v1/time`, ms, {}, signal)
  const now = r.status === 200 ? parse(r.body)?.now : null
  return typeof now === 'number' && Number.isFinite(now) ? now : null
}

/** One relay's answer to [code] (3 s each, as on the TV). */
export async function lookupCode(f: Fetch, relay: string, code: string, signal?: AbortSignal): Promise<Lookup> {
  const r = await relayFetch(f, `${relay}/v1/codes/${code}`, 3000, {}, signal)
  return r.status === 0 ? { kind: 'noAnswer' } : lookupOf(r.status, r.body)
}

/** A room made with [ticket] (10 s, as on the TV). */
export async function createRoom(f: Fetch, relay: string, ticket: string, signal?: AbortSignal): Promise<Made> {
  const r = await relayFetch(f, `${relay}/v1/rooms`, 10_000, { method: 'POST', headers: { Authorization: `Bearer ${ticket}` } }, signal)
  if (signal?.aborted) throw new PartyError('CANCELLED')
  if (r.status === 0) throw new PartyError('UNREACHABLE')
  if (r.status < 200 || r.status > 299) throw new PartyError(roomProblem(r.status, r.body))
  const made = roomOf(r.body)
  if (!made) throw new PartyError('SERVER')
  return made
}

/** The room's socket address: wss for an https relay, ws for a home (http) one. */
export const roomSocket = (relay: string, roomId: string) =>
  (relay.startsWith('http://') ? 'ws://' + relay.slice(7) : 'wss://' + relay.slice(8)) + `/v1/rooms/${roomId}`
