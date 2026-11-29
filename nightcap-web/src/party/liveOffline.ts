// Whether a live party's stream that won't play is this browser offline (the offline screen, which comes
// back by itself) or the link (Can't play here, the next link): the plan's offline rule (A.12).

/** So many stream fetches failed in a row: this browser may be offline, asked of the party's relay. */
const FAILS = 3

/** Offline, or a link that won't play (the TV's offline()): the browser says it's offline; or three stream
 * fetches failed in a row and the party's relay doesn't answer either. Online again: both answer. */
export class OfflineCheck {
  private fails = 0
  private env: { online: () => boolean; reachable: () => Promise<boolean> }
  constructor(env: { online: () => boolean; reachable: () => Promise<boolean> }) { this.env = env }

  /** A stream fetch failed: whether it's this browser that's offline (the offline screen, not the next link). */
  async failed(): Promise<boolean> {
    this.fails++
    if (!this.env.online()) return true
    return this.fails >= FAILS && !(await this.env.reachable())
  }
  /** A stream played: the count starts again. */
  played() { this.fails = 0 }
  /** (On the offline screen, every few seconds) online again: the links are tried afresh. */
  async back(): Promise<boolean> {
    if (!this.env.online() || !(await this.env.reachable())) return false
    this.fails = 0
    return true
  }
}
