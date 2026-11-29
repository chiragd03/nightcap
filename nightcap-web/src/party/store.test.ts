import { describe, expect, it } from 'vitest'
import { KEYS } from './client'
import { createHub } from './hub'
import type { Channel } from './tabs'
import { FakeSocket, FakeTime, fakeFetch, memoryStorage, relayRoute, RELAY, SETTINGS } from './testkit'

// The party in a browser, as the screens see it (party/hub.ts, which party/store.ts sets up for the
// page): which tab holds it, profile switches, signing out, and an End kept for later.

function browser() {
  const time = new FakeTime()
  const storage = memoryStorage()
  const ports: (Channel & { gone?: boolean; frozen?: boolean })[] = []
  const identity = { name: 'Sam', avatar: 'fox' }
  const signed = { in: true }
  let n = 0
  const tab = (o: { oneTab?: boolean } = {}) => {
    const port: Channel & { gone?: boolean; frozen?: boolean } = {
      onmessage: null,
      postMessage: m => { for (const p of ports) if (p !== port && !p.gone && !p.frozen) time.setTimeout(() => { if (!p.gone && !p.frozen) p.onmessage?.({ data: m }) }, 1) },
      close: () => {},
    }
    ports.push(port)
    const sockets: FakeSocket[] = []
    const summary = { inParty: false, count: 0, mine: false }
    const picked = { up: 0 }
    const k = ++n
    const hub = createHub({
      storage, channel: port, random: () => (k * 0.13) % 1,
      fetch: fakeFetch(relayRoute()).f,
      socket: url => { const s = new FakeSocket(url); sockets.push(s); return s },
      setTimeout: time.setTimeout, clearTimeout: time.clearTimeout, mono: () => time.mono, wall: () => time.wall,
      online: () => true, randomBytes: m => new Uint8Array(m).map((_, i) => i * 5), identity: () => ({ ...identity }), client: 'web/test',
      joined: () => signed.in, signedIn: () => signed.in, visible: () => true, settings: () => SETTINGS,
      ticket: async () => ({ ticket: 't', expiresAt: 1, relay: { url: RELAY, name: 'R', home: false, relayId: 'r' } }),
      setSummary: s => Object.assign(summary, s), refreshParty: () => {}, rejoined: () => { picked.up++ }, oneTab: o.oneTab,
    })
    return { hub, port, sockets, summary, picked, last: () => sockets[sockets.length - 1] }
  }
  return { time, storage, identity, signed, tab }
}
const welcome = (host = false) => ({ t: 'welcome', you: host ? 'm1' : 'm2', host, n: 0, snap: null,
  members: [{ id: 'm1', name: 'Host', host: true, here: true }, { id: 'm2', name: 'Sam', host: false, here: true }] })

async function inParty(b: ReturnType<typeof browser>, how: 'join' | 'start' = 'join') {
  const a = b.tab()
  a.hub.boot()
  await b.time.advance(0)
  const p = how === 'join' ? a.hub.join('123456') : a.hub.start()
  await b.time.advance(2000)
  await p
  a.last().open()
  a.last().recv(welcome(how === 'start'))
  return a
}

describe('one tab holds the party, wired to the client', () => {
  it('the tab that joins holds it; another tab finds it held, and never opens a socket', async () => {
    const b = browser()
    const a = await inParty(b)
    expect(a.hub.peek().where).toBe('mine')
    expect(a.summary).toEqual({ inParty: true, count: 2, mine: true })
    const c = b.tab()
    c.hub.boot()
    await b.time.advance(3000)
    expect(c.hub.peek().where).toBe('elsewhere')
    expect(c.sockets.length).toBe(0)
    // (Its menu hears how the party stands.)
    expect(c.summary).toEqual({ inParty: true, count: 2, mine: false })
    // (Still held there after its regular asks: no taking over.)
    await b.time.advance(30_000)
    expect(c.sockets.length).toBe(0)
  })
  it('the holding tab closes: the tab in use rejoins the same seat at once', async () => {
    const b = browser()
    const a = await inParty(b)
    const session = a.last().json()[0].session
    const c = b.tab()
    c.hub.boot()
    await b.time.advance(3000)
    a.hub.pagehide()
    a.port.gone = true
    await b.time.advance(500)
    expect(c.hub.peek().where).toBe('mine')
    // (Picked up, not joined: the watcher is told, so the party's moment isn't news here.)
    expect(c.picked.up).toBe(1)
    expect(a.picked.up).toBe(0)
    c.last().open()
    expect(c.last().json()[0]).toMatchObject({ t: 'hello', session })
  })
})

