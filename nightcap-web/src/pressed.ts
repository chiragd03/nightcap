// The page's presses (clicks, taps, keys), and the watch party's sound. Listened for from the app's start
// (party/lite.ts imports this). Tiny on purpose: the party's sounds load with the party.
//
// The sound (an AudioContext) is made only by a party's own press (Watch together, Join, Start, a room
// button: partyAudio(), called inside the click, where WebKit lets sound start), and closed when the party
// ends or is left (closeAudio): on an iPhone a running one can pause the viewer's own music or podcast, so
// nobody who isn't in a party ever has one.

let pressed = false
const hooks = new Set<() => void>()
export const pressedOnce = () => pressed

/** Runs [hook] inside every press from now on (it should be cheap: most presses have nothing to do). */
export function onPress(hook: () => void) {
  hooks.add(hook)
  return () => { hooks.delete(hook) }
}

/** A press: recorded, and the hooks run (exported for tests). */
export function press() {
  pressed = true
  hooks.forEach(h => { try { h() } catch { /* a hook's own trouble */ } })
}

if (typeof window !== 'undefined') {
  addEventListener('pointerdown', press, { capture: true })
  addEventListener('keydown', press, { capture: true })
  // (Safari also counts the press's end and the click as the gesture.)
  addEventListener('pointerup', press, { capture: true })
  addEventListener('click', press, { capture: true })
}

let audio: AudioContext | null = null

/** The party's sound, made (or woken) now: call it inside a party press's own click. */
export function partyAudio(): AudioContext | null {
  if (!audio) {
    const Ctor = typeof window === 'undefined' ? undefined
      : window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctor) return null
    try { audio = new Ctor() } catch { return null }
  }
  if (audio.state !== 'running') audio.resume().catch(() => {})
  return audio
}

/** The party's sound, if there is one now (never made here). */
export const sharedAudio = () => audio

/** Follows whether this tab is in a party: once it no longer is (ended, left, gone to another tab), the
 * party's sound is closed. A sound made by a press before the party began stays until then. */
export function closeWhenOver() {
  let was = false
  return (inParty: boolean) => {
    if (was && !inParty) closeAudio()
    was = inParty
  }
}

/** The party ended or was left: its sound is closed, so the device's audio is free again. */
export function closeAudio() {
  const a = audio
  audio = null
  if (a) a.close().catch(() => {})
}
