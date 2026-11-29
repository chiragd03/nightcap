import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { focus } from '../focus'
import * as profiles from '../profiles'
import Icon from '../ui/Icon'
import type { State } from '../../../src/party/client'
import type { PlayerParty } from '../../../src/party/inPlayerCore'
import { WAITING } from '../../../src/party/filmPlayer'
import type { Member, Snap } from '../../../src/party/wire'
import { clock, personWords } from '../../../src/party/people'
import * as sounds from '../../../src/party/sounds'
import * as party from '../party/store'
import './PartyFilm.css'

// The watch party over its film, as the Android TV's (PartyOverlay, WatchActivity's party panel): the strip on
// the title line (faces, how many are watching, what's happening), the toasts top left (your own pace while
// it lasts; who joined, left, paused or jumped), the "Getting everyone ready" card with its 3-2-1, and the
// party's panel top right (Catch up, everyone, the nudge, Leave or End).

const TOAST_MS = 4_000
const CONFIRM_MS = 4_000
const CONFIRM_GAP_MS = 400

type Toast = { id: number; who: Member | null; text: string }

const nudgeWords = (ms: number) => (ms === 0 ? '0 s' : ms > 0 ? `+${ms / 1000} s` : `−${-ms / 1000} s`)
/** Host first, then you, then everyone else. */
const rank = (m: Member, st: State) => (m.host ? 0 : m.id === st.me ? 1 : 2)

/** A person's avatar on its coloured disc; [ring]: edged to stand apart from the faces beside it. */
function Face({ m, size, ring }: { m: Member; size: number; ring?: boolean }) {
  const pic = profiles.avatar(m)
  return (
    <span className={`pf-face${ring ? ' ring' : ''}`} style={{ width: `${size}rem`, height: `${size}rem`, backgroundColor: pic.tint }}>
      <img src={profiles.avatarSrc(pic.image)} alt="" />
    </span>
  )
}

/** Drawn again every [ms] while there's a clock to show (the 3-2-1, how far behind); null: only when the party
 * changes (a weak TV's playback isn't taxed for nothing). */
function useTicking(ms: number | null) {
  const [, redraw] = useState(0)
  useEffect(() => {
    if (ms === null) return
    const t = setInterval(() => redraw(n => n + 1), ms)
    return () => clearInterval(t)
  }, [ms])
}

/** The strip on the title line: up to 4 faces, "{n} watching", then one status. OK opens the panel. */
export function PartyStrip({ pp }: { pp: PlayerParty }) {
  const snap = useSyncExternalStore(party.subscribe, party.peek)
  const st = snap.state
  const fp = pp.film
  // (How far behind grows while behind or paused for itself: once a second then.)
  useTicking(st && fp.inParty && fp.behindNow() !== null ? 1000 : null)
  if (!st || !fp.inParty) return null
  const here = st.members.filter(m => fp.watching(m, st))
  const faces = here.slice().sort((a, b) => rank(a, st) - rank(b, st)).slice(0, 4)
  const behind = fp.behindNow()
  const behindShown = behind !== null && behind >= 1_000 ? behind : null
  const hostName = st.members.find(m => m.host)?.name || 'the host'
  const s = st.snap
  let status: ReactNode = null
  // (The link to the party is down: what's done here meanwhile reaches the others later.)
  if (st.link !== 'connected') status = 'Reconnecting to the party…'
  else if (behindShown !== null) status = <span className="lamp">●  {clock(behindShown)} behind</span>
  else if (fp.pausedByMe) status = 'Paused just for you'
  // (A stall: the host's TV holding everyone while it catches up, not anyone's pause.)
  else if (s && s.open && !s.playing) {
    status = <><Icon name="party_pause" size={12} /> {s.stall ? (st.host ? 'Waiting for your TV…' : `Waiting for ${hostName}'s TV…`) : st.host ? 'Paused' : `Paused by ${hostName}`}</>
  }
  return (
    <button className="pf-strip" data-f="">
      <span className="pf-faces">{faces.map(m => <Face key={m.id} m={m} size={26} ring />)}</span>
      <b>{here.length} watching</b>
      {status && <span className="pf-strip-status">{status}</span>}
    </button>
  )
}

