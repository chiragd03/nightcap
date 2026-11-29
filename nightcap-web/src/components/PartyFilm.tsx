import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { avatarOf, avatarSrc } from '../avatars'
import type { State } from '../party/client'
import type { PlayerParty } from '../party/inPlayer'
import * as store from '../party/store'
import { WAITING } from '../party/filmPlayer'
import type { Member, Snap } from '../party/wire'
import { clock, personWords } from '../party/people'
import * as sounds from '../party/sounds'
import { useDialogFocus } from './dialogFocus'
import Icon from './Icon'
import '../screens/Party.css'
import './PartyFilm.css'

// The watch party over its film (the Android TV's PartyOverlay and party panel): the strip on the title
// line (faces, how many are watching, what's happening), the toasts top left (your own pace while it
// lasts; who joined, left, paused or jumped), the "Getting everyone ready" card with its 3-2-1, and the
// party's panel (Catch up, everyone, the nudge, Leave or End).

const TOAST_MS = 4_000
const CONFIRM_MS = 4_000
const CONFIRM_GAP_MS = 400

type Toast = { id: number; who: Member | null; text: string; at: number }
type Press = 'Click' | 'Tap' | 'Press'

export { clock } from '../party/people'
const nudgeWords = (ms: number) => (ms === 0 ? '0 s' : ms > 0 ? `+${ms / 1000} s` : `−${-ms / 1000} s`)

function Face({ m, size, ring }: { m: Member; size: number; ring?: boolean }) {
  const pic = avatarOf(m.avatar, m.id)
  return (
    <span className={`pf-face${ring ? ' ring' : ''}${m.here ? '' : ' away'}`} style={{ '--tint': pic.tint, width: size, height: size } as CSSProperties}>
      <img src={avatarSrc(pic.image)} alt="" />
    </span>
  )
}

/** Everything the party draws over its film. [shown]: the player's controls are up (the strip shows with
 * them). [say]: where the player's party notes come in. */
