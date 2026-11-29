import { describe, expect, it } from 'vitest'
import { backoff, endBackoff, KEYS, PartyClient, redact } from './client'
import { PartyError } from './relayHttp'
import { FakeTime, fakeEnv, flush, relayRoute, RELAY, ROOM, SETTINGS, type Route } from './testkit'

// The party client's rules, as the TV's (Party.kt), with a browser's own where it can't do the same.

const welcome = (over: Record<string, unknown> = {}) => ({
  t: 'welcome', you: 'm2', host: false, n: 0, snap: null, now: 1,
  members: [{ id: 'm1', name: 'Host', host: true, here: true, avatar: 'fox' }, { id: 'm2', name: 'Sam', host: false, here: true }],
  limits: { maxPeople: 10, lifeMs: 6 * 3600_000, liveLifeMs: 12 * 3600_000, awayMs: 30 * 60_000 }, ...over,
})
const ticket = async () => ({ ticket: 'v1.k.r.1.h.n.sig', expiresAt: 1, relay: { url: RELAY, name: 'Ours', home: false, relayId: 'r1' } })

async function joined(route: Route = relayRoute(), over = {}) {
  const time = new FakeTime()
  const f = fakeEnv(time, route, over)
  const c = new PartyClient(f.env)
  await c.join('123456', SETTINGS)
  await time.advance(0)
  return { time, c, ...f }
}
async function welcomed(over: Record<string, unknown> = {}) {
  const j = await joined()
  const ws = j.sockets[0]
  ws.open()
  ws.recv(welcome(over))
  return { ...j, ws }
}
async function hosting() {
  const time = new FakeTime()
  const f = fakeEnv(time, relayRoute())
  const c = new PartyClient(f.env)
  expect(await c.start(SETTINGS, ticket)).toBe('123456')
  await time.advance(0)
  const ws = f.sockets[0]
  ws.open()
  ws.recv(welcome({ you: 'm1', host: true, members: [{ id: 'm1', name: 'Sam', host: true, here: true }] }))
  return { time, c, ws, ...f }
}

describe('joining', () => {
  it('asks the code, then the clock, then opens the socket and says hello on open', async () => {
    const { calls, sockets, c } = await joined()
    expect(calls[0]).toBe(`GET ${RELAY}/v1/codes/123456`)
    expect(calls.filter(x => x.endsWith('/v1/time')).length).toBe(5)
    expect(sockets.length).toBe(1)
    expect(sockets[0].url).toBe(`wss://party.example.com/v1/rooms/${ROOM}`)
    expect(sockets[0].sent).toEqual([])
    expect(c.state).toMatchObject({ code: '123456', host: false, link: 'connecting' })
    sockets[0].open()
    expect(sockets[0].json()).toEqual([{ t: 'hello', proto: 1, client: 'web/test', session: c.session, name: 'Sam', avatar: 'fox' }])
    expect(c.session).toMatch(/^[a-z0-9]{24}$/)
  })
  it('a code nowhere says why; a bad code is refused without asking', async () => {
    const time = new FakeTime()
    const f = fakeEnv(time, relayRoute({ codes: { status: 404, body: { error: 'not_found' } } }))
    const c = new PartyClient(f.env)
    await expect(c.join('123456', SETTINGS)).rejects.toEqual(new PartyError('NOT_FOUND'))
    await expect(c.join('12345', SETTINGS)).rejects.toEqual(new PartyError('NOT_FOUND'))
    await expect(c.join('123456', { ...SETTINGS, host: null })).rejects.toEqual(new PartyError('NO_PARTIES'))
    const g = fakeEnv(time, () => 'none', { online: () => false })
    await expect(new PartyClient(g.env).join('123456', SETTINGS)).rejects.toEqual(new PartyError('OFFLINE'))
  })
  it('the welcome connects; members in the relay’s order; a returning member moves to the end', async () => {
    const { c, ws } = await welcomed()
    expect(c.state).toMatchObject({ link: 'connected', me: 'm2', hostHere: true })
    ws.recv({ t: 'joined', member: { id: 'm3', name: 'Ann', host: false, here: true } })
    ws.recv({ t: 'away', id: 'm2' })
    ws.recv({ t: 'joined', member: { id: 'm1', name: 'Host', host: true, here: true } })
    expect(c.state!.members.map(m => m.id)).toEqual(['m2', 'm3', 'm1'])
    expect(c.state!.members[0].here).toBe(false)
    ws.recv({ t: 'left', id: 'm3' })
    expect(c.state!.members.map(m => m.id)).toEqual(['m2', 'm1'])
  })
})

