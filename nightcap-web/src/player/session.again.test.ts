import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Play, Stream } from '../types'
import type { PlayAsk } from './session'

// Add-ons still answering (the server's progressive play answer, as the Android TV's WatchActivity takes
// it): the play asked again under its links' token while some are, one ask at a time; each answer merged
// in; nothing said to be missing while they answer; the wanted version switched to when it comes late.

const TOK = 'abcdefghijklmnop0123'
type Again = Play | 'fail' | 'hold'

const server = {
  play: null as Play | null,
  /** The answers to each ask again, in turn ('hold': held until called off). */
  again: [] as Again[],
  asks: [] as PlayAsk[],
  signals: [] as AbortSignal[],
  /** Asks under way at once (never more than one). */
  open: 0,
  most: 0,
  /** The held ask's answer, given when the test says (release). */
  held: null as ((p: Play) => void) | null,
  /** Every source's answer (more=1), given when the test says (giveMore). */
  more: null as ((p: Play) => void) | null,
}

const host = {
  play: vi.fn(async (_type: string, _id: string, o: PlayAsk) => {
    server.asks.push({ ...o, signal: undefined })
    if (o.more) return new Promise<Play>(yes => { server.more = p => { server.more = null; yes(JSON.parse(JSON.stringify(p)) as Play) } })
    if (!o.again) {
      if (!server.play) throw new Error('no answer')
      return JSON.parse(JSON.stringify(server.play)) as Play
    }
    if (o.signal) server.signals.push(o.signal)
    server.open++
    server.most = Math.max(server.most, server.open)
    const done = () => { server.open-- }
    const r = server.again.shift() ?? 'hold'
    if (r === 'fail') { done(); throw new Error('no') }
    if (r === 'hold') {
      return new Promise<Play>((yes, no) => {
        server.held = p => { server.held = null; done(); yes(JSON.parse(JSON.stringify(p)) as Play) }
        o.signal?.addEventListener('abort', () => { server.held = null; done(); no(Object.assign(new Error('aborted'), { name: 'AbortError' })) })
      })
    }
    done()
    return JSON.parse(JSON.stringify(r)) as Play
  }),
  askLink: vi.fn(async (link: string) => {
    const i = Number(/\/(\d+)(\?|$)/.exec(link)?.[1])
    return { status: 200, retryAfter: null, header: () => null, where: { url: `https://cdn.test/f${i}`, direct: false } }
  }),
  renewLinks: vi.fn(async () => ({ token: 'zyxwvutsrqponmlk9876', linksExpireAt: Date.now() + 6 * 3600_000 })),
  audioLanguages: vi.fn(async () => ({ languages: [] })),
  sourceFailed: vi.fn(),
  sourceGone: vi.fn(),
  sourcePlayed: vi.fn(),
  canPlay: () => true,
  tracksSwitchable: () => false,
  nothingPlaysHere: 'Nothing plays here',
  notOutYet: (r: string) => `Not out yet (${r})`,
  headerIndexes: false,
  profileKey: () => 'p1',
}

function fakeFetch(): Promise<Response> {
  return Promise.resolve({ type: 'cors', status: 206, headers: new Headers(), body: null, text: async () => '' } as unknown as Response)
}

function stream(i: number, more: Partial<Stream> = {}): Stream {
  return {
    url: `/s/${TOK}/${i}`, addon: 'AIOStreams', filename: `Film.2024.1080p.WEB-DL.${i}.mkv`, resolution: '1080p', hdr: [],
    size: 2e9, cached: true, direct: false, languages: ['en'], label: '1080p · WEB-DL', key: `k${i}`, verified: true,
    service: 'servicea', kind: 'debrid', seconds: 7200, ...more,
  } as Stream
}
const hindi = (i: number, more: Partial<Stream> = {}) => stream(i, { languages: ['hi'], filename: `Film.2024.1080p.HINDI.${i}.mkv`, match: true, ...more })
function answer(streams: Stream[], more: Partial<Play> = {}): Play {
  return { id: 'tt0000001', type: 'movie', name: 'Film', resume: 0, runtimeMs: 7200_000, streams, subtitles: [], why: [], asked: [],
    linksExpireAt: Date.now() + 6 * 3600_000, audioLanguage: 'hi', originalLanguage: 'en', linksToken: TOK, quality: '1080p',
    switchWithinMs: 300_000, switchLengthDiffMs: 120_000, ...more } as Play
}

