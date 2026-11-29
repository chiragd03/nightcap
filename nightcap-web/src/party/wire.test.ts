import { describe, expect, it } from 'vitest'
import { buildCmd, buildHello, limitsOf, memberOf, PING, safeTitle, sameSnap, snapOf, validSnap, wireSize } from './wire'

// The messages' shapes, as the TV sends and reads them (Party.kt), and the relay's own checks.
const timings = { jumpWaitMs: 6000, countdownMs: 3000 }
const title = { kind: 'vod', id: 'tt1', type: 'movie', name: 'A/B', episode: null, art: 'https://img/a.jpg', poster: 'https://img/p.jpg', facts: '2024' }

describe('sent', () => {
  it('ping is exactly the text the relay answers without waking the room', () => {
    expect(PING).toBe('{"t":"ping"}')
  })
  it('hello: the TV’s fields, the token only for the host', () => {
    expect(buildHello({ client: 'web/1', session: 's'.repeat(24), name: 'Sam', avatar: 'fox', hostToken: null }))
      .toEqual({ t: 'hello', proto: 1, client: 'web/1', session: 's'.repeat(24), name: 'Sam', avatar: 'fox' })
    expect(buildHello({ client: 'web/1', session: 'x', name: 'Sam', avatar: 'fox', hostToken: 'tok' }).hostToken).toBe('tok')
  })
  it('a command: whole ms, never below 0, the host’s timings, started only when open', () => {
    const c = buildCmd({ title, pick: null, playing: false, pos: -3.4, at: 0, open: false }, timings, true)!
    expect(c.cmd).toEqual({ t: 'cmd', snap: { title, playing: false, pos: 0, at: 0, open: false, started: false, jumpWait: 6000, countdown: 3000 } })
    const p = buildCmd({ title, pick: { codes: [] }, playing: true, pos: 1500.6, at: 99, open: true, stall: true, seq: 7 }, timings, true)!
    expect(p.cmd.snap).toEqual({ title, playing: true, pos: 1501, at: 99, open: true, started: true, pick: { codes: [] }, seq: 7, stall: true, jumpWait: 6000, countdown: 3000 })
    // (Not a number: not sent.)
    expect(buildCmd({ title, pick: null, playing: false, pos: NaN, at: 0, open: true }, timings, false)).toBeNull()
  })
  it('every command passes the relay’s check (at 0 included)', () => {
    expect(validSnap(buildCmd({ title, pick: null, playing: false, pos: 0, at: 0, open: false }, timings, false)!.cmd.snap)).toBe(true)
    expect(validSnap({ title: { kind: 'vod' }, playing: false, pos: 0, at: 0 })).toBe(false)
  })
  it('sizes are counted as a TV counts them: each "/" twice', () => {
    expect(wireSize('a/b')).toBe(4)
    expect(wireSize('é')).toBe(2)
    // (A command that fits by bytes but not with its slashes doubled isn't sent.)
    const big = { ...title, name: '/'.repeat(2100) }
    expect(JSON.stringify({ t: 'cmd', snap: { title: big } }).length).toBeLessThan(4096)
    expect(buildCmd({ title: big, pick: null, playing: false, pos: 0, at: 0, open: false }, timings, false)).toBeNull()
  })
})

describe('received', () => {
  it('a snap without the host’s timings, or n 0, is none (as a TV ignores it)', () => {
    expect(snapOf(1, { title, playing: true, pos: 5, at: 9, jumpWait: 6000, countdown: 3000 })).toMatchObject({ n: 1, open: true, started: false, stall: false, seq: null })
    expect(snapOf(1, { title, playing: true, pos: 5, at: 9, countdown: 3000 })).toBeNull()
    expect(snapOf(0, { title, playing: true, pos: 5, at: 9, jumpWait: 6000, countdown: 3000 })).toBeNull()
  })
  it('a member: name shortened, here by default, avatar "null" none', () => {
    expect(memberOf({ id: 'm1', name: 'Christopher Alexander', host: true, avatar: 'null' }))
      .toEqual({ id: 'm1', name: 'Christopher A…', host: true, here: true, status: null, avatar: null, copies: null })
  })
  it('limits only when all four make sense', () => {
    expect(limitsOf({ maxPeople: 4, lifeMs: 1, awayMs: 1, liveLifeMs: 1 })).toEqual({ maxPeople: 4, lifeMs: 1, awayMs: 1, liveLifeMs: 1 })
    expect(limitsOf({ maxPeople: 4, lifeMs: 1, awayMs: 0, liveLifeMs: 1 })).toBeNull()
  })
  it('the host’s own command comes back as the same snap', () => {
    const c = buildCmd({ title, pick: null, playing: true, pos: 10, at: 20, open: true }, timings, false)!
    const echoed = snapOf(3, JSON.parse(c.text).snap)
    expect(sameSnap(c.cmd.snap as Record<string, unknown>, echoed)).toBe(true)
    expect(sameSnap(c.cmd.snap as Record<string, unknown>, { ...echoed!, pos: 11 })).toBe(false)
  })
})

describe('a stranger\'s title', () => {
  const snap = (title: Record<string, unknown>) => snapOf(3, { title, playing: false, pos: 0, at: 0, jumpWait: 6000, countdown: 3000 })
  it('a film, a show\'s episode, a live channel: taken', () => {
    expect(snap({ kind: 'vod', id: 'tt0111161', type: 'movie' })).not.toBe(null)
    expect(snap({ kind: 'vod', id: 'tt0903747:5:13', type: 'series' })).not.toBe(null)
    expect(snap({ kind: 'vod', id: 'tt0111161' })).not.toBe(null)
    expect(snap({ kind: 'live', id: 'ev 1/b', links: [] })).not.toBe(null)
  })
  it('a type or id that would steer an address or a route: ignored', () => {
    for (const t of [
      { kind: 'vod', type: 'movie', id: '../../../launcher/profiles?' },
      { kind: 'vod', type: '../settings', id: 'tt1' },
      { kind: 'vod', type: '../join#123456', id: 'tt1' },
      { kind: 'vod', type: 'movie', id: '..' },
      { kind: 'vod', type: 'movie', id: '%2e%2e' },
      { kind: 'vod', type: 'movie', id: 'a'.repeat(65) },
      { kind: 'vod', type: 'movie', id: '' },
      { kind: 'vod', type: 7, id: 'tt1' },
      { kind: 'other', type: 'movie', id: 'tt1' },
      { kind: 'live', id: '' },
    ]) expect(safeTitle(t), JSON.stringify(t)).toBe(false)
    expect(snap({ kind: 'vod', type: '../settings', id: 'tt1' })).toBe(null)
  })
})