describe('nothing before the welcome but leave and end', () => {
  it('status and copies wait for the welcome, then go', async () => {
    const { c, sockets } = await joined()
    const ws = sockets[0]
    ws.open()
    c.status({ ready: false, title: 'tt1', copy: 'checking' })
    c.copies('tt1', [])
    expect(ws.json().map(m => m.t)).toEqual(['hello'])
    ws.recv(welcome())
    expect(ws.json().map(m => m.t)).toEqual(['hello', 'status', 'copies'])
  })
  it('copies go again only when the files changed (not their order), at most 20 times a title', async () => {
    const { c, ws } = await welcomed()
    const sent = () => ws.json().filter(m => m.t === 'copies')
    c.copies('tt1', ['a|1080p|en|2|'])
    c.copies('tt1', ['a|1080p|en|2|'])
    expect(sent()).toHaveLength(1)
    // (Another order of the same files: not sent.)
    c.copies('tt1', ['a|1080p|en|2|', 'b|4K|en|1|'])
    c.copies('tt1', ['b|4K|en|1|', 'a|1080p|en|2|'])
    expect(sent()).toHaveLength(2)
    for (let i = 0; i < 30; i++) c.copies('tt1', [`f${i}|1080p|en|2|`])
    expect(sent()).toHaveLength(20)
    // (Another title: counted afresh.)
    c.copies('tt2', ['a|1080p|en|2|'])
    expect(sent()).toHaveLength(21)
    expect(sent().at(-1)!.copies).toEqual({ title: 'tt2', list: ['a|1080p|en|2|'] })
  })
  it('a host command waits for the welcome; a leave goes behind the hello', async () => {
    const time = new FakeTime()
    const f = fakeEnv(time, relayRoute())
    const c = new PartyClient(f.env)
    await c.start(SETTINGS, ticket)
    await time.advance(0)
    const ws = f.sockets[0]
    // (Never sent before the socket opens: a browser can't queue.)
    c.command({ title: { kind: 'vod', id: 'tt1' }, pick: null, playing: false, pos: 0, open: false })
    expect(ws.sent).toEqual([])
    ws.open()
    expect(ws.json()[0]).toMatchObject({ t: 'hello', hostToken: 'secret-token' })
    c.command({ title: { kind: 'vod', id: 'tt1' }, pick: null, playing: false, pos: 0, open: false })
    expect(ws.json().length).toBe(1)
    ws.recv(welcome({ you: 'm1', host: true }))
    expect(ws.json()[1]).toMatchObject({ t: 'cmd', snap: { title: { id: 'tt1' }, open: false, started: false, jumpWait: 6000, countdown: 3000 } })
  })
  it('a playing command waits for the clock; others go with at 0 meanwhile', async () => {
    const time = new FakeTime()
    const f = fakeEnv(time, relayRoute({ time: 'none' }))
    const c = new PartyClient(f.env)
    await c.start(SETTINGS, ticket)
    await time.advance(0)
    const ws = f.sockets[0]
    ws.open()
    ws.recv(welcome({ you: 'm1', host: true }))
    expect(c.relayNow()).toBeNull()
    c.command({ title: { kind: 'vod', id: 'tt1' }, pick: null, playing: true, pos: 0, open: true })
    expect(ws.json().length).toBe(1)
    c.command({ title: { kind: 'vod', id: 'tt1' }, pick: null, playing: false, pos: 0, open: false })
    expect(ws.json()[1].snap).toMatchObject({ playing: false, at: 0 })
  })
})

