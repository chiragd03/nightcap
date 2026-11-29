import { describe, expect, it } from 'vitest'
import { holds } from './homeHold'

// A fresh Home while the pointer is in the rows (the web's Home).

describe('a fresh Home and the pointer in the rows', () => {
  it('waits while browsing, unless a first Home is being set up', () => {
    expect(holds({ browsing: true, building: false, asItComes: false })).toBe(true)
    expect(holds({ browsing: false, building: false, asItComes: false })).toBe(false)
    expect(holds({ browsing: true, building: true, asItComes: false })).toBe(false)
  })
  it('the one asked for as Home opens out of date (back from a finished episode): shown as it comes', () => {
    expect(holds({ browsing: true, building: false, asItComes: true })).toBe(false)
  })
})
