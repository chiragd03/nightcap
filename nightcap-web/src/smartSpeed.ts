// How fast the smart way converts a file, against the film's own time (smartplay.ts measures; the watch
// party's player reads it). Kept apart so the rule can be tested without a browser.

/** One reading: when (wall clock, ms) and how far into the film the conversion had got (s). */
export type SpeedSample = { at: number; end: number }

/** Readings over at least this long are needed before a speed is said (ms). */
export const SPEED_WINDOW_MS = 30_000

/** The film seconds converted per second of real time over the last [SPEED_WINDOW_MS] or more of
 * [samples] (oldest first), taken only while the conversion wasn't held back; null when there isn't
 * enough to say. */
export function conversionSpeed(samples: SpeedSample[], now: number): number | null {
  if (samples.length < 2) return null
  const last = samples[samples.length - 1]
  if (now - last.at > 10_000) return null
  let first: SpeedSample | null = null
  for (let i = samples.length - 1; i >= 0; i--) {
    if (last.at - samples[i].at >= SPEED_WINDOW_MS) { first = samples[i]; break }
  }
  if (!first) return null
  return (last.end - first.end) / ((last.at - first.at) / 1000)
}

/** Below this, the conversion falls behind the film it feeds, whatever the player does. */
export const KEEPS_UP = 1.0

/** [p]'s answer, or [fallback] if it takes longer than [ms] (it isn't waited for after that). */
export function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<T>(r => { timer = setTimeout(() => r(fallback), ms) })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}
