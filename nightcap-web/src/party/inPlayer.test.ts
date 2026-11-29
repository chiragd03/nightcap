import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { Host } from '../player/session'
import type { Play, Stream } from '../types'

// The party inside the film player: the room's own answer used for the first ask only (then the server),
// never one whose links run out soon; the profile's own place kept for saving, never told to the player;
// the room's file first; the party's version by its codes.

const state = { snap: null as Record<string, unknown> | null, code: '123456', ended: null, host: false, members: [], me: 'me', link: 'connected' }
let checked: { play: Play; link: string | null } | null = null
vi.mock('./store', () => ({
  peek: () => ({ state, where: 'mine', lifeMs: 6 * 3_600_000 }),
  room: { answerFor: () => checked },
  filmLink: () => ({ state: () => state, relayNow: () => 1, command: () => true, status: () => {}, startedTitle: () => null, setStarted: () => {},
    droppedCmds: () => 0, timings: () => ({ jumpWaitMs: 6000, countdownMs: 3000, stallWaitMs: 20000, behindMs: 3000 }), subscribe: () => () => {} }),
  markPlayer: () => () => {},
  film: { openedFor: null },
  subscribe: () => () => {},
  ready: async () => {},
  pickTitle: () => {},
}))
vi.mock('./lite', () => ({ loadParty: async () => ({}) }))
vi.mock('../compat', () => ({ fit: () => 'yes', smartSupported: () => true }))
vi.mock('../components/PartyFilm', () => ({ default: () => null, clock: () => '' }))

const stream = (i: number, more: Partial<Stream> = {}) => ({ url: `https://cdn.test/f${i}`, filename: `Film.${i}.mkv`, resolution: '1080p', size: 2e9 + i, cached: true,
  languages: ['en'], key: `k${i}`, ...more }) as Stream
const answer = (n: number, more: Partial<Play> = {}) => ({ id: 'tt1', type: 'movie', name: 'Film', resume: 600_000, streams: [stream(0), stream(1)], subtitles: [],
  why: [], asked: [], linksExpireAt: Date.now() + 6 * 3_600_000, n, ...more }) as unknown as Play
const base = { play: vi.fn(async () => answer(2)), canPlay: () => true, tracksSwitchable: () => true } as unknown as Host
const port = { timeMs: () => 0, lengthMs: () => 0, isPlaying: () => false, buffering: () => false, play() {}, pause() {}, seekTo() {}, setRate() {}, setMuted() {},
  note() {}, title: () => ({ id: 'tt1' }), otherTitle() {} }

let M: typeof import('./inPlayer')
beforeEach(async () => {
  vi.clearAllMocks()
  state.snap = { title: { kind: 'vod', id: 'tt1' }, pick: null, open: true }
  M = await import('./inPlayer')
})

