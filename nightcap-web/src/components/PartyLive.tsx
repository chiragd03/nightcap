import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type MutableRefObject, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { avatarOf, avatarSrc } from '../avatars'
import type { LiveCard } from '../api'
import type { State } from '../party/client'
import { isLive, names, seat, watchingLine, type Title, type Tone } from '../party/live'
import { LiveFollower, type LivePort } from '../party/liveFollow'
import { cantPlayLine } from '../party/liveLinks'
import { CHECK_MS } from '../party/liveSync'
import * as store from '../party/store'
import type { Member } from '../party/wire'
import type { Stage } from '../screens/LiveTv'
import { useDialogFocus } from './dialogFocus'
import Icon from './Icon'
import '../screens/Party.css'
import './PartyFilm.css'
import './PartyLive.css'

// A live channel's watch party over its player (the Android TV's LivePlayerActivity party parts and its
// LiveViews): the party's timeline followed every couple of seconds (party/liveFollow.ts), the host's code
// card, the strip with the controls, the notes top left, the party's panel, and the screens over the
// channel: joining, Can't play here and offline. Esc twice leaves (D4).

const NOTE_MS = 4_000
const CONFIRM_MS = 4_000
const CONFIRM_GAP_MS = 400
/** Aligned: the joining screen goes this long after. */
const JOINED_MS = 700

type Press = 'Click' | 'Tap' | 'Press'
type Note = { id: number; who: Member | null; text: string; ms: number }

/** What the player asks of the party: its Pause, the Party button, and (the host) the source it shares. */
export type PartyControl = { toggle(): void; openPanel(): void; sharedSrc(): string | null; note(text: string, ms?: number): void }

type Props = {
  port: LivePort
  /** The channel's name and look, for the screens over it. */
  look: { name: string; logo: string | null; mono: string; hue: number }
  stage: Stage
  /** The link playing here: its address as shared, and its place in the list. */
  playing: { url: string; n: number } | null
  host: boolean
  /** (The host) the channel's card as its player has it (kept for opening it again from the party's page). */
  card?: LiveCard
  /** The player's controls are up (the strip shows with them). */
  shown: boolean
  titleNow: () => Title | null
  control: MutableRefObject<PartyControl | null>
  setCount: (n: number) => void
  /** (A segments-only stream) stays on the variant playing. */
  pin: () => void
  /** (A friend's) the host's new link or source, followed at once. */
  follow: (t: Title) => void
  /** Play pressed (the browser wouldn't start the channel by itself). */
  play: () => void
  /** Try again (Can't play here), and online again. */
  retry: () => void
  /** The party over for this browser: it plays on, on its own. */
  over: () => void
}

/** The party this browser joined (by its code) and has been let in to: its joining screen is shown once. */
let joinedCode: string | null = null

