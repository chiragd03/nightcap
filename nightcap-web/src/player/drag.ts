// Whether the web player's timeline is being dragged: from a press on it until it's let go anywhere (or the
// press is called off, or the page loses focus). A switch to a better version waits while it is, as the TV's
// and Android's wait for a jump being made.

type Target = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>

const ENDS = ['pointerup', 'pointercancel', 'blur']

export class Drag {
  on = false
  private target: Target
  private up = () => this.end()
  constructor(target: Target) { this.target = target }

  /** Pressed on the timeline. */
  start() {
    if (this.on) return
    this.on = true
    for (const t of ENDS) this.target.addEventListener(t, this.up)
  }

  /** Let go (anywhere), or the player closing. */
  end() {
    if (!this.on) return
    this.on = false
    for (const t of ENDS) this.target.removeEventListener(t, this.up)
  }
}
