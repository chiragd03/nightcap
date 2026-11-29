import { describe, expect, it } from 'vitest'
import { Clock, measure } from './clock'

// The relay's clock (PartyClockTest.kt), the TV's acceptance rule, and a sleep dropping it.
describe('measure', () => {
  it('the fastest round trip wins', () => {
    const m = measure([
      { sent: 1000, relayNow: 50_600, received: 1400 },
      { sent: 2000, relayNow: 51_060, received: 2100 },
      { sent: 3000, relayNow: 52_300, received: 3900 },
    ])
    expect(m).toEqual({ offset: 49_010, rttMs: 100 })
  })
  it('none or broken samples', () => {
    expect(measure([])).toBeNull()
    expect(measure([{ sent: 5, relayNow: 9, received: 4 }])).toBeNull()
  })
  it('the relay behind this device', () => {
    expect(measure([{ sent: 10_000, relayNow: 9100, received: 10_200 }])!.offset).toBe(-1000)
  })
})

function clockAt() {
  const t = { mono: 1000, wall: 1_700_000_000_000 }
  const c = new Clock({ mono: () => t.mono, wall: () => t.wall })
  const move = (ms: number) => { t.mono += ms; t.wall += ms }
  return { c, t, move }
}

describe('Clock', () => {
  it('keeps the first, a faster one, or a fresh one not much slower', () => {
    const { c } = clockAt()
    expect(c.relayNow()).toBeNull()
    expect(c.take({ offset: 100, rttMs: 300 }, false)).toBe(true)
    expect(c.take({ offset: 200, rttMs: 400 }, false)).toBe(false)
    expect(c.take({ offset: 300, rttMs: 250 }, false)).toBe(true)
    // (Fresh: up to twice as slow, or 500 ms.)
    expect(c.take({ offset: 400, rttMs: 500 }, true)).toBe(true)
    expect(c.offset).toBe(400)
    expect(c.take({ offset: 500, rttMs: 1001 }, true)).toBe(false)
    expect(c.take({ offset: 600, rttMs: 1000 }, true)).toBe(true)
  })
  it('relay time is the steady clock plus the offset', () => {
    const { c, t, move } = clockAt()
    c.take({ offset: 5000, rttMs: 20 }, false)
    move(1234)
    expect(c.relayNow()).toBe(t.mono + 5000)
  })
  it('a sleep (the wall clock moved, the steady one didn’t) drops the clock before anything reads it', () => {
    const { c, t, move } = clockAt()
    let resets = 0
    c.onReset = () => resets++
    c.take({ offset: 5000, rttMs: 20 }, false)
    move(30_000)
    expect(c.relayNow()).not.toBeNull()
    // (Five minutes asleep; then a timer that was due long ago fires first and reads the clock.)
    t.wall += 5 * 60_000
    t.mono += 10
    expect(c.relayNow()).toBeNull()
    expect(c.rtt).toBe(Infinity)
    expect(resets).toBe(1)
    // (The next measurement is a first one, whatever its round trip.)
    expect(c.take({ offset: 7000, rttMs: 900 }, false)).toBe(true)
    expect(c.relayNow()).toBe(t.mono + 7000)
  })
  it('a moment apart is no sleep', () => {
    const { c, t } = clockAt()
    c.take({ offset: 5000, rttMs: 20 }, false)
    t.wall += 1500
    expect(c.relayNow()).not.toBeNull()
  })
})
