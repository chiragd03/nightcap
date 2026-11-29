import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { Events } from './engine'

// The <video> engine's own rules, on a stand-in video element: the resume seek kept to the file opened
// last and put right only once before it starts, "started" as the Android TV counts it, the end not taken
// for a pause. (How a real TV's player behaves is checked on the TV.)

class FakeVideo extends EventTarget {
  currentTime = 0
  duration = NaN
  paused = true
  ended = false
  seeking = false
  readyState = 0
  volume = 1
  className = ''
  preload = ''
  style: Record<string, string> = {}
  buffered = { length: 0, start: () => 0, end: () => 0 }
  textTracks = Object.assign([], { onaddtrack: null })
  seeks: number[] = []
  constructor() {
    super()
    let t = 0
    Object.defineProperty(this, 'currentTime', { get: () => t, set: (v: number) => { t = v; this.seeks.push(v) } })
  }
  setAttribute() {}
  removeAttribute() {}
  remove() {}
  load() {}
  play() { this.paused = false; return Promise.resolve() }
  pause() { this.paused = true }
  fire(name: string) { this.dispatchEvent(new Event(name)) }
  /** Playback reaching [t] (s), as timeupdate tells it. */
  at(t: number) {
    Object.getOwnPropertyDescriptor(this, 'currentTime')!.set!.call(this, t)
    this.seeks.pop()
    this.fire('timeupdate')
  }
}

let v: FakeVideo
let events: Events & { log: string[] }

beforeEach(() => {
  v = new FakeVideo()
  vi.stubGlobal('document', { createElement: () => v })
  const log: string[] = []
  events = {
    log,
    playing: () => log.push('playing'), started: () => log.push('started'), paused: () => log.push('paused'),
    time: () => {}, length: () => {}, buffering: () => {}, ended: () => log.push('ended'),
    error: () => log.push('error'), tracks: () => {}, cue: () => {},
  } as Events & { log: string[] }
})

async function engine() {
  const { VideoEngine } = await import('./video')
  return new VideoEngine({ appendChild: () => {} } as unknown as HTMLElement, events)
}

describe('the resume seek', () => {
  test('asked once the file says its length, and never put right mid-film', async () => {
    const e = await engine()
    e.open('https://cdn.test/a', 120_000)
    v.fire('loadedmetadata')
    expect(v.seeks).toEqual([120])
    v.fire('seeked')
    v.readyState = 4
    v.fire('canplay')
    v.fire('playing')
    v.at(120); v.at(120.5)
    expect(events.log).toContain('started')
    // Mid-film: a skip of yours, a stall, a track switch. canplay again: no jump back.
    v.at(3120)
    v.fire('canplay')
    expect(v.seeks).toEqual([120])
  })

  test("a platform player that dropped it: asked once more at the first canplay, before it starts", async () => {
    const e = await engine()
    e.open('https://cdn.test/a', 120_000)
    v.fire('loadedmetadata')
    // (The player starts from 0 anyway.)
    Object.getOwnPropertyDescriptor(v, 'currentTime')!.set!.call(v, 0)
    v.seeks.pop()
    v.fire('canplay')
    expect(v.seeks).toEqual([120, 120])
    v.fire('canplay')
    expect(v.seeks).toEqual([120, 120])
  })

  test("a file that failed before its length never seeks the next one", async () => {
    const e = await engine()
    e.open('https://cdn.test/a', 300_000)
    e.open('https://cdn.test/b', 0)
    v.fire('loadedmetadata')
    expect(v.seeks).toEqual([])
  })
})

describe('started, the Android TV way', () => {
  test('the picture up: a frame played and the time moving a little', async () => {
    const e = await engine()
    e.open('https://cdn.test/a', 0)
    v.readyState = 4
    v.fire('playing')
    v.at(0); v.at(0.2)
    expect(events.log).not.toContain('started')
    v.at(0.4)
    expect(events.log.filter(x => x === 'started')).toHaveLength(1)
    v.at(5)
    expect(events.log.filter(x => x === 'started')).toHaveLength(1)
  })

  test('no frame told: the time moved 1.5 s; a jump over 2 s starts the count again', async () => {
    const e = await engine()
    e.open('https://cdn.test/a', 0)
    v.at(0); v.at(10)
    expect(events.log).not.toContain('started')
    v.at(11)
    expect(events.log).not.toContain('started')
    v.at(11.6)
    expect(events.log).toContain('started')
  })
})

