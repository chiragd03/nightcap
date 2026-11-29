// A live channel's party: the timeline rules (the Android TV's LiveSync, rule for rule), kept apart
// from the player so they can be tested on their own.
//
// Everyone plays the same link (the host's), so the same moment of the broadcast has the same name on
// every device: its clock stamp (HLS EXT-X-PROGRAM-DATE-TIME), or, without stamps, its segment number and
// the ms into that segment. The party's anchor says which moment was on screen at relay time `at`; the
// broadcast runs at 1x, so the moment to show now is the anchor plus the time since. Each device finds that
// moment in its own stream and moves to it: nothing when close, a little faster or slower when near, else
// a seek, never past what its stream still holds. A plain TS stream has neither name: it plays near the
// live edge.

export const DEAD_BAND_MS = 500
/** By speed only up to this; past it a seek (at 3%, 1 s takes about 33 s). */
export const SPEED_BAND_MS = 1_000
export const SETTLE_MS = 10_000
export const FAST = 1.03
export const SLOW = 0.97
/** The host names a fresh moment this often. */
export const ANCHOR_EVERY_MS = 60_000
/** A segment moment is placed by the usual length at most this many segments outside a window. */
export const MAX_SEGS_OUT = 100
/** A gap in segment numbers or stamps bigger than this (beyond the time gone by) is a reset. */
export const RESET_MS = 5_000
/** A plain TS stream is held back by pausing, at most this long. */
export const MAX_HOLD_MS = 40_000
/** The check runs this often. */
export const CHECK_MS = 2_000

/** A moment of the broadcast: its clock stamp (ms), or its segment number and the ms into it. */
export type Moment = { kind: 'stamp'; ms: number } | { kind: 'segment'; seq: number; ms: number }
export const stamp = (ms: number): Moment => ({ kind: 'stamp', ms })
export const segment = (seq: number, ms: number): Moment => ({ kind: 'segment', seq, ms })

/** One segment of this device's live window: its number, where it starts in the player's own time, and how long. */
export type Seg = { seq: number; startMs: number; durMs: number }

/** Where the party's [anchor] (on screen at relay time [at]) is in this player's time at relay time [now]:
 * with stamps, [windowStartMs] (the stamp of the player's time 0); with segment numbers, [window]. Null when
 * it can't be placed here. */
export function target(anchor: Moment, at: number, now: number, windowStartMs: number | null, window: Seg[]): number | null {
  const since = now - at
  if (anchor.kind === 'stamp') return windowStartMs === null ? null : anchor.ms + since - windowStartMs
  const p = place(anchor, window)
  return p === null ? null : p + since
}

/** Where segment moment [m] is in this player's time: inside the window exactly; outside it by the
 * segments' usual length, up to MAX_SEGS_OUT segments; else null. */
export function place(m: Extract<Moment, { kind: 'segment' }>, window: Seg[]): number | null {
  if (!window.length) return null
  const hit = window.find(s => s.seq === m.seq)
  if (hit) return hit.startMs + m.ms
  const first = window[0], last = window[window.length - 1]
  const usual = window.map(s => s.durMs).sort((a, b) => a - b)[Math.floor(window.length / 2)]
  if (usual <= 0) return null
  if (m.seq < first.seq && first.seq - m.seq <= MAX_SEGS_OUT) return first.startMs - (first.seq - m.seq) * usual + m.ms
  if (m.seq > last.seq && m.seq - last.seq <= MAX_SEGS_OUT) return last.startMs + last.durMs + (m.seq - last.seq - 1) * usual + m.ms
  return null
}

/** The moment on screen at player time [posMs]: by stamp when [windowStartMs] is known, else by the segment
 * of [window] it's in; null when neither (a plain TS stream). */
export function momentAt(posMs: number, windowStartMs: number | null, window: Seg[]): Moment | null {
  if (windowStartMs !== null) return stamp(windowStartMs + posMs)
  let s: Seg | undefined
  for (const x of window) if (x.startMs <= posMs) s = x
  return s ? segment(s.seq, posMs - s.startMs) : null
}

/** Kotlin's Long division (toward zero). */
const div = (a: number, b: number) => Math.trunc(a / b)

/** Whether the broadcast restarted between two moments [elapsedMs] apart on the relay clock. */
export function isReset(before: Moment, after: Moment, elapsedMs: number, segMs: number): boolean {
  if (before.kind === 'stamp' && after.kind === 'stamp') return Math.abs(after.ms - before.ms - elapsedMs) > RESET_MS
  if (before.kind === 'segment' && after.kind === 'segment') {
    const expected = segMs > 0 ? div(elapsedMs, segMs) : 0
    const moved = after.seq - before.seq
    return moved < 0 || (segMs > 0 && Math.abs(moved - expected) * segMs > RESET_MS + segMs)
  }
  return true
}

export type Action =
  | { kind: 'nothing' }
  | { kind: 'rate'; rate: number }
  /** Move to player time [to]. */
  | { kind: 'seek'; to: number }
  /** Pause [ms] then play on (a stream that can't seek, ahead of the party). */
  | { kind: 'hold'; ms: number }
  /** Further behind than the stream lets it go forward: it plays at its newest; [byMs] behind. */
  | { kind: 'behind'; byMs: number }
  /** The party's moment has left this stream: it plays at its oldest; [byMs] ahead. */
  | { kind: 'ahead'; byMs: number }

/** The range a player can move to now, or null when it can't move at all. */
export type Range = { first: number; last: number }

function band(g: number) {
  if (Math.abs(g) < DEAD_BAND_MS) return 0
  if (Math.abs(g) <= SPEED_BAND_MS) return g > 0 ? 1 : -1
  return g > 0 ? 2 : -2
}

/** What to do now. [gaps]: player position minus target at the last few checks, newest last (positive:
 * ahead); acted on only when the last two agree. [seekable]: null when it can't move (a plain TS stream).
 * [speedWorks]: false where a speed change does nothing. */
export function decide(gaps: number[], tgt: number, seekable: Range | null, speedWorks: boolean, settling: boolean): Action {
  if (gaps.length < 2) return { kind: 'nothing' }
  const a = gaps[gaps.length - 2], b = gaps[gaps.length - 1]
  if (band(a) !== band(b)) return { kind: 'rate', rate: 1 }
  const near = Math.abs(band(b)) === 1
  if (band(b) === 0) return { kind: 'rate', rate: 1 }
  // (Near, or far but just moved (a seek lands a little off): by speed, where speed works.)
  if ((near || settling) && speedWorks) return { kind: 'rate', rate: b > 0 ? SLOW : FAST }
  if (settling) return { kind: 'rate', rate: 1 }
  if (seekable === null) return b > 0 ? { kind: 'hold', ms: Math.min(b, MAX_HOLD_MS) } : { kind: 'behind', byMs: -b }
  const pos = tgt + b
  if (tgt > seekable.last) return seekable.last - pos > DEAD_BAND_MS ? { kind: 'seek', to: seekable.last } : { kind: 'behind', byMs: tgt - seekable.last }
  if (tgt < seekable.first) return pos - seekable.first > DEAD_BAND_MS ? { kind: 'seek', to: seekable.first } : { kind: 'ahead', byMs: seekable.first - tgt }
  return { kind: 'seek', to: tgt }
}

/** The host: whether it's time to name a fresh moment ([lastAt]: relay time of the last anchor). */
export const anchorDue = (lastAt: number | null, now: number) => lastAt === null || now - lastAt >= ANCHOR_EVERY_MS
