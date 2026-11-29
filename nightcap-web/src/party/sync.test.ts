import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CAP_WINDOW_MS, decide, FAST, SLOW, stallOver, stallResumeAt, target, underCap, type Action } from './sync'

// The watch-party timeline rules: the Android TV's PartySyncTest, case for case, and every PartySync
// answer in its golden file (nightcap-party/golden/party-tv.json).

const BEHIND = 3_000
const STALL = 20_000
const rate = (r: number): Action => ({ kind: 'rate', rate: r })
const d = (shouldPlay: boolean, isPlaying: boolean, gaps: number[], settling: boolean, ownPace: boolean, behind: number) =>
  decide(shouldPlay, isPlaying, gaps, settling, ownPace, behind)

describe('PartySyncTest', () => {
  it('where the film should be', () => {
    expect(target(true, 300_000, 1_000, 4_000)).toBe(303_000)
    expect(target(false, 300_000, 1_000, 60_000)).toBe(300_000)
    expect(target(true, 300_000, 1_000, 4_000, 20_000, -2_000)).toBe(281_000)
    expect(target(true, 1_000, 10_000, 5_000)).toBe(0)
    expect(target(true, 887_000, 0, 10_000, 0, 0, 888_000)).toBe(888_000)
  })
  it('in sync does nothing', () => {
    expect(d(true, true, [120, -300], false, false, BEHIND)).toEqual(rate(1))
  })
  it('a little behind speeds up, ahead slows down', () => {
    expect(d(true, true, [-900, -1_200], false, false, BEHIND)).toEqual(rate(FAST))
    expect(d(true, true, [800, 2_500], false, false, BEHIND)).toEqual(rate(SLOW))
  })
  it('a small gap that stays is closed by speed', () => {
    // (0.45 s late at three checks in a row: closed by speed; at two, or while settling, or mixed: left.)
    expect(d(true, true, [-429, -470, -423], false, false, BEHIND)).toEqual(rate(FAST))
    expect(d(true, true, [300, 450, 250], false, false, BEHIND)).toEqual(rate(SLOW))
    expect(d(true, true, [-429, -470], false, false, BEHIND)).toEqual(rate(1))
    expect(d(true, true, [-429, -470, -423], true, false, BEHIND)).toEqual(rate(1))
    expect(d(true, true, [-429, -150, -423], false, false, BEHIND)).toEqual(rate(1))
    expect(d(true, true, [300, -300, 300], false, false, BEHIND)).toEqual(rate(1))
  })
  it('one odd reading isn’t acted on', () => {
    expect(d(true, true, [100, -2_000], false, false, BEHIND)).toEqual(rate(1))
    expect(d(true, true, [-5_000], false, false, BEHIND)).toEqual({ kind: 'nothing' })
  })
  it('far behind is the member’s choice, far ahead jumps back', () => {
    expect(d(true, true, [-19_000, -20_000], false, false, BEHIND)).toEqual({ kind: 'behind', byMs: 20_000 })
    expect(d(true, true, [7_900, 8_000], false, false, BEHIND)).toEqual({ kind: 'jump', by: -8_000 })
  })
  it('settling only by speed', () => {
    expect(d(true, true, [-4_000, -3_800], true, false, BEHIND)).toEqual(rate(FAST))
    expect(d(true, true, [5_000, 4_000], true, false, BEHIND)).toEqual(rate(SLOW))
  })
  it('own pace keeps its delay', () => {
    expect(d(true, true, [-6_000, -6_000], false, true, BEHIND)).toEqual({ kind: 'jump', by: 6_000 })
  })
  it('play and pause follow the host', () => {
    expect(d(false, true, [0, 0], false, false, BEHIND)).toEqual({ kind: 'pause' })
    expect(d(false, false, [], false, false, BEHIND)).toEqual({ kind: 'nothing' })
    expect(d(true, false, [], false, false, BEHIND)).toEqual({ kind: 'play' })
  })
  it('caps count only the last few minutes', () => {
    const min = 60_000
    expect(underCap([], 10 * min)).toBe(true)
    expect(underCap([9 * min], 10 * min)).toBe(true)
    expect(underCap([6 * min, 9 * min], 10 * min)).toBe(false)
    expect(underCap([5 * min, 9 * min], 10 * min)).toBe(true)
  })
  it('a stall ends only once the host’s device really plays and has caught up', () => {
    expect(stallOver(false, 100_000, 100_000, 5_000, STALL)).toBe(false)
    expect(stallOver(true, 97_000, 100_000, 5_000, STALL)).toBe(false)
    expect(stallOver(true, 99_700, 100_000, 5_000, STALL)).toBe(true)
    expect(stallOver(true, 101_500, 100_000, 5_000, STALL)).toBe(true)
    expect(stallOver(false, 90_000, 100_000, STALL, STALL)).toBe(true)
  })
  it('the behind setting moves only the behind line', () => {
    expect(d(true, true, [-5_000, -5_000], false, false, BEHIND)).toEqual({ kind: 'behind', byMs: 5_000 })
    expect(d(true, true, [-5_000, -5_000], false, false, 8_000)).toEqual(rate(FAST))
    expect(d(true, true, [-2_000, -2_000], false, false, 1_000)).toEqual({ kind: 'behind', byMs: 2_000 })
    expect(d(true, true, [5_000, 5_000], false, false, 8_000)).toEqual({ kind: 'jump', by: -5_000 })
    expect(d(true, true, [2_000, 2_000], false, false, 1_000)).toEqual(rate(SLOW))
  })
  it('the stall wait is the setting’s', () => {
    expect(stallOver(false, 90_000, 100_000, 9_999, 10_000)).toBe(false)
    expect(stallOver(false, 90_000, 100_000, 10_000, 10_000)).toBe(true)
  })
  it('after a stall everyone plays on from the earlier spot', () => {
    expect(stallResumeAt(101_500, 100_000)).toBe(100_000)
    expect(stallResumeAt(96_000, 100_000)).toBe(96_000)
  })
  it('the cap window is five minutes', () => expect(CAP_WINDOW_MS).toBe(300_000))
})