export default function PartyFilm({ pp, shown, onPanel }: { pp: PlayerParty; shown: boolean; onPanel: (open: boolean) => void }) {
  const snap = useSyncExternalStore(store.subscribe, store.peek)
  const st = snap.state
  const fp = pp.film
  const [, redraw] = useState(0)
  // (Five times a second: the card's 3-2-1 on the relay's clock; the strip's words and the badge.)
  useEffect(() => {
    const t = setInterval(() => redraw(n => n + 1), 200)
    return () => clearInterval(t)
  }, [])

  // ---------- Toasts ----------
  const [toasts, setToasts] = useState<Toast[]>([])
  const nextId = useRef(0)
  const toast = (who: Member | null, text: string) => {
    const t = { id: ++nextId.current, who, text, at: performance.now() }
    // (At most three at once, the oldest going first.)
    setToasts(list => [...list.slice(-2), t])
    setTimeout(() => setToasts(list => list.filter(x => x !== t)), TOAST_MS + 400)
  }
  useEffect(() => pp.onSay(text => toast(null, text)), [pp])

  // Who joined, left, stepped away or came back; the host's pause, play and jumps (not on the host's own).
  const seen = useRef<{ members: Map<string, [string, boolean]> | null; snap: Snap | null }>({ members: null, snap: null })
  useEffect(() => {
    if (!st || !fp.inParty) { seen.current = { members: null, snap: null }; return }
    const now = new Map(st.members.map(m => [m.id, [m.name, m.here] as [string, boolean]]))
    const before = seen.current.members
    if (before) {
      for (const m of st.members) {
        if (m.id === st.me) continue
        const was = before.get(m.id)
        if (!was) toast(m, `${m.name} joined`)
        else if (was[1] && !m.here) toast(m, `${m.name} stepped away`)
        else if (!was[1] && m.here) toast(m, `${m.name} is back`)
      }
      for (const [id, [name]] of before) if (!st.members.some(m => m.id === id)) toast(null, `${name} left`)
    }
    const old = seen.current.snap, s = st.snap
    seen.current = { members: now, snap: s }
    if (!s || !old || s.n === old.n || st.host) return
    if (s.title.id !== old.title.id || !s.open || !old.open) return
    // (The same timeline sent again, with the host's new file: nothing happened to say.)
    if (s.playing === old.playing && s.pos === old.pos && s.at === old.at) return
    const host = st.members.find(m => m.host)
    if (!host) return
    if (!s.playing && s.stall) toast(host, `Waiting for ${host.name}'s TV…`)
    else if (old.playing && !s.playing) toast(host, `${host.name} paused`)
    // (Playing on after waiting for the host, or the first start (its 3-2-1 says so): no "pressed play".)
    else if (!old.playing && s.playing) { if (!old.stall && old.started) toast(host, `${host.name} pressed play`) }
    else {
      // (A jump made while playing lands a few seconds ahead of when it was pressed: measured from then.)
      const pressed = s.playing ? s.at - s.jumpWait : s.at
      const expected = old.playing ? old.pos + (pressed - old.at) : old.pos
      if (Math.abs(s.pos - expected) > 5_000) toast(host, `${host.name} skipped to ${clock(s.pos)}`)
    }
  }, [st])

  // ---------- The countdown ----------
  const left = fp.countdown()
  const lastNumber = useRef(0)
  let card: ReactNode = null
  if (left !== null && st) {
    const title = fp.titleId()
    const waited = st.members.filter(m => m.here && !(m.status?.title === title && (m.status?.copy === 'none' || m.status?.copy === 'unknown')))
    const ready = waited.filter(m => m.status?.ready === true && m.status?.title === title)
    const shownFaces = waited.slice(0, 6)
    const small = waited.length > 5
    let line: string, number: number | null = null, foot: string
    if (left === WAITING) {
      line = `${ready.length} of ${waited.length} ready  ·  starting in a moment`
      foot = st.host ? "Starts once everyone's ready" : !st.hostHere ? `${st.members.find(m => m.host)?.name?.trim() || 'The host'}'s TV is away` : 'Waiting for the host to start'
    } else {
      const most = Math.ceil((st.snap?.countdown ?? 3000) / 1000)
      number = Math.min(Math.max(1, Math.ceil(left / 1000)), Math.max(1, most))
      line = `${ready.length} of ${waited.length} ready`
      foot = `Starting for ${waited.length} TV${waited.length === 1 ? '' : 's'}`
    }
    card = (
      <div className="pf-card-dim" aria-live="polite">
        <div className="pf-card glass-party">
          <span className="pf-eyebrow lamp">GETTING EVERYONE READY</span>
          <div className="pf-card-faces">
            {shownFaces.map(m => (
              <span key={m.id} className={`pf-card-ring${ready.includes(m) ? ' ok' : ''}${small ? ' small' : ''}`}><Face m={m} size={small ? 40 : 50} /></span>
            ))}
            {waited.length > shownFaces.length && <span className="pf-more">+{waited.length - shownFaces.length}</span>}
          </div>
          <p className="pf-card-ready">{line}</p>
          {number !== null && <p key={number} className="pf-card-number">{number}</p>}
          <p className="pf-card-foot">{foot}</p>
        </div>
      </div>
    )
  }
  // (A tick for each number of the 3-2-1.)
  const n = left !== null && left !== WAITING ? Math.ceil(left / 1000) : 0
  useEffect(() => {
    if (n > 0 && n !== lastNumber.current) sounds.play('tick')
    lastNumber.current = n
  }, [n])

  // ---------- The panel ----------
  const [panel, setPanel] = useState(false)
  const openPanel = (open: boolean) => { setPanel(open); onPanel(open) }
  useEffect(() => { if (!fp.inParty && panel) openPanel(false) })
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement | null)?.tagName === 'INPUT') return
      // (p: the party's panel, WEB-DIFF for the TV's Menu key; Esc closes it.)
      if (e.key === 'p' && !e.ctrlKey && !e.metaKey && fp.inParty) { e.preventDefault(); openPanel(!panel) }
      else if (e.key === 'Escape' && panel) { e.stopImmediatePropagation(); openPanel(false) }
    }
    addEventListener('keydown', key, { capture: true })
    return () => removeEventListener('keydown', key, { capture: true })
  })

  if (!st || !fp.inParty) return <Toasts toasts={toasts} badge={null} />

  // ---------- The strip ----------
  const here = st.members.filter(m => fp.watching(m, st))
  const faces = [...here].sort((a, b) => rank(a, st) - rank(b, st)).slice(0, 4)
  const behind = fp.behindNow()
  const behindShown = behind !== null && behind >= 1_000 ? behind : null
  const hostName = st.members.find(m => m.host)?.name || 'the host'
  const s = st.snap
  let status: ReactNode = null
  if (st.link !== 'connected') status = <span>Reconnecting to the party…</span>
  else if (behindShown !== null) status = <span className="lamp">●  {clock(behindShown)} behind</span>
  // (Paused by the device itself, not a press: what the others' TVs say of this seat.)
  else if (fp.pausedByMe) status = <span>{fp.pausedByDevice ? 'Paused' : 'Paused just for you'}</span>
  else if (s && s.open && !s.playing) {
    status = <span><Icon name="party_pause" size={12} /> {s.stall ? (st.host ? 'Waiting for your browser…' : `Waiting for ${hostName}'s TV…`) : st.host ? 'Paused' : `Paused by ${hostName}`}</span>
  }
  const badge = fp.pausedByMe && behindShown === null ? 0 : behindShown

  return (
    <>
      <button className={`pf-strip${shown || panel ? '' : ' idle'}`} onClick={() => openPanel(true)} aria-label="Watch party">
        <span className="pf-faces">{faces.map(m => <Face key={m.id} m={m} size={26} ring />)}</span>
        <b>{here.length} watching</b>
        {status && <span className="pf-strip-status" aria-live="polite">{status}</span>}
      </button>
      <Toasts toasts={toasts} badge={badge} />
      {card}
      {panel && <Panel pp={pp} st={st} close={() => openPanel(false)} />}
    </>
  )
}

