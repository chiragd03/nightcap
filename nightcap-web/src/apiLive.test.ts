import { afterEach, describe, expect, it, vi } from 'vitest'

// A channel's play (the server's 28a2416): a muted preview asks with preview=true (not waited for), a 404 is
// the channel gone (it ended, or its list changed).

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })

async function rig(status: number) {
  const m = new Map<string, string>()
  const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v) }, removeItem: (k: string) => { m.delete(k) } }
  vi.stubGlobal('localStorage', store)
  vi.stubGlobal('sessionStorage', { ...store })
  const asked: string[] = []
  vi.stubGlobal('fetch', async (path: string) => {
    asked.push(path)
    const body = status === 200 ? { live: true, channel: { id: 'c1' }, streams: [] } : { error: 'gone' }
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  })
  return { api: await import('./api'), asked }
}

describe('a Live TV play', () => {
  it('a preview says so; a play doesn\'t', async () => {
    const { api, asked } = await rig(200)
    await api.livePlay('c 1', true)
    await api.livePlay('c 1')
    expect(asked).toEqual(['/livetv/play/c%201.json?preview=true', '/livetv/play/c%201.json'])
  })
  it('a 404: the channel isn\'t on any more', async () => {
    const { api } = await rig(404)
    const e = await api.livePlay('c1').catch(x => x)
    expect(e).toBeInstanceOf(api.LiveGone)
    expect(e.message).toBe('Not on any more. It has ended, or its list changed.')
  })
})

describe('Live TV still starting on the server (503)', () => {
  it('a play answering 503: LiveStarting, asked again when Retry-After says (not a failure)', async () => {
    const m = new Map<string, string>()
    const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v) }, removeItem: (k: string) => { m.delete(k) } }
    vi.stubGlobal('localStorage', store)
    vi.stubGlobal('sessionStorage', { ...store })
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: 'starting' }), { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '60' } }))
    const api = await import('./api')
    const e = await api.livePlay('c1').catch(x => x)
    expect(e).toBeInstanceOf(api.LiveStarting)
    expect(e.retryAfterMs).toBe(60_000)
    expect(e.message).toBe('Live TV is starting up, try again in a minute')
    const t = await api.extensionTicket().catch(x => x)
    expect(t.retryAfterMs).toBe(60_000)
  })

  it('by its reason: starting (or none) when Retry-After says; cannot_open and not_loaded every minute, not_loaded in the server\'s words as plain text', async () => {
    const m = new Map<string, string>()
    const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v) }, removeItem: (k: string) => { m.delete(k) } }
    vi.stubGlobal('localStorage', store)
    vi.stubGlobal('sessionStorage', { ...store })
    let body: { error?: string; reason?: string } = {}
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body), { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '120' } }))
    const api = await import('./api')
    const ask = () => api.livePlay('c1').catch((x: InstanceType<typeof api.LiveStarting>) => x) as Promise<InstanceType<typeof api.LiveStarting>>
    for (const b of [{ error: 'Live TV is still starting', reason: 'starting' }, { error: 'x' }, { error: 'x', reason: 'something_new' }]) {
      body = b
      const e = await ask()
      expect(e).toBeInstanceOf(api.LiveStarting)
      expect([e.reason, e.retryAfterMs, e.message]).toEqual(['starting', 120_000, 'Live TV is starting up, try again in a minute'])
    }
    body = { error: "This channel can't be opened now. Trying again in a minute.", reason: 'cannot_open' }
    let e = await ask()
    expect([e.reason, e.retryAfterMs, e.message]).toEqual(['cannot_open', 60_000, "This channel can't be opened now. Trying again in a minute."])
    body = { error: "<b>Live TV can't read this list</b> on this server now (its log says why)", reason: 'not_loaded' }
    e = await ask()
    // (Its words as they are: shown as text, the tags never read as HTML.)
    expect([e.reason, e.retryAfterMs, e.message]).toEqual(['not_loaded', 60_000, "<b>Live TV can't read this list</b> on this server now (its log says why)"])
    body = { error: '  ', reason: 'not_loaded' }
    expect((await ask()).message).toBe("Live TV can't be loaded on this server now. Trying again in a minute.")
  })
})
