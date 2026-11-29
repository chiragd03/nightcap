import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { KEYS, PartyClient, type Sock } from './client'
import { snapOf } from './wire'
import { copies, MAX_BYTES, pickOf } from './check'
import { RoomCheck, choices } from './roomCheck'
import { memoryStorage } from './testkit'

// The web client against the real home relay (nightcap-party/relay/node.ts, run as its own process)
// and a TV speaking as Party.kt does: what each sees of the other. Needs the relay's packages
// installed (nightcap-party: npm install); PARTY_RELAY_DIR may name another copy of nightcap-party.
// Skipped, saying so, without them.

// (Node's own modules, asked for by name: the app's type settings have no Node types.)
const node = (name: string) => import(/* @vite-ignore */ 'node:' + name)
const DIR = process.env.PARTY_RELAY_DIR ?? new URL('../../../nightcap-party', import.meta.url).pathname
const fs = await node('fs')
const runnable = fs.existsSync(`${DIR}/relay/node.ts`) && fs.existsSync(`${DIR}/node_modules/ws`)
if (!runnable) console.warn(`relay.int.test: skipped (no ${DIR}/node_modules/ws: run npm install in nightcap-party, or set PARTY_RELAY_DIR)`)

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const SECRET = crypto.getRandomValues(new Uint8Array(32))
let relay: { kill(): void } | null = null
let URL_ = ''

/** A ticket as the Nightcap server makes it (party.py make_ticket). */
async function ticket() {
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('')
  const body = `v1.k1.it-relay.${Date.now() + 300_000}.${'a'.repeat(32)}.${nonce}`
  const key = await crypto.subtle.importKey('raw', SECRET, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return `${body}.${b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))))}`
}

/** A TV in a room, saying hello as Party.kt does. */
function tv(roomId: string, hostToken: string | null = null) {
  const ws = new WebSocket(`${URL_.replace('http', 'ws')}/v1/rooms/${roomId}`)
  const msgs: Record<string, unknown>[] = []
  ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', proto: 1, client: 'androidtv/test', session: 'tv' + 'x'.repeat(22), name: 'Living room',
    avatar: 'owl', ...(hostToken ? { hostToken } : {}) }))
  ws.onmessage = e => msgs.push(JSON.parse(String(e.data)))
  return { ws, msgs, send: (o: unknown) => ws.send(JSON.stringify(o)) }
}

async function until<T>(f: () => T | undefined | null | false, ms = 8000): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = f()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error('timed out')
    await new Promise(r => setTimeout(r, 25))
  }
}

function webClient(name: string) {
  return new PartyClient({
    storage: memoryStorage(), fetch: (...a) => fetch(...a), socket: url => new WebSocket(url) as unknown as Sock,
    setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: t => clearTimeout(t as ReturnType<typeof setTimeout>),
    mono: () => performance.now(), wall: () => Date.now(), online: () => true, randomBytes: n => crypto.getRandomValues(new Uint8Array(n)),
    identity: () => ({ name, avatar: 'panda' }), client: 'web/test', mayConnect: () => true,
  })
}
const settings = () => ({ host: { url: URL_, name: 'IT', home: true, relayId: 'it-relay' }, join: [],
  timings: { countdownMs: 3000, jumpWaitMs: 6000, stallWaitMs: 20_000, behindMs: 3000, joinGiveUpMs: 45_000, goodMatchMs: 60_000 } })