export default function PartyLive(p: Props) {
  const navigate = useNavigate()
  const snap = useSyncExternalStore(store.subscribe, store.peek)
  const st = snap.state
  const live = !!st && st.ended === null && st.host === p.host
  const props = useRef(p)
  props.current = p
  const f = useRef<LiveFollower>(null as unknown as LiveFollower)
  f.current ??= new LiveFollower(p.port, store.filmLink(), { mono: () => performance.now(), titleNow: () => props.current.titleNow() })
  const fo = f.current
  const hostName = st?.members.find(m => m.host)?.name || 'The host'
  const hostM = st?.members.find(m => m.host) ?? null

  // ---------- Notes ----------
  const [notes, setNotes] = useState<Note[]>([])
  const [sticky, setSticky] = useState<string | null>(null)
  const nextId = useRef(0)
  const note = (who: Member | null, text: string, ms = NOTE_MS) => {
    const n = { id: ++nextId.current, who, text, ms }
    // (At most three at once, the oldest going first.)
    setNotes(list => [...list.slice(-2), n])
    setTimeout(() => setNotes(list => list.filter(x => x !== n)), ms + 400)
  }

  // ---------- The player's party parts ----------
  const [panel, setPanel] = useState(false)
  const [code, setCode] = useState(false)
  const [joining, setJoining] = useState(() => !p.host && !!st && joinedCode !== st.code)
  p.control.current = {
    toggle: () => {
      if (fo.togglePause()) { setSticky(null); note(me(), 'Back with everyone', 3_000) }
      else setSticky('Paused just for you · Play takes you back to everyone')
    },
    openPanel: () => setPanel(true),
    sharedSrc: () => fo.shared?.src ?? null,
    note: (text, ms) => note(null, text, ms),
  }
  const me = () => st?.members.find(m => m.id === st.me) ?? null

  if (p.host && live) store.liveHost.card = p.card ?? null
  /** The link this browser last lined up on (a stream that starts again, after a drop, lines up again). */
  const readied = useRef<string | null>(null)
  // (The host's party just started here: its channel goes out, and its code shows.)
  useEffect(() => {
    if (!p.host || !live) return
    // (Opened again on its own party: lined up to it, nothing new shared unless its link changed.)
    if (isLive(st?.snap?.title)) { if (st?.snap) fo.seed(st.snap); return }
    fo.becomeHost()
    readied.current = p.playing?.url ?? null
    setCode(true)
  }, [])

  // The room's news: the host's commands (a friend's), who joined or left, the host away and back.
  const seen = useRef<{ members: Map<string, string> | null; hostHere: boolean }>({ members: null, hostHere: true })
  useEffect(() => {
    if (!st || !live) return
    props.current.setCount(Math.max(1, st.members.length))
    if (!p.host && st.snap) {
      const r = fo.takeSnap(st.snap)
      const t = fo.shared
      if (r.follow && t && props.current.stage !== 'offline') {
        if (r.changedSource) note(hostM, `${hostName} changed the source · your browser did too`)
        props.current.follow(t)
      } else if (r.meta && t) props.current.follow(t)
    }
    const before = seen.current.members
    if (before) {
      for (const m of st.members) if (m.id !== st.me && !before.has(m.id)) note(m, `${m.name} joined`)
      for (const [id, name] of before) if (!st.members.some(m => m.id === id)) note(null, `${name} left`)
    }
    if (!st.host && st.hostHere !== seen.current.hostHere) {
      if (st.hostHere) note(hostM, `${hostName} is back`)
      else note(hostM, `${hostName} is away · The party carries on`, 6_000)
    }
    seen.current = { members: new Map(st.members.map(m => [m.id, m.name])), hostHere: st.hostHere }
  }, [st])

  // A stream started: the host shares it when it's new; everyone to the party's moment. (A friend's on a
  // link that isn't the host's plays on its own, a few seconds off.)
  const stage = p.stage
  useEffect(() => {
    if (!live) return
    if (stage !== 'playing') readied.current = null
    if (stage === 'playing' && p.playing) {
      fo.onFallback = !p.host && !!fo.shared && p.playing.n !== fo.shared.link
      // (Not again on the one the host just shared from: it's where the party's moment is.)
      if (readied.current !== p.playing.url) fo.ready(p.playing.url)
      readied.current = p.playing.url
      p.pin()
      if (joining && st) {
        joinedCode = st.code
        const others = st.members.filter(m => m.id !== st.me).sort((a, b) => (a.host ? 0 : 1) - (b.host ? 0 : 1)).map(m => m.name)
        const t = setTimeout(() => { setJoining(false); if (others.length) note(null, `You're in · watching with ${names(others)}`) }, JOINED_MS)
        return () => clearTimeout(t)
      }
    } else if (stage === 'opening' || stage === 'reconnecting' || stage === 'offline') fo.say('tuning')
    else if (stage === 'none') fo.say('cant')
  }, [live, stage, p.playing?.url, p.playing?.n])

  // (Out of the player but still in the party, as a TV's onStop: its seat says Away. Opened again, its
  // stream's start says In step.)
  const liveNow = useRef(live)
  liveNow.current = live
  useEffect(() => () => { if (liveNow.current) fo.away() }, [])

  // Every couple of seconds: the party's timeline.
  useEffect(() => {
    if (!live) return
    const t = setInterval(() => { if (props.current.stage === 'playing') fo.check() }, CHECK_MS)
    return () => clearInterval(t)
  }, [live])

  // The party over for this browser: it plays on, on its own (a friend's, with only Pause).
  const wasLive = useRef(live)
  useEffect(() => {
    if (wasLive.current === live) return
    wasLive.current = live
    if (live) return
    fo.over()
    setSticky(null); setPanel(false); setCode(false)
    const ended = st?.ended ?? null
    if (ended === 'host') { if (!p.host) note(hostM, `${hostName} ended the party · You keep watching`) }
    else if (ended !== null && ended !== 'left') note(null, 'The watch party has ended · You keep watching')
    if (ended !== null) store.forget()
    // (Still joining, or a friend's that couldn't play: nothing to stay for.)
    if (joining || (!p.host && (stage === 'none' || stage === 'offline'))) { navigate(-1); return }
    p.over()
  }, [live])

  // ---------- Leave or End, and Esc ----------
  const [armed, setArmed] = useState<{ at: number; by: Press; via: 'button' | 'esc' } | null>(null)
  const pointer = useRef<Press>('Click')
  const now = performance.now()
  const asking = !!armed && now - armed.at < CONFIRM_MS
  useEffect(() => {
    if (!armed) return
    const t = setTimeout(() => setArmed(null), CONFIRM_MS - (performance.now() - armed.at))
    return () => clearTimeout(t)
  }, [armed])
  const leaveNow = (close: boolean) => {
    if (p.host) store.end(); else store.leave()
    if (close) navigate(-1)
  }
  /** End or Leave pressed: the second press within a few seconds does it (not one straight after). */
  const press = (by: Press, via: 'button' | 'esc', close: boolean) => {
    const t = performance.now()
    if (!asking || armed!.via !== via) { setArmed({ at: t, by, via }); return }
    if (t - armed!.at < CONFIRM_GAP_MS) return
    setArmed(null)
    leaveNow(close)
  }
  const center: 'joining' | 'cant' | 'offline' | null = !live ? null : joining && stage !== 'none' && stage !== 'offline' ? 'joining'
    : stage === 'none' ? 'cant' : stage === 'offline' ? 'offline' : null
  useEffect(() => {
    if (!live) return
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || document.fullscreenElement) return
      if ((e.target as HTMLElement | null)?.tagName === 'INPUT') return
      e.stopImmediatePropagation()
      if (code) return setCode(false)
      if (panel) return setPanel(false)
      if (center === 'joining') return leaveNow(true)
      // (Can't play here, offline: its Leave or End, asked first.)
      press('Press', center ? 'button' : 'esc', true)
    }
    addEventListener('keydown', key, { capture: true })
    return () => removeEventListener('keydown', key, { capture: true })
  })
  const escAsking = asking && armed!.via === 'esc'
  const notePointer = (e: ReactPointerEvent) => { pointer.current = e.pointerType === 'mouse' ? 'Click' : 'Tap' }
  const pressFor = (e: React.MouseEvent): Press => (e.detail === 0 ? 'Press' : pointer.current)

  if (!st || !live) return <Notes notes={notes} sticky={null} />

  // ---------- The screens over the channel ----------
  const others = st.members.filter(m => m.id !== st.me)
  const eyebrow = p.host ? 'YOUR PARTY' : `${hostName.toUpperCase()}'S PARTY`
  const leaveButton = (
    <button className={`pt-pill${asking && armed!.via === 'button' ? ' asking' : ''}`} onPointerDown={notePointer}
      onClick={e => press(pressFor(e), 'button', !p.host)}>
      {asking && armed!.via === 'button' ? `${armed!.by} again` : p.host ? 'End party' : 'Leave party'}
    </button>
  )
  let screen: ReactNode = null
  if (center === 'joining') {
    screen = (
      <Center look={p.look} dim={false} label={`Joining ${hostName}'s party`}>
        <span className="pf-eyebrow lamp">JOINING {hostName.toUpperCase()}'S PARTY</span>
        <h2 className="pl-head">{p.look.name.toUpperCase()}</h2>
        {stage === 'blocked'
          ? <button className="pt-pill pl-play" onClick={() => p.play()}><Icon name="play" size={16} /> Play</button>
          : <p className="pl-line" aria-live="polite"><span className="lv-spin" aria-hidden />Tuning in…</p>}
        <Faces list={others} line={watchingLine(others.map(m => m.name))} />
        <button className="pt-pill" onClick={() => leaveNow(true)}>Cancel</button>
      </Center>
    )
  } else if (center === 'cant') {
    screen = (
      <Center look={p.look} dim label="Can't play here">
        <span className="pf-eyebrow lamp">{eyebrow}</span>
        <h2 className="pl-head">CAN'T PLAY HERE</h2>
        <p className="pl-line">{cantPlayLine(p.look.name, hostName, !p.host)}</p>
        <Faces list={others} line={`${st.members.length} watching`} />
        <div className="pl-buttons">
          <button className="pt-pill" onClick={() => p.retry()}>Try again</button>
          {leaveButton}
        </div>
      </Center>
    )
  } else if (center === 'offline') {
    screen = (
      <Center look={null} dim={false} label="You're offline">
        <span className="pf-eyebrow lamp">{eyebrow}</span>
        <h2 className="pl-head">YOU'RE OFFLINE</h2>
        <p className="pl-line">{"Check the internet. You're still in the party:\nthe channel comes back by itself when the browser is online."}</p>
        <p className="pl-line muted" aria-live="polite">Trying again…</p>
        <div className="pl-buttons">{leaveButton}</div>
      </Center>
    )
  }

  // ---------- The strip ----------
  const faces = [...st.members].sort((a, b) => rank(a, st) - rank(b, st))
  const strip = (
    <button className={`pf-strip pl-strip${p.shown || panel ? '' : ' idle'}`} onClick={() => setPanel(true)} aria-label="Watch party">
      <span className="pf-faces">{faces.slice(0, 4).map(m => <Face key={m.id} m={m} size={26} ring />)}{faces.length > 4 && <span className="pf-more">+{faces.length - 4}</span>}</span>
      <b>{st.members.length} watching</b>
    </button>
  )

  return (
    <>
      {!center && strip}
      <Notes notes={notes} sticky={escAsking ? 'Press Esc again to leave the party' : sticky} />
      {screen}
      {code && <CodeCard code={st.code} relay={snap.relayUrl} hide={() => setCode(false)} />}
      {panel && <Panel st={st} host={p.host} close={() => setPanel(false)} leave={leaveNow} />}
    </>
  )
}

