import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copies, TV_FACTS, type PlayAnswer } from './check'
import type { State } from './client'
import { AGAIN_AFTER_FAIL_MS, choices, merged, RoomCheck } from './roomCheck'
import { snapOf } from './wire'

// The room's check while this home's add-ons are still answering (PartyActivity keepGathering, merged,
// match): asked again under the same token, one at a time; each answer merged into the last; its copies
// told, the host's version picked again and the match made again; "checking" with how many are still
// answering, never "none" while they are; nothing said over an open party player.

type Json = Record<string, unknown>
const film = (url: string, name: string, o: Json = {}): Json =>
  ({ url, filename: name, size: 4_000_000_000, sizeExact: true, resolution: '1080p', cached: true, infoHash: 'c'.repeat(40), seconds: 7_740, key: name, ...o })
const title = { kind: 'vod', id: 'tt1', type: 'movie', name: 'Film' }
const TOKEN = 'abcdefghijklmnop0123'
type Reply = PlayAnswer | 'fail' | 'hold' | Promise<PlayAnswer>
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }

function rig(first: PlayAnswer, again: Reply[]) {
  const state: State = { code: '482917', host: true, link: 'connected', me: 'h', members: [{ id: 'h', name: 'H', host: true, here: true, status: null, avatar: null, copies: null }],
    hostHere: true, ended: null, snap: snapOf(1, { title, playing: false, pos: 0, at: 0, open: false, jumpWait: 6000, countdown: 3000 }) }
  const sent: { status: Json[]; copies: [string, string[]][]; cmds: Json[] } = { status: [], copies: [], cmds: [] }
  const asks: ({ token: string; pending: number } | null)[] = []
  const signals: AbortSignal[] = []
  let open = 0, most = 0
  const env = { report: true }
  const room = new RoomCheck({
    status: s => sent.status.push(s),
    copies: (t, l) => sent.copies.push([t, l]),
    command: c => { sent.cmds.push(c as unknown as Json); return true },
    pendingTitle: () => null,
    state: () => state,
    roomId: () => 'r1',
    kept: null,
    lookup: (_type, _id, signal, a) => {
      asks.push(a ?? null)
      signals.push(signal)
      if (!a) return Promise.resolve(first)
      const r = again.shift() ?? 'hold'
      if (r === 'fail') return Promise.reject(new Error('no'))
      open++
      most = Math.max(most, open)
      if (r === 'hold') return new Promise<never>((_, no) => signal.addEventListener('abort', () => { open--; no(new Error('aborted')) }))
      if (r instanceof Promise) return r.finally(() => { open-- })
      open--
      return Promise.resolve(r)
    },
    facts: () => TV_FACTS,
    now: () => 1_000,
    mayReport: () => env.report,
    onChange: () => {},
  })
  room.show()
  return { room, sent, asks, signals, state, env, most: () => most }
}

beforeEach(() => { vi.useFakeTimers(); choices.freshPick = false; choices.chosenFor = null; choices.partyLanguage = null; choices.hostsOwn = false })
afterEach(() => { vi.useRealTimers() })

