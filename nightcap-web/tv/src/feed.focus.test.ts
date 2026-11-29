import { describe, expect, it, vi } from 'vitest'

// Which card Home keeps focus on when a Home built afresh comes (the Android TV's HomeActivity 6eaea43).
vi.mock('./api', () => ({}))
const { focusFor, NO_PIN } = await import('./feed')

describe('a fresh Home after a change made elsewhere', () => {
  const was = { row: 'continue', card: 'tt1:1:2' }, now = { row: 'continue', card: 'tt2' }
  it('keeps focus where the viewer is now, else where they were when it was asked', () => {
    expect(focusFor(was, now)).toEqual(now)
    expect(focusFor(was, undefined)).toEqual(was)
    expect(focusFor(NO_PIN, undefined)).toEqual(NO_PIN)
  })
  it('a Home that is just newer (nothing asked): no focus to keep, shown without moving what they are on', () => {
    expect(focusFor(undefined, now)).toBeUndefined()
  })
})
