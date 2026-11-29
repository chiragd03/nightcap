import { useEffect, useRef, useState, useSyncExternalStore, type MutableRefObject, type ReactNode } from 'react'
import { focus } from '../focus'
import * as profiles from '../profiles'
import type { State } from '../../../src/party/client'
import { names, seat, watchingLine, type Title, type Tone } from '../../../src/party/live'
import { LiveFollower, type LivePort } from '../../../src/party/liveFollow'
import { cantPlayLine } from '../../../src/party/liveLinks'
import { CHECK_MS } from '../../../src/party/liveSync'
import type { Member } from '../../../src/party/wire'
import * as store from '../party/store'
import './PartyFilm.css'
import './PartyLive.css'

// A live channel's watch party over its player, as the Android TV's (LivePlayerActivity's party parts,
// LivePartyViews): the party's timeline followed every couple of seconds (party/liveFollow.ts), the host's
// code card, the strip where the row was, the notes top left, the Back hint, the party's panel, and the
// screens over the channel: joining, Can't play here and offline.

const NOTE_MS = 4_000
const CONFIRM_MS = 4_000
const CONFIRM_GAP_MS = 400
/** Aligned: the joining screen goes this long after. */
const JOINED_MS = 700

type Note = { id: number; who: Member | null; text: string; ms: number }
export type LiveStage = 'opening' | 'reconnecting' | 'playing' | 'none' | 'offline'

/** What the player asks of the party: its Pause, the Party button, Back with nothing on screen, keys while a
 * card or screen of the party's is up, and (the host) the source it shares. */
export type PartyControl = {
  toggle(): void; openPanel(): void; sharedSrc(): string | null; note(text: string, ms?: number): void
  /** Back with nothing on screen: the first asks (the hint), a second within 4 s leaves. */
  back(): void
  /** A key while the party has something up (the code, the panel, a screen): whether it took it. */
  key(k: string): boolean
  /** Any other key: the Back hint's question is taken back. */
  disarm(): void
  /** The app hidden (its seat says Away, as the TV's onStop), or shown again (lined up, In step). */
  visible(on: boolean): void
}

type Props = {
  port: LivePort
  look: { name: string; logo: string | null; mono: string; hue: number }
  stage: LiveStage
  playing: { url: string; n: number } | null
  host: boolean
  /** The player's controls (name, buttons) are up: the strip shows with them, the notes sit lower. */
  shown: boolean
  titleNow: () => Title | null
  control: MutableRefObject<PartyControl | null>
  setCount: (n: number) => void
  pin: () => void
  /** (A guest) the host's new link or source, followed at once. */
  follow: (t: Title) => void
  /** Try again (Can't play here). */
  retry: () => void
  /** The party over for this TV: it plays on, on its own. */
  over: () => void
  /** The player closes. */
  close: () => void
}

/** The party this TV joined and has been let in to: its joining screen is shown once. */
let joinedCode: string | null = null

const rank = (m: Member, st: State) => (m.host ? 0 : m.id === st.me ? 1 : 2)
const TONES: Record<Tone, string> = { ok: '#7edfa3', warn: 'var(--lamp)', dim: 'var(--muted)', bad: '#ff8a80' }

function Face({ m, size, ring }: { m: Member; size: number; ring?: boolean }) {
  const pic = profiles.avatar(m)
  return (
    <span className={`pf-face${ring ? ' ring' : ''}${m.here ? '' : ' away'}`} style={{ width: `${size}rem`, height: `${size}rem`, backgroundColor: pic.tint }}>
      <img src={profiles.avatarSrc(pic.image)} alt="" />
    </span>
  )
}