describe('the party in the film player', () => {
  test('the room’s answer for the first ask, the server’s after; never "resumed"; the profile’s place kept', async () => {
    checked = { play: answer(1), link: 'https://cdn.test/f1' }
    const pp = M.forPlayer('tt1', base, port)
    const a = await pp.host.play('movie', 'tt1', {})
    expect((a as unknown as { n: number }).n).toBe(1)
    expect(a.resume).toBe(0)
    expect(pp.resumeAt()).toBe(600_000)
    const b = await pp.host.play('movie', 'tt1', {})
    expect((b as unknown as { n: number }).n).toBe(2)
    expect(base.play).toHaveBeenCalledTimes(1)
  })

  test('an answer whose links run out within 30 min: asked afresh', async () => {
    checked = { play: answer(1, { linksExpireAt: Date.now() + 20 * 60_000 }), link: null }
    const pp = M.forPlayer('tt1', base, port)
    expect(((await pp.host.play('movie', 'tt1', {})) as unknown as { n: number }).n).toBe(2)
  })

  test('the room’s file first (once); then, with no version, the usual order', () => {
    checked = { play: answer(1), link: 'https://cdn.test/f1' }
    const pp = M.forPlayer('tt1', base, port)
    pp.mount()
    const order = pp.host.party!()!
    const streams = [stream(0), stream(1)]
    expect(order.next(streams, [0, 1], [0, 1])).toBe(1)
    expect(order.next(streams, [0], [0])).toBe(null)
  })

  test('the room’s file is found by its id after the links were renewed, and waits its turn while busy', () => {
    checked = { play: answer(1), link: 'https://cdn.test/f1' }
    const pp = M.forPlayer('tt1', base, port)
    pp.mount()
    const order = pp.host.party!()!
    // (New links: another address, the same file.)
    const streams = [stream(0, { url: 'https://cdn.test/new0' }), stream(1, { url: 'https://cdn.test/new1' })]
    expect(order.next(streams, [0], [0])).toBe(null)
    expect(order.next(streams, [0, 1], [0, 1])).toBe(1)
  })

  test('in a party: what the player plays (as it is, the smart way, YouTube’s player), its tracks too', () => {
    checked = null
    const canPlay = vi.fn((x: Stream) => !x.filename.includes('refused'))
    const pp = M.forPlayer('tt1', { ...base, canPlay } as Host, port)
    expect(pp.host.canPlay(stream(0, { youtube: 'abcdefghijk', url: undefined }))).toBe(true)
    expect(pp.host.canPlay(stream(0, { filename: 'refused.mkv' }))).toBe(false)
    expect(pp.host.canPlay(stream(0))).toBe(true)
    expect(pp.host.tracksSwitchable(stream(0))).toBe(true)
  })

  test('a copy’s length is its file’s: the smart way’s video ending early doesn’t make a close copy "different"', () => {
    checked = null
    state.snap = { title: { kind: 'vod', id: 'tt1' }, pick: { codes: [], quality: '1080p', size: 2e9, length: 600_000, language: '', original: '' }, open: true }
    const pp = M.forPlayer('tt1', base, port)
    const s = stream(0, { size: 2e9 + 5, seconds: 600 })
    expect(pp.copyOf(s, 600_000)).toBe('close')
    expect(pp.copyOf(s, 541_000)).toBe('different')
  })

  test('a file’s other tracks count only once files of its kind are known readable here (else its first, as played as it is)', async () => {
    vi.stubGlobal('location', { href: 'https://app.test/app/' })
    const { sawReadable } = await import('../smartReadable')
    checked = null
    state.snap = { title: { kind: 'vod', id: 'tt1' }, pick: { codes: [], quality: '1080p', size: 2e9, length: 600_000, language: 'hi', original: 'en' }, open: true }
    const pp = M.forPlayer('tt1', base, port)
    const s = stream(0, { size: 2e9 + 5, seconds: 600, fileAudio: ['en', 'hi'], service: 'servicex', url: 'https://cdn.x.test/f' })
    expect(pp.copyOf(s, 600_000)).toBe('language')
    sawReadable(s, true)
    expect(pp.copyOf(s, 600_000)).toBe('close')
    // (Opened as it is after all (the smart way didn't take it): its first track, so not in the party's language.)
    expect(pp.copyOf(s, 600_000, false)).toBe('language')
    expect(pp.copyOf(s, 600_000, true)).toBe('close')
    vi.unstubAllGlobals()
  })

  test('the party over (or the player closed): the session’s usual order', async () => {
    checked = null
    const pp = M.forPlayer('tt1', base, port)
    pp.mount()
    expect(pp.host.party!()).not.toBe(null)
    pp.unmount()
    await new Promise(r => setTimeout(r, 5))
    expect(pp.host.party!()).toBe(null)
  })

  test('the tab closing under the player: the host’s start is taken back, as the player closing', async () => {
    checked = null
    const on: Record<string, (e: Event) => void> = {}
    vi.stubGlobal('addEventListener', (k: string, f: (e: Event) => void) => { on[k] = f })
    vi.stubGlobal('removeEventListener', (k: string) => { delete on[k] })
    const pp = M.forPlayer('tt1', base, port)
    const end = vi.spyOn(pp.film, 'end')
    pp.mount()
    // (Kept for the back-forward cache: the page lives on, nothing taken back.)
    on.pagehide({ persisted: true } as unknown as Event)
    expect(end).not.toHaveBeenCalled()
    on.pagehide({ persisted: false } as unknown as Event)
    expect(end).toHaveBeenCalledWith(true)
    pp.unmount()
    await new Promise(r => setTimeout(r, 5))
    expect(on.pagehide).toBeUndefined()
    vi.unstubAllGlobals()
  })

  test('a quick unmount and mount again (React while developing) doesn’t close it', async () => {
    checked = null
    const pp = M.forPlayer('tt1', base, port)
    pp.mount()
    pp.unmount()
    pp.mount()
    await new Promise(r => setTimeout(r, 5))
    expect(pp.host.party!()).not.toBe(null)
  })
})
