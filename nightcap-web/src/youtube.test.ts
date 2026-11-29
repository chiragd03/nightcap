import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The YouTube player in a watch party, on a fake of YouTube's IFrame API that keeps to YouTube's own
// states (-1 unstarted, 0 ended, 1 playing, 2 paused, 3 buffering, 5 cued) and their order as Chrome showed
// them (ready, cued; playVideo: -1, 3, 1; seekTo while paused: no change), with its quirks: seekTo from
// unstarted or cued starts playing; the length is 0 until it has played; an ad plays as "playing" with the
// film's time standing still; a refused autoplay leaves it cued.

type Events = { onReady?: () => void; onStateChange?: (e: { data: number }) => void; onError?: () => void }
const fake = { adMs: 0, refuse: false, bufferMs: 200, players: [] as FakePlayer[] }
let visibility = 'visible'

class FakePlayer {
  state = -1
  t = 0
  played = false
  mutedNow = false
  seeks: { at: number; state: number }[] = []
  private ev: Events
  private adLeft = 0
  private clock: ReturnType<typeof setInterval>
  constructor(_el: unknown, o: { events: Events }) {
    this.ev = o.events
    fake.players.push(this)
    this.adLeft = fake.adMs
    setTimeout(() => { this.set(5); this.ev.onReady?.() }, 20)
    // (Its time goes on while it plays, after any ad.)
    this.clock = setInterval(() => {
      if (this.state !== 1) return
      if (this.adLeft > 0) { this.adLeft -= 100; return }
      this.t += 0.1
    }, 100)
  }
  private set(s: number) { if (s === this.state) return; this.state = s; this.ev.onStateChange?.({ data: s }) }
  playVideo() {
    if (this.state === 1) return
    // (Refused, as Chrome showed it: unstarted, buffering a moment, unstarted again, and it sits there.)
    if (fake.refuse) { this.set(-1); this.set(3); setTimeout(() => this.set(-1), 150); return }
    this.set(3)
    setTimeout(() => { this.played = true; this.set(1) }, fake.bufferMs)
  }
  pauseVideo() { if (this.state === 1 || this.state === 3) this.set(2) }
  seekTo(s: number) {
    this.seeks.push({ at: s, state: this.state })
    const was = this.state
    this.t = s
    // (As YouTube's own, seen in Chrome: paused, it stays paused and says nothing; from unstarted or cued it
    // starts playing (-1, 3, then 1); playing, it buffers a moment and plays on.)
    if (was === 2) return
    this.set(was === 1 ? 3 : -1)
    setTimeout(() => this.set(3), 100)
    setTimeout(() => this.set(1), 400)
  }
  getCurrentTime() { return this.t }
  getDuration() { return this.played ? 600 : 0 }
  getPlayerState() { return this.state }
  mute() { this.mutedNow = true }
  unMute() { this.mutedNow = false }
  destroy() { clearInterval(this.clock) }
}