export default function PartyLive(p: Props) {
  const snap = useSyncExternalStore(store.subscribe, store.peek)
  const st = snap.state
  const live = !!st && st.ended === null && st.host === p.host
  const props = useRef(p)
  props.current = p
  const f = useRef<LiveFollower | null>(null)
  if (!f.current) f.current = new LiveFollower(p.port, store.filmLink(), { mono: () => performance.now(), titleNow: () => props.current.titleNow() })
  const fo = f.current
  // (With the watch party's debug log on: the live follower, to look at from the console.)
  try { if (localStorage.getItem('nightcap.party.debug') === '1') (window as unknown as Record<string, unknown>).nightcapLive = fo } catch { /* storage blocked */ }
  const hostM = st?.members.find(m => m.host) ?? null
  const hostName = hostM?.name || 'The host'

  // ---------- Notes ----------
  const [notes, setNotes] = useState<Note[]>([])
  const [sticky, setSticky] = useState<string | null>(null)
  const nextId = useRef(0)
  const note = (who: Member | null, text: string, ms = NOTE_MS) => {
    const n = { id: ++nextId.current, who, text, ms }
    // (At most three at once, the oldest going first.)
    setNotes(list => [...list.slice(-2), n])
    setTimeout(() => setNotes(list => list.filter(x => x !== n)), 200 + ms + 400)
  }
  const me = () => st?.members.find(m => m.id === st.me) ?? null

  // ---------- The party's parts ----------
  const [panel, setPanel] = useState(false)
  const [code, setCode] = useState(false)
  const [joining, setJoining] = useState(() => !p.host && !!st && joinedCode !== st.code)
  const [armed, setArmed] = useState<{ at: number; via: 'back' | 'button' } | null>(null)
  const asking = (via: 'back' | 'button') => !!armed && armed.via === via && performance.now() - armed.at < CONFIRM_MS
  useEffect(() => {
    if (!armed) return
    const t = setTimeout(() => setArmed(null), CONFIRM_MS - (performance.now() - armed.at))
    return () => clearTimeout(t)
  }, [armed])
  const leaveNow = (close: boolean) => {
    if (p.host) store.end(); else store.leave()
    if (close) p.close()
  }
  /** End or Leave: the second press within 4 s does it (not one straight after). */
  const press = (via: 'back' | 'button', close: boolean) => {
    const t = performance.now()
    if (!asking(via)) { setArmed({ at: t, via }); return }
    if (t - armed!.at < CONFIRM_GAP_MS) return
    setArmed(null)
    leaveNow(close)
  }
  const stage = p.stage
  const center: 'joining' | 'cant' | 'offline' | null = !live ? null : joining && stage !== 'none' && stage !== 'offline' ? 'joining'
    : stage === 'none' ? 'cant' : stage === 'offline' ? 'offline' : null

  p.control.current = {
    toggle: () => {
      if (fo.togglePause()) { setSticky(null); note(me(), 'Back with everyone', 3_000) }
      else setSticky('Paused just for you · Play takes you back to everyone')
    },
    openPanel: () => setPanel(true),
    sharedSrc: () => fo.shared?.src ?? null,
    note: (text, ms) => note(null, text, ms),
    back: () => press('back', true),
    key: k => {
      if (code) { if (k === 'ok' || k === 'back') setCode(false); return true }
      if (panel) { if (k === 'back') setPanel(false); return k === 'back' }
      if (center === 'joining' && k === 'back') { leaveNow(true); return true }
      // (Can't play here, offline: Back is their Leave (or End), asked first.)
      if (center && k === 'back') { press('button', !p.host); return true }
      return false
    },
    disarm: () => { if (armed?.via === 'back') setArmed(null) },
    visible: on => { if (!live) return; if (!on) fo.away(); else if (props.current.stage === 'playing') fo.alignNow() },
  }

  // (The host's party just started here: its channel goes out, and its code shows.)
  const readied = useRef<string | null>(null)
  useEffect(() => {
    if (!p.host || !live) return
    // (Opened again on its own party: lined up to it, nothing new shared unless its link changed.)
    if (st?.snap && st.snap.title.kind === 'live') { fo.seed(st.snap); return }
    fo.becomeHost()
    readied.current = p.playing?.url ?? null
    setCode(true)
  }, [])

  // The room's news: the host's commands (a guest's), who joined or left, the host away and back.
  const seen = useRef<{ members: Map<string, string> | null; hostHere: boolean }>({ members: null, hostHere: true })
  useEffect(() => {
    if (!st || !live) return
    props.current.setCount(Math.max(1, st.members.length))
    if (!p.host && st.snap) {
      const r = fo.takeSnap(st.snap)
      const t = fo.shared
      if (r.follow && t && props.current.stage !== 'offline') {
        if (r.changedSource) note(hostM, `${hostName} changed the source · your TV did too`)
        props.current.follow(t)
      } else if (r.meta && t) props.current.follow(t)
    }
    const before = seen.current.members
    if (before) {
      for (const m of st.members) if (m.id !== st.me && !before.has(m.id)) note(m, `${m.name} joined`)
      before.forEach((name, id) => { if (!st.members.some(m => m.id === id)) note(null, `${name} left`) })
    }
    if (!st.host && st.hostHere !== seen.current.hostHere) {
      if (st.hostHere) note(hostM, `${hostName} is back`)
      else note(hostM, `${hostName} is away · The party carries on`, 6_000)
    }
    seen.current = { members: new Map(st.members.map(m => [m.id, m.name] as [string, string])), hostHere: st.hostHere }
  }, [st])

  // A stream started: the host shares it when it's new; everyone to the party's moment. (A guest on a link
  // that isn't the host's plays on its own, a few seconds off.)
  useEffect(() => {
    if (!live) return
    if (stage !== 'playing') readied.current = null
    if (stage === 'playing' && p.playing) {
      fo.onFallback = !p.host && !!fo.shared && p.playing.n !== fo.shared.link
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

  // (Out of the player but still in the party, as the TV's onStop: its seat says Away.)
  const liveNow = useRef(live)
  liveNow.current = live
  useEffect(() => () => { if (liveNow.current) fo.away() }, [])

  // Every couple of seconds: the party's timeline.
  useEffect(() => {
    if (!live) return
    const t = setInterval(() => { if (props.current.stage === 'playing') fo.check() }, CHECK_MS)
    return () => clearInterval(t)
  }, [live])

  // The party over for this TV: it plays on, on its own (a guest's, with only Pause).
  const wasLive = useRef(live)
  useEffect(() => {
    if (wasLive.current === live) return
    wasLive.current = live
    if (live) return
    fo.over()
    setSticky(null); setPanel(false); setCode(false); setArmed(null)
    const ended = st?.ended ?? null
    if (ended === 'host') { if (!p.host) note(hostM, `${hostName} ended the party · You keep watching`) }
    else if (ended !== null && ended !== 'left') note(null, 'The watch party has ended · You keep watching')
    if (ended !== null) store.forget()
    // (Still joining, or a guest's that couldn't play: nothing to stay for.)
    if (joining || (!p.host && (stage === 'none' || stage === 'offline'))) return p.close()
    p.over()
  }, [live])

  if (!st || !live) return <Notes notes={notes} sticky={null} low={p.shown} hint={false} />

  // ---------- The screens over the channel ----------
  const others = st.members.filter(m => m.id !== st.me)
  const eyebrow = p.host ? 'YOUR PARTY' : `${hostName.toUpperCase()}'S PARTY`
  const leaveButton = (
    <button className="pl-pill" data-f="" onClick={() => press('button', !p.host)}>{asking('button') ? 'Press OK again' : p.host ? 'End party' : 'Leave party'}</button>
  )
  let screen: ReactNode = null
  if (center === 'joining') {
    screen = (
      <Center look={p.look} dim={false} kind="joining">
        <span className="pf-eyebrow lamp">JOINING {hostName.toUpperCase()}'S PARTY</span>
        <h2 className="pl-head">{p.look.name.toUpperCase()}</h2>
        <p className="pl-tuning">Tuning in…</p>
        <span className="pl-spin" />
        <Faces list={others} line={watchingLine(others.map(m => m.name))} />
        <button className="pl-pill pl-first" data-f="" onClick={() => leaveNow(true)}>Cancel</button>
      </Center>
    )
  } else if (center === 'cant') {
    screen = (
      <Center look={p.look} dim kind="cant">
        <span className="pf-eyebrow lamp">{eyebrow}</span>
        <h2 className="pl-head">CAN'T PLAY HERE</h2>
        <p className="pl-body">{cantPlayLine(p.look.name, hostName, !p.host)}</p>
        <Faces list={others} line={`${st.members.length} watching`} />
        <div className="pl-buttons">
          <button className="pl-pill pl-first" data-f="" onClick={() => p.retry()}>Try again</button>
          {leaveButton}
        </div>
      </Center>
    )
  } else if (center === 'offline') {
    screen = (
      <Center look={null} dim={false} kind="offline">
        <span className="pf-eyebrow lamp">{eyebrow}</span>
        <h2 className="pl-head">YOUR TV IS OFFLINE</h2>
        <p className="pl-body">{"Check the internet. You're still in the party:\nthe channel comes back by itself when the TV is online."}</p>
        <p className="pl-trying">Trying again…</p>
        <div className="pl-buttons pl-first-wrap">{leaveButton}</div>
      </Center>
    )
  }

  // ---------- The strip, where the row was ----------
  const faces = st.members.slice().sort((a, b) => rank(a, st) - rank(b, st))
  const strip = (
    <div className={`pl-strip${p.shown && !center ? ' on' : ''}`}>
      <span className="pf-faces">
        {faces.slice(0, 4).map(m => <Face key={m.id} m={m} size={24} ring />)}
        {faces.length > 4 && <span className="pl-more">+{faces.length - 4}</span>}
      </span>
      <b>{st.members.length} watching</b>
    </div>
  )

  return (
    <>
      {strip}
      <Notes notes={notes} sticky={sticky} low={p.shown} hint={asking('back')} />
      {screen}
      {code && <CodeCard code={st.code} relay={snap.relayUrl} hide={() => setCode(false)} />}
      {panel && <Panel st={st} host={p.host} close={() => setPanel(false)} leave={() => { leaveNow(false); setPanel(false) }} />}
    </>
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

/** A screen over the channel: its logo (or letters) on the channel's colour, then its words. Its first
 * button has the focus. */
function Center({ look, dim, kind, children }: { look: Props['look'] | null; dim: boolean; kind: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => { focus(box.current?.querySelector<HTMLElement>('.pl-first') ?? box.current?.querySelector<HTMLElement>('[data-f]')) }, [kind])
  const hue = look?.hue ?? 0
  return (
    <div ref={box} className="pl-center" data-scope="" style={{ background: `radial-gradient(circle at 50% 42%, hsla(${hue}, 60%, 40%, 0.35) 0, rgba(5, 7, 12, 0.94) 520rem)` }}>
      {look && (
        <span className={`pl-logo${dim ? ' dim' : ''}`} style={{ backgroundColor: `hsl(${hue}, 45%, 28%)` }}>
          {look.logo ? <img src={look.logo} alt="" /> : <b>{look.mono}</b>}
        </span>
      )}
      {children}
    </div>
  )
}

function Notes({ notes, sticky, low, hint }: { notes: Note[]; sticky: string | null; low: boolean; hint: boolean }) {
  return (
    <>
      <div className={`pf-toasts pl-notes${low ? ' low' : ''}`}>
        {sticky && <div className="pf-toast pl-sticky"><span>{sticky}</span></div>}
        {notes.map(t => (
          <div key={t.id} className={`pf-toast${t.who ? ' with-face' : ''}`} style={{ animationDuration: `${200 + t.ms + 400}ms` }}>
            {t.who && <Face m={t.who} size={24} />}
            <span>{t.who && t.text.indexOf(t.who.name) === 0 ? <><b>{t.who.name}</b>{t.text.slice(t.who.name.length)}</> : t.text}</span>
          </div>
        ))}
      </div>
      {hint && <div className="pl-hint"><b>BACK</b><span>Press Back again to leave the party</span></div>}
    </>
  )
}

/** The host's code over the channel, for its friends: Hide focused; OK or Back hides it. */
function CodeCard({ code, relay, hide }: { code: string; relay: string | null; hide: () => void }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => { focus(box.current?.querySelector<HTMLElement>('[data-f]')) }, [])
  return (
    <div className="pl-code-dim" data-scope="" ref={box}>
      <div className="pl-code">
        <span className="pf-eyebrow lamp">WATCH PARTY</span>
        <div className="pl-tiles">
          {code.split('').map((c, i) => <span key={i} className={`pl-tile${i === 3 ? ' gap' : ''}`}>{c}</span>)}
        </div>
        <p className="pl-code-hint">On their TV: Join party, then this code</p>
        {relay && <p className="pl-relay">Relay: {relay}</p>}
        <button className="pl-pill" data-f="" onClick={hide}>Hide</button>
      </div>
    </div>
  )
}

/** The party's panel, top right: how many are watching, everyone and their word, Leave or End (OK twice). */
function Panel({ st, host, close, leave }: { st: State; host: boolean; close: () => void; leave: () => void }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => { focus(box.current?.querySelector<HTMLElement>('[data-f]')) }, [])
  const [, redraw] = useState(0)
  useEffect(() => { const t = setInterval(() => redraw(n => n + 1), 1000); return () => clearInterval(t) }, [])
  const [armed, setArmed] = useState<number | null>(null)
  const asking = armed !== null && performance.now() - armed < CONFIRM_MS
  const people = st.members.slice().sort((a, b) => (a.host ? 0 : a.id === st.me ? 1 : a.here ? 2 : 3) - (b.host ? 0 : b.id === st.me ? 1 : b.here ? 2 : 3))
  const rows: Member[][] = []
  for (let i = 0; i < people.length; i += 2) rows.push(people.slice(i, i + 2))
  const press = () => {
    const t = performance.now()
    if (!asking) { setArmed(t); return }
    // (A second OK too soon after the first (a double press) isn't a second.)
    if (t - armed! < CONFIRM_GAP_MS) return
    leave()
    close()
  }
  return (
    <div ref={box} className="pf-panel" data-scope="">
      <span className="pf-eyebrow">WATCH PARTY  ·  {st.code.slice(0, 3)} {st.code.slice(3)}</span>
      <p className="pf-count">{st.members.length} WATCHING</p>
      <div className="pf-people">
        {rows.map((row, i) => (
          <div key={i} className="pf-people-row">
            {row.map(m => {
              const [words, tone] = seat(m.host, m.here, m.status)
              return (
                <div key={m.id} className="pf-person">
                  <Face m={m} size={26} />
                  <div className="pf-person-words">
                    <p>{m.name}{m.id === st.me && <span className="muted">  · you</span>}</p>
                    <small style={{ color: TONES[tone] }}>{words}</small>
                  </div>
                </div>
              )
            })}
          </div>
        ))}
      </div>
      <i className="pf-rule" />
      <div className="pf-leave">
        <button className="pf-pill" data-f="" onClick={press}>{asking ? 'Press OK again' : host ? 'End party' : 'Leave party'}</button>
        <small className="muted">{asking ? (host ? 'End the party for everyone?' : 'Leave the party?') : host ? 'Ends it for everyone. You keep watching.' : 'You keep watching on your own.'}</small>
      </div>
    </div>
  )
}
