// The relay's clock: every device in a party times its moments by it (an "at" is relay ms). Measured
// as the TV measures it (Party.kt PartyClock, takeClock): a few round trips, the fastest kept.
//
// Against performance.now(), which never goes backwards. But a browser's performance.now() may stand
// still while the computer sleeps (Android's clock counts sleep), so an offset from before a sleep is
// wrong after it: each time the clock is read, how far the wall clock and performance.now() moved since
// the last read are compared, and if they differ by more than a moment the offset is dropped (the
// party then waits for a new one, "Connecting to the party…"), before anything can use the old one.

/** One ask: sent at [sent], the relay said [relayNow], the answer came at [received] (steady clock). */
export type Sample = { sent: number; relayNow: number; received: number }
/** The clock and how good it is: the offset, and the round trip it came from. */
export type Measure = { offset: number; rttMs: number }

/** A clock asked over a slower round trip than this is asked again a few times for a better one. */
export const GOOD_RTT_MS = 500
/** The wall clock and the steady one apart by more than this since the last read: a sleep. */
export const SLEEP_GAP_MS = 2000

/** The fastest round trip's offset (the relay's "now" taken as its middle); null with no samples. */
export function measure(samples: Sample[]): Measure | null {
  let best: Sample | null = null
  for (const s of samples) if (s.received >= s.sent && (!best || s.received - s.sent < best.received - best.sent)) best = s
  if (!best) return null
  const rtt = best.received - best.sent
  return { offset: best.relayNow - (best.sent + Math.floor(rtt / 2)), rttMs: rtt }
}

export type ClockEnv = { mono: () => number; wall: () => number }

export class Clock {
  offset: number | null = null
  rtt = Infinity
  private env: ClockEnv
  private lastMono: number
  private lastWall: number
  /** Told when a sleep dropped the offset (a new measurement is wanted). */
  onReset: () => void = () => {}

  constructor(env: ClockEnv) {
    this.env = env
    this.lastMono = env.mono()
    this.lastWall = env.wall()
  }

  /** Relay time now, once measured (and not since a sleep); null otherwise. */
  relayNow(): number | null {
    this.checkSleep()
    return this.offset === null ? null : this.env.mono() + this.offset
  }

  /** Whether the computer slept since the last read: the offset is then dropped. */
  checkSleep(): boolean {
    const mono = this.env.mono(), wall = this.env.wall()
    const gap = Math.abs((wall - this.lastWall) - (mono - this.lastMono))
    this.lastMono = mono
    this.lastWall = wall
    if (gap <= SLEEP_GAP_MS) return false
    const had = this.offset !== null
    this.reset()
    if (had) this.onReset()
    return true
  }

  /** Another room, or a sleep: the next measurement is a first one. */
  reset() {
    this.offset = null
    this.rtt = Infinity
  }

  /** A measurement, kept if it's the first, at least as fast, or a fresh one (a reconnect's, or the
   * 20-minute ask) not much slower than the one in use. Whether it was kept. */
  take(m: Measure, fresh: boolean): boolean {
    this.checkSleep()
    const better = this.offset === null || m.rttMs <= this.rtt || (fresh && m.rttMs <= Math.max(this.rtt * 2, GOOD_RTT_MS))
    if (better) {
      this.offset = m.offset
      this.rtt = m.rttMs
    }
    return better
  }
}
