import { describe, expect, it } from 'vitest'
import type { State } from './client'
import type { Window } from './hlsWindow'
import { titleJson, type Title } from './live'
import { LiveFollower } from './liveFollow'
import { FAST, SLOW } from './liveSync'
import type { Snap } from './wire'

// The live party's player rules (the TV's LivePlayerActivity's check, share, align and pause), over a fake
// player and party.

const segs = (first: number, n = 6) => Array.from({ length: n }, (_, i) => ({ seq: first + i, startMs: 60_000 + i * 6_000, durMs: 6_000 }))
const win = (first = 100): Window => ({ windowStartMs: null, segs: segs(first), seekable: { first: 60_000, last: 95_000 } })
const ch = (url = 'https://cdn.example/a.m3u8', src = 'ch7'): Title =>
  ({ id: 'c1', name: 'Nova', meta: '', logo: null, mono: 'NS', hue: 1, src, links: [{ url, hls: true, recipe: null }], link: 0 })

function rig(host: boolean) {
  const r = {
    now: 1_000_000, mono: 0, pos: 80_000, plays: true, buffering: false, started: true, w: win() as Window | null,
    rate: 1, seeks: [] as number[], commands: [] as Record<string, unknown>[], words: [] as unknown[], title: ch() as Title | null,
    st: { code: 'ABCD', host, link: 'connected', me: 'm', members: [], snap: null, hostHere: true, ended: null } as State,
  }
  const f = new LiveFollower({
    posMs: () => r.pos, wantsPlay: () => r.plays, buffering: () => r.buffering, window: () => r.w, started: () => r.started,
    seek: ms => { r.seeks.push(ms); r.pos = ms }, setRate: x => { r.rate = x }, play: () => { r.plays = true }, pause: () => { r.plays = false },
  }, {
    state: () => r.st, relayNow: () => r.now, command: c => { r.commands.push(c); return true }, status: s => { r.words.push(s.word) },
  }, { mono: () => r.mono, titleNow: () => r.title })
  const tick = (ms = 2_000) => { r.now += ms; r.mono += ms; r.pos += ms * r.rate }
  return { r, f, tick }
}

const snapOf = (n: number, t: Title, pos: number, seq: number | null, at: number): Snap =>
  ({ n, title: titleJson(t), pick: null, playing: true, pos, at, open: true, started: true, stall: false, jumpWait: 0, countdown: 0, seq })

