import { describe, expect, it } from 'vitest'
import { loaded, wireLevels, type Loaded } from './liveLoad'

// A channel's answer applied only while it's still the one asked for (a quick switch between an event's
// sources: the first source's late answer never sets the star).

describe('loaded', () => {
  it('applies the answer and gives its streams', async () => {
    let star: boolean | null = null
    expect(await loaded(async () => ({ streams: [1, 2], apply: () => { star = true } }), () => false)).toEqual([1, 2])
    expect(star).toBe(true)
  })
  it('a late answer for a source left meanwhile changes nothing', async () => {
    let gone = false, star: string | null = null
    let answerA!: () => void
    const a = loaded(() => new Promise<Loaded<string>>(r => { answerA = () => r({ streams: ['a'], apply: () => { star = 'A' } }) }), () => gone)
    // (Source B picked: A's run is gone, and B's answer comes first.)
    gone = true
    expect(await loaded(async () => ({ streams: ['b'], apply: () => { star = 'B' } }), () => false)).toEqual(['b'])
    answerA()
    expect(await a).toBe(null)
    expect(star).toBe('B')
  })
  it('an answer with nothing to apply', async () => {
    expect(await loaded(async () => ({ streams: [] }), () => false)).toEqual([])
  })
})

// The live player's playlist news: outside a party only whether it's live, exactly as before.
function fakeHls() {
  const on: Record<string, ((e: unknown, d: { details: { live: boolean; n: number } }) => void)[]> = {}
  const h = {
    levels: [{ details: { live: true, n: 0 } }], currentLevel: 0,
    on: (e: string, f: (e: unknown, d: { details: { live: boolean; n: number } }) => void) => { (on[e] ??= []).push(f) },
    emit: (e: string, n: number) => (on[e] ?? []).forEach(f => f(e, { details: { live: true, n } })),
    count: () => Object.values(on).flat().length,
  }
  return h
}
const EV = { LEVEL_LOADED: 'loaded', LEVEL_UPDATED: 'updated' }

describe('wireLevels', () => {
  it('outside a party: one listener, whether it is live; no playlist kept', () => {
    const h = fakeHls()
    const engine = { live: false, details: null as { live: boolean; n: number } | null }
    wireLevels(h, EV, engine, false)
    expect(h.count()).toBe(1)
    h.emit('loaded', 1); h.emit('updated', 2)
    expect(engine).toEqual({ live: true, details: null })
  })
  it('in a party: the playlist kept on every load and refresh', () => {
    const h = fakeHls()
    const engine = { live: false, details: null as { live: boolean; n: number } | null }
    wireLevels(h, EV, engine, true)
    h.emit('loaded', 1)
    expect(engine.details?.n).toBe(1)
    h.emit('updated', 2)
    expect(engine.details?.n).toBe(2)
  })
  it('a party begun on the stream: what hls.js read already, then every refresh, once', () => {
    const h = fakeHls()
    const engine = { live: false, details: null as { live: boolean; n: number } | null }
    const follow = wireLevels(h, EV, engine, false)
    h.emit('loaded', 1)
    expect(engine.details).toBe(null)
    follow(); follow()
    expect(engine.details?.n).toBe(0)
    expect(h.count()).toBe(3)
    h.emit('updated', 5)
    expect(engine.details?.n).toBe(5)
  })
})

describe('a channel none of whose streams played (the Android TV\'s LivePlayerActivity)', () => {
  it('its server is asked once more: once a play, after a stream was tried, never in a party or as a guest', async () => {
    const { askAgain } = await import('./liveLoad')
    expect(askAgain({ party: false, guest: false, attempted: true, reasked: false })).toBe(true)
    expect(askAgain({ party: false, guest: false, attempted: true, reasked: true })).toBe(false)
    expect(askAgain({ party: false, guest: false, attempted: false, reasked: false })).toBe(false)
    expect(askAgain({ party: true, guest: false, attempted: true, reasked: false })).toBe(false)
    expect(askAgain({ party: false, guest: true, attempted: true, reasked: false })).toBe(false)
  })
  it('the same addresses again: not tried again', async () => {
    const { sameStreams } = await import('./liveLoad')
    expect(sameStreams([{ url: 'a' }, { url: 'b' }], [{ url: 'a' }, { url: 'b' }])).toBe(true)
    expect(sameStreams([{ url: 'a' }], [{ url: 'a' }, { url: 'b' }])).toBe(false)
    expect(sameStreams([{ url: 'a2' }], [{ url: 'a' }])).toBe(false)
  })
})