/** Host first, then you, then everyone else. */
const rank = (m: Member, st: State) => (m.host ? 0 : m.id === st.me ? 1 : 2)

function Face({ m, size, ring }: { m: Member; size: number; ring?: boolean }) {
  const pic = avatarOf(m.avatar, m.id)
  return (
    <span className={`pf-face${ring ? ' ring' : ''}${m.here ? '' : ' away'}`} style={{ '--tint': pic.tint, width: size, height: size } as CSSProperties}>
      <img src={avatarSrc(pic.image)} alt="" />
    </span>
  )
}

function Faces({ list, line }: { list: Member[]; line: string }) {
  if (!list.length) return null
  return (
    <div className="pl-faces">
      <span className="pf-faces">{list.slice(0, 6).map(m => <Face key={m.id} m={m} size={30} />)}</span>
      <span>{line}</span>
    </div>
  )
}

/** A screen over the channel: its logo (or letters) on the channel's colour, then its words. */
function Center({ look, dim, label, children }: { look: Props['look'] | null; dim: boolean; label: string; children: ReactNode }) {
  // (Its first button focused: Cancel, Try again, or Leave.)
  const box = useRef<HTMLDivElement>(null)
  useDialogFocus(box)
  return (
    <div ref={box} className="pl-center" role="dialog" aria-modal="true" aria-label={label} style={{ '--hue': look?.hue ?? 0 } as CSSProperties}>
      {look && (
        <span className={`pl-logo${dim ? ' dim' : ''}`}>
          {look.logo ? <img src={look.logo} alt="" /> : <b>{look.mono}</b>}
        </span>
      )}
      {children}
    </div>
  )
}

