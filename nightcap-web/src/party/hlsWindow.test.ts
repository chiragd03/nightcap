import { describe, expect, it } from 'vitest'
import { windowOf } from './hlsWindow'
import { momentAt, target, stamp } from './liveSync'

// A live window from hls.js's own description of its playlist (the event payload): segment numbers as the
// playlist's (EXT-X-MEDIA-SEQUENCE on), the stamp of the video's time 0, how far it may move.

const frags = (from: number, n: number, start: number, pdt: number | null) =>
  Array.from({ length: n }, (_, i) => ({ sn: from + i, start: start + i * 6, duration: 6, programDateTime: pdt === null ? null : pdt + i * 6_000 }))

describe('a live window from hls.js', () => {
  it('segments and stamps', () => {
    const w = windowOf({ live: true, fragments: frags(100, 6, 60, 1_700_000_060_000) })!
    expect(w.segs[0]).toEqual({ seq: 100, startMs: 60_000, durMs: 6_000 })
    expect(w.segs.length).toBe(6)
    expect(w.windowStartMs).toBe(1_700_000_000_000)
    expect(w.seekable).toEqual({ first: 60_000, last: 95_000 })
    // (A moment named on it and found again: the same video time.)
    const m = momentAt(73_000, w.windowStartMs, w.segs)!
    expect(target(m, 0, 0, w.windowStartMs, w.segs)).toBe(73_000)
    expect(m).toEqual(stamp(1_700_000_073_000))
  })
  it('without stamps: by segment numbers', () => {
    const w = windowOf({ live: true, fragments: frags(500, 4, 0, null) })!
    expect(w.windowStartMs).toBe(null)
    expect(momentAt(13_000, null, w.segs)).toEqual({ kind: 'segment', seq: 502, ms: 1_000 })
  })
  it('not live, or no window: none; a window too short to move in: no range', () => {
    expect(windowOf({ live: false, fragments: frags(1, 3, 0, null) })).toBe(null)
    expect(windowOf(null)).toBe(null)
    expect(windowOf({ live: true, fragments: [{ sn: 1, start: 0, duration: 1, programDateTime: null }] })!.seekable).toBe(null)
    expect(windowOf({ live: true, fragments: [{ sn: 'initSegment', start: 0, duration: 0, programDateTime: null }, ...frags(7, 2, 0, null)] })!.segs.length).toBe(2)
  })
})
