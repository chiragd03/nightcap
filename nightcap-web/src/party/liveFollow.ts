// A live channel's player in a party (the Android TV's LivePlayerActivity, its party parts): the host
// shares its channel and the moment on its screen, names that moment afresh every minute (and at once after
// its stream resets), and every device moves to the party's moment by the timeline's rules (liveSync.ts),
// saying how it's doing (its word) when that changes. Built over a few things the page gives it, so it can
// be tested without a browser.

import type { State } from './client'
import type { Window } from './hlsWindow'
import { anchorOf, fit, parse, posOf, refreshed, status, titleJson, wordFor, playing, type Title, type Word } from './live'
import { CHECK_MS, SETTLE_MS, anchorDue, decide, isReset, momentAt, target, type Moment } from './liveSync'
import type { Snap } from './wire'

type Json = Record<string, unknown>

export type LivePort = {
  /** Where the video is (ms, its own time). */
  posMs(): number
  /** Playing, or asked to (not paused by the viewer). */
  wantsPlay(): boolean
  /** Waiting for its stream (stalled). */
  buffering(): boolean
  /** The stream's live window now (hls.js's), or null when it isn't live or not read yet. */
  window(): Window | null
  /** The stream is playing (its first picture has come). */
  started(): boolean
  seek(ms: number): void
  setRate(rate: number): void
  play(): void
  pause(): void
}

export type LiveLink = {
  state(): State | null
  relayNow(): number | null
  command(c: { title: Json; pick: null; playing: true; pos: number; at: number; open: true; seq: number | null }): boolean
  status(s: Json): void
}

/** Slow for this long (waiting for its stream): it says so. */
const SLOW_AFTER_MS = 3_000

export class LiveFollower {
  private port: LivePort
  private party: LiveLink
  private mono: () => number
  /** (The host) the channel as it plays it now (null: can't be shared); [link] the stream index playing. */
  private titleNow: () => Title | null
  /** The party's moment: on screen at relay time [anchorAt]. */
  anchor: Moment | null = null
  anchorAt = 0
  private anchorN = 0
  /** (The host) what it last shared; (a guest) the title it follows. */
  shared: Title | null = null
  private gaps: number[] = []
  private settleUntil = 0
  private lastRead: [Moment, number] | null = null
  private bufferingSince = 0
  private shareDue = false
  word: Word | null = null
  /** A guest playing one of the other links (not the host's): it plays near the live edge, its own. */
  onFallback = false
  pausedHere = false

  constructor(port: LivePort, party: LiveLink, o: { mono: () => number; titleNow?: () => Title | null }) {
    this.port = port
    this.party = party
    this.mono = o.mono
    this.titleNow = o.titleNow ?? (() => null)
  }

  get host() { return this.party.state()?.host === true }

  /** (The host) the channel and its moment for the party: [fresh], the moment on its screen (a new link or
   * source, a reset, the start); else the same timeline named afresh (the minute's refresh). */
  share(fresh: boolean) {
    if (!this.host) return
    const now = this.party.relayNow()
    if (now === null) { this.shareDue = true; return }
    const raw = this.titleNow()
    const t = raw && fit(raw)
    if (!t) return
    const r = this.port.window()
    const own = r ? momentAt(this.port.posMs(), r.windowStartMs, r.segs) : null
    // (The minute's refresh that can't place the party's moment here now: the last one stands.)
    const m = fresh || this.anchor === null ? own : refreshed(this.anchor, this.anchorAt, now, r?.segs ?? []) ?? own
    if (!fresh && this.anchor !== null && m === null) return
    const [pos, seq] = posOf(m)
    this.party.command({ title: titleJson(t), pick: null, playing: true, pos, at: now, open: true, seq })
    this.shared = t
    this.anchor = m
    this.anchorAt = now
    this.shareDue = false
    this.lastRead = null
    if (fresh) { this.gaps = []; this.settleUntil = 0 }
  }

  /** (A guest) the host's command: a new moment is kept; true when the link or source changed (follow it
   * at once). [changedSource]: the source itself changed (the note says so). */
  takeSnap(snap: Snap): { follow: boolean; changedSource: boolean; meta?: boolean } {
    const none = { follow: false, changedSource: false }
    if (snap.n <= this.anchorN) return none
    this.anchorN = snap.n
    const t = parse(snap.title)
    if (!t || this.host) return none
    const before = this.shared
    this.shared = t
    this.anchor = anchorOf(snap.pos, snap.seq)
    this.anchorAt = snap.at
    this.gaps = []
    const follow = !before || playing(before).url !== playing(t).url || before.src !== t.src
    // ([meta]: the line under its name changed: redrawn, as the TV's.)
    return { follow, changedSource: !!before && before.src !== t.src, meta: !!before && before.meta !== t.meta }
  }

  /** (The host, its player opened again) what the room has: the channel shared and the party's moment, so
   * its stream starting lines up to it rather than naming a new one (the TV's onCreate in party mode). */
  seed(snap: Snap) {
    const t = parse(snap.title)
    if (!t) return
    this.shared = t
    this.anchorN = snap.n
    this.anchor = anchorOf(snap.pos, snap.seq)
    this.anchorAt = snap.at
  }

