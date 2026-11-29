import { describe, type Engine, type Events, type Fit, type OpenOptions, type Track } from './engine'

// The <video> element (LG, and a browser while developing). It plays what the TV's (or browser's)
// own decoders can; audio tracks where the engine lists them (webOS does for many files; desktop
// Chrome doesn't). Subtitles inside the file come through its text tracks, as lines (drawn by the
// player, so their timing can be moved).
//
// In a watch party a file is opened held: loaded, not played, moved to where the party asks, and once its
// picture is up there, firstPicture(). A TV that shows no picture until it plays gets played muted after a
// few seconds, paused at once, and moved there (as the web's iOS start).

type AudioTrackList = { length: number; [i: number]: { id: string; label: string; language: string; enabled: boolean }; onchange: unknown; onaddtrack: unknown }

/** A held open with no picture this long after its details came: played muted to get one. */
const HOLD_PLAY_AFTER_MS = 4_000
/** A speed other than 1 is checked once per file (a TV's player may ignore it, or put it back; then the party
 * lines it up by jumps only): its time against the clock, every [PROBE_EVERY_MS], from the speed's start, with
 * every speed asked meanwhile counted. Decided once the two answers (the speeds worked, or the time ran at 1)
 * are [PROBE_APART_MS] apart, so a TV's coarse clock (100-250 ms steps) can't tip it; and only when two readings
 * in a row agree. Anything else (a stall the TV didn't say) decides nothing; a pause, a jump or waiting starts
 * it again later. */
const PROBE_EVERY_MS = 1_000
const PROBE_APART_MS = 400
const PROBE_MOST_MS = 30_000

const MSE = typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E,mp4a.40.2"')

export class VideoEngine implements Engine {
  private v: HTMLVideoElement
  private e: Events
  private started = false
  private textId: string | null = null
  // hls.js, for an HLS stream (loaded only then): the TV's own player plays HLS, but not every stream it
  // gets (nor the simulator's), as on the web. Played through Media Source Extensions, which webOS has.
  private hls: { destroy(): void } | null = null
  private opened = 0
  /** Where the file opened last should start (s), 0 from the start; whether that seek was asked, landed,
   * and was put right once (a platform player may drop a seek asked at loadedmetadata). */
  private resumeAt = 0
  private seekAsked = false
  private seekLanded = true
  private reSeeked = false
  /** "Started" for the file opened last (once): from where its time is counted, and whether it has
   * played a frame. */
  private startedSent = false
  private base: number | null = null
  private playingSeen = false
  /** A watch party's open, step by step (null: none, or held already): loading, played muted for a picture
   * (fallback), being paused, moved to the spot (seeking). */
  private hold: (() => number) | null = null
  private near: ((ms: number) => boolean) | null = null
  private phase: 'loading' | 'fallback' | 'pausing' | 'seeking' | null = null
  private holdTimer: ReturnType<typeof setTimeout> | undefined
  private partyMuted = false
  private waitingNow = false
  /** Where a jump started from (ms), for sought(). */
  private lastTime = 0
  private seekFrom = -1
  /** The speed asked for, and this file's check of it: checking (from when, where), works, or not (then 1
   * only); how often the player put it back by itself. */
  private wantRate = 1
  private probe: { at: number; media: number; speeds: [number, number][]; timer: ReturnType<typeof setInterval>; said: 'works' | 'ignored' | null } | null = null
  private rateWorks = false
  private rateBroken = false
  private rateUndone = 0