function Notes({ notes, sticky }: { notes: Note[]; sticky: string | null }) {
  return (
    <div className="pf-toasts" aria-live="polite">
      {sticky && <div className="pf-toast pl-sticky"><span>{sticky}</span></div>}
      {notes.map(t => (
        <div key={t.id} className="pf-toast" style={{ animationDuration: `${t.ms + 400}ms` }}>
          {t.who && <Face m={t.who} size={26} />}
          <span>{t.who && t.text.startsWith(t.who.name) ? <><b>{t.who.name}</b>{t.text.slice(t.who.name.length)}</> : t.text}</span>
        </div>
      ))}
    </div>
  )
}

/** The host's code over the channel, for its friends. */
function CodeCard({ code, relay, hide }: { code: string; relay: string | null; hide: () => void }) {
  // (Hide focused; hidden, Pause gets the focus, as on the TV.)
  const box = useRef<HTMLDivElement>(null)
  useDialogFocus(box, '.pt-pill', '.lv-bar .player-round.big')
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Enter') { e.preventDefault(); hide() } }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [hide])
  return (
    <div ref={box} className="pl-code glass-party" role="dialog" aria-label="Watch party code">
      <span className="pf-eyebrow lamp">WATCH PARTY</span>
      <div className="pt-tiles big" aria-label={`Party code ${code.split('').join(' ')}`} role="img">
        {code.split('').map((c, i) => <span key={i} className="pt-tile" aria-hidden>{c}</span>)}
      </div>
      <p className="pl-line">On their TV: Join party, then this code</p>
      {relay && <p className="pt-relay">Relay: {relay}</p>}
      <button className="pt-pill" onClick={hide}>Hide</button>
    </div>
  )
}