describe('LiveFollower', () => {
  it('the host shares the moment on its screen, and says it’s in step', () => {
    const { r, f } = rig(true)
    f.ready('https://cdn.example/a.m3u8')
    expect(r.commands).toHaveLength(1)
    expect(r.commands[0]).toMatchObject({ pos: 2_000, seq: 103, at: 1_000_000, playing: true, open: true, pick: null })
    expect(r.words).toEqual(['in'])
  })
  it('becoming host shares afresh, whatever was kept', () => {
    const { r, f } = rig(true)
    f.anchor = { kind: 'stamp', ms: 5 }
    f.becomeHost()
    expect(r.commands[0]).toMatchObject({ pos: 2_000, seq: 103 })
    expect(r.words).toEqual(['in'])
  })
  it('the host’s player opened again: lined up to the room’s moment, nothing new shared on the same link', () => {
    const { r, f } = rig(true)
    f.seed(snapOf(4, ch(), 2_000, 103, r.now - 10_000))
    f.ready('https://cdn.example/a.m3u8')
    expect(r.commands).toHaveLength(0)
    // (Seg 103 + 2 s, 10 s ago: 90 s into this window.)
    expect(r.seeks).toEqual([90_000])
    // (Its server gave it another link meanwhile: that one is shared.)
    f.ready('https://cdn.example/b.m3u8')
    expect(r.commands).toHaveLength(1)
  })
  it('a guest hears of a new line under the channel’s name', () => {
    const { r, f } = rig(false)
    f.takeSnap(snapOf(1, ch(), 2_000, 103, r.now))
    expect(f.takeSnap(snapOf(2, { ...ch(), meta: 'News · English' }, 2_000, 103, r.now))).toEqual({ follow: false, changedSource: false, meta: true })
    expect(f.takeSnap(snapOf(3, { ...ch(), meta: 'News · English' }, 2_000, 104, r.now)).meta).toBe(false)
  })
  it('a channel that can’t be shared isn’t', () => {
    const { r, f } = rig(true)
    r.title = { ...ch(), links: [] }
    f.ready('x')
    expect(r.commands).toHaveLength(0)
  })
  it('no relay clock yet: the share waits for it', () => {
    const { r, f, tick } = rig(true)
    const now = r.now
    r.now = null as unknown as number
    f.ready('https://cdn.example/a.m3u8')
    expect(r.commands).toHaveLength(0)
    r.now = now
    tick()
    f.check()
    expect(r.commands).toHaveLength(1)
  })
  it('the host names its moment afresh every minute, the same timeline', () => {
    const { r, f, tick } = rig(true)
    f.ready('https://cdn.example/a.m3u8')
    // (The window slides with the broadcast: one segment every 6 s.)
    const sliding = (): Window => {
      const first = 100 + Math.floor((r.pos - 80_000) / 6_000)
      const list = Array.from({ length: 6 }, (_, i) => ({ seq: first + i, startMs: 60_000 + (first - 100 + i) * 6_000, durMs: 6_000 }))
      return { windowStartMs: null, segs: list, seekable: { first: list[0].startMs, last: list[5].startMs + 5_000 } }
    }
    for (let i = 0; i < 30; i++) { tick(); r.w = sliding(); f.check() }
    expect(r.commands).toHaveLength(2)
    // (60 s on from seg 103 + 2 s: seg 113 + 2 s.)
    expect(r.commands[1]).toMatchObject({ seq: 113, pos: 2_000 })
  })
  it('a paused host still names its moment every minute', () => {
    const { r, f, tick } = rig(true)
    f.ready('https://cdn.example/a.m3u8')
    r.plays = false
    for (let i = 0; i < 30; i++) { tick(); f.check() }
    expect(r.commands).toHaveLength(2)
    expect(r.words.at(-1)).toBe('paused')
  })
  it('the host’s stream restarting under it: a fresh moment at once', () => {
    const { r, f, tick } = rig(true)
    f.ready('https://cdn.example/a.m3u8')
    tick(); f.check()
    r.w = win(3)
    tick(); f.check()
    expect(r.commands).toHaveLength(2)
    expect(r.commands[1]).toMatchObject({ seq: 7, pos: 0 })
  })
  it('a stall isn’t a restart, and says Slow internet after 3 s', () => {
    const { r, f, tick } = rig(true)
    f.ready('https://cdn.example/a.m3u8')
    tick(); f.check()
    r.buffering = true
    tick(); f.check()
    tick(); f.check()
    expect(r.words.at(-1)).toBe('in')
    tick(); f.check()
    expect(r.words.at(-1)).toBe('slow')
    r.buffering = false
    r.w = win(3)
    tick(); f.check()
    expect(r.commands).toHaveLength(1)
  })
  it('a new link playing is shared fresh', () => {
    const { r, f } = rig(true)
    f.ready('https://cdn.example/a.m3u8')
    r.title = ch('https://cdn.example/b.m3u8')
    f.ready('https://cdn.example/b.m3u8')
    expect(r.commands).toHaveLength(2)
  })
  it('a guest goes to the party’s moment when its stream starts, then follows by speed', () => {
    const { r, f, tick } = rig(false)
    expect(f.takeSnap(snapOf(1, ch(), 2_000, 103, r.now))).toEqual({ follow: true, changedSource: false, meta: false })
    f.ready('https://cdn.example/a.m3u8')
    expect(r.seeks).toEqual([80_000])
    expect(r.words).toEqual(['in'])
    // (Settled, 800 ms ahead: slower.)
    r.mono += 11_000; r.now += 11_000; r.pos += 11_000 + 800
    f.check(); tick(0); f.check()
    expect(r.rate).toBe(SLOW)
    r.pos -= 1_600
    f.check(); f.check()
    expect(r.rate).toBe(FAST)
  })
  it('a guest far off seeks, and an old command is no news', () => {
    const { r, f } = rig(false)
    f.takeSnap(snapOf(2, ch(), 2_000, 103, r.now))
    expect(f.takeSnap(snapOf(1, ch(), 0, 100, r.now))).toEqual({ follow: false, changedSource: false })
    r.mono = 20_000
    r.pos = 70_000
    f.check(); f.check()
    expect(r.seeks).toEqual([80_000])
  })
  it('a guest on a fallback link plays its own, a few seconds off', () => {
    const { r, f } = rig(false)
    f.takeSnap(snapOf(1, ch(), 2_000, 103, r.now))
    f.onFallback = true
    f.ready('https://other.example/x.m3u8')
    expect(r.seeks).toEqual([])
    f.check()
    expect(r.words).toEqual(['off'])
  })
  it('the host changing the source is followed, and said', () => {
    const { r, f } = rig(false)
    f.takeSnap(snapOf(1, ch(), 2_000, 103, r.now))
    expect(f.takeSnap(snapOf(2, ch('https://cdn.example/b.m3u8', 'ch9'), 0, 7, r.now))).toEqual({ follow: true, changedSource: true, meta: false })
    expect(f.takeSnap(snapOf(3, ch('https://cdn.example/b.m3u8', 'ch9'), 0, 17, r.now))).toEqual({ follow: false, changedSource: false, meta: false })
  })
  it('a guest’s pause is its own; Play goes back to everyone', () => {
    const { r, f, tick } = rig(false)
    f.takeSnap(snapOf(1, ch(), 2_000, 103, r.now))
    f.ready('https://cdn.example/a.m3u8')
    expect(f.togglePause()).toBe(false)
    expect(r.plays).toBe(false)
    tick(10_000)
    f.check()
    expect(r.words.at(-1)).toBe('paused')
    expect(f.togglePause()).toBe(true)
    expect(r.seeks.at(-1)).toBe(90_000)
    expect(r.words.at(-1)).toBe('in')
  })
  it('a moment outside the window: a few seconds off', () => {
    const { r, f } = rig(false)
    f.takeSnap(snapOf(1, ch(), 0, 900, r.now))
    f.check()
    expect(r.words).toEqual(['off'])
  })
  it('leaving the player says Away; back, its stream starting says In step', () => {
    const { r, f } = rig(false)
    f.takeSnap(snapOf(1, ch(), 2_000, 103, r.now))
    f.ready('https://cdn.example/a.m3u8')
    f.away()
    expect(r.words).toEqual(['in', 'away'])
    // (The player opened again: a new follower, its stream starting.)
    const back = rig(false)
    back.f.takeSnap(snapOf(1, ch(), 2_000, 103, back.r.now))
    back.f.say('tuning')
    back.f.ready('https://cdn.example/a.m3u8')
    expect(back.r.words).toEqual(['tuning', 'in'])
  })
  it('words are sent only when they change, and not once the party ended', () => {
    const { r, f } = rig(false)
    f.say('in'); f.say('in')
    r.st = { ...r.st, ended: 'host' }
    f.say('slow')
    expect(r.words).toEqual(['in'])
  })
})
