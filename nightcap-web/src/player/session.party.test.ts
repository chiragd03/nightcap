import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Play, Stream } from '../types'
import type { Host, View } from './session'

// The session in a watch party (the web app's only: session.ts's Host.party): the party's file first,
// then the usual order; a start held on its first picture for a minute with no file change and no
// "Resumed at"; and nothing of this without a party (the Samsung/LG app's host has no party member).

const opened: string[] = []
const failed: string[] = []
let answer: Play
function stream(i: number, more: Partial<Stream> = {}): Stream {
  return { url: `https://cdn.test/f${i}`, addon: 'AIOStreams', filename: `Film.2024.1080p.WEB-DL.${i}.mp4`, resolution: '1080p', hdr: [], size: 2e9,
    cached: true, direct: true, languages: ['en'], label: '1080p', key: `k${i}`, verified: true, ...more } as Stream
}
const play = (streams: Stream[], more: Partial<Play> = {}) =>
  ({ id: 'tt0000001', type: 'movie', name: 'Film', resume: 0, runtimeMs: 7_200_000, streams, subtitles: [], why: [], asked: [], ...more }) as Play

function hostWith(party?: Host['party']): Host {
  return {
    play: vi.fn(async () => JSON.parse(JSON.stringify(answer)) as Play),
    askLink: vi.fn(async () => { throw new Error('not asked') }),
    renewLinks: vi.fn(async () => ({ token: 'x', linksExpireAt: Date.now() + 3_600_000 })),
    audioLanguages: vi.fn(async () => ({ languages: [] })),
    sourceFailed: vi.fn((_i: string, _a: string, why: string) => { failed.push(why) }),
    sourceGone: vi.fn(), sourcePlayed: vi.fn(),
    canPlay: () => true, tracksSwitchable: () => false, nothingPlaysHere: 'Nothing plays here', notOutYet: () => 'Not out yet',
    headerIndexes: false, profileKey: () => 'p1',
    ...(party ? { party } : {}),
  }
}

let M: typeof import('./session')
let s: import('./session').Session
let view: View
async function start(host: Host) {
  s = new M.Session('movie', 'tt0000001', null, {}, null, host)
  s.onChange(v => { view = v; if (v.open) opened.push(v.open.url) })
  void s.load()
  await vi.advanceTimersByTimeAsync(0)
}

beforeEach(async () => {
  vi.useFakeTimers()
  opened.length = 0
  failed.length = 0
  vi.resetModules()
  M = await import('./session')
})
afterEach(() => { s?.close(); vi.useRealTimers() })

describe('the session in a watch party', () => {
  test('the party’s file first, then (it failing) the next the party picks, then the usual order', async () => {
    answer = play([stream(0), stream(1), stream(2), stream(3)])
    const picks = [2, 3, null]
    const seen: number[][] = []
    await start(hostWith(() => ({ next: (_st, open) => { seen.push(open); return picks.shift() ?? null }, language: () => '' })))
    expect(view.open?.index).toBe(2)
    s.error(view.open!.attempt, 'broken')
    await vi.advanceTimersByTimeAsync(0)
    expect(view.open?.index).toBe(3)
    expect(seen[1]).toEqual([0, 1, 3])
    s.error(view.open!.attempt, 'broken')
    await vi.advanceTimersByTimeAsync(0)
    expect(view.open?.index).toBe(0)
  })

  test('the party never gets a file named as another title’s, or seen gone: only to try first by link', async () => {
    answer = play([stream(0, { otherLength: 'Runs 1 h' }), stream(1, { dead: true }), stream(2)])
    let got: { open: number[]; tryable: number[] } | null = null
    await start(hostWith(() => ({ next: (_st, open, tryable) => { got = { open, tryable }; return null }, language: () => '' })))
    expect(got).toEqual({ open: [2], tryable: [0, 1, 2] })
    expect(view.open?.index).toBe(2)
  })

  test('a pick outside what may be tried is ignored', async () => {
    answer = play([stream(0), stream(1, { cached: false })])
    await start(hostWith(() => ({ next: () => 7, language: () => '' })))
    expect(view.open?.index).toBe(0)
  })

  test('held on its first picture a minute: no file change, no failure, no "Resumed at"', async () => {
    answer = play([stream(0), stream(1)], { resume: 0 })
    await start(hostWith(() => ({ next: () => null, language: () => '' })))
    const o = view.open!
    s.begin(o.attempt)
    // (The party's spot, 20 minutes in: the session's own start is the party's, not this profile's place.)
    s.startedPlaying(o.attempt, -1)
    expect(view.loading).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(view.open?.attempt).toBe(o.attempt)
    expect(failed).toEqual([])
    expect(view.note).toBe(null)
  })

  test('without a party (the TV app’s host): the usual order, the wanted language’s dead file first', async () => {
    answer = play([stream(0, { languages: ['fr'] }), stream(1, { dead: true })], { audioLanguage: 'en', originalLanguage: 'en' })
    await start(hostWith())
    expect(view.open?.index).toBe(1)
  })

  test('in a party: the party’s order, no language swap first', async () => {
    answer = play([stream(0, { languages: ['fr'] }), stream(1, { dead: true })], { audioLanguage: 'en', originalLanguage: 'en' })
    await start(hostWith(() => ({ next: () => null, language: () => '' })))
    expect(view.open?.index).toBe(0)
  })

  test('none of the party’s files left: this device’s own, in the party’s language first', async () => {
    // (Its own order would play the English file; the party is in Hindi.)
    answer = play([stream(0, { languages: ['en'] }), stream(1, { languages: ['hi'] })], { audioLanguage: 'en', originalLanguage: 'en' })
    await start(hostWith(() => ({ next: () => null, language: () => 'hi' })))
    expect(view.open?.index).toBe(1)
    // (A party whose language isn't known: the usual order.)
    s.close()
    await start(hostWith(() => ({ next: () => null, language: () => '' })))
    expect(view.open?.index).toBe(0)
  })

  test('a party that is over (its hook says none): the usual rules', async () => {
    answer = play([stream(0, { languages: ['fr'] }), stream(1, { dead: true })], { audioLanguage: 'en', originalLanguage: 'en' })
    await start(hostWith(() => null))
    expect(view.open?.index).toBe(1)
  })
})
