// A YouTube video (from an add-on: an id, no address) in YouTube's own player, made to
// look like the <video> the rest of the player works with: currentTime, duration, paused, play(),
// pause() and the same events (loadedmetadata, playing, pause, waiting, timeupdate, ended, error).
// So the player's own controls, resume, progress saving and Up next work on it unchanged.
//
// The iframe is made here, not by YouTube's script, so it can say where it's embedded from: the
// server sends Referrer-Policy: no-referrer, and YouTube's player refuses to play without a referrer
// (its error 153).
//
// In a watch party ([hold]) it opens as the party's player needs (a <video> held on its first picture):
// YouTube's seekTo from its unstarted or cued state starts playback, and it says nothing like "seeked" or
// "loadeddata". So it plays muted, pauses at its first real playing, jumps while paused (a paused player
// stays paused), and once paused there says "loadedmetadata" and "loadeddata", the sound as the viewer had
// it. An ad (YouTube plays it with the film's time standing still) is waited through, and later says
// "waiting" while it plays, as buffering does: never a pause.

type YTPlayer = {
  playVideo(): void; pauseVideo(): void; seekTo(s: number, allowAhead: boolean): void
  getCurrentTime(): number; getDuration(): number; getPlayerState(): number
  mute(): void; unMute(): void; destroy(): void
}
type YTApi = { Player: new (el: HTMLElement | string, opts: Record<string, unknown>) => YTPlayer }
declare global { interface Window { YT?: YTApi; onYouTubeIframeAPIReady?: () => void } }

let loading: Promise<YTApi> | null = null

/** YouTube's player API, loaded once. */
function api(): Promise<YTApi> {
  if (loading) return loading
  loading = new Promise((resolve, reject) => {
    if (window.YT?.Player) return resolve(window.YT)
    const was = window.onYouTubeIframeAPIReady
    window.onYouTubeIframeAPIReady = () => { was?.(); window.YT ? resolve(window.YT) : reject(new Error('no YouTube')) }
    const s = document.createElement('script')
    s.src = 'https://www.youtube.com/iframe_api'
    s.onerror = () => { loading = null; reject(new Error("YouTube's player didn't load")) }
    document.head.appendChild(s)
  })
  return loading
}

const PLAYING = 1, PAUSED = 2, ENDED = 0, BUFFERING = 3
/** Playing with the film's time standing still this long: an ad (or a stall). */
const STILL_MS = 1_500
/** A play() whose player has sat unstarted or cued this long, nothing happening: refused (the browser's
 * autoplay rule; YouTube goes back to unstarted then). Buffering, or any change of state, is an answer on
 * its way: the wait starts again. */
const PLAY_ANSWER_MS = 2_500
const UNSTARTED = -1, CUED = 5

/** [hold]: in a party, where the first picture should be (s), asked when it's moved there. */
export type YouTubeOptions = { hold?: () => number }

export class YouTubeVideo extends EventTarget {
  private player: YTPlayer | null = null
  private ticker: ReturnType<typeof setInterval> | undefined
  private gone = false
  private seekTo: number | null = null
  private wantMuted = false
  /** The party's open (see above): where it is in it; null without one, or once it's held. */
  private hold: (() => number) | null
  private phase: 'starting' | 'pausing' | 'seeking' | null = null
  private holdTarget = 0
  /** The film's time at the last look, and when it last moved (an ad keeps it still while "playing"). */
  private lastTime = -1
  private movedAt = 0
  private still = false
  private plays: { done: () => void; fail: (e: unknown) => void; timer: ReturnType<typeof setTimeout>; restart: () => void }[] = []
  /** YouTube's own code for its last error (2, 5, 100, 101, 150, 152, 153), or null: none, or its player
   * didn't load at all. */
  errorCode: number | null = null

  constructor(box: HTMLElement, id: string, startS: number, o: YouTubeOptions = {}) {
    super()
    this.hold = o.hold ?? null
    const frame = document.createElement('iframe')
    frame.className = 'player-yt'
    frame.allow = 'autoplay; encrypted-media; fullscreen; picture-in-picture'
    frame.referrerPolicy = 'strict-origin-when-cross-origin'
    const params = new URLSearchParams({
      enablejsapi: '1', ...(this.hold ? {} : { autoplay: '1' }), controls: '0', rel: '0', iv_load_policy: '3', playsinline: '1',
      modestbranding: '1', disablekb: '1', fs: '0', origin: location.origin, ...(startS > 0 && !this.hold ? { start: String(Math.floor(startS)) } : {}),
    })
    frame.src = `https://www.youtube.com/embed/${encodeURIComponent(id)}?${params}`
    box.appendChild(frame)
    api().then(YT => {
      if (this.gone) return
      this.player = new YT.Player(frame, {
        events: {
          onReady: () => {
            // Its state looked at every half second too: a change before this was listening (it often
            // starts playing first) is never sent again.
            this.ticker = setInterval(() => this.tick(), 500)
            if (this.hold) {
              // (Muted until held: nothing heard of the moment it plays to show its picture.)
              this.phase = 'starting'
              this.player?.mute()
              this.player?.playVideo()
              return
            }
            if (this.wantMuted) this.player?.mute()
            if (this.seekTo != null) { this.player?.seekTo(this.seekTo, true); this.seekTo = null }
            this.fire('loadedmetadata')
            // (Asked again: autoplay alone isn't always honoured.)
            this.player?.playVideo()
          },
          // (While it opens for a party, its changes are the open's own steps, not news.)
          onStateChange: (e: { data: number }) => (this.phase !== null ? this.tick() : this.state(e.data)),
          onError: (e: { data?: unknown }) => { this.errorCode = typeof e?.data === 'number' ? e.data : null; this.fire('error') },
        },
      })
    }, () => this.fire('error'))
  }