const TONES: Record<Tone, string> = { ok: '#7edfa3', warn: 'var(--lamp)', dim: 'var(--muted)', bad: '#ff8a80' }

/** The party's panel: how many are watching, everyone and their word, Leave or End. */
function Panel({ st, host, close, leave }: { st: State; host: boolean; close: () => void; leave: (close: boolean) => void }) {
  const box = useRef<HTMLElement>(null)
  useDialogFocus(box)
  const [armed, setArmed] = useState<{ at: number; by: Press } | null>(null)
  const pointer = useRef<Press>('Click')
  const asking = !!armed && performance.now() - armed.at < CONFIRM_MS
  useEffect(() => {
    if (!armed) return
    const t = setTimeout(() => setArmed(null), CONFIRM_MS - (performance.now() - armed.at))
    return () => clearTimeout(t)
  }, [armed])
  const people = [...st.members].sort((a, b) => (a.host ? 0 : a.id === st.me ? 1 : a.here ? 2 : 3) - (b.host ? 0 : b.id === st.me ? 1 : b.here ? 2 : 3))
  const press = (e: React.MouseEvent) => {
    const t = performance.now()
    if (!asking) { setArmed({ at: t, by: e.detail === 0 ? 'Press' : pointer.current }); return }
    // (A second press too soon after the first (a double click) isn't a second.)
    if (t - armed!.at < CONFIRM_GAP_MS) return
    leave(false)
    close()
  }
  return (
    <div className="pf-panel-scrim" onClick={close}>
      <aside ref={box} className="pf-panel glass-party" role="dialog" aria-modal="true" aria-label="Watch party" onClick={e => e.stopPropagation()}>
        <button className="player-panel-close" onClick={close} aria-label="Close"><Icon name="act_close" size={18} /></button>
        <span className="pf-eyebrow">WATCH PARTY  ·  {st.code.slice(0, 3)} {st.code.slice(3)}</span>
        <p className="pf-count">{st.members.length} WATCHING</p>
        <div className="pf-people">
          {people.map(m => {
            const [words, tone] = seat(m.host, m.here, m.status)
            return (
              <div key={m.id} className="pf-person">
                <Face m={m} size={26} />
                <div>
                  <p>{m.name}{m.id === st.me && <span className="muted">  · you</span>}</p>
                  <small style={{ color: TONES[tone] }}>{words}</small>
                </div>
              </div>
            )
          })}
        </div>
        <hr />
        <div className="pf-leave">
          <button className={`pt-pill${asking ? ' asking' : ''}`} onPointerDown={e => { pointer.current = e.pointerType === 'mouse' ? 'Click' : 'Tap' }} onClick={press} aria-live="polite">
            {asking ? `${armed!.by} again` : host ? 'End party' : 'Leave party'}
          </button>
          <small className="muted">{asking ? (host ? 'End the party for everyone?' : 'Leave the party?') : host ? 'Ends it for everyone. You keep watching.' : 'You keep watching on your own.'}</small>
        </div>
      </aside>
    </div>
  )
}
