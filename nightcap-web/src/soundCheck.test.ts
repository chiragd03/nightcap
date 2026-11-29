import { describe, expect, it } from 'vitest'
import { SoundCheck } from './soundCheck'

describe('SoundCheck', () => {
  it('a file is checked at its first playing only, not after a reconnect mid-film', () => {
    const c = new SoundCheck()
    expect(c.due()).toBe(false)
    c.started()
    expect(c.due()).toBe(true)
    // (Paused and played again, or the same file reconnected: no new start.)
    expect(c.due()).toBe(false)
  })
  it('a party\'s start is its held first picture; the check comes at the playing after it', () => {
    const c = new SoundCheck()
    c.started()
    expect(c.due()).toBe(true)
    expect(c.due()).toBe(false)
  })
  it('another file is checked again', () => {
    const c = new SoundCheck()
    c.started(); c.due()
    c.started()
    expect(c.due()).toBe(true)
  })
})