  constructor(box: HTMLElement, events: Events) {
    this.e = events
    const v = document.createElement('video')
    v.className = 'player-video'
    v.preload = 'auto'
    v.setAttribute('playsinline', '')
    box.appendChild(v)
    this.v = v
    v.addEventListener('playing', () => {
      this.waitingNow = false
      // (Played muted for a first picture: paused at once, and its pause is the open's, not news.)
      if (this.phase === 'fallback') { this.phase = 'pausing'; v.pause(); return }
      if (this.phase !== null) return
      this.started = true; this.playingSeen = true; events.playing()
    })
    // (Chromium pauses just before it ends: that's the end, not a pause.)
    v.addEventListener('pause', () => {
      if (this.phase === 'pausing') { this.phase = 'seeking'; this.toHold(); return }
      if (this.phase !== null) return
      if (!v.ended) events.paused()
    })
    v.addEventListener('play', () => { if (this.phase === null) events.played?.() })
    v.addEventListener('waiting', () => { this.waitingNow = true; if (this.phase === null) events.waiting?.() })
    v.addEventListener('ratechange', () => {
      // (Put back by the player itself, not asked for here: twice, and speeds count as not working on this file.
      // Never asked again in a loop.)
      if (Math.abs(v.playbackRate - this.wantRate) > 0.001) {
        if (++this.rateUndone >= 2 && !this.rateBroken) return this.giveUpRate()
      }
      events.rate?.(v.playbackRate)
    })
    v.addEventListener('seeking', () => { if (this.seekFrom < 0) this.seekFrom = this.lastTime })
    v.addEventListener('timeupdate', () => {
      if (!v.seeking) this.lastTime = v.currentTime * 1000
      events.time(v.currentTime * 1000)
      this.startedYet()
    })
    // The resume seek, for the file opened last only (never one opened before it); a held open's spot.
    v.addEventListener('loadedmetadata', () => {
      if (this.phase === 'loading') {
        this.phase = 'seeking'
        // (No picture within a few seconds of its details (a TV that shows none until it plays): played muted,
        // paused at once, and moved to the spot.)
        const seq = this.opened
        clearTimeout(this.holdTimer)
        this.holdTimer = setTimeout(() => {
          if (seq !== this.opened || this.phase !== 'seeking') return
          this.phase = 'fallback'
          this.v.muted = true
          this.v.play().catch(() => {})
        }, HOLD_PLAY_AFTER_MS)
        this.toHold()
        return
      }
      if (this.resumeAt > 0 && !this.seekAsked) { this.seekAsked = true; v.currentTime = this.resumeAt }
    })
    v.addEventListener('seeked', () => {
      const from = this.seekFrom
      this.seekFrom = -1
      this.lastTime = v.currentTime * 1000
      if (this.phase !== null) return this.heldYet()
      if (from >= 0) events.sought?.(from, v.currentTime * 1000)
      if (this.resumeAt > 0 && this.seekAsked && !this.seekLanded) { this.seekLanded = true; this.base = null }
    })
    v.addEventListener('loadeddata', () => this.heldYet())
    // (A platform player that ignored the seek: once more, at the first canplay after it, before the file
    // has started. Never later: canplay comes again after every seek and stall, mid-film.)
    v.addEventListener('canplay', () => {
      this.heldYet()
      if (this.resumeAt <= 0 || !this.seekAsked || this.reSeeked || this.startedSent) return
      this.reSeeked = true
      if (Math.abs(v.currentTime - this.resumeAt) > 5) v.currentTime = this.resumeAt
    })
    v.addEventListener('durationchange', () => { if (isFinite(v.duration) && v.duration > 0) events.length(v.duration * 1000) })
    v.addEventListener('progress', () => {
      if (this.started || !v.buffered.length || !isFinite(v.duration) || v.duration <= 0) return
      events.buffering(Math.min(100, Math.round((v.buffered.end(v.buffered.length - 1) - v.currentTime) / 4 * 100)))
    })
    v.addEventListener('ended', () => events.ended())
    v.addEventListener('error', () => events.error('couldn\'t be opened'))
    const tracksChanged = () => events.tracks()
    const at = (v as unknown as { audioTracks?: AudioTrackList }).audioTracks
    if (at) { at.onaddtrack = tracksChanged; at.onchange = tracksChanged }
    v.textTracks.onaddtrack = tracksChanged
  }

  open(url: string, startMs: number, hls = false, _youtube?: string, hlsConfig?: object, o: OpenOptions = {}) {
    this.started = false
    clearTimeout(this.holdTimer)
    this.hold = o.hold ?? null
    this.near = o.near ?? null
    this.stopProbe()
    this.wantRate = 1
    this.rateWorks = false
    this.rateBroken = false
    this.rateUndone = 0
    this.phase = this.hold ? 'loading' : null
    this.waitingNow = false
    this.seekFrom = -1
    this.v.playbackRate = 1
    this.v.muted = this.partyMuted
    this.textId = null
    const seq = ++this.opened
    this.hls?.destroy()
    this.hls = null
    this.resumeAt = startMs > 0 ? startMs / 1000 : 0
    this.seekAsked = false
    this.seekLanded = !(startMs > 0)
    this.reSeeked = false
    this.startedSent = false
    this.base = null
    this.playingSeen = false
    if (this.hold) {
      // (Held: its place is the party's, and its start is its first picture, not a time moving.)
      this.resumeAt = 0
      this.seekLanded = true
      this.startedSent = true
    }
    // (Settings of a stream handler's own need hls.js: without Media Source, it can't play here.)
    if (hlsConfig && !MSE) { this.e.error("couldn't be opened"); return }
    if ((hls || hlsConfig) && MSE) {
      // (The last file stops now, not once hls.js has loaded: no sound behind the loading screen, none
      // of its events after this.)
      this.v.pause()
      this.v.removeAttribute('src')
      this.v.load()
      import('hls.js').then(({ default: Hls }) => {
        if (seq !== this.opened) return
        const h = new Hls({ maxBufferLength: 30, ...(this.hold ? { startPosition: Math.max(0, this.hold() / 1000) } : {}), ...hlsConfig })
        h.on(Hls.Events.ERROR, (_e, data) => { if (data.fatal && seq === this.opened) this.e.error("couldn't be opened") })
        h.loadSource(url)
        h.attachMedia(this.v)
        this.hls = h
        // (With the watch party's debug log on: hls.js, to look at from the console.)
        try { if (localStorage.getItem('nightcap.party.debug') === '1') (window as unknown as Record<string, unknown>).nightcapHls = h } catch { /* storage blocked */ }
        if (!this.hold) this.v.play().catch(() => { /* the error event says why */ })
      }, () => { if (seq === this.opened) this.e.error("couldn't be opened") })
      return
    }
    this.v.src = url
    if (this.hold) this.v.load()
    else this.v.play().catch(() => { /* the error event says why */ })
  }

