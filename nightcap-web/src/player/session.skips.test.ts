import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Play, Stream } from '../types'
import type { SkipAnswer } from './skips'

// The session's skip times (skips.ts): asked through the host as the file plays, once per source, after the
// length has stayed the same for the play answer's skipsSteadyMs; dropped on another source; never when it's
// null; called off when the player closes.

const LEN = 1_300_000
const asks: { episode: string; len: number; signal: AbortSignal }[] = []
let reply: () => Promise<SkipAnswer> = async () => ({ lengthMs: LEN, toleranceMs: 2000, hideBeforeEndMs: 1000, intro: { startMs: 60_000, endMs: 90_000 }, credits: null })
const host = {
  play: vi.fn(async () => JSON.parse(JSON.stringify(server)) as Play),
  askLink: vi.fn(async (link: string) => ({ status: 200, retryAfter: null, header: () => null, where: { url: `https://cdn.test${link}`, direct: false } })),
  renewLinks: vi.fn(), audioLanguages: vi.fn(async () => ({ languages: [] })), sourceFailed: vi.fn(), sourceGone: vi.fn(), sourcePlayed: vi.fn(),
  canPlay: () => true, tracksSwitchable: () => false, nothingPlaysHere: 'x', notOutYet: () => 'x', headerIndexes: false, profileKey: () => 'p1',
  skips: (episode: string, len: number, signal: AbortSignal) => { asks.push({ episode, len, signal }); return reply() },
}
const file = (i: number) => ({ url: `/s/abcdefghijklmnop0123/${i}`, addon: 'A', filename: `S01E01.${i}.mkv`, resolution: '1080p', hdr: [], size: 2e9,
  cached: true, direct: false, languages: ['en'], label: '1080p', key: `k${i}`, service: 'servicea', kind: 'debrid', seconds: 1300 }) as unknown as Stream
let server: Play
const episode = (more: Partial<Play> = {}): Play => ({ id: 'tt1234567:1:1', type: 'series', name: 'Show', resume: 0, runtimeMs: LEN, streams: [file(1), file(2)],
  subtitles: [], why: [], asked: [], linksExpireAt: Date.now() + 6 * 3600_000, audioLanguage: 'en', skipsSteadyMs: 3000, ...more } as Play)

let M: typeof import('./session')
let s: import('./session').Session
let view: import('./session').View
async function start(p: Play, id = p.id) {
  server = p
  s = new M.Session('series', id, null, {}, null, host as never)
  s.onChange(v => { view = v })
  s.setPage({ moment: () => ({ playing: true, busy: false, timeMs: 60_000, lengthMs: LEN }) })
  void s.load()
  await vi.advanceTimersByTimeAsync(0)
  s.startedPlaying(view.open!.attempt, view.open!.at)
  await vi.advanceTimersByTimeAsync(0)
}
const tick = (t: number, len = LEN) => s.skipsTick(view.open!.attempt, t, len)

beforeEach(async () => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', vi.fn(async () => ({ type: 'cors', status: 206, headers: new Headers(), body: null, text: async () => '' })))
  vi.stubGlobal('location', { protocol: 'https:', origin: 'https://nightcap.test' })
  asks.length = 0
  vi.resetModules()
  M = await import('./session')
})
afterEach(() => { s?.close(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('the session\'s skip times', () => {
  test('asked once, after the length has stayed the same for skipsSteadyMs; used for that length', async () => {
    await start(episode())
    tick(1000)
    await vi.advanceTimersByTimeAsync(2999)
    tick(4000)
    expect(asks).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    tick(4001)
    expect(asks.map(a => [a.episode, a.len])).toEqual([['tt1234567:1:1', LEN]])
    await vi.advanceTimersByTimeAsync(0)
    expect(s.skips(LEN)?.intro?.endMs).toBe(90_000)
    expect(s.skips(LEN + 5000)).toBeNull()
    await vi.advanceTimersByTimeAsync(60_000)
    tick(70_000)
    expect(asks).toHaveLength(1)
  })

  test('never when skipsSteadyMs is null, nor for a film', async () => {
    await start(episode({ skipsSteadyMs: null }))
    tick(0); await vi.advanceTimersByTimeAsync(10_000); tick(10_000)
    s.close()
    await start(episode({ skipsSteadyMs: undefined }))
    tick(0); await vi.advanceTimersByTimeAsync(10_000); tick(10_000)
    s.close()
    await start({ ...episode(), id: 'tt1234567', type: 'movie' } as Play)
    tick(0); await vi.advanceTimersByTimeAsync(10_000); tick(10_000)
    expect(asks).toHaveLength(0)
  })

  test('another source: the times go and are asked for again once it plays; a failure gives none', async () => {
    reply = async () => { throw new Error('503') }
    await start(episode())
    tick(0); await vi.advanceTimersByTimeAsync(3000); tick(3000)
    await vi.advanceTimersByTimeAsync(0)
    expect(asks).toHaveLength(1)
    expect(s.skips(LEN)).toBeNull()
    reply = async () => ({ lengthMs: LEN, toleranceMs: 2000, hideBeforeEndMs: 1000, intro: { startMs: 60_000, endMs: 90_000 }, credits: null })
    // (The first file fails: the next one opens and plays.)
    s.error(view.open!.attempt, 'stopped arriving', { retry: false, network: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(view.open?.index).toBe(1)
    s.startedPlaying(view.open!.attempt, view.open!.at)
    tick(0); await vi.advanceTimersByTimeAsync(3000); tick(3000)
    expect(asks).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(0)
    expect(s.skips(LEN)).not.toBeNull()
  })

  test('the player closing calls off an ask on its way', async () => {
    reply = () => new Promise(() => {})
    await start(episode())
    tick(0); await vi.advanceTimersByTimeAsync(3000); tick(3000)
    s.close()
    expect(asks[0].signal.aborted).toBe(true)
  })
})
