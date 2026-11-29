import { describe, expect, it } from 'vitest'
import { Drag } from './drag'

// The timeline being dragged (a switch to a better version waits meanwhile).

describe('the timeline drag', () => {
  it('from a press until it is let go anywhere, called off, or the page loses focus', () => {
    for (const end of ['pointerup', 'pointercancel', 'blur']) {
      const win = new EventTarget()
      const d = new Drag(win)
      expect(d.on).toBe(false)
      d.start()
      expect(d.on).toBe(true)
      win.dispatchEvent(new Event('pointermove'))
      expect(d.on).toBe(true)
      win.dispatchEvent(new Event(end))
      expect(d.on).toBe(false)
    }
  })
  it('lets go of its listeners, and a second press is one drag', () => {
    let listening = 0
    const win = { addEventListener: () => { listening++ }, removeEventListener: () => { listening-- } }
    const d = new Drag(win)
    d.start(); d.start()
    expect(listening).toBe(3)
    d.end(); d.end()
    expect(listening).toBe(0)
  })
})