/** Host first, then you, then everyone else. */
const rank = (m: Member, st: State) => (m.host ? 0 : m.id === st.me ? 1 : 2)

function Toasts({ toasts, badge }: { toasts: Toast[]; badge: number | null }) {
  return (
    <div className="pf-toasts" aria-live="polite">
      {badge !== null && (
        <div className="pf-toast pf-badge">
          <Icon name="party_behind" size={14} />
          <span>Your own pace</span>
          <span className="lamp">{badge >= 1_000 ? `${clock(badge)} behind` : 'Paused'}</span>
          <span className="pf-chip">Catch up</span>
        </div>
      )}
      {toasts.map(t => (
        <div key={t.id} className="pf-toast">
          {t.who && <Face m={t.who} size={26} />}
          <span>{t.who && t.text.startsWith(t.who.name) ? <><b>{t.who.name}</b>{t.text.slice(t.who.name.length)}</> : t.text}</span>
        </div>
      ))}
    </div>
  )
}

/** The party's panel: how many are watching, Catch up first when behind, everyone, the nudge, Leave or End. */
function Panel({ pp, st, close }: { pp: PlayerParty; st: State; close: () => void }) {
  const fp = pp.film
  // (Focus in it, Catch up first when there's one; Tab stays in it; back where it was on close.)
  const box = useRef<HTMLElement>(null)
  useDialogFocus(box, '.pf-catch .pt-pill')
  const [, redraw] = useState(0)
  useEffect(() => { const t = setInterval(() => redraw(n => n + 1), 1000); return () => clearInterval(t) }, [])
  const [armed, setArmed] = useState<{ at: number; by: Press } | null>(null)
  const pointer = useRef<Press>('Click')
  const now = performance.now()
  const asking = !!armed && now - armed.at < CONFIRM_MS
  useEffect(() => {
    if (!armed) return
    const t = setTimeout(() => setArmed(null), CONFIRM_MS - (performance.now() - armed.at))
    return () => clearTimeout(t)
  }, [armed])
  const title = fp.titleId()
  const watching = st.members.filter(m => fp.watching(m, st)).length
  const behind = fp.behindNow() ?? 0
  const people = [...st.members].sort((a, b) => (a.host ? 0 : a.id === st.me ? 1 : a.here ? 2 : 3) - (b.host ? 0 : b.id === st.me ? 1 : b.here ? 2 : 3))
  const leave = (e: React.MouseEvent) => {
    const t = performance.now()
    if (!asking) { setArmed({ at: t, by: e.detail === 0 ? 'Press' : pointer.current }); return }
    // (A second press too soon after the first (a double click) isn't a second.)
    if (t - armed!.at < CONFIRM_GAP_MS) return
    if (st.host) store.end(); else store.leave()
    close()
  }
  const notePointer = (e: ReactPointerEvent) => { pointer.current = e.pointerType === 'mouse' ? 'Click' : 'Tap' }
  return (
    <div className="pf-panel-scrim" onClick={close}>
      <aside ref={box} className="pf-panel glass-party" role="dialog" aria-modal="true" aria-label="Watch party" onClick={e => e.stopPropagation()} onContextMenu={e => e.preventDefault()}>
        <button className="player-panel-close" onClick={close} aria-label="Close"><Icon name="act_close" size={18} /></button>
        <span className="pf-eyebrow">WATCH PARTY  ·  {st.code.slice(0, 3)} {st.code.slice(3)}</span>
        <p className="pf-count">{watching} WATCHING</p>
        {fp.canCatchUp && (
          <div className="pf-catch glass-party">
            <div>
              <p>{behind >= 1_000 ? `You're ${clock(behind)} behind the party` : "You're paused"}</p>
              <small>{fp.pausedByDevice ? 'Play takes you back to everyone' : fp.pausedByMe ? 'You paused just for you' : 'Watching at your own pace'}</small>
            </div>
            <button className="pt-pill" onClick={() => { fp.intent({ kind: 'catchUp' }); close() }}>Catch up</button>
          </div>
        )}
        <div className="pf-people">
          {people.map(m => {
            const [words, color] = personWords(m, m.id === st.me, title)
            return (
              <div key={m.id} className="pf-person">
                <Face m={m} size={26} />
                <div>
                  <p>{m.name}{m.id === st.me && <span className="muted">  · you</span>}</p>
                  <small style={{ color }}>{words}</small>
                </div>
              </div>
            )
          })}
        </div>
        <hr />
        {!st.host && (
          <>
            <p className="pf-nudge-head">Nudge my picture<span className="muted">  ·  moves only this browser</span></p>
            <div className="pf-nudges">
              {[-5_000, -1_000, 0, 1_000, 5_000].map(by => by === 0
                ? <span key="now" className="pf-chip">{nudgeWords(fp.nudgeMs)}</span>
                : <button key={by} className="pt-pill" onClick={() => { fp.intent({ kind: 'nudge', ms: by }); redraw(n => n + 1) }}>{nudgeWords(by)}</button>)}
            </div>
          </>
        )}
        <div className="pf-leave">
          <button className={`pt-pill${asking ? ' asking' : ''}`} onPointerDown={notePointer} onClick={leave} aria-live="polite">
            {asking ? `${armed!.by} again` : st.host ? 'End party' : 'Leave party'}
          </button>
          <small className="muted">{st.host ? 'Ends it for everyone. You keep watching.' : 'You keep watching on your own'}</small>
        </div>
      </aside>
    </div>
  )
}


/** One person's state in the panel, and its colour (PartyActivity partyPerson). */
