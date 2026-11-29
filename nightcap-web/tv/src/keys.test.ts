import { afterEach, describe, expect, it, vi } from 'vitest'
import { isDigit, keyOf } from './keys'

// The remote's keys as the app's: the number keys (and the number pad's) for a watch party's code.

const ev = (o: { key?: string; keyCode?: number }) => ({ key: o.key ?? '', keyCode: o.keyCode ?? 0 }) as KeyboardEvent
afterEach(() => vi.unstubAllGlobals())

describe('keyOf', () => {
  it('the number row, the number pad and a keyboard’s digits are digits', () => {
    vi.stubGlobal('HTMLInputElement', class {})
    vi.stubGlobal('HTMLTextAreaElement', class {})
    vi.stubGlobal('document', { activeElement: null })
    expect(keyOf(ev({ keyCode: 48 }))).toBe('0')
    expect(keyOf(ev({ keyCode: 57 }))).toBe('9')
    expect(keyOf(ev({ keyCode: 96 }))).toBe('0')
    expect(keyOf(ev({ keyCode: 105 }))).toBe('9')
    expect(keyOf(ev({ key: '7' }))).toBe('7')
    expect(isDigit(keyOf(ev({ keyCode: 53 })))).toBe(true)
    expect(isDigit(keyOf(ev({ keyCode: 13 })))).toBe(false)
    // (The remote's other keys as before.)
    expect(keyOf(ev({ keyCode: 461 }))).toBe('back')
    expect(keyOf(ev({ key: 'ArrowDown', keyCode: 40 }))).toBe('down')
  })
  it('in a text field, digits are the field’s', () => {
    class Input {}
    vi.stubGlobal('HTMLInputElement', Input)
    vi.stubGlobal('HTMLTextAreaElement', class {})
    vi.stubGlobal('document', { activeElement: new Input() })
    expect(keyOf(ev({ keyCode: 50, key: '2' }))).toBe(null)
  })
})
