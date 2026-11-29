import { useEffect, useRef, useState } from 'react'
import { focus } from '../focus'
import { isDigit } from '../keys'
import { useIsFront, useKeys, useNav } from '../nav'
import { joinProblemWords } from '../../../src/party/words'
import type { Problem } from '../../../src/party/relayHttp'
import { PartyError } from '../../../src/party/relayHttp'
import * as party from '../party/store'
import Aura from '../ui/Aura'
import Room from './PartyRoom'
import { parse } from '../../../src/party/live'
import './Party.css'

// The watch party's screen, as the Android TV's PartyActivity: the Join screen (a code typed with the keys or
// the remote's number keys) and, once in a party, its room (PartyRoom). One screen: brought back, not stacked.

/** The Join screen's line until something happens (PA:1305). */
const JOIN_HINT = 'It joins when you enter the last digit'
const JOINING = 'Joining…  (Back to cancel)'
const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'Delete', '0', 'Join']
const LAMP = '#f6b73c'

/** The room ([mode] room, or once joined), else Join (PA:113-115, 327-331). [opened]: counts each time it's
 * opened (brought back with a new mode: onNewIntent). */
export default function Party({ mode, opened }: { mode: 'room' | 'join'; opened: number }) {
  const nav = useNav()
  const snap = party.useParty()
  useEffect(party.markPartyScreen, [])
  const st = snap.state
  const [view, setView] = useState(mode)
  // (Opened again for the room: its room.)
  useEffect(() => { if (mode === 'room' && party.peek().state) setView('room') }, [mode, opened])
  // (Joined, and let in: the room. Joined but waiting for the room's welcome: still the code screen, saying so.)
  const inRoom = view === 'room' || (!!st && st.ended === null && !snap.joining)
  useEffect(() => { if (inRoom && view !== 'room') setView('room') })
  // (No party for the room any more, forgotten: the screen closes.)
  // (Under another screen: once it's in front again.)
  const front = useIsFront()
  const closed = useRef(false)
  useEffect(() => { if (inRoom && !st && front && !closed.current) { closed.current = true; nav.pop() } })
  // (A live channel's party has no room: straight to its player, as the guest, or the host back in it (PA:315-320).)
  const t = st && inRoom && st.ended === null && st.snap ? parse(st.snap.title) : null
  useEffect(() => {
    if (!t || !front || closed.current) return
    closed.current = true
    import('../player/LivePlayer').then(m => nav.replace(<m.default list={[m.channelOf(t)]} at={0} row="" party={st!.host ? 'host' : 'guest'} title={t} />), () => {})
  })
  if (t) return null
  return inRoom && st ? <Room /> : <Join awaiting={snap.joining && !!st} />
}

function Join({ awaiting }: { awaiting: boolean }) {
  const nav = useNav()
  const [digits, setDigits] = useState('')
  const [note, setNote] = useState(JOIN_HINT)
  const [joining, setJoining] = useState(false)
  /** The code shown didn't work: a digit typed now starts a new one. */
  const failed = useRef(false)
  const root = useRef<HTMLDivElement>(null)
  const busy = joining || awaiting

  useEffect(() => { focus(root.current?.querySelector<HTMLElement>('[data-key="1"]')) }, [])

  const tryJoin = (code: string) => {
    if (code.length < 6 || joining) return
    setJoining(true)
    setNote(JOINING)
    party.join(code).then(() => setJoining(false), (e: unknown) => {
      setJoining(false)
      // (The digits stay, with Delete ready: one wrong digit is fixed, not all six typed again. Or a digit
      // typed starts a new code.)
      failed.current = true
      focus(root.current?.querySelector<HTMLElement>('[data-key="Delete"]'))
      const problem: Problem = e instanceof PartyError ? e.problem : 'OFFLINE'
      setNote(problem === 'CANCELLED' ? JOIN_HINT : joinProblemWords(problem))
    })
  }

  const press = (key: string) => {
    if (busy) return
    let d = digits
    // (After a code that didn't work, a digit starts a new code: typed again straight away on the remote.)
    if (failed.current && key.length === 1) d = ''
    failed.current = false
    const before = d.length
    if (key === 'Delete') d = d.slice(0, -1)
    else if (key === 'Join') {
      // (Fewer than six: said, not nothing.)
      if (d.length < 6) { setNote('Enter all 6 digits.'); return }
      return tryJoin(d)
    } else if (d.length < 6) d += key
    // (A new try: the last one's words go.)
    setNote(JOIN_HINT)
    setDigits(d)
    // (The sixth digit joins; a key on a full code does nothing until one is deleted, or Join.)
    if (d.length === 6 && before === 5) tryJoin(d)
  }

  useKeys(key => {
    if (key === 'back') {
      // (Back while joining calls it off and leaves; a party joined but not let in yet is left.)
      if (busy) {
        party.cancelJoin()
        const s = party.peek().state
        if (s && s.ended === null) { party.leave(); party.forget() }
      }
      nav.pop()
      return true
    }
    if (isDigit(key)) { if (!busy) press(key); return true }
  })
  // (Leaving the screen while joining: that join is for nobody.)
  useEffect(() => () => {
    const { state: s, joining: j } = party.peek()
    if (!j) return
    party.cancelJoin()
    if (s && s.ended === null) { party.leave(); party.forget() }
  }, [])

  return (
    <div ref={root} className="pt pt-join">
      <Aura tint={LAMP} />
      <div className="pt-column">
        <span className="pt-eyebrow lamp"><i className="pt-dot" />WATCH PARTY  ·  JOIN</span>
        <h1 className="pt-heading">JOIN A PARTY</h1>
        <p className="pt-sub">Ask the host for their 6-digit code.</p>
        <span className="pt-grow" />
        <div className="pt-keys">
          <div className="pt-pad">
            {KEYS.map(k => (
              <button key={k} className={`pt-pill${k.length === 1 ? '' : ' word'}`} data-f="" data-key={k} onClick={() => press(k)}>{k}</button>
            ))}
          </div>
          <span className="pt-keys-hint">The remote's number keys work too</span>
        </div>
      </div>
      <div className="pt-codecard">
        <span className="pt-eyebrow soft">PARTY CODE</span>
        <div className="pt-tiles">
          {Array.from({ length: 6 }, (_, i) => (
            <span key={i} className={`pt-tile${i === digits.length ? ' next' : ''}${i === 3 ? ' gap' : ''}`}>{digits[i] ?? ''}</span>
          ))}
        </div>
        <p className="pt-note" role="status">{awaiting ? JOINING : note}</p>
      </div>
    </div>
  )
}