  private fire(type: string) { if (!this.gone) this.dispatchEvent(new Event(type)) }

  private last = -1

  /** Every half second: its state, whether its time moves (an ad's doesn't), the party's open. */
  private tick() {
    const p = this.player
    if (!p) return
    const now = p.getPlayerState()
    const t = p.getCurrentTime()
    const at = Date.now()
    // (Hidden, a still time isn't news: the page's looks come late, and YouTube may report less often.
    // Seen in Chrome: with sound it plays on, its time moving; muted, it's paused (said as a pause). Looked
    // at afresh once shown.)
    const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
    if (now !== PLAYING || t !== this.lastTime || hidden) this.movedAt = at
    const moving = now === PLAYING && this.lastTime >= 0 && t > this.lastTime
    this.lastTime = t
    if (this.phase !== null) return this.holding(now, t, moving)
    this.state(now)
    if (now === PLAYING) {
      // (In a party: playing with its time standing still (an ad, a stall) is waiting, as buffering is.)
      const still = this.hold !== null && at - this.movedAt >= STILL_MS
      if (still && !this.still) { this.still = true; this.fire('waiting') }
      else if (!still && this.still && moving) { this.still = false; this.fire('playing') }
      if (moving || !this.hold) this.fire('timeupdate')
    }
  }

  /** The party's open, step by step: played muted until the film itself plays (an ad waited through),
   * paused, moved while paused, and once paused there: its first picture. */
  private holding(now: number, t: number, moving: boolean) {
    const p = this.player!
    // (Waiting for its first picture all along: an ad playing first is waited through; it's no stall.)
    this.fire('progress')
    if (this.phase === 'starting') {
      if (now === PLAYING && moving && t > 0) { this.phase = 'pausing'; p.pauseVideo() }
      return
    }
    if (this.phase === 'pausing') {
      if (now === PLAYING) return p.pauseVideo()
      if (now !== PAUSED) return
      this.holdTarget = Math.max(0, this.hold!())
      this.phase = 'seeking'
      p.seekTo(this.holdTarget, true)
      return
    }
    // 'seeking': paused at the spot is the first picture. (A jump that set it playing again: paused again.)
    if (now === PLAYING) return p.pauseVideo()
    if (now !== PAUSED || Math.abs(t - this.holdTarget) > 0.6) return
    this.phase = null
    this.last = PAUSED
    if (!this.wantMuted) p.unMute()
    // (Its length is known only once it has played.)
    this.fire('loadedmetadata')
    this.fire('loadeddata')
  }

  /** YouTube's player's state, told as a <video>'s events when it changes. */
  private state(s: number) {
    if (s === this.last) return
    this.last = s
    // (Something happening: a play waiting for its answer waits on.)
    for (const w of this.plays) w.restart()
    if (s === PLAYING) { this.fire('play'); this.fire('playing'); this.answerPlays(null) }
    else if (s === PAUSED) this.fire('pause')
    else if (s === BUFFERING) this.fire('waiting')
    else if (s === ENDED) this.fire('ended')
  }

  /** The play() calls waiting: answered (played), or refused ([e]). */
  private answerPlays(e: unknown) {
    const waiting = this.plays
    this.plays = []
    for (const w of waiting) { clearTimeout(w.timer); if (e === null) w.done(); else w.fail(e) }
  }

  get currentTime() { return this.seekTo ?? this.player?.getCurrentTime() ?? 0 }
  set currentTime(s: number) {
    if (!this.player) { this.seekTo = s; return }
    this.player.seekTo(s, true)
  }
  get duration() { return this.player?.getDuration() || NaN }
  get paused() { return this.phase !== null || this.player?.getPlayerState() !== PLAYING }
  get muted() { return this.wantMuted }
  set muted(m: boolean) {
    this.wantMuted = m
    // (While it opens for a party it stays muted; the viewer's choice is applied once it's held.)
    if (this.phase !== null) return
    if (m) this.player?.mute(); else this.player?.unMute()
  }
  /** An ad playing (in a party: its time standing still while YouTube says it plays). */
  get inAd() { return this.still }
  /** Plays: answered once YouTube plays it; refused (NotAllowedError) if it doesn't in a moment, as a
   * browser's autoplay rule leaves it. Not a party's (no [hold]): answered at once, as before. */
  play(): Promise<void> {
    this.player?.playVideo()
    if (!this.hold) return Promise.resolve()
    if (this.player?.getPlayerState() === PLAYING) return Promise.resolve()
    return new Promise((done, fail) => {
      const w = { done, fail, timer: undefined as unknown as ReturnType<typeof setTimeout>, restart: () => {} }
      const wait = () => {
        clearTimeout(w.timer)
        w.timer = setTimeout(() => {
          const s = this.player?.getPlayerState()
          // (Still coming (buffering, an ad): waited for. Sitting unstarted or cued: refused.)
          if (s !== UNSTARTED && s !== CUED) return wait()
          this.plays = this.plays.filter(x => x !== w)
          fail(Object.assign(new Error('YouTube did not play'), { name: 'NotAllowedError' }))
        }, PLAY_ANSWER_MS)
      }
      w.restart = wait
      wait()
      this.plays.push(w)
    })
  }
  pause() {
    this.player?.pauseVideo()
    // (A play still unanswered: cut short, as a <video>'s is.)
    this.answerPlays(Object.assign(new Error('paused'), { name: 'AbortError' }))
  }

  destroy() {
    this.gone = true
    clearInterval(this.ticker)
    for (const w of this.plays) clearTimeout(w.timer)
    this.plays = []
    try { this.player?.destroy() } catch { /* already gone */ }
  }
}
