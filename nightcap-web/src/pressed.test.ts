import { afterEach, describe, expect, it, vi } from 'vitest'

// Presses, and the party's sound: made only by a party press (never by a press anywhere), woken by one,
// closed when the party is over.

class Ctx {
  static made: Ctx[] = []
  state = 'suspended'
  resumed = 0
  closed = 0
  constructor() { Ctx.made.push(this) }
  resume() { this.resumed++; this.state = 'running'; return Promise.resolve() }
  close() { this.closed++; this.state = 'closed'; return Promise.resolve() }
}

describe('presses and the party’s sound', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); Ctx.made = [] })

  it('a press anywhere makes no sound; a party press does (once), and the end closes it', async () => {
    const on: Record<string, () => void> = {}
    vi.stubGlobal('window', { AudioContext: Ctx })
    vi.stubGlobal('addEventListener', (t: string, f: () => void) => { on[t] = f })
    const p = await import('./pressed')
    let hooked = 0
    p.onPress(() => { hooked++ })
    on.pointerdown(); on.pointerup(); on.click(); on.keydown()
    expect(p.pressedOnce()).toBe(true)
    expect(hooked).toBe(4)
    expect(Ctx.made).toHaveLength(0)
    expect(p.sharedAudio()).toBeNull()
    const a = p.partyAudio()
    expect(Ctx.made).toHaveLength(1)
    expect(a).toBe(Ctx.made[0])
    expect(Ctx.made[0].resumed).toBe(1)
    expect(p.partyAudio()).toBe(a)
    expect(Ctx.made).toHaveLength(1)
    p.closeAudio()
    expect(Ctx.made[0].closed).toBe(1)
    expect(p.sharedAudio()).toBeNull()
    // (The next party press: a new one.)
    p.partyAudio()
    expect(Ctx.made).toHaveLength(2)
  })

  it('the sound is closed once the party is over, not before it began', async () => {
    vi.stubGlobal('window', { AudioContext: Ctx })
    vi.stubGlobal('addEventListener', () => {})
    const p = await import('./pressed')
    const follow = p.closeWhenOver()
    p.partyAudio()
    follow(false)
    expect(Ctx.made[0].closed).toBe(0)
    follow(true); follow(true)
    expect(Ctx.made[0].closed).toBe(0)
    follow(false)
    expect(Ctx.made[0].closed).toBe(1)
    expect(p.sharedAudio()).toBeNull()
  })
})
