// Test helpers for the party's rules (used by the *.test.ts files only): a clock with timers, sockets
// and relays that do what each test says, and tabs sharing one storage and channel.

import type { ClientEnv, Sock } from './client'

/** A steady clock and wall clock, and timers run by [advance]. [sleep] moves only the wall clock (a
 * computer asleep, as a browser's performance.now() may see it). */
export class FakeTime {
  mono = 1000
  wall = 1_700_000_000_000
  private seq = 0
  private timers: { id: number; at: number; f: () => void }[] = []
  setTimeout = (f: () => void, ms: number) => { const id = ++this.seq; this.timers.push({ id, at: this.mono + Math.max(0, ms), f }); return id }
  clearTimeout = (id: unknown) => { this.timers = this.timers.filter(t => t.id !== id) }
  /** Moves both clocks on, running every timer due (in order), with promises settled in between. */
  async advance(ms: number) {
    const end = this.mono + ms
    for (;;) {
      await flush()
      const next = this.timers.filter(t => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0]
      if (!next) break
      this.wall += next.at - this.mono
      this.mono = next.at
      this.timers = this.timers.filter(t => t !== next)
      next.f()
    }
    this.wall += end - this.mono
    this.mono = end
    await flush()
  }
  sleep(ms: number) { this.wall += ms }
  pending() { return this.timers.length }
}

/** Lets every promise waiting settle. */
export const flush = async () => { for (let i = 0; i < 12; i++) await new Promise<void>(done => setTimeout(done, 0)) }

export class FakeSocket implements Sock {
  readyState = 0
  sent: string[] = []
  closed = false
  onopen: ((e: unknown) => void) | null = null
  onmessage: ((e: { data: unknown }) => void) | null = null
  onclose: ((e: unknown) => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  url: string
  constructor(url: string) { this.url = url }
  send(text: string) {
    if (this.readyState !== 1) throw new Error('InvalidStateError: send before open')
    this.sent.push(text)
  }
  close() { if (!this.closed) { this.closed = true; this.readyState = 3 } }
  /** The relay took it. */
  open() { this.readyState = 1; this.onopen?.({}) }
  /** A message from the relay. */
  recv(m: unknown) { this.onmessage?.({ data: typeof m === 'string' ? m : JSON.stringify(m) }) }
  /** The relay closed it, or (never opened) refused it. */
  drop() { this.readyState = 3; this.closed = true; this.onclose?.({}) }
  json() { return this.sent.map(s => JSON.parse(s)) }
}

export type Route = (url: string, init?: RequestInit) => { status: number; body: unknown } | 'none'

/** A relay (and anything else fetched) answering by [route]; 'none': no answer. */
export function fakeFetch(route: Route) {
  const calls: string[] = []
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push(`${init?.method ?? 'GET'} ${url}`)
    const a = route(url, init)
    if (a === 'none') throw new TypeError('Failed to fetch')
    return new Response(typeof a.body === 'string' ? a.body : JSON.stringify(a.body), { status: a.status })
  }) as typeof fetch
  return { f, calls }
}

export const memoryStorage = () => {
  const m = new Map<string, string>()
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m }
}

export const ROOM = '0123456789abcdef0123456789abcdef'
export const RELAY = 'https://party.example.com'
export const TIMINGS = { countdownMs: 3000, jumpWaitMs: 6000, stallWaitMs: 20_000, behindMs: 3000, joinGiveUpMs: 45_000, goodMatchMs: 60_000 }
export const SETTINGS = { host: { url: RELAY, name: 'Ours', home: false, relayId: 'r1' }, join: [], timings: TIMINGS }

/** A relay that has room [ROOM] under code 123456, says its clock, and makes rooms. */
export const relayRoute = (over: Partial<Record<'codes' | 'time' | 'rooms', { status: number; body: unknown } | 'none'>> = {}): Route => url => {
  if (url.endsWith('/v1/time')) return over.time ?? { status: 200, body: { now: 5_000_000 } }
  if (url.includes('/v1/codes/')) return over.codes ?? { status: 200, body: { roomId: ROOM } }
  if (url.endsWith('/v1/rooms')) return over.rooms ?? { status: 201, body: { roomId: ROOM, hostToken: 'secret-token', code: '123456' } }
  return { status: 404, body: { error: 'not_found' } }
}

/** A client's surroundings, every part replaceable. */
export function fakeEnv(time: FakeTime, route: Route, over: Partial<ClientEnv> = {}) {
  const sockets: FakeSocket[] = []
  const fetcher = fakeFetch(route)
  const holder = { holds: true }
  const env: ClientEnv = {
    storage: memoryStorage(),
    fetch: fetcher.f,
    socket: url => { const s = new FakeSocket(url); sockets.push(s); return s },
    setTimeout: time.setTimeout,
    clearTimeout: time.clearTimeout,
    mono: () => time.mono,
    wall: () => time.wall,
    online: () => true,
    randomBytes: n => new Uint8Array(n).map((_, i) => i * 7),
    identity: () => ({ name: 'Sam', avatar: 'fox' }),
    client: 'web/test',
    mayConnect: () => holder.holds,
    ...over,
  }
  return { env, sockets, calls: fetcher.calls, holder }
}