  /** A held open: moved to the party's spot (asked now: the party goes on while it loads). */
  private toHold() {
    const v = this.v
    const at = Math.max(0, (this.hold?.() ?? 0) / 1000)
    // (Already in place for the party (hls.js loaded from its spot, a moment ahead): it waits there; moved only
    // when it's elsewhere, so a stream isn't loaded twice.)
    if (v.currentTime > 0 && this.near?.(v.currentTime * 1000)) return this.heldYet()
    if (Math.abs(v.currentTime - at) > 0.05 && (!v.duration || !isFinite(v.duration) || at < v.duration - 1)) v.currentTime = at
    else this.heldYet()
  }
  /** A held open whose picture is up at its spot, paused: held. */
  private heldYet() {
    const v = this.v
    if (this.phase !== 'seeking' || v.seeking || v.readyState < 2 || !v.paused) return
    this.phase = null
    clearTimeout(this.holdTimer)
    v.muted = this.partyMuted
    this.lastTime = v.currentTime * 1000
    this.e.firstPicture?.()
  }
  /**
   * Started, the Android TV's way: the picture is up (a frame played and the time moving a little), or the
   * time has moved 1.5 s. Counted from the first time after the resume seek landed (or from the start
   * when there's none), only while not seeking; a jump over 2 s starts the count again.
   */
  private startedYet() {
    const v = this.v
    if (this.startedSent || !this.seekLanded || v.seeking) return
    const t = v.currentTime
    if (this.base == null || t < this.base || t - this.base > 2) { this.base = t; return }
    const moved = t - this.base
    if ((this.playingSeen && v.readyState >= 2 && moved > 0.3) || moved >= 1.5) {
      this.startedSent = true
      this.e.started?.()
    }
  }

  play() { this.v.play().catch(() => {}) }
  pause() { this.v.pause() }
  isPaused() { return this.v.paused }
  seek(ms: number) { this.v.currentTime = ms / 1000 }
  time() { return this.v.currentTime * 1000 }
  length() { return isFinite(this.v.duration) ? this.v.duration * 1000 : 0 }
  buffered() {
    const b = this.v.buffered
    let total = 0
    for (let i = 0; i < b.length; i++) total += b.end(i) - b.start(i)
    return total
  }

  audioTracks(): Track[] {
    const at = (this.v as unknown as { audioTracks?: AudioTrackList }).audioTracks
    const out: Track[] = []
    if (!at) return out
    for (let i = 0; i < at.length; i++) out.push({ id: String(i), ...describe(at[i].label || at[i].language, at[i].language), title: at[i].label || undefined })
    return out
  }
  currentAudio() {
    const at = (this.v as unknown as { audioTracks?: AudioTrackList }).audioTracks
    if (!at) return null
    for (let i = 0; i < at.length; i++) if (at[i].enabled) return String(i)
    return null
  }
  selectAudio(id: string) {
    const at = (this.v as unknown as { audioTracks?: AudioTrackList }).audioTracks
    if (!at || !at[Number(id)]) return false
    for (let i = 0; i < at.length; i++) at[i].enabled = String(i) === id
    // (Read back: a platform player may not take it.)
    return !!at[Number(id)]?.enabled
  }

