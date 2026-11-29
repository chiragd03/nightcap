import { describe, expect, it, vi } from 'vitest'
import { conversionSpeed, within } from './smartSpeed'

describe('the smart way’s speed', () => {
  it('needs 30 s of readings', () => {
    expect(conversionSpeed([], 0)).toBe(null)
    expect(conversionSpeed([{ at: 0, end: 0 }, { at: 20_000, end: 30 }], 20_000)).toBe(null)
  })
  it('film seconds per real second over the window', () => {
    const s = Array.from({ length: 13 }, (_, i) => ({ at: i * 5_000, end: i * 4 }))
    expect(conversionSpeed(s, 60_000)).toBeCloseTo(0.8)
    const fast = Array.from({ length: 13 }, (_, i) => ({ at: i * 5_000, end: i * 10 }))
    expect(conversionSpeed(fast, 60_000)).toBeCloseTo(2)
  })
  it('stale readings say nothing', () => {
    expect(conversionSpeed([{ at: 0, end: 0 }, { at: 40_000, end: 30 }], 60_000)).toBe(null)
  })
})

describe('a key lookup is waited for at most a moment', () => {
  it('its answer when quick, the spot itself when slow', async () => {
    vi.useFakeTimers()
    const quick = within(Promise.resolve(64), 1_500, 61)
    expect(await quick).toBe(64)
    const slow = within(new Promise<number>(() => {}), 1_500, 61)
    await vi.advanceTimersByTimeAsync(1_500)
    expect(await slow).toBe(61)
    vi.useRealTimers()
  })
})