type Json = Record<string, unknown>
type Case = { in: Json; out: unknown }
const golden = (JSON.parse(readFileSync(fileURLToPath(new URL('../../../nightcap-party/golden/party-tv.json', import.meta.url)), 'utf8')) as { partySync: Record<string, Case[]> }).partySync

describe('the TV’s own PartySync answers (party-tv.json)', () => {
  it('has every set of cases', () => {
    for (const k of ['target', 'underCap', 'stallOver', 'stallResumeAt', 'decide']) expect(golden[k]?.length, k).toBeGreaterThan(0)
  })
  it('target', () => {
    for (const c of golden.target) {
      const i = c.in as { playing: boolean; pos: number; at: number; now: number; delayMs: number; nudgeMs: number; length: number }
      expect(target(i.playing, i.pos, i.at, i.now, i.delayMs, i.nudgeMs, i.length), JSON.stringify(i)).toBe(c.out)
    }
  })
  it('underCap', () => {
    for (const c of golden.underCap) expect(underCap(c.in.happened as number[], c.in.now as number), JSON.stringify(c.in)).toBe(c.out)
  })
  it('stallOver', () => {
    for (const c of golden.stallOver) {
      const i = c.in as { moving: boolean; hostAt: number; partyAt: number; waitedMs: number; maxWaitMs: number }
      expect(stallOver(i.moving, i.hostAt, i.partyAt, i.waitedMs, i.maxWaitMs), JSON.stringify(i)).toBe(c.out)
    }
  })
  it('stallResumeAt', () => {
    for (const c of golden.stallResumeAt) expect(stallResumeAt(c.in.hostAt as number, c.in.partyAt as number)).toBe(c.out)
  })
  it('decide (all of them)', () => {
    expect(golden.decide.length).toBe(608)
    for (const c of golden.decide) {
      const i = c.in as { shouldPlay: boolean; isPlaying: boolean; gaps: number[]; settling: boolean; ownPace: boolean; behindMs: number }
      // (Speeds as the TV writes its floats.)
      const out = c.out as Json
      const want = out.kind === 'rate' ? { kind: 'rate', rate: Number(out.rate) } : out
      expect(decide(i.shouldPlay, i.isPlaying, i.gaps, i.settling, i.ownPace, i.behindMs), JSON.stringify(i)).toEqual(want)
    }
  })
})