describe('keeping the link alive', () => {
  it('pings every 30 s with exactly {"t":"ping"}', async () => {
    const { ws, time } = await welcomed()
    await time.advance(30_000)
    expect(ws.sent.at(-1)).toBe('{"t":"ping"}')
  })
  it('a ping unanswered for 20 s (nothing heard): reconnects; answered: nothing happens', async () => {
    const a = await welcomed()
    await a.time.advance(30_000)
    a.ws.recv({ t: 'pong' })
    await a.time.advance(20_000)
    expect(a.ws.closed).toBe(false)
    const b = await welcomed()
    await b.time.advance(30_000)
    await b.time.advance(20_000)
    expect(b.ws.closed).toBe(true)
    expect(b.c.state!.link).toBe('reconnecting')
    await b.time.advance(1000)
    expect(b.sockets.length).toBe(2)
  })
  it('reconnects 1, 2, 4, 8, then every 15 s, reset by a welcome', async () => {
    expect([1, 2, 3, 4, 5, 6, 9].map(backoff)).toEqual([1000, 2000, 4000, 8000, 15_000, 15_000, 15_000])
    expect([0, 1, 2, 5, 9].map(endBackoff)).toEqual([1000, 2000, 4000, 30_000, 30_000])
    const { ws, time, sockets } = await welcomed()
    ws.drop()
    await time.advance(999)
    expect(sockets.length).toBe(1)
    await time.advance(1)
    expect(sockets.length).toBe(2)
    sockets[1].drop()
    await time.advance(1999)
    expect(sockets.length).toBe(2)
    await time.advance(1)
    expect(sockets.length).toBe(3)
    sockets[2].open()
    sockets[2].recv(welcome())
    sockets[2].drop()
    await time.advance(1000)
    expect(sockets.length).toBe(4)
  })
  it('a page back in use reconnects at once, at most every 10 s', async () => {
    const { ws, time, sockets, c } = await welcomed()
    ws.drop()
    c.wake()
    await time.advance(0)
    expect(sockets.length).toBe(2)
    sockets[1].drop()
    c.wake()
    await time.advance(0)
    expect(sockets.length).toBe(2)
    await time.advance(2000)
    expect(sockets.length).toBe(3)
  })
})

const j0 = { welcomed: false }
describe('the room gone', () => {
  it('refused twice while the relay answers, and its code not found: over', async () => {
    let codes: { status: number; body: unknown } = { status: 200, body: { roomId: ROOM } }
    const j = await joined(relayRoute({ codes: undefined as never }) && (url => (url.includes('/v1/codes/') ? codes : relayRoute()(url))))
    j.sockets[0].open()
    j.sockets[0].recv(welcome())
    codes = { status: 404, body: { error: 'not_found' } }
    j.sockets[0].drop()
    await j.time.advance(1000)
    j.sockets[1].drop() // (refused: never opened)
    await j.time.advance(2000)
    j.sockets[2].drop()
    await j.time.advance(0)
    expect(j.c.state!.ended).toBe('gone')
  })
  it('its code found for another room (a home relay restarted): over; for this room: still trying', async () => {
    for (const [roomId, ended] of [['fedcba9876543210fedcba9876543210', 'gone'], [ROOM, null]] as const) {
      let codes: { status: number; body: unknown } = { status: 200, body: { roomId: ROOM } }
      const j = await joined(url => (url.includes('/v1/codes/') ? codes : relayRoute()(url)))
      j.sockets[0].open()
      j.sockets[0].recv(welcome())
      codes = { status: 200, body: { roomId } }
      j.sockets[0].drop()
      await j.time.advance(1000)
      j.sockets[1].drop()
      await j.time.advance(2000)
      j.sockets[2].drop()
      await j.time.advance(0)
      expect(j.c.state!.ended).toBe(ended)
    }
  })
  it('a relay that answers rooms’ states: its "not found" is believed (a stale code isn’t asked)', async () => {
    let state: { status: number; body: unknown } = { status: 200, body: { open: true } }
    const j = await joined(url => (url.endsWith('/state') ? state : relayRoute()(url)))
    j.sockets[0].open()
    j.sockets[0].recv(welcome())
    await j.time.advance(0)
    expect(j.calls).toContain(`GET ${RELAY}/v1/rooms/${ROOM}/state`)
    // (Its code still found for this room: a Cloudflare code kept a while after the room.)
    state = { status: 404, body: { error: 'not_found' } }
    j.sockets[0].drop()
    await j.time.advance(1000)
    j.sockets[1].drop()
    await j.time.advance(2000)
    j.sockets[2].drop()
    await j.time.advance(0)
    expect(j.c.state!.ended).toBe('gone')
  })
  it('a relay that says the room is open: still trying, whatever its code says', async () => {
    const j = await joined(url => (url.endsWith('/state') ? { status: 200, body: { open: true } }
      : url.includes('/v1/codes/') && j0.welcomed ? { status: 404, body: { error: 'not_found' } } : relayRoute()(url)))
    j.sockets[0].open()
    j.sockets[0].recv(welcome())
    j0.welcomed = true
    j.sockets[0].drop()
    await j.time.advance(1000)
    j.sockets[1].drop()
    await j.time.advance(2000)
    j.sockets[2].drop()
    await j.time.advance(0)
    expect(j.c.state!.ended).toBeNull()
  })
  it('a relay not answering is never taken as the room gone', async () => {
    let down = false
    const j = await joined(url => (down ? 'none' : relayRoute()(url)))
    j.sockets[0].open()
    j.sockets[0].recv(welcome())
    down = true
    j.sockets[0].drop()
    await j.time.advance(1000)
    j.sockets[1].drop()
    await j.time.advance(2000)
    j.sockets[2].drop()
    await j.time.advance(0)
    expect(j.c.state!.ended).toBeNull()
  })
})