/** Everything else the party draws over its film: the toasts, the 3-2-1 card, the panel ([panel]: open). */
export default function PartyFilm({ pp, panel, closePanel }: { pp: PlayerParty; panel: boolean; closePanel: () => void }) {
  const snap = useSyncExternalStore(party.subscribe, party.peek)
  const st = snap.state
  const fp = pp.film
  // (Five times a second only while the card's 3-2-1 counts on the relay's clock; once a second while the
  // own-pace badge counts; else drawn when the party changes.)
  const counting = !!st && fp.countdown() !== null
  const behindTicking = !!st && fp.inParty && fp.behindNow() !== null
  useTicking(counting ? 200 : behindTicking ? 1000 : null)

  // ---------- Toasts ----------
  const [toasts, setToasts] = useState<Toast[]>([])
  const nextId = useRef(0)
  const toast = (who: Member | null, text: string) => {
    const t = { id: ++nextId.current, who, text }
    // (At most three at once, the oldest going first.)
    setToasts(list => [...list.slice(-2), t])
    setTimeout(() => setToasts(list => list.filter(x => x !== t)), 200 + TOAST_MS + 400)
  }
  useEffect(() => pp.onSay(text => toast(null, text)), [pp])

  // Who joined, left, stepped away or came back; the host's pause, play and jumps (not on the host's own TV).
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
      before.forEach(([name], id) => { if (!st.members.some(m => m.id === id)) toast(null, `${name} left`) })
    }
    const old = seen.current.snap, s = st.snap
    seen.current = { members: now, snap: s }
    if (!s || !old || s.n === old.n || st.host) return
    if (s.title.id !== old.title.id || !s.open || !old.open) return
    // (The same timeline sent again, with the host's new file: nothing happened to say.)
    if (s.playing === old.playing && s.pos === old.pos && s.at === old.at) return
    const host = st.members.find(m => m.host)
    if (!host) return
    // (The host's TV fell behind and holds everyone: nobody pressed pause.)
    if (!s.playing && s.stall) toast(host, `Waiting for ${host.name}'s TV…`)
    else if (old.playing && !s.playing) toast(host, `${host.name} paused`)
    // (Playing on after waiting for the host's TV, or the first start (its 3-2-1 says so): no "pressed play".)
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
  let card: ReactNode = null
  if (left !== null && st) {
    const title = fp.titleId()
    // (Those waited for: here, not known to have nothing for it.)
    const waited = st.members.filter(m => m.here && !(m.status?.title === title && (m.status?.copy === 'none' || m.status?.copy === 'unknown')))
    const ready = waited.filter(m => m.status?.ready === true && m.status?.title === title)
    // (Up to six faces, smaller past five, then "+N".)
    const shown = waited.slice(0, 6)
    const small = waited.length > 5
    let line: string, number: number | null = null, foot: string
    if (left === WAITING) {
      line = `${ready.length} of ${waited.length} ready  ·  starting in a moment`
      // (The host's TV gone before its start: said, not waited on in silence.)
      foot = st.host ? "Starts once everyone's ready" : !st.hostHere ? `${st.members.find(m => m.host)?.name?.trim() || 'The host'}'s TV is away` : 'Waiting for the host to start'
    } else {
      // (The seconds left, up to the host's countdown however long it is.)
      const most = Math.ceil((st.snap?.countdown ?? 3000) / 1000)
      number = Math.min(Math.max(1, Math.ceil(left / 1000)), Math.max(1, most))
      line = `${ready.length} of ${waited.length} ready`
      foot = `Starting for ${waited.length} TV${waited.length === 1 ? '' : 's'}`
    }
    card = (
      <div className="pf-card-dim">
        <div className="pf-card">
          <span className="pf-eyebrow lamp">GETTING EVERYONE READY</span>
          <div className="pf-card-faces">
            {shown.map(m => {
              const ok = ready.indexOf(m) >= 0
              return (
                <span key={m.id} className={`pf-card-seat${small ? ' small' : ''}`}>
                  <span className={`pf-card-ring${ok ? ' ok' : ''}`} />
                  <Face m={m} size={small ? 40 : 50} />
                </span>
              )
            })}
            {waited.length > shown.length && <span className="pf-more">+{waited.length - shown.length}</span>}
          </div>
          <p className="pf-card-ready">{line}</p>
          <i className="pf-card-rule" />
          {number !== null && <p key={number} className="pf-card-number">{number}</p>}
          <p className="pf-card-foot">{foot}</p>
        </div>
      </div>
    )
  }
  // (A tick for each number of the 3-2-1.)
  const n = left !== null && left !== WAITING ? Math.ceil(left / 1000) : 0
  const lastNumber = useRef(0)
  useEffect(() => {
    if (n > 0 && n !== lastNumber.current) sounds.play('tick')
    lastNumber.current = n
  }, [n])

  const inParty = !!st && fp.inParty
  const behind = inParty ? fp.behindNow() : null
  const behindShown = behind !== null && behind >= 1_000 ? behind : null
  // (Your own pace: stays at the top while it lasts.)
  const badge = !inParty ? null : fp.pausedByMe && behindShown === null ? 0 : behindShown
  return (
    <>
      <div className="pf-toasts">
        {badge !== null && (
          <div className="pf-toast pf-badge">
            <Icon name="party_behind" size={14} />
            <span className="pf-badge-text">Your own pace</span>
            <span className="pf-badge-text lamp">{badge >= 1_000 ? `${clock(badge)} behind` : 'Paused'}</span>
            <span className="pf-chip">Catch up</span>
          </div>
        )}
        {toasts.map(t => (
          <div key={t.id} className={`pf-toast${t.who ? ' with-face' : ''}`}>
            {t.who && <Face m={t.who} size={26} />}
            <span>{t.who && t.text.indexOf(t.who.name) === 0 ? <><b>{t.who.name}</b>{t.text.slice(t.who.name.length)}</> : t.text}</span>
          </div>
        ))}
      </div>
      {card}
      {panel && inParty && st && <Panel pp={pp} st={st} close={closePanel} />}
    </>
  )
}

