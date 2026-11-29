import { beforeEach, describe, expect, it } from 'vitest'
import { copies, copiesOf, TV_FACTS, type Facts, type PlayAnswer } from './check'
import type { State } from './client'
import { choices, RESEND_MS, RoomCheck, samePick } from './roomCheck'
import { flush } from './testkit'
import { buildCmd, snapOf, validSnap, type Member, type Snap } from './wire'

// The room's check and the host's version, as the Android TV's room runs them (PartyActivity): once
// per title, only while the room is on screen (D14); copies and status said; the version sent when it
// changes, again after 10 s without an echo, never after Start; Start carries the version, open.

type Json = Record<string, unknown>
const hash = 'c'.repeat(40)
const film = (url: string, name: string, o: Json = {}): Json =>
  ({ url, filename: name, size: 4_000_000_000, sizeExact: true, resolution: '1080p', cached: true, infoHash: hash, seconds: 7_740, ...o })
const title = { kind: 'vod', id: 'tt1', type: 'movie', name: 'Film' }

/** The browser's storage, shared by every page of the test (a reload keeps it). */
let shelf: string | null = null
function rig(answer: PlayAnswer | Error = { streams: [film('https://a/1', 'Film.mkv')], originalLanguage: 'en' }, facts: Facts = TV_FACTS) {
  let now = 1_000
  let state: State = { code: '482917', host: true, link: 'connected', me: 'h', members: [{ id: 'h', name: 'H', host: true, here: true, status: null, avatar: null, copies: null }],
    hostHere: true, ended: null, snap: snapOf(1, { title, playing: false, pos: 0, at: 0, open: false, jumpWait: 6000, countdown: 3000 }) }
  const sent: { status: Json[]; copies: [string, string[]][]; cmds: Json[] } = { status: [], copies: [], cmds: [] }
  const lookups: string[] = []
  const signals: AbortSignal[] = []
  let pending: Json | null = null
  const room = new RoomCheck({
    status: s => sent.status.push(s),
    copies: (t, l) => sent.copies.push([t, l]),
    command: c => { sent.cmds.push(c as unknown as Json); return true },
    pendingTitle: () => pending,
    state: () => state,
    roomId: () => 'r' + state.code,
    kept: { get: () => shelf, set: v => { shelf = v } },
    lookup: (type, id, signal) => { lookups.push(`${type}/${id}`); signals.push(signal); return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer) },
    facts: () => facts,
    now: () => now,
    mayReport: () => true,
    onChange: () => {},
  })
  return {
    room, sent, lookups, signals,
    get state() { return state },
    set: (s: Partial<State>) => { state = { ...state, ...s } },
    snap: (s: Json) => { state = { ...state, snap: snapOf((state.snap?.n ?? 0) + 1, { title, playing: false, pos: 0, at: 0, open: false, jumpWait: 6000, countdown: 3000, ...s }) } },
    tick: (ms: number) => { now += ms },
    pend: (p: Json | null) => { pending = p },
  }
}

beforeEach(() => { shelf = null; choices.freshPick = false; choices.chosenFor = null; choices.partyLanguage = null; choices.hostsOwn = false })