describe('a profile switch', () => {
  it('keeps the party and sends nothing; the next hello carries the new name', async () => {
    const b = browser()
    const a = await inParty(b)
    const ws = a.last()
    const sent = ws.sent.length
    b.identity.name = 'Ann'
    b.identity.avatar = 'owl'
    await b.time.advance(5000)
    expect(ws.sent.slice(sent).filter(t => t !== '{"t":"ping"}')).toEqual([])
    expect(ws.closed).toBe(false)
    expect(a.hub.peek().state!.ended).toBeNull()
    // (A reconnect, whenever it comes: the new name and picture.)
    ws.drop()
    await b.time.advance(1000)
    a.last().open()
    expect(a.last().json()[0]).toMatchObject({ t: 'hello', name: 'Ann', avatar: 'owl' })
    // (A reload as the new profile rejoins too: nothing leaves the party.)
    const r = b.tab()
    a.hub.pagehide()
    r.hub.boot()
    await b.time.advance(500)
    expect(r.hub.peek().where).toBe('mine')
    r.last().open()
    expect(r.last().json().map(m => m.t)).toEqual(['hello'])
  })
})

describe('signing out', () => {
  it('from the holding tab: the guest leaves first', async () => {
    const b = browser()
    const a = await inParty(b)
    const done = a.hub.signOut()
    await b.time.advance(500)
    await done
    expect(a.last().sent.at(-1)).toBe('{"t":"leave"}')
    expect(b.storage.getItem(KEYS.saved)).toBeNull()
    // (Nothing of the party left for whoever signs in next on this tab.)
    expect(a.hub.peek().state).toBeNull()
  })
  it('from a tab that doesn’t hold it: the holder leaves, and the sign-out waits for it', async () => {
    const b = browser()
    const a = await inParty(b)
    const c = b.tab()
    c.hub.boot()
    await b.time.advance(3000)
    let finished = false
    c.hub.signOut().then(() => { finished = true })
    await b.time.advance(50)
    expect(a.last().sent.at(-1)).toBe('{"t":"leave"}')
    await b.time.advance(300)
    expect(finished).toBe(true)
    expect(b.storage.getItem(KEYS.saved)).toBeNull()
  })
  it('the host: its End is kept if not through, survives the sign-out, and goes when Nightcap is next opened', async () => {
    const b = browser()
    const a = await inParty(b, 'start')
    const done = a.hub.signOut()
    await b.time.advance(3000)
    await done
    expect(a.last().sent).toContain('{"t":"end"}')
    expect(b.storage.getItem(KEYS.pendingEnd)).not.toBeNull()
    expect(a.hub.peek().state).toBeNull()
    // (Signing out takes everything but the End; the tab closes before the End is through.)
    for (const k of [...b.storage.m.keys()]) if (k !== KEYS.pendingEnd) b.storage.removeItem(k)
    a.port.gone = true
    b.signed.in = false
    const later = b.tab()
    later.hub.boot()
    await b.time.advance(0)
    const s = later.last()
    s.open()
    expect(s.json()).toEqual([expect.objectContaining({ t: 'hello', hostToken: 'secret-token' }), { t: 'end' }])
    s.recv({ t: 'ended', reason: 'host' })
    expect(b.storage.getItem(KEYS.pendingEnd)).toBeNull()
  })
})

describe('the menu and the quiet reload', () => {
  it('this tab’s party is active (no quiet reload) until it ends', async () => {
    const b = browser()
    const a = await inParty(b)
    expect(a.summary.mine && a.summary.inParty).toBe(true)
    a.hub.leave()
    expect(a.summary.inParty).toBe(false)
    expect(a.hub.peek().where).toBe('none')
  })
})

