import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { anchorDue, decide, FAST, isReset, MAX_HOLD_MS, momentAt, place, segment, SLOW, stamp, target, type Moment, type Seg } from './liveSync'

// A live channel's party timeline: the Android TV's LiveSyncTest, case for case, and every LiveSync answer
// in its golden file (nightcap-party/golden/party-tv.json).

const window: Seg[] = Array.from({ length: 6 }, (_, i) => ({ seq: 100 + i, startMs: 60_000 + i * 6_000, durMs: 6_000 }))
const inWindow = { first: 60_000, last: 96_000 }
const seg = (seq: number, ms: number) => segment(seq, ms) as Extract<Moment, { kind: 'segment' }>

describe('LiveSyncTest', () => {
  it('a stamp target is the anchor plus the time since, in this player’s time', () => {
    expect(target(stamp(1_000_000), 5_000, 7_000, 900_000, [])).toBe(102_000)
    expect(target(stamp(1_000_000), 5_000, 7_000, null, window)).toBe(null)
  })
  it('a segment target inside the window', () => {
    expect(target(segment(102, 2_500), 0, 1_000, null, window)).toBe(72_000 + 2_500 + 1_000)
  })
  it('a segment just outside the window is placed by the usual length', () => {
    expect(place(seg(98, 100), window)).toBe(60_000 - 12_000 + 100)
    expect(place(seg(107, 100), window)).toBe(96_000 + 6_000 + 100)
    expect(place(seg(90, 100), window)).toBe(60_000 - 60_000 + 100)
    expect(place(seg(-1, 0), window)).toBe(null)
    expect(place(seg(206, 0), window)).toBe(null)
    expect(place(seg(100, 0), [])).toBe(null)
  })
  it('momentAt: by stamp, else by segment, else nothing', () => {
    expect(momentAt(5_000, 900_000, window)).toEqual(stamp(905_000))
    expect(momentAt(79_500, null, window)).toEqual(segment(103, 1_500))
    expect(momentAt(5_000, null, [])).toBe(null)
    const m = momentAt(79_500, null, window) as Extract<Moment, { kind: 'segment' }>
    expect(place(m, window)).toBe(79_500)
  })
  it('resets are stamp jumps and segment numbers going back or far ahead', () => {
    expect(isReset(stamp(1_000), stamp(61_000), 60_000, 6_000)).toBe(false)
    expect(isReset(stamp(1_000), stamp(200_000), 60_000, 6_000)).toBe(true)
    expect(isReset(segment(100, 0), segment(110, 0), 60_000, 6_000)).toBe(false)
    expect(isReset(segment(100, 0), segment(3, 0), 60_000, 6_000)).toBe(true)
    expect(isReset(segment(100, 0), segment(150, 0), 60_000, 6_000)).toBe(true)
    expect(isReset(stamp(1_000), segment(1, 0), 1_000, 6_000)).toBe(true)
  })
  it('close is left alone, and one odd reading isn’t acted on', () => {
    expect(decide([300], 70_000, inWindow, true, false)).toEqual({ kind: 'nothing' })
    expect(decide([300, -200], 70_000, inWindow, true, false)).toEqual({ kind: 'rate', rate: 1 })
    expect(decide([300, 5_000], 70_000, inWindow, true, false)).toEqual({ kind: 'rate', rate: 1 })
  })
  it('near: by speed, or by a seek where speed does nothing', () => {
    expect(decide([800, 800], 70_000, inWindow, true, false)).toEqual({ kind: 'rate', rate: SLOW })
    expect(decide([-800, -800], 70_000, inWindow, true, false)).toEqual({ kind: 'rate', rate: FAST })
    expect(decide([800, 800], 70_000, inWindow, false, false)).toEqual({ kind: 'seek', to: 70_000 })
  })
  it('far: a seek to the target, or as close as the window allows', () => {
    expect(decide([5_000, 5_000], 70_000, inWindow, true, false)).toEqual({ kind: 'seek', to: 70_000 })
    expect(decide([9_000, 9_000], 55_000, inWindow, true, false)).toEqual({ kind: 'seek', to: 60_000 })
    expect(decide([5_000, 5_000], 55_000, inWindow, true, false)).toEqual({ kind: 'ahead', byMs: 5_000 })
    expect(decide([-10_000, -10_000], 100_000, inWindow, true, false)).toEqual({ kind: 'seek', to: 96_000 })
    expect(decide([-4_000, -4_000], 100_000, inWindow, true, false)).toEqual({ kind: 'behind', byMs: 4_000 })
  })
  it('settling after a seek is by speed only', () => {
    expect(decide([3_000, 3_000], 70_000, inWindow, true, true)).toEqual({ kind: 'rate', rate: SLOW })
    expect(decide([3_000, 3_000], 70_000, inWindow, false, true)).toEqual({ kind: 'rate', rate: 1 })
  })
  it('a stream that can’t move holds when ahead, and says so when behind', () => {
    expect(decide([5_000, 5_000], 70_000, null, false, false)).toEqual({ kind: 'hold', ms: 5_000 })
    expect(decide([90_000, 90_000], 70_000, null, false, false)).toEqual({ kind: 'hold', ms: MAX_HOLD_MS })
    expect(decide([-5_000, -5_000], 70_000, null, false, false)).toEqual({ kind: 'behind', byMs: 5_000 })
  })
  it('an anchor is due at first and every minute', () => {
    expect(anchorDue(null, 0)).toBe(true)
    expect(anchorDue(1_000, 30_000)).toBe(false)
    expect(anchorDue(1_000, 61_000)).toBe(true)
  })
})