describe('the check', () => {
  it('runs only while the room is on screen (D14), once per title', async () => {
    const r = rig()
    r.room.update(r.state)
    expect(r.lookups).toEqual([])
    r.room.show()
    r.room.update(r.state)
    r.room.update(r.state)
    expect(r.lookups).toEqual(['movie/tt1'])
    expect(r.sent.status[0]).toEqual({ ready: false, title: 'tt1', copy: 'checking' })
    await flush()
    // (Its copies told; the host's version sent; then its own match to it.)
    expect(r.sent.copies[0][0]).toBe('tt1')
    expect(r.sent.copies[0][1]).toEqual(copies('482917', { streams: [film('https://a/1', 'Film.mkv')], originalLanguage: 'en' }))
    expect(r.sent.cmds).toHaveLength(1)
    expect(r.sent.status.at(-1)).toEqual({ ready: false, title: 'tt1', copy: 'waiting' })
    // (Its version back from the relay: matched.)
    r.snap({ pick: r.sent.cmds[0].pick })
    r.room.update(r.state)
    expect(r.sent.status.at(-1)).toEqual({ ready: false, title: 'tt1', copy: 'exact', q: '1080p' })
    expect(r.room.mine(r.state)?.found?.link).toBe('https://a/1')
    expect(r.lookups).toHaveLength(1)
  })

  it('not while connecting, nor once ended', () => {
    const r = rig()
    r.room.show()
    r.set({ link: 'reconnecting' })
    r.room.update(r.state)
    r.set({ link: 'connected', ended: 'host' })
    r.room.update(r.state)
    expect(r.lookups).toEqual([])
  })

  it('a check that fails says "unknown"', async () => {
    const r = rig(new Error('no'))
    r.room.show()
    r.room.update(r.state)
    await flush()
    expect(r.sent.status.at(-1)).toEqual({ ready: false, title: 'tt1', copy: 'unknown' })
    expect(r.room.mine(r.state)?.failed).toBe(true)
    // (An answer that says error: the same.)
    const e = rig({ error: 'x' } as PlayAnswer)
    e.room.show(); e.room.update(e.state); await flush()
    expect(e.sent.status.at(-1)?.copy).toBe('unknown')
  })

  it('nothing this browser can play: "none" at once, no version from it (D6: the room says why)', async () => {
    const r = rig(undefined, { canPlay: () => false, langsOf: () => [] })
    r.room.show()
    r.room.update(r.state)
    await flush()
    expect(r.sent.copies[0][1]).toEqual([])
    expect(r.sent.cmds).toEqual([])
    expect(r.sent.status.at(-1)).toEqual({ ready: false, title: 'tt1', copy: 'none' })
    const mine = r.room.mine(r.state)!
    expect(mine.empty && mine.unplayable && mine.found?.unplayable).toBe(true)
  })

  it('a guest tells its copies, waits for the version, then matches', async () => {
    const r = rig()
    r.set({ host: false, me: 'g', members: [...r.state.members, { id: 'g', name: 'G', host: false, here: true, status: null, avatar: null, copies: null }] })
    r.room.show()
    r.room.update(r.state)
    await flush()
    expect(r.sent.cmds).toEqual([])
    expect(r.sent.status.at(-1)?.copy).toBe('waiting')
    expect(r.room.mine(r.state)).toMatchObject({ told: true, found: null })
    r.snap({ pick: { codes: [], quality: '', size: 0, length: 0, language: '', original: '' } })
    r.room.update(r.state)
    expect(r.sent.status.at(-1)?.copy).toBe('unsure')
  })

  it('the host’s new pick is checked afresh once the room has it', async () => {
    const r = rig()
    r.room.show()
    r.room.update(r.state)
    await flush()
    choices.freshPick = true
    r.snap({})
    r.room.update(r.state)
    expect(r.lookups).toHaveLength(2)
  })
})

