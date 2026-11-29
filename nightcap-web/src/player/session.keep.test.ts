import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Play, Stream } from '../types'
import type { PlayAsk } from './session'

// The language that sticks to a show, and a switch the player made by itself going back quietly (the
// Android TV's WatchActivity, ac9a750).

const TOK = 'abcdefghijklmnop0123'
const server = { play: null as Play | null, held: null as ((p: Play) => void) | null, asks: [] as PlayAsk[] }
const host = {
  play: vi.fn(async (_t: string, _v: string, o: PlayAsk) => {
    server.asks.push({ ...o, signal: undefined })
    if (o.again) return new Promise<Play>((yes, no) => { server.held = yes; o.signal?.addEventListener('abort', () => no(new Error('aborted'))) })
    return JSON.parse(JSON.stringify(server.play)) as Play
  }),
  askLink: vi.fn(async (link: string) => {
    const i = Number(/\/(\d+)(\?|$)/.exec(link)?.[1])
    return { status: 200, retryAfter: null, header: () => null, where: { url: `https://cdn.test/f${i}`, direct: false } }
  }),
  renewLinks: vi.fn(), audioLanguages: vi.fn(async () => ({ languages: [] })), sourceFailed: vi.fn(), sourceGone: vi.fn(), sourcePlayed: vi.fn(),
  canPlay: () => true, tracksSwitchable: () => false, nothingPlaysHere: 'x', notOutYet: () => 'x', headerIndexes: false, profileKey: () => 'p1',
}
/** A file whose header the server read: [langs] its tracks. */
const file = (i: number, langs: string[], more: Partial<Stream> = {}) => ({
  url: `/s/${TOK}/${i}`, addon: 'AIOStreams', filename: `Show.S01E01.${i}.mkv`, resolution: '1080p', hdr: [], size: 2e9, cached: true, direct: false,
  languages: langs, fileAudio: langs, label: '1080p', key: `k${i}`, verified: true, service: 'servicea', kind: 'debrid', seconds: 3600, ...more }) as Stream
const episode = (streams: Stream[], more: Partial<Play> = {}): Play => ({ id: 'tt5:1:1', type: 'series', name: 'Show', resume: 0, runtimeMs: 3600_000,
  streams, subtitles: [], why: [], asked: [], linksExpireAt: Date.now() + 6 * 3600_000, audioLanguage: 'en', originalLanguage: 'hi',
  switchWithinMs: 300_000, switchLengthDiffMs: 120_000, ...more } as Play)

type S = import('./session').Session
let M: typeof import('./session')
let s: S
let view: import('./session').View
let notes: string[]
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const LEN = 3600_000

async function start(p: Play, o: { type?: string; carry?: import('./session').Carry } = {}) {
  server.play = p
  s = new M.Session(o.type ?? 'series', p.id, null, o.carry ?? {}, null, host as never)
  let seen = -1
  s.onChange(v => { view = v; if (v.note && v.note.n !== seen) { seen = v.note.n; notes.push(v.note.text) } })
  s.setPage({ moment: () => ({ playing: true, busy: false, timeMs: 60_000, lengthMs: LEN }) })
  void s.load()
  await settle(0)
}
async function plays() { s.startedPlaying(view.open!.attempt, view.open!.at); await settle(0) }

