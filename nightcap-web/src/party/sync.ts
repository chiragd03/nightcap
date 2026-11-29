// The watch party's timeline rules (the Android TV's PartySync, rule for rule), kept apart from the
// player so they can be tested on their own.
//
// The host's latest command says the film is playing from pos since relay time at (or paused at pos).
// Every device works out where it should be now and compares that with its player, every 2 seconds, and
// decides: nothing, a little faster or slower, or a jump. Right after a start or a jump it settles first,
// by speed only (jumps in a streamed file land a little off); a member watching at their own pace is held
// a fixed delay behind instead.

export const CHECK_MS = 2_000
export const DEAD_BAND_MS = 500
/** Inside the dead band, a gap at least this big on the same side at the last three checks (a start that
 * landed a little late, say) is still closed by speed: it would otherwise stay for good. */
export const STEADY_MS = 200
export const SPEED_BAND_MS = 3_000
export const SETTLE_MS = 10_000
export const FAST = 1.05
export const SLOW = 0.95
/** Something done by this device on its own (the host holding everyone, a member catching up by itself)
 * at most CAP_TIMES times in CAP_WINDOW_MS; after that it's left be. */
export const CAP_TIMES = 2
export const CAP_WINDOW_MS = 5 * 60_000

export type Action =
  | { kind: 'nothing' }
  | { kind: 'rate'; rate: number }
  /** Move the player by [by] ms (negative: back). */
  | { kind: 'jump'; by: number }
  /** Further behind than the party's "behind" setting, outside settling: the member chooses. */
  | { kind: 'behind'; byMs: number }
  | { kind: 'pause' }
  | { kind: 'play' }

/** Where the film should be at relay time [now]: [pos] plus the time since [at] while playing (never
 * before 0, never past [length] when known); [delayMs] for a member at their own pace, [nudgeMs] for the
 * member's nudge (positive = later in the film). */
export function target(playing: boolean, pos: number, at: number, now: number, delayMs = 0, nudgeMs = 0, length = 0): number {
  const t = (playing ? pos + (now - at) : pos) - delayMs + nudgeMs
  const clamped = Math.max(0, t)
  return length > 0 ? Math.min(clamped, length) : clamped
}

/** Whether one more of a capped thing may happen at [now] (steady clock), given when it [happened] lately. */
export const underCap = (happened: number[], now: number) => happened.filter(t => now - t < CAP_WINDOW_MS).length < CAP_TIMES

/** The host's device, fallen behind, holding everyone paused at [partyAt] while it plays on: whether all
 * play on now. Only once it's really playing again ([moving]) and has reached the others' spot; or after
 * [maxWaitMs] (the party's stall wait) whatever it's doing. */
export const stallOver = (moving: boolean, hostAt: number, partyAt: number, waitedMs: number, maxWaitMs: number) =>
  waitedMs >= maxWaitMs || (moving && hostAt >= partyAt - DEAD_BAND_MS)

/** Where everyone plays on from after a stall: the earlier of the host's spot and the others'. */
export const stallResumeAt = (hostAt: number, partyAt: number) => Math.min(hostAt, partyAt)

/** Which band a gap falls in: in step, a little ahead, a little behind, far ahead, far behind. */
function band(g: number, behindMs: number) {
  if (Math.abs(g) < DEAD_BAND_MS) return 0
  if (g > 0 && g <= SPEED_BAND_MS) return 1
  if (g < 0 && -g <= behindMs) return -1
  return g > 0 ? 2 : -2
}

/**
 * What to do now. [gaps]: the player's position minus the target at the last few checks, newest last
 * (positive: ahead). Acts on a gap only when the last two checks agree on it. [settling]: within 10 s of
 * a start or jump. [ownPace]: the member chose to watch behind. [behindMs]: further behind than this is
 * far off (the party's "behind" setting); ahead, SPEED_BAND_MS is.
 */
export function decide(shouldPlay: boolean, isPlaying: boolean, gaps: number[], settling: boolean, ownPace: boolean, behindMs: number): Action {
  if (!shouldPlay) return isPlaying ? { kind: 'pause' } : { kind: 'nothing' }
  if (!isPlaying) return { kind: 'play' }
  if (gaps.length < 2) return { kind: 'nothing' }
  const a = gaps[gaps.length - 2], b = gaps[gaps.length - 1]
  // (Both readings must say the same thing (same side, same band) before acting.)
  if (band(a, behindMs) !== band(b, behindMs)) return { kind: 'rate', rate: 1 }
  switch (band(b, behindMs)) {
    case 0: {
      const last = gaps.slice(-3)
      if (settling || last.length < 3) return { kind: 'rate', rate: 1 }
      if (last.every(g => g >= STEADY_MS)) return { kind: 'rate', rate: SLOW }
      if (last.every(g => g <= -STEADY_MS)) return { kind: 'rate', rate: FAST }
      return { kind: 'rate', rate: 1 }
    }
    case 1: return { kind: 'rate', rate: SLOW }
    case -1: return { kind: 'rate', rate: FAST }
    // (Far off: while settling, still by speed; else a jump if ahead, and the member's choice if behind
    // (or held at their pace by a jump).)
    case 2: return settling ? { kind: 'rate', rate: SLOW } : { kind: 'jump', by: -b }
    default: return settling ? { kind: 'rate', rate: FAST } : ownPace ? { kind: 'jump', by: -b } : { kind: 'behind', byMs: -b }
  }
}
