import { describe, expect, it } from 'vitest'
import { nextFocus } from './dialogFocus'

// Tab in a party dialog: round its buttons, never out of it.

describe('nextFocus', () => {
  const list = ['close', 'leave', 'end']
  it('Tab goes on, and from the last back to the first', () => {
    expect(nextFocus(list, 'close', false)).toBe('leave')
    expect(nextFocus(list, 'end', false)).toBe('close')
  })
  it('Shift+Tab goes back, and from the first to the last', () => {
    expect(nextFocus(list, 'leave', true)).toBe('close')
    expect(nextFocus(list, 'close', true)).toBe('end')
  })
  it('focus outside the dialog comes into it', () => {
    expect(nextFocus(list, null, false)).toBe('close')
    expect(nextFocus(list, 'elsewhere', true)).toBe('end')
    expect(nextFocus([], 'x', false)).toBe(null)
  })
})