describe('add-ons still answering', () => {
  it('asked again under the same token, one at a time, each answer told to the room, until none is left', async () => {
    const a = film('https://a/1', 'A.mkv'), b = film('https://a/2', 'B.mkv', { infoHash: 'd'.repeat(40) })
    const r = rig({ streams: [a], linksToken: TOKEN, pending: 2, quality: '1080p' },
      [{ streams: [a, b], linksToken: TOKEN, pending: 1 }, { streams: [a, b], linksToken: TOKEN, pending: 0 }])
    r.room.update(r.state)
    await flush()
    expect(r.asks).toEqual([null, { token: TOKEN, pending: 2 }, { token: TOKEN, pending: 1 }])
    expect(r.most()).toBe(1)
    // (Its copies told as they came: the second answer's two files.)
    expect(r.sent.copies.at(-1)![1]).toEqual(copies('482917', { streams: [a, b] }))
    // (Add-ons answering: "more" said with the status; none left: not.)
    expect(r.sent.status.some(s => s.more === 2)).toBe(true)
    expect(r.sent.status.some(s => s.more === 1)).toBe(true)
    expect(r.sent.status.at(-1)!.more).toBeUndefined()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(r.asks).toHaveLength(3)
  })

  it('nothing yet: "checking", not "none", while add-ons answer; then the file that came is matched', async () => {
    const a = film('https://a/1', 'A.mkv')
    const r = rig({ streams: [], linksToken: TOKEN, pending: 1 }, ['hold'])
    r.room.update(r.state)
    await flush()
    expect(r.sent.status.at(-1)).toEqual({ ready: false, title: 'tt1', copy: 'checking', more: 1 })
    expect(r.room.mine(r.state)?.found).toBeNull()
    // (Not "empty" while add-ons answer: the host's room never says "You don't have this" then.)
    expect(r.room.mine(r.state)?.empty).toBe(false)
    expect(r.sent.cmds).toEqual([])
    r.room.follow(null)
    // (Again, answered: the host picks from it.)
    const r2 = rig({ streams: [], linksToken: TOKEN, pending: 1 }, [{ streams: [a], linksToken: TOKEN, pending: 0 }])
    r2.room.update(r2.state)
    await flush()
    expect(r2.sent.cmds).toHaveLength(1)
    expect(r2.room.mine(r2.state)?.empty).toBe(false)
    // (None ever came: "none" once nothing is left answering.)
    const r3 = rig({ streams: [], linksToken: TOKEN, pending: 1 }, [{ streams: [], linksToken: TOKEN, pending: 0 }])
    r3.room.update(r3.state)
    await flush()
    expect(r3.sent.status.at(-1)).toEqual({ ready: false, title: 'tt1', copy: 'none' })
    expect(r3.room.mine(r3.state)?.empty).toBe(true)
  })

  it('three failures in a row stop it, 5 s apart', async () => {
    const r = rig({ streams: [film('https://a/1', 'A.mkv')], linksToken: TOKEN, pending: 1 }, ['fail', 'fail', 'fail'])
    r.room.update(r.state)
    await flush()
    expect(r.asks).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(AGAIN_AFTER_FAIL_MS)
    expect(r.asks).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(AGAIN_AFTER_FAIL_MS)
    expect(r.asks).toHaveLength(4)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(r.asks).toHaveLength(4)
  })

  it('the party ending (or another check) calls off the held ask', async () => {
    const r = rig({ streams: [film('https://a/1', 'A.mkv')], linksToken: TOKEN, pending: 1 }, ['hold'])
    r.room.update(r.state)
    await flush()
    expect(r.signals[1].aborted).toBe(false)
    r.room.follow(null)
    expect(r.signals[1].aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(r.asks).toHaveLength(2)
  })

  it('a party player open: nothing said to the room, the room keeps up quietly', async () => {
    const a = film('https://a/1', 'A.mkv'), b = film('https://a/2', 'B.mkv', { infoHash: 'd'.repeat(40) })
    let answer: (p: PlayAnswer) => void = () => {}
    const r = rig({ streams: [a], linksToken: TOKEN, pending: 2 }, [new Promise<PlayAnswer>(yes => { answer = yes }), 'hold'])
    r.room.update(r.state)
    await flush()
    const said = r.sent.status.length, told = r.sent.copies.length
    // (The party started; this device's player is open.)
    ;(r.state as { snap: unknown }).snap = { ...r.state.snap!, open: true }
    r.env.report = false
    answer({ streams: [a, b], linksToken: TOKEN, pending: 1 })
    await flush()
    expect(r.sent.status.length).toBe(said)
    expect(r.sent.copies.length).toBe(told)
    // (Kept up: the player, on its next open, starts from it; and it goes on asking.)
    expect(((r.room.answerFor(r.state, 'tt1')?.play.streams) as Json[]).length).toBe(2)
    expect(r.asks.at(-1)).toEqual({ token: TOKEN, pending: 1 })
  })
})

describe('merging (PartyActivity merged)', () => {
  it('the new answer first, then the old files it no longer has, unless the same file', () => {
    const a = film('https://a/1', 'A.mkv', { key: 'ka' })
    const b = film('https://a/2', 'B.mkv', { key: 'kb', infoHash: 'd'.repeat(40) })
    const c = film('https://a/3', 'C.mkv', { key: 'kc', infoHash: null, sizeExact: false })
    // Another add-on's copy of A: another key, the same torrent and name.
    const a2 = film('https://b/1', 'a.MKV', { key: 'ka2' })
    // The same name and exact size, no torrent: the same file.
    const d = film('https://a/4', 'D.mkv', { key: 'kd', infoHash: null, size: 123 })
    const d2 = film('https://b/4', 'D.mkv', { key: 'kd2', infoHash: null, size: 123 })
    const next = merged({ streams: [a, b, c, d], pending: 2 }, { streams: [a2, d2], pending: 1, linksToken: TOKEN })
    expect((next.streams as Json[]).map(s => s.key)).toEqual(['ka2', 'kd2', 'kb', 'kc'])
    expect(next.pending).toBe(1)
    expect(next.linksToken).toBe(TOKEN)
    expect(merged(null, { streams: [a] }).streams).toEqual([a])
  })
})