type S = import('./session').Session
type V = import('./session').View
let M: typeof import('./session')
let s: S
let view: V
let notes: string[]
const moment = { playing: true, busy: false, timeMs: 60_000, lengthMs: 7200_000 }

async function start(play: Play, o: { binge?: string | null; party?: boolean; carry?: Record<string, string> } = {}) {
  server.play = play
  const h = o.party ? { ...host, party: () => ({ language: () => '', copy: (x: Stream) => (x.key === 'k9' ? 'exact' : 'close'),
    // (The party's file, k9, first whenever it may be tried.)
    next: (streams: Stream[], _open: number[], tryable: number[]) => { const i = streams.findIndex(x => x.key === 'k9'); return i >= 0 && tryable.indexOf(i) >= 0 ? i : null } }) } : host
  s = new M.Session('movie', 'tt0000001', o.binge ?? null, o.carry ?? {}, null, h)
  s.onChange(v => { view = v; if (v.note && notes[notes.length - 1] !== v.note.text) notes.push(v.note.text) })
  s.setPage({ moment: () => moment })
  void s.load()
  await vi.advanceTimersByTimeAsync(0)
}
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
async function plays() {
  const o = view.open!
  s.startedPlaying(o.attempt, o.at)
  await settle(0)
}
const playing = () => s.stream()?.key
/** The held ask answered with [p]. */
async function release(p: Play) {
  expect(server.held).not.toBeNull()
  server.held!(p)
  await settle(0)
}
const againAsks = () => server.asks.filter(a => a.again)