  /** (The host) its party just started: its channel and the moment on its screen go out. */
  becomeHost() {
    this.anchor = null
    this.shared = null
    this.word = null
    this.lastRead = null
    this.share(true)
    this.say('in')
  }

  /** Out of the player (another page) but still in the party: its seat says Away (the TV's onStop). Back
   * in the player, its stream's start says In step again (ready). */
  away() { this.say('away') }

  /** The party over for this device: what it kept of the party goes (it plays on, on its own). */
  over() {
    this.word = null
    this.pausedHere = false
    this.port.setRate(1)
  }

  /** A stream started here: the host shares it when it's a new one; everyone moves to the party's moment. */
  ready(playingUrl: string | null) {
    this.gaps = []
    if (this.host && ((this.anchor === null && this.shared === null) || (this.shared && playing(this.shared).url !== playingUrl))) {
      this.share(true)
      this.say('in')
      return
    }
    this.alignNow()
  }

  /** Straight to the party's moment (a stream just started, Play after a pause, back after falling out of the
   * stream's window). */
  alignNow() {
    const now = this.party.relayNow()
    const a = this.anchor
    if (a && now !== null && !this.onFallback) {
      const r = this.port.window()
      const t = r ? target(a, this.anchorAt, now, r.windowStartMs, r.segs) : null
      if (t !== null && r?.seekable) {
        this.port.setRate(1)
        this.port.seek(Math.min(Math.max(t, r.seekable.first), r.seekable.last))
        this.settleUntil = this.mono() + SETTLE_MS
        this.gaps = []
        this.lastRead = null
      }
    }
    this.say(this.onFallback ? 'off' : 'in')
  }

  /** Every couple of seconds in a party: the host's duties, then this device to the party's moment, and its word. */
  check() {
    const now = this.party.relayNow()
    if (now === null) return
    if (this.host && this.shareDue && this.port.started()) this.share(true)
    if (!this.port.started()) return
    const t = this.mono()
    if (!this.port.wantsPlay()) {
      // (The host paused: the party's moment is still named afresh, so it doesn't go stale for the others.)
      if (this.host && this.anchor !== null && anchorDue(this.anchorAt, now)) this.share(false)
      return this.say('paused')
    }
    if (this.port.buffering()) {
      // (A stall moves the picture less than the clock: not a reset of the broadcast.)
      this.lastRead = null
      if (this.bufferingSince === 0) this.bufferingSince = t
      if (t - this.bufferingSince > SLOW_AFTER_MS) this.say('slow')
      return
    }
    this.bufferingSince = 0
    const r = this.port.window()
    if (this.host) {
      const m = r ? momentAt(this.port.posMs(), r.windowStartMs, r.segs) : null
      const last = this.lastRead
      this.lastRead = m ? [m, now] : null
      const segMs = r && r.segs.length ? r.segs.map(s => s.durMs).sort((a, b) => a - b)[Math.floor(r.segs.length / 2)] : 0
      // (The broadcast restarted under it (an ad break, the stream restarted): a new moment from this screen.
      // Not just after a seek of its own.)
      if (m && last && t >= this.settleUntil && now - last[1] <= 3 * CHECK_MS && isReset(last[0], m, now - last[1], segMs)) return this.share(true)
      if (this.anchor !== null && anchorDue(this.anchorAt, now)) this.share(false)
    }
    // (Its own link, not the party's: the numbers aren't the party's; it plays near the live edge.)
    if (this.onFallback) return this.say('off')
    const a = this.anchor
    if (!a || !r) return this.say('in')
    const tgt = target(a, this.anchorAt, now, r.windowStartMs, r.segs)
    if (tgt === null) return this.say('off')
    this.gaps.push(this.port.posMs() - tgt)
    while (this.gaps.length > 3) this.gaps.shift()
    const act = decide(this.gaps, tgt, r.seekable, true, t < this.settleUntil)
    if (act.kind === 'rate') this.port.setRate(act.rate)
    else if (act.kind === 'seek') {
      this.port.setRate(1)
      this.port.seek(act.to)
      this.settleUntil = t + SETTLE_MS
      this.gaps = []
      this.lastRead = null
    } else if (act.kind === 'nothing') return
    // (Hold, behind, ahead: at its own speed; the TV doesn't pause on a hold either.)
    else this.port.setRate(1)
    this.say(wordFor(act))
  }

  /** Pause pauses only this device; Play goes back to everyone, at the party's moment. Whether it now plays. */
  togglePause(): boolean {
    if (!this.pausedHere && this.port.wantsPlay()) {
      this.pausedHere = true
      this.port.pause()
      this.port.setRate(1)
      this.say('paused')
      return false
    }
    this.pausedHere = false
    this.port.play()
    this.alignNow()
    return true
  }

  /** Its word, only when it changed (the relay's budget). */
  say(w: Word) {
    const st = this.party.state()
    if (!st || st.ended !== null || w === this.word) return
    this.word = w
    this.party.status(status(w))
  }
}