type Json = Record<string, unknown>
type Case = { in: Json; out: unknown }
const golden = (JSON.parse(readFileSync(fileURLToPath(new URL('../../../nightcap-party/golden/party-tv.json', import.meta.url)), 'utf8')) as { liveSync: Record<string, Case[]> }).liveSync

/** A moment as the golden file writes one ({stamp} or {seq, ms}). */
const momentOf = (o: unknown): Moment => {
  const m = o as { stamp?: number; seq?: number; ms?: number }
  return m.stamp !== undefined ? stamp(m.stamp) : segment(m.seq!, m.ms!)
}
const momentJson = (m: Moment | null) => (m === null ? null : m.kind === 'stamp' ? { stamp: m.ms } : { seq: m.seq, ms: m.ms })
const segs = (a: unknown) => (a as Seg[]).map(s => ({ seq: s.seq, startMs: s.startMs, durMs: s.durMs }))

describe('the TV’s own LiveSync answers (party-tv.json)', () => {
  it('has every set of cases', () => {
    for (const k of ['place', 'target', 'momentAt', 'isReset', 'decide', 'anchorDue']) expect(golden[k]?.length, k).toBeGreaterThan(0)
  })
  it('place', () => {
    for (const c of golden.place) expect(place(momentOf(c.in.moment) as Extract<Moment, { kind: 'segment' }>, segs(c.in.window)), JSON.stringify(c.in)).toBe(c.out)
  })
  it('target', () => {
    for (const c of golden.target) {
      expect(target(momentOf(c.in.anchor), c.in.at as number, c.in.now as number, (c.in.windowStartMs as number | null) ?? null, segs(c.in.window)), JSON.stringify(c.in)).toBe(c.out)
    }
  })
  it('momentAt', () => {
    for (const c of golden.momentAt) {
      expect(momentJson(momentAt(c.in.posMs as number, (c.in.windowStartMs as number | null) ?? null, segs(c.in.window))), JSON.stringify(c.in)).toEqual(c.out)
    }
  })
  it('isReset', () => {
    for (const c of golden.isReset) expect(isReset(momentOf(c.in.before), momentOf(c.in.after), c.in.elapsedMs as number, c.in.segMs as number), JSON.stringify(c.in)).toBe(c.out)
  })
  it('decide', () => {
    for (const c of golden.decide) {
      const i = c.in as { gaps: number[]; target: number; seekable: { first: number; last: number } | null; speedWorks: boolean; settling: boolean }
      const out = c.out as Json
      const want = out.kind === 'rate' ? { kind: 'rate', rate: Number(out.rate) } : out
      expect(decide(i.gaps, i.target, i.seekable, i.speedWorks, i.settling), JSON.stringify(i)).toEqual(want)
    }
  })
  it('anchorDue', () => {
    for (const c of golden.anchorDue) expect(anchorDue((c.in.lastAt as number | null) ?? null, c.in.now as number)).toBe(c.out)
  })
})
