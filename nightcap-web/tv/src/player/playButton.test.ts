import { describe, expect, it } from 'vitest'
import { mayToggle, moving, PlayButton, TOGGLE_SETTLE_MS } from './playButton'

// The round button as the Android TV keeps it (WatchActivity c96dcd4): from the player, a press held a
// moment, and nothing to play or pause while a file is looked up or opened.

function rig() {
  let now = 10_000
  const shown: boolean[] = []
  const b = new PlayButton(() => now, p => shown.push(p))
  return { b, shown, tick: (ms: number) => { now += ms } }
}

describe('the round button', () => {
  it('shows what the player is doing: ▶ while it isn’t moving (opening, reconnecting, a party’s pause)', () => {
    const { b, shown } = rig()
    b.sync(false)
    b.sync(true)
    b.sync(false)
    expect(shown).toEqual([false, true, false])
    expect(b.showsPlaying).toBe(false)
  })

  it('a press shows at once and holds 1.5 s: a check before the player has acted doesn’t set it back', () => {
    const { b, shown, tick } = rig()
    b.sync(true)
    b.pressed()
    b.set(false)
    // (The player hasn't paused yet: its check says playing.)
    b.sync(true)
    tick(TOGGLE_SETTLE_MS - 1)
    b.sync(true)
    expect(shown.at(-1)).toBe(false)
    tick(1)
    b.sync(true)
    expect(shown.at(-1)).toBe(true)
  })

  it('a quick second press goes by the first press’s wish, not the player’s late state', () => {
    const { b, tick } = rig()
    b.sync(true)
    // First press: pause (the player still says playing a moment later).
    expect(b.playingForKeys(true)).toBe(true)
    b.pressed()
    b.set(false)
    tick(300)
    // Second press: it plays again (the wish was paused), not a second pause.
    expect(b.playingForKeys(true)).toBe(false)
    tick(TOGGLE_SETTLE_MS)
    expect(b.playingForKeys(true)).toBe(true)
  })
})

describe('whether the film is moving (the simulator check: a failure, a reconnect, the start)', () => {
  it('only once a file has started and the player isn’t paused', () => {
    // (Opening, its "playing" before the first picture: ▶ until it has started.)
    expect(moving({ started: false, paused: false })).toBe(false)
    // (Failed, the element still not paused, the session gone on to a reconnect: ▶.)
    expect(moving({ started: false, paused: false })).toBe(false)
    expect(moving({ started: true, paused: null })).toBe(false)
    expect(moving({ started: true, paused: true })).toBe(false)
    expect(moving({ started: true, paused: false })).toBe(true)
  })
})

describe('play and pause while a file is looked up or opened', () => {
  it('do nothing: not started, or the loading screen up', () => {
    expect(mayToggle({ started: false, loading: true })).toBe(false)
    expect(mayToggle({ started: false, loading: false })).toBe(false)
    expect(mayToggle({ started: true, loading: true })).toBe(false)
    expect(mayToggle({ started: true, loading: false })).toBe(true)
  })
})
