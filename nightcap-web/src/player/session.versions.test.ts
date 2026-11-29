import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Play, Stream } from '../types'

// A language picked in Audio that only other versions list (the Android TV's WatchActivity, 61728ef and
// 631431b): each version claiming it is checked afresh just before it's switched to, best first, four at a time
// (one ask at a time); one shown to have it is switched to; if it won't play, or isn't in it after all, back on
// the one playing and the next confirmed one tried; one not confirmed only as the first try; within the play
// answer's limits; one try in a party; "for this one" only once every claiming version was read without it; a
// version that wouldn't play isn't offered in Audio again; called off by another pick, a failure or closing.

const TOK = 'abcdefghijklmnop0123'
/** Each ask for versions' tracks: its links, and its answer given when the test says. */
let asks: { links: string[]; fresh: boolean; answer: (l: (string[] | null)[] | null, o?: { seconds?: (number | null)[]; why?: (string | null)[] }) => void }[] = []
let open = 0, most = 0
const host = {
  play: vi.fn(async () => server!),
  askLink: vi.fn(async (link: string) => {
    const i = Number(/\/(\d+)(\?|$)/.exec(link)?.[1])
    return { status: 200, retryAfter: null, header: () => null, where: { url: `https://cdn.test/f${i}`, direct: false } }
  }),
  renewLinks: vi.fn(), sourceFailed: vi.fn(), sourceGone: vi.fn(), sourcePlayed: vi.fn(),
  audioLanguages: vi.fn((links: string[], o?: { fresh?: boolean }) => {
    open++
    most = Math.max(most, open)
    return new Promise<{ languages: (string[] | null)[]; seconds?: (number | null)[]; why?: (string | null)[] }>((yes, no) => {
      asks.push({ links, fresh: !!o?.fresh, answer: (l, x = {}) => { open--; if (l) yes({ languages: l, ...x }); else no(new Error('no')) } })
    })
  }),
  canPlay: () => true,
  tracksSwitchable: () => false,
  nothingPlaysHere: 'x', notOutYet: () => 'x', headerIndexes: false, profileKey: () => 'p1',
}
let server: Play | null = null

const stream = (i: number, langs: string[]) => ({
  url: `/s/${TOK}/${i}`, addon: 'AIOStreams', filename: `Film.${i}.mkv`, resolution: '1080p', hdr: [], size: 2e9, cached: true, direct: false,
  languages: langs, label: '1080p', key: `k${i}`, verified: true, service: 'servicea', kind: 'debrid' }) as Stream
/** One English file playing, then [n] versions named Hindi. */
const film = (n: number, more: Partial<Play> = {}): Play => ({ id: 'tt1', type: 'movie', name: 'Film', resume: 0, runtimeMs: 7200_000, subtitles: [], why: [], asked: [],
  streams: [stream(0, ['en']), ...Array.from({ length: n }, (_, i) => stream(i + 1, ['hi']))], linksExpireAt: Date.now() + 6 * 3600_000, ...more } as Play)

type S = import('./session').Session
let M: typeof import('./session')
let s: S
let view: import('./session').View
let notes: string[]
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
/** The version numbers (1-9) an ask reads. */
const nums = (k: number) => asks[k].links.map(l => Number(/\/(\d+)$/.exec(l)![1]))
// (Played as it is here, a browser plays the first track: Hindi first is having it.)
const en = ['en'], hi = ['hi', 'en']

beforeEach(async () => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', vi.fn(async () => ({ type: 'cors', status: 206, headers: new Headers(), body: null, text: async () => '' })))
  vi.stubGlobal('location', { protocol: 'https:', origin: 'https://nightcap.test' })
  asks = []; open = 0; most = 0; notes = []
  vi.resetModules()
  M = await import('./session')
})
afterEach(() => { s?.close(); vi.useRealTimers(); vi.unstubAllGlobals() })

async function playing(n: number, more: Partial<Play> = {}, h: object = {}) {
  server = film(n, more)
  s = new M.Session('movie', 'tt1', null, {}, null, { ...host, ...h } as never)
  let seen = -1
  s.onChange(v => { view = v; if (v.note && v.note.n !== seen) { seen = v.note.n; notes.push(v.note.text) } })
  void s.load()
  await settle(0)
  s.startedPlaying(view.open!.attempt, 0)
  await settle(0)
  expect(s.stream()?.key).toBe('k0')
}
/** The current round answered with these reads, in its order. */
const answer = async (reads: (string[] | null)[] | null, o?: { seconds?: (number | null)[]; why?: (string | null)[] }) => { asks[asks.length - 1].answer(reads, o); await settle(0) }
/** The file open now, played. */
const plays = async () => { s.startedPlaying(view.open!.attempt, view.open!.at); await settle(0) }
/** Back on the one before after a try, playing: the next step after its moment (HUNT_RESUME_MS). */
const resumes = async () => { await plays(); await settle(1_600) }