describe('giving up', () => {
  it('a party never let in is given up after the join give-up time', async () => {
    const { c, time } = await joined()
    await time.advance(44_000)
    expect(c.state!.ended).toBeNull()
    await time.advance(1000)
    expect(c.state!.ended).toBe('unreachable')
  })
  it('away longer than the room keeps anyone: over (sockets not opening are given up on)', async () => {
    const { c, time, ws } = await welcomed({ limits: { maxPeople: 10, lifeMs: 6 * 3600_000, liveLifeMs: 12 * 3600_000, awayMs: 60_000 } })
    const lost = time.mono
    ws.drop()
    for (let i = 0; i < 20 && c.state!.ended === null; i++) await time.advance(15_000)
    expect(c.state!.ended).toBe('gone')
    expect(time.mono - lost).toBeGreaterThan(60_000)
  })
  it('refusals before the welcome: bad over; full over at once, or after three when welcomed before', async () => {
    const a = await joined()
    a.sockets[0].open()
    a.sockets[0].recv({ t: 'error', code: 'bad' })
    expect(a.c.state!.ended).toBe('bad')
    const b = await joined()
    b.sockets[0].open()
    b.sockets[0].recv({ t: 'error', code: 'full' })
    expect(b.c.state!.ended).toBe('full')
    const w = await welcomed()
    for (const wait of [1000, 2000, 4000]) {
      expect(w.c.state!.ended).toBeNull()
      w.sockets.at(-1)!.drop()
      await w.time.advance(wait)
      w.sockets.at(-1)!.open()
      w.sockets.at(-1)!.recv({ t: 'error', code: 'full' })
    }
    expect(w.c.state!.ended).toBe('full')
  })
})

