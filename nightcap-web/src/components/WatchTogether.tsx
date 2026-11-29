import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { isChunkError } from '../appUpdate'
import { loadParty } from '../party/lite'
import { noticeLater } from '../appNotice'
import { closeAudio, partyAudio } from '../pressed'
import Menu, { type Action } from './Menu'

// "Watch together" on a title (the Android TV's PartyActivity.watchTogether): a new party with the title
// picked (this browser its host); or, when this browser hosts one already, the title picked in it. Then
// the party's room. In someone else's party, it asks first; starting shows a wait that only Cancel ends.
// A live channel's (its player's Watch together) starts a party of its own and stays on the channel.

type Json = Record<string, unknown>
type Sheet = { title: string; subtitle?: string; actions: Action[]; dismissable?: boolean; busy?: boolean }

/** [go(title)] starts it; [sheet] is its popup, to draw. [notify]: the page's notice. */
export function useWatchTogether(notify: (words: string) => void) {
  const navigate = useNavigate()
  const location = useLocation()
  const [sheet, setSheet] = useState<Sheet>()
  // (Whether the page it was started from is still the one shown: no party pops up out of nowhere.)
  const where = useRef(location.key)
  where.current = location.key
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  const go = async (title: Json, live?: () => void): Promise<void> => {
    const from = where.current
    const stillHere = () => mounted.current && where.current === from
    let m: Awaited<ReturnType<typeof loadParty>>
    try {
      m = await loadParty()
    } catch (e) {
      notify(isChunkError(e) ? 'Nightcap was updated. Reload to keep watching together.' : 'Something went wrong. Try again in a moment.')
      return
    }
    await m.ready()
    const close: Action = { icon: 'act_close', label: 'Close', run: () => {} }
    const snap = m.peek()
    // (No party here after all: the sound the press made goes.)
    const noParty = () => { const s = m.peek().state; if (!s || s.ended !== null) closeAudio() }
    if (snap.where === 'elsewhere') { closeAudio(); return setSheet({ title: m.ELSEWHERE, actions: [close] }) }
    const pickIn = () => { m.pickTitle(title); navigate('/party') }
    // (Hosting a film's party already: the title is picked in it. Never a live channel into it.)
    if (!live && m.hostsFilmParty()) return pickIn()
    // (In someone else's party (or hosting a live channel's): never left without asking.)
    const st = snap.state
    if (st && st.ended === null) {
      return setSheet({ title: "You're in a watch party", subtitle: 'Leave it first to start your own.', actions: [
        { icon: 'nav_party', label: 'Open the party', run: () => navigate('/party') }, close] })
    }
    // (A wait the viewer sees and can call off: Cancel, or the answer.)
    let waiting = true
    const waitSheet: Sheet = { title: 'Starting the party', subtitle: 'Getting a code for your friends…', busy: true, dismissable: false,
      actions: [{ icon: 'act_close', label: 'Cancel', run: () => { waiting = false; m.cancelStart() } }] }
    setSheet(waitSheet)
    m.start().then(() => {
      if (waiting) setSheet(s => (s === waitSheet ? undefined : s))
      // (The page it was started from was left meanwhile: the new party is ended and forgotten.)
      if (!stillHere()) { m.end(); m.forget() } else if (live) live(); else pickIn()
    }, e => {
      if (waiting) setSheet(s => (s === waitSheet ? undefined : s))
      noParty()
      const problem = m.problemOf(e)
      if (problem === 'CANCELLED') return
      const words = m.startProblemWords(problem) ?? ''
      // (Its page gone meanwhile: a note for the next one, never a question out of nowhere.)
      if (!stillHere()) return noticeLater(`Couldn't start the party. ${words}`)
      // (Not set up here: nothing to try again.)
      const again: Action[] = problem === 'NO_PARTIES' ? [] : [{ icon: 'party_play', label: 'Try again', run: () => { partyAudio(); void go(title, live) } }]
      setSheet({ title: "Couldn't start the party", subtitle: words, actions: [...again, close] })
    })
  }

  const closeSheet = useCallback(() => setSheet(undefined), [])
  const node = sheet ? <Menu {...sheet} onClose={closeSheet} /> : null
  return { go, sheet: node }
}