describe('looking for Hindi in the versions that claim it', () => {
  test('nine claim it, the seventh has it: checked afresh four at a time, one ask at a time, then switched to', async () => {
    await playing(9)
    s.findVersion('hi')
    await settle(0)
    expect(view.held).toBe('Switching to Hindi…')
    expect(nums(0)).toEqual([1, 2, 3, 4])
    expect(asks[0].fresh).toBe(true)
    await answer([en, en, en, en])
    expect(nums(1)).toEqual([5, 6, 7, 8])
    await answer([en, en, hi, en])
    expect(asks).toHaveLength(2)
    expect(most).toBe(1)
    expect(s.stream()?.key).toBe('k7')
  })

  test('the first confirmed one won\'t play: back on the one playing, quietly, then the next confirmed one', async () => {
    await playing(4)
    s.findVersion('hi')
    await settle(0)
    await answer([en, hi, en, hi])
    expect(s.stream()?.key).toBe('k2')
    s.error(view.open!.attempt, 'broke', { retry: false })
    await settle(0)
    expect(s.stream()?.key).toBe('k0')
    expect(view.line).toBe(M.SWITCHING_BACK)
    await resumes()
    expect(s.stream()?.key).toBe('k4')
    // (No more checks: both were read already.)
    expect(asks).toHaveLength(1)
    expect(notes.filter(n => /available|back where/.test(n))).toEqual([])
  })

  test('a version that wouldn\'t play isn\'t offered in Audio again this play', async () => {
    await playing(2)
    expect(s.audioChoices().elsewhere).toEqual(['hi'])
    s.findVersion('hi')
    await settle(0)
    await answer([en, hi])
    expect(s.stream()?.key).toBe('k2')
    s.error(view.open!.attempt, 'broke', { retry: false })
    await settle(0)
    await resumes()
    expect(s.stream()?.key).toBe('k0')
    expect(notes.at(-1)).toBe("Hindi isn't available right now. Still in English.")
    expect(s.audioChoices().elsewhere).toEqual([])
  })

  test('not in it after all (by its own tracks): back, and the next confirmed one', async () => {
    await playing(4)
    s.findVersion('hi')
    await settle(0)
    await answer([hi, en, hi, en])
    expect(s.stream()?.key).toBe('k1')
    await plays()
    // (All its tracks listed, none Hindi.)
    s.setTracks(view.open!.attempt, { languages: ['en', 'ta'], playing: 0 })
    await settle(0)
    expect(s.stream()?.key).toBe('k0')
    await resumes()
    expect(s.stream()?.key).toBe('k3')
  })

  test('one the check couldn\'t confirm only as the first try; after it, only confirmed ones', async () => {
    await playing(4)
    s.findVersion('hi')
    await settle(0)
    // Unread (busy) and none confirmed: the first that claims it is tried once.
    await answer([null, en, en, en], { why: ['busy', null, null, null] })
    expect(s.stream()?.key).toBe('k1')
    s.error(view.open!.attempt, 'broke', { retry: false })
    await settle(0)
    await resumes()
    // (Nothing confirmed to try after it: said not to be there, "right now" as one couldn't be read.)
    expect(s.stream()?.key).toBe('k0')
    expect(notes.at(-1)).toBe("Hindi isn't available right now. Still in English.")
  })

  test('far too short (an error clip) or gone: never tried', async () => {
    await playing(4)
    s.findVersion('hi')
    await settle(0)
    await answer([hi, null, hi, en], { seconds: [60, null, 7_000, null], why: [null, 'gone', null, null] })
    expect(s.stream()?.key).toBe('k3')
  })

  test('within the limits: at most so many checks and switches', async () => {
    await playing(9, { audioPickChecks: 5, audioPickSwitches: 2 })
    s.findVersion('hi')
    await settle(0)
    await answer([en, en, en, en])
    // (One check left: an ask of one.)
    expect(nums(1)).toEqual([5])
    await answer([en])
    // (No checks left: the next that claims it, unread, as the first try; no more asks.)
    expect(asks).toHaveLength(2)
    expect(s.stream()?.key).toBe('k6')
    s.close()
    asks = []
    await playing(4, { audioPickSwitches: 2 })
    s.findVersion('hi')
    await settle(0)
    await answer([hi, hi, hi, hi])
    s.error(view.open!.attempt, 'broke', { retry: false }); await settle(0); await resumes()
    expect(s.stream()?.key).toBe('k2')
    s.error(view.open!.attempt, 'broke', { retry: false }); await settle(0); await resumes()
    // (Two switches made: no third, though k3 and k4 were shown to have it.)
    expect(s.stream()?.key).toBe('k0')
    expect(notes.at(-1)).toBe("Hindi isn't available right now. Still in English.")
  })

  test('within the time limit', async () => {
    await playing(9, { audioPickMs: 10_000 })
    s.findVersion('hi')
    await settle(0)
    await settle(11_000)
    await answer([en, en, en, en])
    expect(asks).toHaveLength(1)
    expect(notes.at(-1)).toBe("Hindi isn't available right now. Still in English.")
  })

  test('none has it: "for this one" only once every claiming version was read without it', async () => {
    await playing(9, { audioPickChecks: 12 })
    s.findVersion('hi')
    await settle(0)
    await answer([en, en, en, en])
    await answer([en, en, en, en])
    expect(notes.some(n => n.includes("isn't available"))).toBe(false)
    expect(nums(2)).toEqual([9])
    await answer([en])
    expect(notes.at(-1)).toBe("Hindi isn't available for this one")
    expect(view.held).toBeNull()
  })

  test('a party: one try', async () => {
    const party = { party: () => ({ next: () => null, language: () => '' }) }
    await playing(4, {}, party)
    s.findVersion('hi')
    await settle(0)
    await answer([hi, hi, en, en])
    expect(s.stream()?.key).toBe('k1')
    s.error(view.open!.attempt, 'broke', { retry: false })
    await settle(0)
    await resumes()
    expect(s.stream()?.key).not.toBe('k2')
  })

  test('called off by another pick, a failure of the file playing, or the player closing: no more asks', async () => {
    for (const end of ['pick', 'close', 'fail'] as const) {
      await playing(9)
      s.findVersion('hi')
      await settle(0)
      if (end === 'pick') s.pickAuto()
      if (end === 'close') s.close()
      if (end === 'fail') s.error(view.open!.attempt, 'broke', { retry: false })
      await answer([en, en, en, en])
      await settle(60_000)
      expect(asks).toHaveLength(1)
      asks = []
      s.close()
    }
  })
})