let YouTubeVideo: typeof import('./youtube').YouTubeVideo
beforeEach(async () => {
  vi.useFakeTimers()
  fake.adMs = 0
  fake.refuse = false
  fake.bufferMs = 200
  fake.players = []
  visibility = 'visible'
  const el = () => ({ className: '', allow: '', referrerPolicy: '', src: '', appendChild() {} })
  vi.stubGlobal('document', { createElement: el, head: { appendChild() {} }, get visibilityState() { return visibility } })
  vi.stubGlobal('location', { origin: 'https://app.test' })
  vi.stubGlobal('window', { YT: { Player: FakePlayer } })
  vi.resetModules()
  YouTubeVideo = (await import('./youtube')).YouTubeVideo
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

function open(hold: () => number, muted = false) {
  const v = new YouTubeVideo({ appendChild() {} } as unknown as HTMLElement, 'abcdefghijk', 0, { hold })
  v.muted = muted
  const events: string[] = []
  for (const e of ['loadedmetadata', 'loadeddata', 'play', 'playing', 'pause', 'waiting', 'ended', 'progress']) v.addEventListener(e, () => events.push(e))
  return { v, events, yt: () => fake.players[0] }
}

describe('YouTube held on its first picture for a party', () => {
  it('plays muted, pauses at its first real playing, jumps only while paused, then its first picture once', async () => {
    const o = open(() => 123.4)
    await vi.advanceTimersByTimeAsync(6_000)
    const yt = o.yt()
    // (Never a jump from unstarted or cued: YouTube would start playing.)
    expect(yt.seeks).toEqual([{ at: 123.4, state: 2 }])
    expect(yt.state).toBe(2)
    expect(Math.abs(yt.t - 123.4)).toBeLessThan(0.01)
    const shown = o.events.filter(e => e !== 'progress')
    expect(shown).toEqual(['loadedmetadata', 'loadeddata'])
    expect(o.v.paused).toBe(true)
    expect(o.v.duration).toBe(600)
    // (The viewer's sound back: not muted.)
    expect(yt.mutedNow).toBe(false)
    // (Held: nothing more said, however long it waits.)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(o.events.filter(e => e !== 'progress')).toEqual(['loadedmetadata', 'loadeddata'])
  })

  it('a viewer who had muted it stays muted', async () => {
    const o = open(() => 10, true)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(o.yt().mutedNow).toBe(true)
  })

  it('an ad before the film is waited through (saying it opens all along), never taken for the film', async () => {
    fake.adMs = 15_000
    const o = open(() => 50)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(o.events.filter(e => e !== 'progress')).toEqual([])
    expect(o.events.filter(e => e === 'progress').length).toBeGreaterThan(10)
    expect(o.yt().seeks).toEqual([])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(o.events.filter(e => e !== 'progress')).toEqual(['loadedmetadata', 'loadeddata'])
    expect(Math.abs(o.yt().t - 50)).toBeLessThan(0.01)
  })

  it('an ad while it plays is waiting (as buffering), then playing again: never a pause', async () => {
    const o = open(() => 50)
    await vi.advanceTimersByTimeAsync(6_000)
    void o.v.play()
    await vi.advanceTimersByTimeAsync(3_000)
    o.events.length = 0
    const yt = o.yt() as unknown as { adLeft: number }
    yt.adLeft = 8_000
    await vi.advanceTimersByTimeAsync(5_000)
    expect(o.v.inAd).toBe(true)
    expect(o.events.filter(e => e !== 'progress')).toEqual(['waiting'])
    await vi.advanceTimersByTimeAsync(5_000)
    expect(o.v.inAd).toBe(false)
    expect(o.events.filter(e => e !== 'progress')).toEqual(['waiting', 'playing'])
  })

  it('play() is answered once it plays; refused (NotAllowedError) when YouTube doesn’t; cut short by a pause', async () => {
    const o = open(() => 50)
    await vi.advanceTimersByTimeAsync(6_000)
    const ok = o.v.play()
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(ok).resolves.toBeUndefined()
    o.v.pause()
    await vi.advanceTimersByTimeAsync(1_000)
    fake.refuse = true
    const no = o.v.play()
    const answered = no.then(() => 'played', (e: Error) => e.name)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(await answered).toBe('NotAllowedError')
    fake.refuse = false
    ;(o.yt() as unknown as { set(s: number): void }).set(2)
    fake.refuse = true
    const cut = o.v.play().then(() => 'played', (e: Error) => e.name)
    o.v.pause()
    expect(await cut).toBe('AbortError')
  })

  it('a slow start (buffering longer than the wait) is answered once it plays, never taken for a refusal', async () => {
    const o = open(() => 50)
    await vi.advanceTimersByTimeAsync(6_000)
    fake.bufferMs = 7_000
    const slow = o.v.play().then(() => 'played', (e: Error) => e.name)
    await vi.advanceTimersByTimeAsync(8_000)
    expect(await slow).toBe('played')
  })

  it('hidden: a time standing still isn’t an ad (YouTube’s looks come late there); looked at afresh once shown', async () => {
    const o = open(() => 50)
    await vi.advanceTimersByTimeAsync(6_000)
    void o.v.play()
    await vi.advanceTimersByTimeAsync(2_000)
    o.events.length = 0
    visibility = 'hidden'
    ;(o.yt() as unknown as { adLeft: number }).adLeft = 60_000
    await vi.advanceTimersByTimeAsync(20_000)
    expect(o.events.filter(e => e === 'waiting')).toEqual([])
    expect(o.v.inAd).toBe(false)
    visibility = 'visible'
    await vi.advanceTimersByTimeAsync(3_000)
    expect(o.events.filter(e => e === 'waiting')).toEqual(['waiting'])
  })

  it('without a party: as before (autoplay, its first state said, no hold)', async () => {
    const v = new YouTubeVideo({ appendChild() {} } as unknown as HTMLElement, 'abcdefghijk', 30)
    const events: string[] = []
    for (const e of ['loadedmetadata', 'loadeddata', 'playing', 'pause']) v.addEventListener(e, () => events.push(e))
    await vi.advanceTimersByTimeAsync(3_000)
    expect(events).toEqual(['loadedmetadata', 'playing'])
    expect(fake.players[0].seeks).toEqual([])
  })
})