test('the end is the end, not a pause', async () => {
  const e = await engine()
  e.open('https://cdn.test/a', 0)
  v.ended = true
  v.fire('pause')
  v.fire('ended')
  expect(events.log).toEqual(['ended'])
})

// A watch party's open: held on its first picture at the party's spot, never played; a TV that shows no
// picture without playing is played muted, paused at once and moved there; the party's speed, mute and
// buffering, and a jump told with where it came from.
describe('held open (watch party)', () => {
  const party = () => {
    const log = events.log
    Object.assign(events, {
      firstPicture: () => log.push('firstPicture'), played: () => log.push('played'),
      rate: (r: number) => log.push(`rate ${r}`), sought: (a: number, b: number) => log.push(`sought ${Math.round(a)}→${Math.round(b)}`),
    })
  }

  test('opens paused at the spot, then says its first picture (no start, no pause, no play)', async () => {
    party()
    const e = await engine()
    const plays = vi.spyOn(v, 'play')
    e.open('http://x/film.mkv', 0, false, undefined, undefined, { hold: () => 42_000 })
    expect(plays).not.toHaveBeenCalled()
    v.duration = 7200
    v.fire('loadedmetadata')
    expect(v.seeks).toEqual([42])
    v.readyState = 2
    v.fire('seeked')
    expect(events.log).toEqual(['firstPicture'])
    // (Held: its time moving after is no "started" of the TV's kind.)
    v.at(42.5); v.at(44.5)
    expect(events.log).toEqual(['firstPicture'])
  })

  test('no picture without playing: played muted, paused at once, moved to the spot, sound as the party has it', async () => {
    vi.useFakeTimers()
    try {
      party()
      const e = await engine()
      const muted = () => (v as unknown as { muted: boolean }).muted
      e.setMuted(true)
      e.open('http://x/film.mkv', 0, false, undefined, undefined, { hold: () => 30_000 })
      v.duration = 7200
      v.fire('loadedmetadata')
      expect(v.seeks).toEqual([30])
      vi.advanceTimersByTime(4_000)
      expect(v.paused).toBe(false)
      expect(muted()).toBe(true)
      v.readyState = 3
      v.at(30.3)
      v.fire('playing')
      expect(v.paused).toBe(true)
      v.fire('pause')
      expect(v.seeks).toEqual([30, 30])
      v.fire('seeked')
      expect(events.log).toEqual(['firstPicture'])
      e.setMuted(false)
      expect(muted()).toBe(false)
    } finally { vi.useRealTimers() }
  })

  test('speed, buffering, plays and jumps are told', async () => {
    party()
    const e = await engine()
    e.open('http://x/film.mkv', 0, false, undefined, undefined, { hold: () => 0 })
    v.fire('loadedmetadata')
    v.readyState = 2
    v.fire('loadeddata')
    expect(events.log).toEqual(['firstPicture'])
    e.setRate(1.05)
    expect((v as unknown as { playbackRate: number }).playbackRate).toBe(1.05)
    v.fire('ratechange')
    v.fire('play')
    v.fire('waiting')
    expect(e.isBuffering()).toBe(true)
    v.fire('playing')
    expect(e.isBuffering()).toBe(false)
    v.at(10)
    v.fire('seeking')
    v.currentTime = 70
    v.fire('seeked')
    expect(events.log).toEqual(['firstPicture', 'rate 1.05', 'played', 'playing', 'sought 10000→70000'])
    expect(e.canRate()).toBe(true)
  })
})

