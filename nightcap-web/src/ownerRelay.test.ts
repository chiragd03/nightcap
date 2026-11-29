import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The owner's Watch parties section: the server's relay read, a connection code saved, the relay turned off,
// each with the owner key; and why a code wasn't saved, in the server's own words.

function memory() {
  const m = new Map<string, string>()
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v) }, removeItem: (k: string) => { m.delete(k) }, clear: () => m.clear() } as unknown as Storage
}

type Sent = { path: string; method: string; key: string | null; body: unknown }
let sent: Sent[]
let answer: () => Response
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const RELAY = { url: 'http://192.168.1.20:8788', name: 'Home relay', home: true, relayId: 'r1', keyId: 'k1' }
const PAGE = { relay: RELAY, note: 'A home network address: only TVs on that network can start or join its parties.' }

beforeEach(() => {
  sent = []
  answer = () => json(200, PAGE)
  vi.stubGlobal('localStorage', memory())
  vi.stubGlobal('sessionStorage', memory())
  vi.stubGlobal('navigator', { userAgent: 'Chrome/1 Mac OS', onLine: true })
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    sent.push({ path, method: init.method ?? 'GET', key: headers.get('X-Owner-Key'), body: init.body ? JSON.parse(String(init.body)) : undefined })
    return answer()
  })
})
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })

async function api() {
  const a = await import('./api')
  a.ownerKey.set('the-owner-key')
  return a
}

describe("the server's party relay (owner)", () => {
  it('reads what is saved, with the owner key', async () => {
    const a = await api()
    expect(await a.ownerPartyRelay()).toEqual(PAGE)
    expect(sent).toEqual([{ path: '/server/party/relay.json', method: 'GET', key: 'the-owner-key', body: undefined }])
  })

  it('saves a connection code, and answers as the read does', async () => {
    const a = await api()
    expect(await a.ownerSavePartyRelay('nightcap-relay:v1:abc')).toEqual(PAGE)
    expect(sent).toEqual([{ path: '/server/party/relay', method: 'POST', key: 'the-owner-key', body: { code: 'nightcap-relay:v1:abc' } }])
  })

  it('turns it off', async () => {
    const a = await api()
    answer = () => json(200, { relay: null, note: null })
    expect(await a.ownerTurnOffPartyRelay()).toEqual({ relay: null, note: null })
    expect(sent[0]).toMatchObject({ path: '/server/party/relay/delete', method: 'POST', key: 'the-owner-key' })
  })

  it("a code refused: the server's words, exactly (400, 429, 503)", async () => {
    const a = await api()
    const cases: [number, string][] = [
      [400, "That isn't a relay connection code: it starts with nightcap-relay:v1:"],
      [400, 'The relay at that address has another relay id: this code is for another relay, or the relay was set up again. Make a new code.'],
      [429, 'Too many changes. Wait a minute, then try again.'],
      [503, "This server has no SECRETS_KEY, so it can't keep the relay's secret."],
    ]
    for (const [status, error] of cases) {
      answer = () => json(status, { error })
      const e = await a.ownerSavePartyRelay('nightcap-relay:v1:x').catch(x => x)
      expect(a.relayRefusal(e)).toBe(error)
    }
  })

  it('anything else: the usual words, never a raw message', async () => {
    const a = await api()
    answer = () => json(500, { error: 'boom' })
    expect(a.relayRefusal(await a.ownerSavePartyRelay('c').catch(x => x))).toBe('Something went wrong. Try again in a moment.')
    // (A proxy's page while the server starts: not the server's words.)
    answer = () => new Response('<html>starting</html>', { status: 503, headers: { 'Content-Type': 'text/html' } })
    expect(a.relayRefusal(await a.ownerSavePartyRelay('c').catch(x => x))).toBe('Nightcap is waking up. Try again in a moment.')
    // (A wrong owner key: its own words.)
    answer = () => json(403, { error: "That isn't the owner key." })
    expect(a.relayRefusal(await a.ownerSavePartyRelay('c').catch(x => x))).toBe("That isn't the owner key.")
  })
})