  textTracks(): Track[] {
    const out: Track[] = []
    const tt = this.v.textTracks
    for (let i = 0; i < tt.length; i++) {
      if (tt[i].kind !== 'subtitles' && tt[i].kind !== 'captions') continue
      out.push({ id: String(i), ...describe(tt[i].label || tt[i].language, tt[i].language), title: tt[i].label || undefined })
    }
    return out
  }
  currentText() { return this.textId }
  selectText(id: string | null) {
    const tt = this.v.textTracks
    this.textId = id
    for (let i = 0; i < tt.length; i++) {
      const t = tt[i]
      // (Hidden, not shown: the player draws the lines itself.)
      t.mode = String(i) === id ? 'hidden' : 'disabled'
      t.oncuechange = String(i) === id ? () => {
        const cues = t.activeCues
        const text = cues && cues.length ? Array.from({ length: cues.length }, (_, k) => (cues[k] as VTTCue).text).join('\n') : null
        this.e.cue(text)
      } : null
    }
    if (id == null) this.e.cue(null)
  }
  setVolume(vol: number) { this.v.volume = Math.max(0, Math.min(1, vol)) }
  setRate(rate: number) {
    // (This file's player doesn't do speeds: 1 only, and the party lines it up by jumps.)
    if (this.rateBroken) return
    this.wantRate = rate
    this.v.playbackRate = rate
    if (this.probe) { this.probe.speeds.push([Date.now(), rate]); return }
    if (rate === 1 || this.rateWorks) return
    const v = this.v, seq = this.opened
    const p = { at: Date.now(), media: v.currentTime, speeds: [[Date.now(), rate]] as [number, number][], said: null as 'works' | 'ignored' | null,
      timer: setInterval(() => this.probeRead(seq), PROBE_EVERY_MS) }
    this.probe = p
  }
  /** A reading of the speed check: see PROBE_EVERY_MS. */
  private probeRead(seq: number) {
    const p = this.probe, v = this.v
    if (!p) return
    // (Paused, a jump, waiting for data, another file: not a fair reading; checked again with the next speed.)
    if (seq !== this.opened || v.paused || v.seeking || this.waitingNow) return this.stopProbe()
    const now = Date.now()
    if (now - p.at > PROBE_MOST_MS) return this.stopProbe()
    // (How far it should have moved at each speed asked, and how far at 1, from the check's start.)
    let atRates = 0
    for (let i = 0; i < p.speeds.length; i++) atRates += (p.speeds[i][1]) * ((i + 1 < p.speeds.length ? p.speeds[i + 1][0] : now) - Math.max(p.speeds[i][0], p.at))
    const atOne = now - p.at
    const moved = (v.currentTime - p.media) * 1000
    const apart = Math.abs(atRates - atOne)
    if (apart < PROBE_APART_MS) return
    const said = Math.abs(moved - atRates) < apart / 2 ? 'works' : Math.abs(moved - atOne) < apart / 2 ? 'ignored' : null
    // (Neither (a stall): nothing decided, and the readings start over.)
    if (said === null || (p.said !== null && p.said !== said)) { p.said = said; return }
    if (p.said === null) { p.said = said; return }
    this.stopProbe()
    if (said === 'works' && Math.abs(v.playbackRate - this.wantRate) <= 0.001) this.rateWorks = true
    else this.giveUpRate()
  }
  canRate() { return !this.rateBroken }
  /** Speeds don't work on this file: back to 1, and no more asked. */
  private giveUpRate() {
    this.stopProbe()
    this.rateBroken = true
    this.wantRate = 1
    if (this.v.playbackRate !== 1) this.v.playbackRate = 1
  }
  private stopProbe() {
    if (this.probe) clearInterval(this.probe.timer)
    this.probe = null
  }
  setMuted(m: boolean) { this.partyMuted = m; if (this.phase === null || this.phase === 'loading' || this.phase === 'seeking') this.v.muted = m }
  isBuffering() { return this.waitingNow }
  liveDetails() {
    const h = this.hls as unknown as { levels?: { details?: unknown }[]; currentLevel?: number; loadLevel?: number } | null
    const at = h && (h.currentLevel ?? -1) >= 0 ? h.currentLevel! : h?.loadLevel ?? -1
    return (h?.levels && at >= 0 ? h.levels[at]?.details : null) ?? null
  }
  pinLevel() {
    const h = this.hls as unknown as { currentLevel: number; loadLevel: number } | null
    if (h && h.currentLevel >= 0) h.loadLevel = h.currentLevel
  }
  setFit(fit: Fit) { this.v.style.objectFit = fit === 'fill' ? 'cover' : fit === 'stretch' ? 'fill' : 'contain' }
  stop() {
    this.opened++
    clearTimeout(this.holdTimer)
    this.phase = null
    this.hold = null
    this.stopProbe()
    this.resumeAt = 0
    this.startedSent = true
    this.hls?.destroy()
    this.hls = null
    this.v.pause()
    this.v.removeAttribute('src')
    this.v.load()
  }
  destroy() { this.stop(); this.v.remove() }
}