describe.skipIf(!runnable)('the web client on the real relay, with a TV', () => {
  beforeAll(async () => {
    const { spawn } = await node('child_process')
    const p = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'relay/node.ts'], { cwd: DIR,
      env: { ...process.env, PORT: '0', PARTY_HOST_KEYS: `k1:${b64url(SECRET)}`, PARTY_RELAY_ID: 'it-relay', PARTIES_PER_HOUR: '1000' } })
    relay = p
    const port = await new Promise<string>((ok, fail) => {
      p.stdout.on('data', (d: Uint8Array) => { const m = /:(\d+) \(home network\)/.exec(String(d)); if (m) ok(m[1]) })
      p.on('exit', () => fail(new Error('relay stopped')))
    })
    URL_ = `http://127.0.0.1:${port}`
  }, 20_000)
  afterAll(() => relay?.kill())

  it('a TV hosts, the web joins by code: each sees the other as the TV would', async () => {
    const made = await (await fetch(`${URL_}/v1/rooms`, { method: 'POST', headers: { Authorization: `Bearer ${await ticket()}` } })).json()
    const host = tv(made.roomId, made.hostToken)
    await until(() => host.msgs.find(m => m.t === 'welcome'))
    const title = { kind: 'vod', id: 'tt1', type: 'movie', name: 'Film', episode: null, art: null, poster: null, facts: '2024' }
    host.send({ t: 'cmd', snap: { title, playing: false, pos: 0, at: 0, open: false, started: false, jumpWait: 6000, countdown: 3000 } })
    const web = webClient('Sam')
    await web.join(made.code, settings())
    await until(() => web.state?.link === 'connected' && web.state.snap)
    expect(web.state!.snap!.title.name).toBe('Film')
    expect(web.state!.members.find(m => m.host)).toMatchObject({ name: 'Living room', here: true })
    const joined = await until(() => host.msgs.find(m => m.t === 'joined')) as { member: Record<string, unknown> }
    expect(joined.member).toMatchObject({ name: 'Sam', avatar: 'panda', host: false })
    web.status({ ready: false, title: 'tt1', copy: 'checking' })
    expect(await until(() => host.msgs.find(m => m.t === 'status'))).toMatchObject({ id: joined.member.id, status: { copy: 'checking' } })
    web.leave()
    await until(() => host.msgs.find(m => m.t === 'left' && m.id === joined.member.id))
    host.ws.close()
  }, 20_000)

  it('the web hosts (a ticket, a room), a TV joins; its commands are ones a TV follows; End reaches it', async () => {
    const web = webClient('Tester')
    const code = await web.start(settings(), async () => ({ ticket: await ticket(), expiresAt: 0, relay: settings().host }))
    await until(() => web.state?.link === 'connected')
    const found = await (await fetch(`${URL_}/v1/codes/${code}`)).json()
    const guest = tv(found.roomId)
    const w = await until(() => guest.msgs.find(m => m.t === 'welcome')) as { members: Record<string, unknown>[] }
    expect(w.members.find(m => m.host)).toMatchObject({ name: 'Tester', here: true })
    const title = { kind: 'vod', id: 'tt2', type: 'movie', name: 'Two', episode: null, art: null, poster: null, facts: '' }
    web.command({ title, pick: null, playing: false, pos: 0, open: false })
    const snap = await until(() => guest.msgs.find(m => m.t === 'snap')) as { n: number; snap: unknown }
    expect(snapOf(snap.n, snap.snap)).toMatchObject({ title: { id: 'tt2' }, open: false, jumpWait: 6000, countdown: 3000 })
    // (Copies at their limit, from a TV's guest: the relay takes them, and the web host reads them.)
    const many = Array.from({ length: 80 }, (_, i) => ({ url: `https://a/${i}`, filename: `Film.${i}/cut.mkv`, size: 4e9 + i, sizeExact: true, resolution: '1080p',
      cached: true, infoHash: (i + 1).toString(16).padStart(40, '0'), seconds: 7_740 + i * 10, fileAudio: ['en', 'hi', 'ta', 'te', 'ml', 'kn', 'bn', 'mr', 'gu', 'pa', 'ur', 'or', 'as', 'ne', 'si', 'fr', 'de', 'es', 'it', 'pt', 'ja'] }))
    const list = copies(code, { streams: many })
    expect(list.length).toBeLessThan(80)
    expect(JSON.stringify(list).length).toBeLessThanOrEqual(MAX_BYTES)
    expect(JSON.stringify(list).length).toBeGreaterThan(3000)
    guest.send({ t: 'copies', copies: { title: 'tt2', list } })
    const guestId = w.members.find(m => !m.host)?.id ?? (w as unknown as { you: string }).you
    await until(() => web.state?.members.find(m => m.id === guestId)?.copies)
    // (The web host's room check picks the version from them, and Start goes as a command the TV follows.)
    choices.freshPick = false
    const room = new RoomCheck({ status: s => web.status(s), copies: (t, l) => web.copies(t, l), command: c => web.command(c),
      pendingTitle: () => web.pendingTitle, state: () => web.state, roomId: () => web.roomId, kept: null, lookup: async () => ({ streams: many.slice(0, 1) }),
      facts: () => ({ canPlay: () => true, langsOf: s => s.fileAudio ?? [] }), now: () => performance.now(), mayReport: () => true, onChange: () => {} })
    room.show()
    await until(() => web.state?.snap?.title.id === 'tt2' && !web.pendingTitle)
    room.update(web.state!)
    const picked = await until(() => guest.msgs.find(m => m.t === 'snap' && (m.snap as { pick?: unknown }).pick)) as { n: number; snap: unknown }
    const pick = pickOf(snapOf(picked.n, picked.snap)!.pick)!
    expect(pick.files.length).toBeGreaterThan(0)
    await until(() => web.state?.snap?.pick)
    room.start(web.state!)
    const started = await until(() => guest.msgs.find(m => m.t === 'snap' && (m.snap as { open?: boolean }).open === true)) as { n: number; snap: unknown }
    expect(snapOf(started.n, started.snap)).toMatchObject({ title: { id: 'tt2' }, open: true, playing: false, started: false, jumpWait: 6000, countdown: 3000 })
    expect(snapOf(started.n, started.snap)!.pick).toEqual(snapOf(picked.n, picked.snap)!.pick)
    web.end()
    expect(await until(() => guest.msgs.find(m => m.t === 'ended'))).toMatchObject({ reason: 'host' })
    await until(() => web.state?.ended === 'host')
    await until(() => !(web as unknown as { env: { storage: { getItem(k: string): string | null } } }).env.storage.getItem(KEYS.pendingEnd))
  }, 20_000)
})
