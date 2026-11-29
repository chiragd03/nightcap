import { useEffect, useRef, useState } from 'react'
import { useIsFront, useNav } from '../nav'
import { later, notify } from '../ui/Notice'
import Sheet, { type Choice } from '../ui/Sheet'
import { closeAudio } from '../../../src/pressed'
import { loadParty } from './lite'
import { openParty } from './open'

// "Watch together" on a title, as the Android TV's PartyActivity.watchTogether (PA:1343-1394): when this TV
// hosts a party already, the title is picked in it; in someone else's, it asks first; else a new party,
// with a wait only Cancel ends ("Starting the party"), then the title picked in it. Then the party's room.

type Json = Record<string, unknown>
type Popup = { title: string; subtitle?: string; choices: Choice[]; busy?: boolean; backCloses?: boolean; lines?: number }

/** [go(title)] starts it from this screen; [sheet] is its popup, to draw. */
export function useWatchTogether() {
  const nav = useNav()
  const front = useIsFront()
  const [popup, setPopup] = useState<Popup | null>(null)
  // (Whether the screen it was started from is still the one in front: no party pops up out of nowhere.)
  const here = useRef(front)
  here.current = front
  const mounted = useRef(true)
  useEffect(() => () => { mounted.current = false }, [])
  const stillHere = () => mounted.current && here.current && document.visibilityState === 'visible'

  const go = async (title: Json): Promise<void> => {
    let m: Awaited<ReturnType<typeof loadParty>>
    try { m = await loadParty() } catch { return notify('Something went wrong. Try again in a moment.') }
    await m.ready()
    const close: Choice = { icon: 'act_close', label: 'Close', run: () => {} }
    const pickIn = () => { m.pickTitle(title); openParty(nav, true) }
    // (Hosting a film's party already: the title is picked in it. Never into a live channel's.)
    if (m.hostsFilmParty()) return pickIn()
    // (In someone else's party (or hosting a live channel's): never left without asking.)
    const st = m.peek().state
    if (st && st.ended === null) {
      return setPopup({ title: "You're in a watch party", subtitle: 'Leave it first to start your own.', choices: [
        { icon: 'nav_party', label: 'Open the party', run: () => openParty(nav, true) }, close] })
    }
    // (A wait the viewer sees and can call off: Cancel, or the answer; Back doesn't leave it running.)
    let waiting = true
    const wait: Popup = { title: 'Starting the party', subtitle: 'Getting a code for your friends…', busy: true, backCloses: false,
      // (Cancel counts the moment it's pressed: an answer landing while the card fades is for nobody.)
      choices: [{ icon: 'act_close', label: 'Cancel', now: true, run: () => { waiting = false; m.cancelStart() } }] }
    setPopup(wait)
    const shut = () => { if (waiting && mounted.current) setPopup(p => (p === wait ? null : p)) }
    m.start().then(() => {
      shut()
      // (The screen it was started from was left meanwhile: the new party is ended and forgotten, silently.)
      if (!stillHere()) { m.end(); m.forget() } else pickIn()
    }, (e: unknown) => {
      shut()
      const s = m.peek().state
      if (!s || s.ended !== null) closeAudio()
      const problem = m.problemOf(e)
      if (problem === 'CANCELLED') return
      const words = m.startProblemWords(problem) ?? ''
      // (Its screen gone meanwhile: a note for the next one, never a question out of nowhere.)
      if (!stillHere()) return later(`Couldn't start the party. ${words}`)
      // (Not set up here: nothing to try again.)
      const again: Choice[] = problem === 'NO_PARTIES' ? [] : [{ icon: 'party_retry', label: 'Try again', run: () => { void go(title) } }]
      setPopup({ title: "Couldn't start the party", subtitle: words, choices: [...again, close], lines: 3 })
    })
  }

  const sheet = popup ? (
    <Sheet key={popup.title} title={popup.title} subtitle={popup.subtitle} choices={popup.choices} busy={popup.busy} backCloses={popup.backCloses}
      lines={popup.lines} onClose={() => setPopup(p => (p === popup ? null : p))} />
  ) : null
  return { go, sheet }
}