// T5 challenge: speeds checked once per file (a TV's player may ignore them, or put them back), a stream
// loaded from the party's spot left there, the no-picture fallback counted from the file's details.
describe('party speeds and held opens on a TV', () => {
  const rate = () => (v as unknown as { playbackRate: number }).playbackRate
  const opened = async () => {
    const e = await engine()
    e.open('http://x/film.mkv', 0, false, undefined, undefined, { hold: () => 0 })
    v.fire('loadedmetadata')
    v.readyState = 2
    v.fire('loadeddata')
    v.paused = false
    return e
  }

  /** Plays [ms] of wall time with the TV's time moving at [speed] (1 when it ignores the speed asked), read
   * with a coarse, jittery clock: up to ±50 ms, as a TV's currentTime. */
  const play = (ms: number, speed: number, at: { t: number; seed: number }) => {
    for (let k = 0; k < ms / 250; k++) {
      at.t += 0.25 * speed
      at.seed = (at.seed * 16807) % 2147483647
      const jitter = ((at.seed / 2147483647) - 0.5) * 0.1
      v.at(at.t + jitter)
      vi.advanceTimersByTime(250)
    }
  }

  for (const seed of [1, 7, 42, 99, 2024]) {
    test(`a speed that works, read with a jittery clock (seed ${seed}): kept, speeds stay on`, async () => {
      vi.useFakeTimers()
      try {
        const e = await opened()
        const at = { t: 100, seed }
        v.at(100)
        e.setRate(1.05)
        play(12_000, 1.05, at)
        expect(e.canRate()).toBe(true)
        expect(rate()).toBe(1.05)
        // (Decided: no more checks for this file.)
        e.setRate(0.95)
        play(12_000, 1, at)
        expect(e.canRate()).toBe(true)
      } finally { vi.useRealTimers() }
    })

    test(`a speed the TV ignores, read with a jittery clock (seed ${seed}): back to 1, jumps only`, async () => {
      vi.useFakeTimers()
      try {
        const e = await opened()
        const at = { t: 100, seed }
        v.at(100)
        e.setRate(1.05)
        play(12_000, 1, at)
        expect(e.canRate()).toBe(false)
        expect(rate()).toBe(1)
        e.setRate(0.95)
        expect(rate()).toBe(1)
      } finally { vi.useRealTimers() }
    })
  }

  test('speeds changing during the check (as the party corrects) are all counted', async () => {
    vi.useFakeTimers()
    try {
      const e = await opened()
      const at = { t: 100, seed: 3 }
      v.at(100)
      e.setRate(1.05)
      play(4_000, 1.05, at)
      e.setRate(0.95)
      play(4_000, 0.95, at)
      e.setRate(1.05)
      play(10_000, 1.05, at)
      expect(e.canRate()).toBe(true)
    } finally { vi.useRealTimers() }
  })

  test('a stall during the check (time barely moving, unsaid) decides nothing', async () => {
    vi.useFakeTimers()
    try {
      const e = await opened()
      const at = { t: 100, seed: 5 }
      v.at(100)
      e.setRate(1.05)
      play(3_000, 1.05, at)
      play(9_000, 0.1, at)
      expect(e.canRate()).toBe(true)
      expect(rate()).toBe(1.05)
    } finally { vi.useRealTimers() }
  })

  test('a speed the TV puts back: given up after the second time, no loop of rate events', async () => {
    const e = await opened()
    const told: number[] = []
    events.rate = r => told.push(r)
    e.setRate(1.05)
    const undo = () => { (v as unknown as { playbackRate: number }).playbackRate = 1; v.fire('ratechange') }
    undo()
    expect(e.canRate()).toBe(true)
    e.setRate(1.05)
    undo()
    expect(e.canRate()).toBe(false)
    e.setRate(1.05)
    expect(rate()).toBe(1)
    expect(told).toEqual([1])
  })

  test('a stream already in place for the party is not moved again; the fallback counts from its details', async () => {
    vi.useFakeTimers()
    try {
      events.firstPicture = () => events.log.push('firstPicture')
      const e = await engine()
      const plays = vi.spyOn(v, 'play')
      e.open('http://x/film.mkv', 0, false, undefined, undefined, { hold: () => 60_000, near: ms => ms >= 60_000 && ms <= 72_000 })
      // (Slow to say its details: no muted play meanwhile.)
      vi.advanceTimersByTime(5_000)
      expect(plays).not.toHaveBeenCalled()
      // (Loaded from the spot it was opened at, a second ahead of the party's now.)
      Object.getOwnPropertyDescriptor(v, 'currentTime')!.set!.call(v, 61.5)
      v.seeks.length = 0
      v.duration = 7200
      v.fire('loadedmetadata')
      expect(v.seeks).toEqual([])
      v.readyState = 2
      v.fire('loadeddata')
      expect(events.log).toContain('firstPicture')
    } finally { vi.useRealTimers() }
  })
})