beforeEach(async () => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', vi.fn(async () => ({ type: 'cors', status: 206, headers: new Headers(), body: null, text: async () => '' })))
  vi.stubGlobal('location', { protocol: 'https:', origin: 'https://nightcap.test' })
  server.play = null; server.held = null; server.asks = []; notes = []
  host.play.mockClear()
  vi.resetModules()
  M = await import('./session')
})
afterEach(() => { s?.close(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('the language that sticks to the show', () => {
  test('an episode watched to the end in Hindi on an English profile keeps Hindi, sent with that save', async () => {
    await start(episode([file(1, ['hi'])]))
    await plays()
    s.saving(LEN, LEN, true)
    expect(s.picksToSend()).toEqual({ audioPick: 'hi' })
    expect(s.carry().pick).toBe('hi')
  })

  test('left in the credits counts; a short watch doesn\'t', async () => {
    await start(episode([file(1, ['hi'])]))
    await plays()
    s.saving(600_000, LEN)
    expect(s.picksToSend()).toEqual({})
    expect(s.carry().pick).toBeUndefined()
    s.saving(LEN - 20_000, LEN)
    expect(s.carry().pick).toBe('hi')
  })

  test('not when the profile\'s language played, the file is the server\'s match, a film, or a pick is kept', async () => {
    for (const c of [
      { p: episode([file(1, ['en'])]) },
      { p: episode([file(1, ['hi'], { match: true })]) },
      { p: { ...episode([file(1, ['hi'])]), type: 'movie' as const, id: 'tt9' }, type: 'movie' },
      { p: episode([file(1, ['hi']), file(2, ['ta'])]), carry: { pick: 'ta' } },
      { p: episode([file(1, ['hi'])], { titleAudio: 'ta' }) },
    ]) {
      await start(c.p, { type: c.type, carry: c.carry })
      await plays()
      s.saving(LEN, LEN, true)
      expect(s.picksToSend().audioPick).toBeUndefined()
      s.close()
    }
  })

  test('the next episode starts in it: asked ahead with it, and carried', async () => {
    await start(episode([file(1, ['hi'])]))
    await plays()
    // (Asked ahead in its last minutes with the language it would keep: the next one's ask is the same.)
    s.prefetchNext('tt5:1:2')
    expect(server.asks.at(-1)?.audio).toBe('hi')
    s.close()
    // Up next: the kept language carried; it asks in it and opens the Hindi file, not the English one.
    await start(episode([file(1, ['hi'])]))
    await plays()
    s.saving(LEN, LEN, true)
    const carry = s.carry()
    s.close()
    server.asks = []
    await start({ ...episode([file(4, ['en']), file(3, ['hi'])]), id: 'tt5:1:3' }, { carry })
    expect(server.asks[0]?.audio).toBe('hi')
    expect(s.stream()?.key).toBe('k3')
  })

  test('at the very end the player may say no track plays: the language heard last is kept', async () => {
    // (A Hindi and Tamil file on an English profile: the profile's isn't in it.)
    await start(episode([file(1, ['hi', 'ta'])]))
    await plays()
    s.setTracks(view.open!.attempt, { languages: ['hi', 'ta'], playing: 0 } as never)
    s.saving(1_800_000, LEN)
    // (The end: tracks listed, none said to play.)
    s.setTracks(view.open!.attempt, { languages: ['hi', 'ta'], playing: -1 } as never)
    s.saving(LEN, LEN, true)
    expect(s.picksToSend()).toEqual({ audioPick: 'hi' })
  })

  test('the profile\'s own language picked in Audio over it is kept as itself', async () => {
    await start(episode([file(1, ['hi', 'en'])]), { carry: { pick: 'hi' } })
    await plays()
    s.pickTrack('en', false, 1, () => true, false)
    expect(s.carry().pick).toBe('en')
  })
})

describe('the Next episode button, however early (the Android TV\'s 2ef30d6)', () => {
  test('mid-way in Hindi on an English profile: Hindi kept as the show\'s, sent with that save, carried', async () => {
    await start(episode([file(1, ['hi'])]))
    await plays()
    s.saving(600_000, LEN)
    expect(s.carry().pick).toBeUndefined()
    s.leavingForNext()
    expect(s.picksToSend()).toEqual({ audioPick: 'hi' })
    expect(s.carry().pick).toBe('hi')
  })

  test('not while add-ons are still answering', async () => {
    await start(episode([file(1, ['hi'])], { pending: 1, linksToken: TOK }))
    await plays()
    s.leavingForNext()
    expect(s.carry().pick).toBeUndefined()
  })

  test('not while a language pick is being looked for (its versions read, or tried)', async () => {
    host.audioLanguages.mockImplementationOnce(() => new Promise(() => {}))
    await start(episode([file(1, ['hi']), file(2, ['ta'])]))
    await plays()
    s.findVersion('ta')
    await settle(0)
    s.leavingForNext()
    expect(s.carry().pick).toBeUndefined()
  })

  test('not the profile\'s own language, nor with one picked for the show', async () => {
    await start(episode([file(1, ['en'])]))
    await plays()
    s.leavingForNext()
    expect(s.carry().pick).toBeUndefined()
    s.close()
    await start(episode([file(1, ['hi']), file(2, ['ta'])]), { carry: { pick: 'ta' } })
    await plays()
    s.leavingForNext()
    expect(s.carry().pick).toBe('ta')
  })
})

describe('a switch the player made by itself', () => {
  /** English playing on a Hindi profile; a Hindi version comes late and is switched to, and starts. */
  async function switched() {
    await start(episode([file(1, ['en'])], { audioLanguage: 'hi', originalLanguage: 'en', pending: 1, linksToken: TOK }))
    await plays()
    server.held!(episode([file(1, ['en']), file(2, ['hi'], { match: true })], { audioLanguage: 'hi', originalLanguage: 'en', pending: 1, linksToken: TOK }))
    await settle(0)
    expect(s.stream()?.key).toBe('k2')
    await plays()
    notes = []
  }

  test('failing within 3 minutes: back to the one before without a word, not tried again, no other switch', async () => {
    await switched()
    // (A file that "ends" a minute in, an error clip: not the video.)
    await settle(60_000)
    s.error(view.open!.attempt, "wasn't the video", { retry: false, network: false })
    await settle(0)
    expect(s.stream()?.key).toBe('k1')
    expect(view.line).toBe(M.SWITCHING_BACK)
    await plays()
    expect(notes.filter(n => /available|version found|back where/i.test(n))).toEqual([])
    // A later Hindi version: never switched to this play.
    server.held!(episode([file(1, ['en']), file(2, ['hi'], { match: true }), file(3, ['hi'], { match: true })], { audioLanguage: 'hi', originalLanguage: 'en', pending: 0, linksToken: TOK }))
    await settle(0)
    expect(s.stream()?.key).toBe('k1')
  })

  test('failing after 3 minutes: an ordinary failure, not the quiet way back', async () => {
    await switched()
    await settle(181_000)
    s.error(view.open!.attempt, "wasn't the video", { retry: false, network: false })
    await settle(0)
    expect(view.line).not.toBe(M.SWITCHING_BACK)
    expect(view.open?.index == null || s.stream()?.key !== 'k1').toBe(true)
  })

  test('not in the language after all: back to the one before, quietly', async () => {
    await switched()
    s.setTracks(view.open!.attempt, { languages: ['en'], playing: 0 })
    await settle(0)
    expect(s.stream()?.key).toBe('k1')
    await plays()
    expect(notes.filter(n => /available|version found|back where/i.test(n))).toEqual([])
  })
})