describe('leaving and ending', () => {
  it('leave goes on the main socket; on a quiet one, on a short socket too', async () => {
    const a = await welcomed()
    a.c.leave()
    expect(a.ws.sent.at(-1)).toBe('{"t":"leave"}')
    expect(a.sockets.length).toBe(1)
    expect(a.c.state!.ended).toBe('left')
    const b = await welcomed()
    await b.time.advance(36_000)
    b.ws.recv({ t: 'pong' })
    await b.time.advance(36_000)
    b.c.leave()
    // (Heard from 36 s ago: a short socket says it too.)
    expect(b.sockets.length).toBe(2)
    b.sockets[1].open()
    expect(b.sockets[1].json().map(m => m.t)).toEqual(['hello', 'leave'])
    expect(b.sockets[1].closed).toBe(true)
  })
  it('end on an open socket: delivered when the relay says ended there', async () => {
    const h = await hosting()
    h.c.end()
    expect(h.ws.sent.at(-1)).toBe('{"t":"end"}')
    expect(h.c.state!.ended).toBe('host')
    expect(h.env.storage.getItem(KEYS.pendingEnd)).not.toBeNull()
    h.ws.recv({ t: 'ended', reason: 'host' })
    expect(h.env.storage.getItem(KEYS.pendingEnd)).toBeNull()
    await h.time.advance(60_000)
    expect(h.sockets.length).toBe(1)
  })
  it('end with no answer on the main socket: short sockets until the relay has it', async () => {
    const h = await hosting()
    h.c.end()
    await h.time.advance(5000)
    expect(h.sockets.length).toBe(2)
    const s = h.sockets[1]
    s.open()
    expect(s.json()).toEqual([expect.objectContaining({ t: 'hello', hostToken: 'secret-token' }), { t: 'end' }])
    s.recv({ t: 'ended', reason: 'host' })
    expect(h.env.storage.getItem(KEYS.pendingEnd)).toBeNull()
  })
  it('end refused twice while the relay answers and the room is found gone: delivered', async () => {
    let codes: { status: number; body: unknown } = { status: 200, body: { roomId: ROOM } }
    const time = new FakeTime()
    const f = fakeEnv(time, url => (url.includes('/v1/codes/') ? codes : relayRoute()(url)))
    const c = new PartyClient(f.env)
    await c.start(SETTINGS, ticket)
    await time.advance(0)
    f.sockets[0].drop() // (never opened)
    c.end()
    codes = { status: 404, body: { error: 'not_found' } }
    await time.advance(0)
    f.sockets.at(-1)!.drop()
    await time.advance(1000)
    f.sockets.at(-1)!.drop()
    await time.advance(0)
    expect(f.env.storage.getItem(KEYS.pendingEnd)).toBeNull()
  })
  it('a pending end survives a reload and is finished then', async () => {
    const h = await hosting()
    h.c.end()
    await h.time.advance(5000)
    const again = new PartyClient(h.env)
    again.resumeEnd()
    const s = h.sockets.at(-1)!
    s.open()
    expect(s.json().map(m => m.t)).toEqual(['hello', 'end'])
    s.recv({ t: 'ended', reason: 'host' })
    expect(h.env.storage.getItem(KEYS.pendingEnd)).toBeNull()
  })
  it('the debug log never shows a token', () => {
    expect(redact('{"t":"hello","hostToken":"abc"}')).toBe('{"t":"hello","hostToken":"…"}')
    expect(redact('Authorization: Bearer v1.a.b')).toBe('Authorization: Bearer …')
    // (The hello's session is its seat: whoever has it may take the seat.)
    expect(redact('{"t":"hello","proto":1,"session":"abcdefghijklmnopqrstuvwx","name":"Sam"}')).toBe('{"t":"hello","proto":1,"session":"…","name":"Sam"}')
    expect(redact('{"ticket":"v1.x"}')).toBe('{"ticket":"…"}')
  })
})

describe('kept across a reload', () => {
  it('a reload rejoins the same room, with the host token, without the clock first wait being lost', async () => {
    const h = await hosting()
    const again = new PartyClient(h.env)
    expect(again.rejoin()).toBe(true)
    await h.time.advance(0)
    const s = h.sockets.at(-1)!
    s.open()
    expect(s.json()[0]).toMatchObject({ t: 'hello', hostToken: 'secret-token', session: h.c.session })
    // (Welcomed before: never given up as unreachable.)
    await h.time.advance(60_000)
    expect(again.state!.ended).toBeNull()
  })
  it('an ended party is not kept', async () => {
    const a = await welcomed()
    a.c.leave()
    expect(new PartyClient(a.env).rejoin()).toBe(false)
  })
})

describe('another tab holds the party', () => {
  it('a socket pushed out (replaced) while another tab holds it: let go, never reconnecting', async () => {
    const { c, ws, time, sockets, holder } = await welcomed()
    holder.holds = false
    ws.recv({ t: 'error', code: 'replaced' })
    ws.drop()
    await time.advance(60_000)
    expect(sockets.length).toBe(1)
    expect(c.state).toBeNull()
  })
  it('replaced while this tab still holds it: reconnects, as a TV does', async () => {
    const { ws, time, sockets } = await welcomed()
    ws.recv({ t: 'error', code: 'replaced' })
    ws.drop()
    await time.advance(1000)
    expect(sockets.length).toBe(2)
  })
})