describe('the host’s version', () => {
  const homes = (r: ReturnType<typeof rig>, ...others: [string, Json[]][]) => r.set({ members: [...r.state.members, ...others.map(([id, list]): Member =>
    ({ id, name: id.toUpperCase(), host: false, here: true, status: null, avatar: null, copies: { title: 'tt1', list: copies('482917', { streams: list }) } }))] })

  it('from everyone’s copies; sent again after 10 s without an echo; never after Start', async () => {
    const r = rig()
    r.room.show()
    r.room.update(r.state)
    await flush()
    const first = r.sent.cmds[0]
    expect(first).toMatchObject({ title, playing: false, pos: 0, open: false })
    expect(first.pick).toMatchObject({ quality: '1080p', length: 7_740_000, language: 'en', original: 'en' })
    r.room.update(r.state)
    expect(r.sent.cmds).toHaveLength(1)
    r.tick(RESEND_MS)
    r.room.update(r.state)
    expect(r.sent.cmds).toHaveLength(2)
    // (A friend's files in, another release of the same cut: the host's file first, the friend's as a backup.)
    homes(r, ['a', [film('https://b/1', 'Film.Other.mkv', { infoHash: null, size: 3_000_000_000, seconds: 7_741 })]])
    r.room.update(r.state)
    expect((r.sent.cmds.at(-1)!.pick as Json).files).toHaveLength(2)
    // (Start: the version just picked, locked.)
    expect(r.room.start(r.state)).toBe(true)
    const start = r.sent.cmds.at(-1)!
    expect(start).toMatchObject({ open: true, playing: false, pos: 0 })
    expect(start.pick).toEqual(r.sent.cmds.at(-2)!.pick)
    const n = r.sent.cmds.length
    homes(r, ['b', [film('https://c/1', 'Film.Third.mkv', { infoHash: null, seconds: 9_000 })]])
    r.room.update(r.state)
    r.snap({ open: true, pick: start.pick })
    r.room.update(r.state)
    expect(r.sent.cmds).toHaveLength(n)
  })

  it('the party language, and Match my copy / Match most TVs', async () => {
    const hi = (url: string, name: string) => film(url, name, { infoHash: null, fileAudio: ['hi'], size: 3_000_000_000 + url.length })
    const r = rig({ streams: [film('https://h/1', 'Film.Ext.mkv', { seconds: 9_000 })], originalLanguage: 'en' })
    homes(r, ['a', [film('https://a/1', 'Film.A.mkv', { infoHash: null })]], ['b', [film('https://b/1', 'Film.B.mkv', { infoHash: null }), hi('https://b/2', 'Film.Hi.mkv')]])
    r.room.show()
    r.room.update(r.state)
    await flush()
    const pick = r.sent.cmds.at(-1)!.pick as Json
    // (Most homes have the 7740 s cut, in English, but the host can play only its own (another cut): the host
    // keeps the party's time, so its file, and the others play theirs, maybe a little off.)
    expect(pick).toMatchObject({ language: 'en', length: 9_000_000 })
    expect(r.room.ownDiffers).toBe(false)
    expect([...r.room.languagesFor(r.state)!.entries()]).toEqual([['en', 3], ['hi', 1]])
    r.snap({ pick })
    r.room.update(r.state)
    expect(r.room.mine(r.state)?.found?.copy).toBe('exact')
    r.room.setLanguage('hi')
    expect(r.sent.cmds.at(-1)!.pick).toMatchObject({ language: 'hi' })
  })

  it('a reload (or another tab taking the party over) keeps the host’s choices: no new version flips it', async () => {
    const hi = (url: string, name: string) => film(url, name, { infoHash: null, fileAudio: ['hi'], size: 3_000_000_000 + url.length })
    const answer = { streams: [film('https://h/1', 'Film.Ext.mkv', { seconds: 9_000 })], originalLanguage: 'en' }
    const others: [string, Json[]][] = [['a', [film('https://a/1', 'Film.A.mkv', { infoHash: null })]],
      ['b', [film('https://b/1', 'Film.B.mkv', { infoHash: null }), hi('https://b/2', 'Film.Hi.mkv')]]]
    for (const choose of [(r: RoomCheck) => r.setLanguage('hi'), (r: RoomCheck) => r.toggleOwn()]) {
      const r = rig(answer)
      homes(r, ...others)
      r.room.show(); r.room.update(r.state); await flush()
      choose(r.room)
      const chosen = r.sent.cmds.at(-1)!.pick as Json
      r.snap({ pick: chosen })
      const kept = { language: choices.partyLanguage, own: choices.hostsOwn }
      // (The page loads again: nothing of this page's choices is left; the room still has the version.)
      choices.chosenFor = null; choices.partyLanguage = null; choices.hostsOwn = false
      const again = rig(answer)
      again.set({ members: r.state.members, snap: r.state.snap })
      again.room.show(); again.room.update(again.state); await flush()
      again.room.update(again.state)
      again.tick(RESEND_MS * 2)
      again.room.update(again.state)
      expect(again.sent.cmds).toEqual([])
      expect({ language: choices.partyLanguage, own: choices.hostsOwn }).toEqual(kept)
      // (And it can still be changed back: Match most TVs, or another language.)
      again.room.setLanguage('en')
      if (kept.own) again.room.toggleOwn()
      // (Sent, unless the room has that pick already.)
      expect(again.sent.cmds.at(-1)?.pick ?? again.state.snap?.pick).toMatchObject({ language: 'en', length: 9_000_000 })
    }
  })

  it('Match my copy holds when a guest reconnects (moved last here, kept in place by the relay) and the host reloads', async () => {
    // (The host lists A first; the others have only B: the party's file is B, the host's own A.)
    const B = film('https://x/b', 'Film.B.mkv')
    const answer = { streams: [film('https://h/a', 'Film.A.mkv'), film('https://h/b', 'Film.B.mkv')], originalLanguage: 'en' }
    const seat = (id: string): Member => ({ id, name: id, host: false, here: true, status: null, avatar: null, copies: { title: 'tt1', list: copies('482917', { streams: [B] }) } })
    const g1 = seat('g1'), g2 = seat('g2')
    for (const kept of [true, false]) {
      shelf = null
      choices.chosenFor = null; choices.partyLanguage = null; choices.hostsOwn = false
      const r = rig(answer)
      const hostSeat = r.state.members[0]
      // (Here, after g1 reconnected: it's last, as on the TV; the relay still has it first.)
      r.set({ members: [hostSeat, g2, g1] })
      r.room.show(); r.room.update(r.state); await flush()
      const most = r.sent.cmds.at(-1)!.pick as Json
      r.room.toggleOwn()
      const chosen = r.sent.cmds.at(-1)!.pick as Json
      expect(chosen.files).not.toEqual(most.files)
      r.snap({ pick: chosen })
      if (!kept) shelf = null
      // (The host reloads: the welcome's order is the relay's.)
      choices.chosenFor = null; choices.partyLanguage = null; choices.hostsOwn = false
      const again = rig(answer)
      again.set({ members: [hostSeat, g1, g2], snap: r.state.snap })
      again.room.show(); again.room.update(again.state); await flush()
      again.tick(RESEND_MS * 2); again.room.update(again.state)
      expect(again.sent.cmds, kept ? 'kept' : 'worked out').toEqual([])
      expect(choices.hostsOwn).toBe(true)
    }
  })

  it('the choices kept are for one room and title; another title, or the party’s end, clears them', async () => {
    const r = rig()
    r.room.show(); r.room.update(r.state); await flush()
    r.room.setLanguage('en')
    expect(JSON.parse(shelf!)).toEqual({ key: 'r482917|tt1', language: 'en', hostsOwn: false })
    choices.freshPick = true
    r.set({ snap: snapOf(9, { title: { ...title, id: 'tt2' }, playing: false, pos: 0, at: 0, open: false, jumpWait: 6000, countdown: 3000 }) })
    r.room.update(r.state)
    expect(shelf).toBeNull()
    expect(choices.freshPick).toBe(false)
    r.room.setLanguage('en')
    expect(shelf).not.toBeNull()
    // (This tab lets the party go to another tab: no state here, the choices stay for that tab.)
    r.room.follow(null)
    expect(shelf).not.toBeNull()
    r.room.follow(r.state)
    r.set({ ended: 'host' })
    r.room.follow(r.state)
    expect(shelf).toBeNull()
    // (Storage that throws: the room goes on without it.)
    const broken = rig()
    ;(broken.room as unknown as { env: { kept: unknown } }).env.kept = { get: () => { throw new Error('blocked') }, set: () => { throw new Error('blocked') } }
    broken.room.show(); broken.room.update(broken.state); await flush()
    expect(() => broken.room.setLanguage('en')).not.toThrow()
  })

  it('the same pick with a file’s ids in another order is the same; its files in another order are not', () => {
    const p = { files: [['a', 'b'], ['c']], torrent: 't', quality: '1080p', size: 1, length: 2, language: 'en', original: 'en' }
    expect(samePick(p, { ...p, files: [['b', 'a'], ['c']] })).toBe(true)
    expect(samePick(p, { ...p, files: [['c'], ['a', 'b']] })).toBe(false)
    expect(samePick(p, { ...p, files: [['a', 'c'], ['c']] })).toBe(false)
    expect(samePick(p, { ...p, language: 'hi' })).toBe(false)
  })

  it('a version sent in one party is never taken as sent in the next; a party’s end lets everything go', async () => {
    const r = rig()
    r.room.show(); r.room.update(r.state); await flush()
    expect(r.sent.cmds).toHaveLength(1)
    // (A new party, same title, same version: sent there too, and Start carries the new party's.)
    r.set({ code: '111111', snap: snapOf(1, { title, playing: false, pos: 0, at: 0, open: false, jumpWait: 6000, countdown: 3000 }) })
    r.room.update(r.state); await flush()
    expect(r.lookups).toHaveLength(2)
    expect(r.sent.cmds).toHaveLength(2)
    expect(r.sent.cmds[1].pick).not.toEqual(r.sent.cmds[0].pick)
    r.room.start(r.state)
    expect(r.sent.cmds[2].pick).toEqual(r.sent.cmds[1].pick)
    // (Ended while a lookup is on its way: called off, nothing said.)
    choices.freshPick = true
    r.snap({})
    r.room.update(r.state)
    const n = r.sent.status.length
    r.set({ ended: 'host' })
    r.room.follow(r.state)
    expect(r.signals.at(-1)!.aborted).toBe(true)
    await flush()
    expect(r.sent.status).toHaveLength(n)
    expect(r.room.mine(r.state)).toBeNull()
    expect(choices.chosenFor).toBeNull()
  })

  it('a check made again calls off the last lookup', async () => {
    const r = rig()
    r.room.show(); r.room.update(r.state)
    r.room.run(r.state)
    expect(r.signals[0].aborted).toBe(true)
    expect(r.signals[1].aborted).toBe(false)
  })

  it('no version while a new title is on its way, nor when this browser has nothing', async () => {
    const r = rig()
    r.room.show()
    r.pend({ ...title, id: 'tt2' })
    r.room.update(r.state)
    // (The room's title isn't the pending one: no check shown for it.)
    expect(r.room.mine(r.state)).toBeNull()
    await flush()
    expect(r.sent.cmds).toEqual([])
  })
})

describe('Start (S2: the command only)', () => {
  it('a command a TV and the relay accept: open, not playing, the host’s timings, the version', async () => {
    const r = rig()
    r.room.show()
    r.room.update(r.state)
    await flush()
    r.room.start(r.state)
    const c = r.sent.cmds.at(-1)! as { title: Json; pick: Json; playing: boolean; pos: number; open: boolean }
    const built = buildCmd({ ...c, at: 0 }, { jumpWaitMs: 6000, countdownMs: 3000 }, false)!
    expect(validSnap(built.cmd.snap)).toBe(true)
    const back = snapOf(2, built.cmd.snap) as Snap
    expect(back).toMatchObject({ open: true, playing: false, started: false, jumpWait: 6000, countdown: 3000 })
    expect(copiesOf([]).length).toBe(0)
    expect(back.pick).toEqual(c.pick)
  })
})