/** The party's panel, top right: how many are watching, Catch up first when behind, everyone in two columns,
 * the nudge (a friend's TV), Leave or, for the host, End (OK twice). */
function Panel({ pp, st, close }: { pp: PlayerParty; st: State; close: () => void }) {
  const fp = pp.film
  const box = useRef<HTMLDivElement>(null)
  useTicking(1000)
  const [armed, setArmed] = useState<number | null>(null)
  const now = performance.now()
  const asking = armed !== null && now - armed < CONFIRM_MS
  // (Catch up first; else, a friend's, −1 s; the host's has only End: focus rests on a spot that does nothing.)
  useEffect(() => {
    const el = box.current
    focus(el?.querySelector<HTMLElement>('.pf-catch .pf-pill') ?? el?.querySelector<HTMLElement>('[data-nudge="-1000"]') ?? el?.querySelector<HTMLElement>('.pf-spot'))
  }, [])
  const title = fp.titleId()
  const watching = st.members.filter(m => fp.watching(m, st)).length
  const behind = fp.behindNow() ?? 0
  const people = st.members.slice().sort((a, b) => (a.host ? 0 : a.id === st.me ? 1 : a.here ? 2 : 3) - (b.host ? 0 : b.id === st.me ? 1 : b.here ? 2 : 3))
  const rows: Member[][] = []
  for (let i = 0; i < people.length; i += 2) rows.push(people.slice(i, i + 2))
  const leave = () => {
    const t = performance.now()
    if (!asking) { setArmed(t); return }
    // (A second OK too soon after the first (a double press, a remote sending twice) isn't a second.)
    if (t - armed! < CONFIRM_GAP_MS) return
    if (st.host) party.end(); else party.leave()
    close()
  }
  return (
    <div ref={box} className="pf-panel" data-scope="">
      {/* (The host's panel has nothing but End: focus rests here, so a stray OK ends nothing.) */}
      {st.host && <button className="pf-spot" data-f="" aria-hidden />}
      <span className="pf-eyebrow">WATCH PARTY  ·  {st.code.slice(0, 3)} {st.code.slice(3)}</span>
      <p className="pf-count">{watching} WATCHING</p>
      {fp.canCatchUp && (
        <div className="pf-catch">
          <div className="pf-catch-words">
            <p>{behind >= 1_000 ? `You're ${clock(behind)} behind the party` : "You're paused"}</p>
            <small>{fp.pausedByMe ? 'You paused just for you' : 'Watching at your own pace'}</small>
          </div>
          <button className="pf-pill" data-f="" onClick={() => { fp.intent({ kind: 'catchUp' }); close() }}>Catch up</button>
        </div>
      )}
      <div className="pf-people">
        {rows.map((row, i) => (
          <div key={i} className="pf-people-row">
            {row.map(m => {
              const [words, color] = personWords(m, m.id === st.me, title)
              return (
                <div key={m.id} className="pf-person">
                  <Face m={m} size={26} />
                  <div className="pf-person-words">
                    <p>{m.name}{m.id === st.me && <span className="muted">  · you</span>}</p>
                    <small style={{ color }}>{words}</small>
                  </div>
                </div>
              )
            })}
          </div>
        ))}
      </div>
      <i className="pf-rule" />
      {!st.host && (
        <>
          <p className="pf-nudge-head">Nudge my picture<span className="muted">  ·  moves only your TV</span></p>
          <div className="pf-nudges">
            {[-5_000, -1_000, 0, 1_000, 5_000].map(by => by === 0
              ? <span key="now" className="pf-chip pf-nudge-now">{nudgeWords(fp.nudgeMs)}</span>
              : <button key={by} className="pf-pill" data-f="" data-nudge={by} onClick={() => fp.intent({ kind: 'nudge', ms: by })}>{nudgeWords(by)}</button>)}
          </div>
        </>
      )}
      <div className="pf-leave">
        <button className="pf-pill" data-f="" onClick={leave}>{asking ? 'Press OK again' : st.host ? 'End party' : 'Leave party'}</button>
        <small className="muted">{st.host ? 'Ends it for everyone. You keep watching.' : 'You keep watching on your own'}</small>
      </div>
    </div>
  )
}
