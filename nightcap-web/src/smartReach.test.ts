import { describe, expect, it } from 'vitest'
import { inReachOf, runEnd } from './smartplay'

// The smart way's jump just past what's converted: waited for only when it's the range this run is filling,
// never a range left over from an earlier run (which would wait for minutes of converting).

const ranges = (...r: [number, number][]) => ({ length: r.length, start: (i: number) => r[i][0], end: (i: number) => r[i][1] })

describe('runEnd', () => {
  it('the range holding the run\'s start, not the last one', () => {
    // (Watched to 30:00, jumped back to 10:00: 30:00-31:30 is still there.)
    const b = ranges([600, 650], [1800, 1890])
    expect(runEnd(b, 600)).toBe(650)
    expect(runEnd(b, 1800)).toBe(1890)
    expect(runEnd(ranges([1800, 1890]), 600)).toBe(0)
    expect(runEnd(undefined, 0)).toBe(0)
    // (A run that started inside what was there: that range.)
    expect(runEnd(ranges([500, 700]), 600)).toBe(700)
  })
})

describe('inReachOf', () => {
  const b = ranges([600, 650], [1800, 1890])
  it('a jump just past the stale range starts a new run (not a wait for 20 minutes of converting)', () => {
    expect(inReachOf(b, 600, true, 1895)).toBe(false)
  })
  it('a jump just past this run\'s own range is waited for', () => {
    expect(inReachOf(b, 600, true, 655)).toBe(true)
    expect(inReachOf(b, 600, true, 672)).toBe(false)
    expect(inReachOf(b, 600, false, 655)).toBe(false)
  })
})
