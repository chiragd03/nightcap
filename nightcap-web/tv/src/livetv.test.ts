import { afterEach, describe, expect, it, vi } from 'vitest'

// The Samsung/LG app's Live TV play (the server's 28a2416, as the Android TV's Live.play): preview=true for the
// muted preview, Gone for a 404, the slow timeout (a play may wait up to 15 s for a list read again).

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })

describe('a Live TV play on the TV', () => {
  it('preview=true only for a preview; a 404 is Gone; a play isn\'t cut off before the server\'s 15 s', async () => {
    const asked: { path: string; timeout?: number }[] = []
    let status = 200
    let retryAfter = 0
    let said: { error?: string; reason?: string } = {}
    vi.doMock('./api', () => ({
      TIMEOUT: { normal: 20_000, slow: 60_000 },
      ServerError: class extends Error { status: number; retryAfterMs?: number; constructor(m: string, s: number) { super(m); this.status = s } },
      call: async (path: string, o: { timeout?: number }) => {
        asked.push({ path, timeout: o.timeout })
        if (status !== 200) { const api = await import('./api'); throw Object.assign(new (api.ServerError as unknown as new (m: string, s: number) => Error)(said.error ?? 'no', status), retryAfter ? { retryAfterMs: retryAfter } : {}, said.reason ? { reason: said.reason } : {}) }
        return { live: true, channel: { id: 'c1' }, streams: [] }
      },
    }))
    vi.doMock('./store', () => ({}))
    const live = await import('./livetv')
    await live.play('c1', { preview: true })
    await live.play('c1')
    expect(asked.map(a => a.path)).toEqual(['/livetv/play/c1.json?preview=true', '/livetv/play/c1.json'])
    expect(asked.every(a => (a.timeout ?? 0) >= 15_000)).toBe(true)
    status = 404
    await expect(live.play('c1')).rejects.toBeInstanceOf(live.Gone)
    // (Live TV still starting on the server: asked again in a minute, never a failure.)
    status = 503
    const e = await live.play('c1').catch(x => x)
    expect(e).toBeInstanceOf(live.Starting)
    expect(e.retryAfterMs).toBe(60_000)
    // (The server's Retry-After, when it says one.)
    retryAfter = 90_000
    expect((await live.play('c1').catch(x => x)).retryAfterMs).toBe(90_000)
    expect(live.sameStreams([{ url: 'a' }], [{ url: 'a' }])).toBe(true)
  })

  it('a 503 by its reason: starting (or none) when Retry-After says; cannot_open and not_loaded every minute, in their words', async () => {
    let said: { error: string; reason?: string } = { error: 'x' }
    vi.doMock('./api', () => ({
      TIMEOUT: { normal: 20_000, slow: 60_000 },
      ServerError: class extends Error { status = 503 },
      call: async () => {
        const api = await import('./api')
        throw Object.assign(new (api.ServerError as unknown as new (m: string) => Error)(said.error), { retryAfterMs: 90_000 }, said.reason ? { reason: said.reason } : {})
      },
    }))
    vi.doMock('./store', () => ({}))
    const live = await import('./livetv')
    const ask = () => live.play('c1').catch((x: InstanceType<typeof live.Starting>) => x) as Promise<InstanceType<typeof live.Starting>>
    for (const s of [{ error: 'x', reason: 'starting' }, { error: 'x' }]) {
      said = s
      const e = await ask()
      expect(e).toBeInstanceOf(live.Starting)
      expect([e.reason, e.retryAfterMs]).toEqual(['starting', 90_000])
      expect(live.notReadyWords(e)).toEqual({ eyebrow: 'Starting up', title: 'Live TV is starting up', sub: 'Try again in a minute.' })
    }
    said = { error: "This channel can't be opened now. Trying again in a minute.", reason: 'cannot_open' }
    let e = await ask()
    expect([e.reason, e.retryAfterMs]).toEqual(['cannot_open', 60_000])
    expect(live.notReadyWords(e)).toEqual({ eyebrow: "Can't open", title: "This channel can't be opened now.", sub: 'Trying again in a minute.' })
    said = { error: '<i>Live TV can\'t read this list</i> (its log says why)', reason: 'not_loaded' }
    e = await ask()
    expect([e.reason, e.retryAfterMs]).toEqual(['not_loaded', 60_000])
    // (The server's words as they are, for the player to show as text.)
    expect(live.notReadyWords(e).title).toBe('<i>Live TV can\'t read this list</i> (its log says why)')
  })
})