describe('the relay’s clock', () => {
  it('a sleep drops the clock (Connecting to the party…) and asks it again', async () => {
    const { c, time, calls } = await welcomed()
    expect(c.relayNow()).not.toBeNull()
    const before = calls.length
    time.sleep(5 * 60_000)
    expect(c.relayNow()).toBeNull()
    await flush()
    expect(calls.length).toBeGreaterThan(before)
    expect(c.relayNow()).not.toBeNull()
  })
})

describe('letting go to another tab', () => {
  it('a tab that holds the party again says nothing old: its status, copies and command were the other tab’s', async () => {
    const h = await hosting()
    h.c.status({ ready: false, title: 'tt1', copy: 'exact' })
    h.c.copies('tt1', [{ k: ['aa'] }])
    h.c.command({ title: { kind: 'vod', id: 'tt1' }, pick: null, playing: false, pos: 0, open: false })
    h.c.detach()
    expect(h.c.rejoin()).toBe(true)
    await h.time.advance(0)
    const ws = h.sockets[h.sockets.length - 1]
    expect(ws).not.toBe(h.ws)
    ws.open()
    ws.recv(welcome({ you: 'm1', host: true, members: [{ id: 'm1', name: 'Sam', host: true, here: true }] }))
    expect(ws.json().map(m => m.t)).toEqual(['hello'])
  })
})

describe('what a relay may send', () => {
  it('a room never shows more people than a relay lets in, and limits above it are cut', async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ id: `m${i + 1}`, name: `P${i}`, host: i === 0, here: true }))
    const w = await welcomed({ members: many, limits: { maxPeople: 5000, lifeMs: 1, liveLifeMs: 1, awayMs: 1 } })
    expect(w.c.state!.members.length).toBe(10)
    w.ws.recv({ t: 'joined', member: { id: 'm99', name: 'Late', here: true } })
    expect(w.c.state!.members.length).toBe(10)
    expect(w.c.state!.members.some(m => m.id === 'm99')).toBe(false)
    expect(w.c.limits.maxPeople).toBe(10)
  })
  it('a frame bigger than any relay sends is not read', async () => {
    const w = await welcomed()
    w.ws.recv(JSON.stringify({ t: 'joined', member: { id: 'm3', name: 'Big', pad: 'x'.repeat(70 * 1024) } }))
    expect(w.c.state!.members.map(m => m.id)).toEqual(['m1', 'm2'])
    w.ws.recv({ t: 'joined', member: { id: 'm3', name: 'Small' } })
    expect(w.c.state!.members.map(m => m.id)).toEqual(['m1', 'm2', 'm3'])
  })
})

describe('a room gone, after a reload', () => {
  it('a relay known to answer rooms’ states is asked the state, never the code', async () => {
    let state: { status: number; body: unknown } = { status: 200, body: { open: true } }
    const j = await joined(url => (url.endsWith('/state') ? state : relayRoute()(url)))
    j.sockets[0].open()
    j.sockets[0].recv(welcome())
    await j.time.advance(0)
    // (The page reloads: a new client, the same browser.)
    const again = new PartyClient(j.env)
    expect(again.rejoin()).toBe(true)
    await j.time.advance(0)
    const s = j.sockets.at(-1)!
    s.open()
    s.recv(welcome())
    await j.time.advance(0)
    const from = j.calls.length
    state = { status: 404, body: { error: 'not_found' } }
    for (let i = 0; i < 3; i++) { j.sockets.at(-1)!.drop(); await j.time.advance(i === 0 ? 1000 : 2000) }
    await j.time.advance(0)
    expect(again.state!.ended).toBe('gone')
    expect(j.calls.slice(from).some(c => c.includes('/v1/codes/'))).toBe(false)
  })
  it('each page asks its room’s state once welcomed, rejoined or not', async () => {
    const j = await joined(url => (url.endsWith('/state') ? { status: 200, body: { open: true } } : relayRoute()(url)))
    j.sockets[0].open()
    j.sockets[0].recv(welcome())
    await j.time.advance(0)
    const again = new PartyClient(j.env)
    again.rejoin()
    await j.time.advance(0)
    const before = j.calls.filter(c => c.endsWith('/state')).length
    j.sockets.at(-1)!.open()
    j.sockets.at(-1)!.recv(welcome())
    await j.time.advance(0)
    expect(j.calls.filter(c => c.endsWith('/state')).length).toBe(before + 1)
  })
})
