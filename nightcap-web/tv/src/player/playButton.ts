// The player's round play/pause button, as the Android TV's WatchActivity keeps it: set from the player
// itself (▶ whenever the film isn't moving: paused, stopped, a file being looked up, waited for or opened,
// a reconnect, a watch party's own pauses; ❚❚ while it plays, a short wait for data mid-film included),
// after every play, pause or stop the app asks for and each start, pause, stop, end or failure the player
// tells of; checked when the controls show and each second while they're up. A press shows at once and holds
// a moment (the player acts a little later), so a quick second press goes by the first press's wish.

/** How often the button is checked against the player while the controls are up. */
export const ICON_CHECK_MS = 1_000
/** After a press, how long the button keeps showing it before a check may change it. */
export const TOGGLE_SETTLE_MS = 1_500

export class PlayButton {
  /** What the button shows: true ❚❚ (playing), false ▶. */
  showsPlaying = false
  private toggledAt = -Infinity
  private now: () => number
  private show: (playing: boolean) => void

  constructor(now: () => number, show: (playing: boolean) => void) {
    this.now = now
    this.show = show
  }

  /** Shown as [playing] (a press, or the player). */
  set(playing: boolean) {
    this.showsPlaying = playing
    this.show(playing)
  }

  /** Set from the player ([playing]: what it's doing now), unless a press is still settling. */
  sync(playing: boolean) {
    if (!this.settling()) this.set(playing)
  }

  /** Just pressed: the button holds what the press asked for a moment. */
  pressed() { this.toggledAt = this.now() }

  settling() { return this.now() - this.toggledAt < TOGGLE_SETTLE_MS }

  /** Whether it's playing as far as a key goes: just after a press, what that press asked; otherwise the
   * player itself ([playing]). */
  playingForKeys(playing: boolean) { return this.settling() ? this.showsPlaying : playing }
}

/** Whether the film is moving, for the button: a file handed to the player and started ([started]), and the
 * player not paused ([paused]; null: no player). A file being opened, or one that failed (an element may
 * still read as not paused then), is ▶. */
export const moving = (o: { started: boolean; paused: boolean | null }) => o.started && o.paused === false

/** Whether play or pause may act now: never while a file is being looked up, waited for or opened (the
 * loading screen up, or nothing started), which would start the stopped one again behind it. */
export const mayToggle = (o: { started: boolean; loading: boolean }) => o.started && !o.loading