beforeEach(async () => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', vi.fn(fakeFetch))
  vi.stubGlobal('location', { protocol: 'https:', origin: 'https://nightcap.test' })
  server.play = null
  server.again = []
  server.asks = []
  server.signals = []
  server.open = 0
  server.most = 0
  server.held = null
  server.more = null
  notes = []
  Object.assign(moment, { playing: true, busy: false, timeMs: 60_000, lengthMs: 7200_000 })
  host.play.mockClear()
  vi.resetModules()
  M = await import('./session')
})
afterEach(() => {
  s?.close()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('asking again', () => {
  test('under the same token while add-ons answer, one at a time, until none is left', async () => {
    server.again = [answer([stream(0)], { pending: 1 }), answer([stream(0)], { pending: 0 })]
    await start(answer([stream(0)], { pending: 2 }))
    await settle(0)
    expect(againAsks().map(a => [a.again, a.pending])).toEqual([[TOK, 2], [TOK, 1]])
    expect(server.most).toBe(1)
    // (None left: nothing more is asked.)
    await settle(60_000)
    expect(againAsks()).toHaveLength(2)
  })

  test('no pending, or no token: never asked', async () => {
    await start(answer([stream(0)], { pending: 0 }))
    await settle(60_000)
    expect(againAsks()).toHaveLength(0)
    s.close()
    await start(answer([stream(0)], { pending: 2, linksToken: null }))
    await settle(60_000)
    expect(againAsks()).toHaveLength(0)
  })

  test('three failures in a row stop it, 5 s apart; a success in between starts the count again', async () => {
    server.again = ['fail', 'fail', answer([stream(0)], { pending: 2 }), 'fail', 'fail', 'fail']
    await start(answer([stream(0)], { pending: 2 }))
    await settle(0)
    expect(againAsks()).toHaveLength(1)
    await settle(4_999)
    expect(againAsks()).toHaveLength(1)
    await settle(1)
    expect(againAsks()).toHaveLength(2)
    await settle(5_000)
    // (The third ask answered: asked again at once, then two more failures 5 s apart, then it stops.)
    expect(againAsks()).toHaveLength(4)
    await settle(10_000)
    expect(againAsks()).toHaveLength(6)
    await settle(120_000)
    expect(againAsks()).toHaveLength(6)
  })

  test('closing the player calls off the ask the server holds, and nothing more is asked', async () => {
    server.again = ['hold']
    await start(answer([stream(0)], { pending: 2 }))
    await plays()
    expect(server.signals).toHaveLength(1)
    expect(server.signals[0].aborted).toBe(false)
    s.close()
    expect(server.signals[0].aborted).toBe(true)
    await settle(120_000)
    expect(againAsks()).toHaveLength(1)
  })

  test('a held ask that never answers is given up on (90 s, as Android), and counts as a failure', async () => {
    server.again = ['hold', 'hold', 'hold']
    await start(answer([stream(0)], { pending: 1 }))
    await settle(89_999)
    expect(server.signals[0].aborted).toBe(false)
    await settle(1)
    expect(server.signals[0].aborted).toBe(true)
    await settle(5_000)
    expect(againAsks()).toHaveLength(2)
    await settle(400_000)
    expect(againAsks()).toHaveLength(3)
  })

  test('a party’s player asks for every add-on’s, the first time and again', async () => {
    server.again = [answer([stream(0)], { pending: 0 })]
    await start(answer([stream(0)], { pending: 1 }), { party: true })
    await settle(0)
    expect(server.asks.map(a => !!a.all)).toEqual([true, true])
  })
})

describe('merging', () => {
  test('the new order, the file playing kept (by its key), and what was learned of the others', async () => {
    server.again = ['hold']
    await start(answer([stream(0), stream(1, { seen: true }), stream(2)], { pending: 1 }))
    await plays()
    expect(playing()).toBe('k0')
    // The next answer: another order, without the one playing, one new; k1 no longer seen there.
    await release(answer([stream(3), stream(2), stream(1, { seen: true })], { pending: 0 }))
    expect(view.play!.streams.map(x => x.key)).toEqual(['k3', 'k2', 'k1', 'k0'])
    expect(playing()).toBe('k0')
    expect(view.current).toBe(3)
    expect(view.play!.streams[2].seen).toBe(true)
  })

  test('a merge while a file is opening: the file being opened is still stream(), whatever its place now', async () => {
    server.again = ['hold']
    await start(answer([stream(0), stream(1)], { pending: 1 }))
    const opened = view.open!
    expect(s.stream()?.key).toBe('k0')
    await release(answer([stream(3), stream(1), stream(0)], { pending: 0 }))
    // (The open's place was asked for before the merge: it now names another file; stream() doesn't.)
    expect(view.play!.streams[opened.index].key).not.toBe('k0')
    expect(s.stream()?.key).toBe('k0')
  })

  test('every source’s answer (more=1) merges too, whichever lands first: nothing that came is lost', async () => {
    for (const moreFirst of [true, false]) {
      server.again = ['hold']
      // (Tamil picked, none here: every source is asked for at once, while an ask again is held.)
      await start(answer([stream(0)], { pending: 1, moreSources: true }), { carry: { pick: 'ta' } })
      await plays()
      expect(server.more).not.toBeNull()
      const again = answer([stream(0), stream(1)], { pending: 0 })
      const more = answer([stream(0), stream(2, { languages: ['ta'] })], { pending: 0 })
      if (moreFirst) { server.more!(more); await settle(0); await release(again) } else { await release(again); server.more!(more); await settle(0) }
      expect([...view.play!.streams.map(x => x.key)].sort()).toEqual(['k0', 'k1', 'k2'])
      expect(playing()).toBe('k0')
      s.close()
    }
  })

  test('new subtitles are added by their address', async () => {
    const sub = (u: string) => ({ url: u, lang: 'eng', language: 'English', release: '', addon: 'subs' })
    server.again = [answer([stream(0)], { pending: 0, subtitles: [sub('/s/a'), sub('/s/b')] })]
    await start(answer([stream(0)], { pending: 1, subtitles: [sub('/s/a')] }))
    await settle(0)
    expect(s.subtitleList().map(x => x.url)).toEqual(['/s/a', '/s/b'])
  })
})

describe('nothing yet', () => {
  test('no files while add-ons answer: the loading screen stays, then the first that comes plays', async () => {
    server.again = ['hold']
    await start(answer([], { pending: 2 }))
    expect(view.ended).toBeNull()
    expect(view.loading).toBe(true)
    expect(view.line).toBe('Still looking for sources…')
    expect(view.open).toBeNull()
    await release(answer([stream(5)], { pending: 1 }))
    expect(view.open?.index).toBe(0)
    expect(playing()).toBe('k5')
    expect(view.ended).toBeNull()
  })

  test('none ever came: said once the last add-on has answered', async () => {
    server.again = [answer([], { pending: 1 }), answer([], { pending: 0 })]
    await start(answer([], { pending: 2 }))
    await settle(0)
    expect(view.ended).toBe(M.NOTHING_YET)
  })

  test('none came and the asks failed three times: said then', async () => {
    server.again = ['fail', 'fail', 'fail']
    await start(answer([], { pending: 2 }))
    expect(view.ended).toBeNull()
    await settle(10_000)
    expect(view.ended).toBe(M.NOTHING_YET)
  })

  test('every file failed while add-ons answer: held for theirs, then on', async () => {
    server.again = ['hold']
    await start(answer([stream(0, { verified: false })], { pending: 1 }))
    // (Its only file fails to start.)
    s.error(view.open!.attempt, 'broke', { retry: false })
    await settle(0)
    expect(view.ended).toBeNull()
    expect(view.line).toBe('Still looking for sources…')
  })

  test('the picked language missing isn’t said to be unavailable while add-ons answer', async () => {
    server.again = ['hold']
    await start(answer([stream(0)], { pending: 1 }), { carry: { pick: 'ta' } })
    await plays()
    expect(notes.some(n => n.includes("isn't available"))).toBe(false)
  })
})

describe('the words', () => {
  test('"not found yet" while add-ons answer, then "wasn’t found" if it never came', async () => {
    server.again = ['hold']
    await start(answer([stream(0)], { pending: 1 }))
    await plays()
    expect(notes).toContain('Hindi not found yet – playing English')
    await release(answer([stream(0), stream(1)], { pending: 0 }))
    expect(notes[notes.length - 1]).toBe("Hindi wasn't found for this one")
    // (Said once each.)
    expect(notes.filter(n => n.startsWith('Hindi')).length).toBe(2)
  })

  test('nothing said when the wanted language plays, or once nothing is left to answer', async () => {
    await start(answer([hindi(0)], { pending: 1 }))
    await plays()
    expect(notes.some(n => n.includes('not found'))).toBe(false)
    s.close()
    notes = []
    await start(answer([stream(0)], { pending: 0 }))
    await plays()
    expect(notes.some(n => n.includes('not found') || n.includes("wasn't found"))).toBe(false)
  })
})

describe('switching to the wanted version when it comes', () => {
  /** Plays an English file while add-ons answer, then the next answer brings [late]. */
  async function lateComes(late: Stream[], o: { before?: () => void; first?: Partial<Stream>; binge?: string; carry?: Record<string, string> } = {}) {
    server.again = ['hold']
    await start(answer([stream(0, o.first)], { pending: 1 }), { binge: o.binge, carry: o.carry })
    await plays()
    o.before?.()
    server.again = ['hold']
    await release(answer([stream(0, o.first), ...late], { pending: 0 }))
  }

  test('a verified, ready match in the wanted language: switched, from the same moment, and said', async () => {
    await lateComes([hindi(1)])
    expect(view.held ?? view.line).toBe('Switching to Hindi…')
    expect(playing()).toBe('k1')
    await plays()
    expect(notes[notes.length - 1]).toBe('Hindi version found – switched')
  })

  test('not when it isn’t a match, isn’t verified, isn’t downloaded, or was seen gone', async () => {
    for (const late of [hindi(1, { match: false }), hindi(1, { verified: false }), hindi(1, { cached: false }), hindi(1, { seen: true }), hindi(1, { otherLength: 'Runs 1 h' })]) {
      await lateComes([late])
      expect(playing()).toBe('k0')
      s.close()
    }
  })

  test('not when its length differs too much (a known length on both)', async () => {
    await lateComes([hindi(1, { seconds: 7200 + 121 })])
    expect(playing()).toBe('k0')
    s.close()
    await lateComes([hindi(1, { seconds: 7200 + 119 })])
    expect(playing()).toBe('k1')
    s.close()
    await lateComes([hindi(1, { seconds: undefined })])
    expect(playing()).toBe('k1')
  })

  test('not while paused, a menu is open, or near the end', async () => {
    await lateComes([hindi(1)], { before: () => { moment.playing = false } })
    expect(playing()).toBe('k0')
    s.close()
    moment.playing = true
    await lateComes([hindi(1)], { before: () => { moment.busy = true } })
    expect(playing()).toBe('k0')
    s.close()
    moment.busy = false
    await lateComes([hindi(1)], { before: () => { moment.timeMs = 7200_000 - 299_000 } })
    expect(playing()).toBe('k0')
    s.close()
    moment.timeMs = 7200_000 - 301_000
    await lateComes([hindi(1)])
    expect(playing()).toBe('k1')
  })

  test('not after the switch window, from the first picture', async () => {
    await lateComes([hindi(1)], { before: () => { vi.setSystemTime(Date.now() + 300_001) } })
    expect(playing()).toBe('k0')
  })

  test('not once the viewer picked a track or a version by hand', async () => {
    await lateComes([hindi(1)], { before: () => s.pickTrack('en', false, 1, () => true, false) })
    expect(playing()).toBe('k0')
    s.close()
    // Another version picked (Try another version), playing: never switched from it.
    server.again = ['hold']
    await start(answer([stream(0), stream(2)], { pending: 1 }))
    await plays()
    s.tryAnother()
    await settle(0)
    expect(playing()).toBe('k2')
    await plays()
    await release(answer([stream(0), stream(2), hindi(1)], { pending: 0 }))
    expect(playing()).toBe('k2')
  })

  test('a quality the viewer picked only limits it to that quality', async () => {
    await lateComes([hindi(1, { resolution: '4K' })], { carry: { quality: '1080p' } })
    expect(playing()).toBe('k0')
    s.close()
    await lateComes([hindi(1, { resolution: '4K' }), hindi(2)], { carry: { quality: '1080p' } })
    expect(playing()).toBe('k2')
  })

  test('playing a match: a sharper match in the same language only, and not the binge’s own release', async () => {
    const first: Partial<Stream> = { languages: ['hi'], match: true, resolution: '1080p', bingeGroup: 'grp' }
    await lateComes([hindi(1, { resolution: '4K', filename: 'Film.2160p.HINDI.mkv' })], { first })
    expect(playing()).toBe('k1')
    await plays()
    expect(notes[notes.length - 1]).toBe('4K version found – switched')
    s.close()
    await lateComes([hindi(1, { resolution: '720p' })], { first })
    expect(playing()).toBe('k0')
    s.close()
    await lateComes([hindi(1, { resolution: '4K', languages: ['hi', 'en'] })], { first })
    expect(playing()).toBe('k0')
    s.close()
    await lateComes([hindi(1, { resolution: '4K' })], { first, binge: 'grp' })
    expect(playing()).toBe('k0')
  })

  test('never in a party: there the party’s very file is switched to, from a copy that isn’t it', async () => {
    server.again = ['hold']
    await start(answer([stream(0)], { pending: 1 }), { party: true })
    await plays()
    await release(answer([stream(0), hindi(1)], { pending: 1 }))
    expect(playing()).toBe('k0')
    expect(notes.some(n => n.includes('not found'))).toBe(false)
    // The party's very file comes: switched to it.
    server.again = ['hold']
    await settle(0)
    await release(answer([stream(0), hindi(1), stream(9)], { pending: 0 }))
    expect(playing()).toBe('k9')
    expect(view.line).toBe('Switching…')
  })
})