describe('round 2', () => {
  it('signing out while the holding tab is frozen: taken here, and left from here', async () => {
    const b = browser()
    const a = await inParty(b)
    const c = b.tab()
    c.hub.boot()
    await b.time.advance(3000)
    a.port.frozen = true
    const done = c.hub.signOut()
    await b.time.advance(3000)
    await done
    const said = c.sockets.flatMap(x => { if (x.readyState === 0) x.open(); return x.json().map(m => m.t) })
    expect(said).toContain('leave')
    expect(b.storage.getItem(KEYS.saved)).toBeNull()
  })
  it('a host signing out while its holding tab is frozen: the End goes from here', async () => {
    const b = browser()
    const a = await inParty(b, 'start')
    const c = b.tab()
    c.hub.boot()
    await b.time.advance(3000)
    a.port.frozen = true
    const done = c.hub.signOut()
    await b.time.advance(1600)
    for (const x of c.sockets) if (x.readyState === 0) x.open()
    const s = c.sockets.find(x => x.json().some(m => m.t === 'end'))!
    expect(s.json()[0]).toMatchObject({ t: 'hello', hostToken: 'secret-token' })
    s.recv({ t: 'ended', reason: 'host' })
    await b.time.advance(500)
    await done
    expect(b.storage.getItem(KEYS.pendingEnd)).toBeNull()
  })
  it('a join called off while its tab was still taking the party goes nowhere', async () => {
    const b = browser()
    const a = await inParty(b)
    a.hub.pagehide()
    a.port.gone = true
    a.hub.leave()
    const c = b.tab()
    c.hub.boot()
    await b.time.advance(100)
    // (A record to ask about first, so the claim takes a while.)
    b.storage.setItem('nightcap.party.holder', JSON.stringify({ tab: 'zzzz', epoch: 9 }))
    const p = c.hub.join('123456').catch(e => e.problem)
    expect(c.hub.peek().joining).toBe(true)
    await b.time.advance(100)
    c.hub.cancelJoin()
    expect(c.hub.peek().joining).toBe(false)
    await b.time.advance(3000)
    expect(await p).toBe('CANCELLED')
    expect(c.sockets.length).toBe(0)
    expect(c.hub.peek().where).toBe('none')
  })
  it('an End still on its way goes from a tab without taking the party; another tab may join meanwhile', async () => {
    const b = browser()
    const a = await inParty(b, 'start')
    a.hub.end()
    a.port.gone = true
    const c = b.tab()
    const d = b.tab()
    c.hub.boot()
    await b.time.advance(0)
    expect(b.storage.getItem('nightcap.party.holder')).toBeNull()
    expect(c.sockets.length).toBe(1)
    const j = d.hub.join('123456')
    await b.time.advance(2000)
    await j
    expect(d.hub.peek().where).toBe('mine')
    expect(d.sockets.length).toBe(1)
  })
  it('this browser out of its household (its key refused): the party held here is left', async () => {
    const b = browser()
    const a = await inParty(b)
    b.signed.in = false
    await a.hub.wake()
    expect(a.last().sent.at(-1)).toBe('{"t":"leave"}')
    expect(a.hub.peek().where).toBe('none')
  })
})

describe('an app with one page (the Samsung/LG TV app)', () => {
  it('a relaunch with a holder record left behind rejoins at once (no tabs to ask, no wait)', async () => {
    const b = browser()
    const a = await inParty(b)
    // (The app was killed: its page gone without a goodbye; its holder record stays.)
    a.port.gone = true
    expect(b.storage.getItem('nightcap.party.holder')).not.toBeNull()
    const again = b.tab({ oneTab: true })
    again.hub.boot()
    await b.time.advance(0)
    expect(again.hub.peek().where).toBe('mine')
    expect(again.sockets).toHaveLength(1)
    expect(again.picked.up).toBe(1)
  })
  it('it starts and joins without asking any tab', async () => {
    const b = browser()
    const t = b.tab({ oneTab: true })
    t.hub.boot()
    await b.time.advance(0)
    const p = t.hub.join('123456')
    await b.time.advance(2000)
    await p
    expect(t.hub.peek().where).toBe('mine')
    expect(t.sockets).toHaveLength(1)
  })
})
