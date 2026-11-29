import { useEffect, useRef, useState } from 'react'
import type { IconName } from '../icons'
import { focus } from '../focus'
import { useIsFront, useKeys, useNav } from '../nav'
import * as profiles from '../profiles'
import type { State } from '../../../src/party/client'
import type { Member } from '../../../src/party/wire'
import { allSet, buttonsOf, codeCard, eventFor, languageName, languageRows, lookOf, seatOrder, standing, stepsOf, tallyOf, titleId,
  type Btn, type Look, type Ring } from '../../../src/party/room'
import { choices } from '../../../src/party/roomCheck'
import * as sounds from '../../../src/party/sounds'
import { partyAudio } from '../../../src/pressed'
import { confirmButton, confirmLine, endedWords } from '../../../src/party/words'
import * as party from '../party/store'
import { openFilm } from '../party/film'
import Aura from '../ui/Aura'
import Icon from '../ui/Icon'
import Sheet from '../ui/Sheet'

// The party room, as the Android TV's (PartyActivity's room, PartySeats): what's picked and this TV's own
// check top left, the code on glass top right, everyone in seats, the live line and tally under them, the
// buttons bottom left. Its words and rules are the shared room.ts (the web's room is the same port).

/** A second OK this soon after the first (a double press) doesn't count. */
const CONFIRM_GAP_MS = 400
/** A first OK on End or Leave waits this long for its second. */
const CONFIRM_MS = 4000
/** An event on the live line ("Sam joined") stays this long. */
const EVENT_MS = 4000
/** Where focus goes when the one it was on is gone (PA:1033). */
const FOCUS_ORDER: Btn['tag'][] = ['start', 'again', 'pick', 'back', 'busy', 'leave']

const text = (v: unknown) => (typeof v === 'string' && v && v !== 'null' ? v : null)

export default function Room() {
  const nav = useNav()
  const front = useIsFront()
  const snap = party.useParty()
  const st = snap.state as State
  const room = party.room
  const [, redraw] = useState(0)
  const now = performance.now()
  // (On screen: in front, and the app shown. The check and the room's sounds only then, as onResume.)
  const [shown, setShown] = useState(() => document.visibilityState === 'visible')
  useEffect(() => {
    const f = () => setShown(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', f)
    return () => document.removeEventListener('visibilitychange', f)
  }, [])
  const resumed = front && shown

  useEffect(() => {
    if (!resumed) return
    room.show()
    const off = party.onRoomChange(() => redraw(n => n + 1))
    return () => { room.hide(); off() }
  }, [room, resumed])
  // (Every time the room is drawn, as the TV's render: the check once per title, the match, the version.)
  useEffect(() => { if (resumed) room.update(st) })

  const pending = room.pending(st)
  const title = pending ?? st.snap?.title ?? null
  const tid = titleId(title)
  const hostM = st.members.find(m => m.host)
  const hostName = hostM?.name || 'the host'
  const started = st.snap?.open === true && !pending
  const mine = room.mine(st)
  const most = snap.maxPeople
  const many = st.members.length + (st.members.length < most ? 1 : 0) > 5

  // Seats, and events for the live line: arrivals, departures, results.
  const seen = useRef<{ first: boolean; looks: Map<string, Look>; names: Map<string, string>; checking: Map<string, number> }>(
    { first: false, looks: new Map(), names: new Map(), checking: new Map() })
  const [event, setEvent] = useState<{ words: string; until: number } | null>(null)
  const order = seatOrder(st, most)
  const looks = new Map(order.map(m => {
    const since = seen.current.checking.get(m.id)
    return [m.id, lookOf(m, tid, started, snap.behindMs, since !== undefined ? Math.floor((now - since) / 1000) : 0)] as const
  }))
  useEffect(() => {
    const was = seen.current
    const say = (words: string) => setEvent({ words, until: performance.now() + EVENT_MS })
    if (was.first) {
      for (const m of order) if (!was.looks.has(m.id) && m.id !== st.me) { say(`${m.name} joined`); if (resumed) sounds.play('join') }
      was.looks.forEach((_, id) => { if (!order.some(m => m.id === id)) { const n = was.names.get(id); if (n) say(`${n} left`) } })
      for (const m of order) {
        const before = was.looks.get(m.id), after = looks.get(m.id)!
        if (!before) continue
        if (m.id !== st.me && before.ring === 'spin' && after.ring !== 'spin') { const w = eventFor(m, after); if (w) say(w) }
        if (before.words !== 'Away' && after.words === 'Away' && m.id !== st.me) say(`${m.name} stepped away`)
      }
    }
    // (How long each has been checking: their seat counts the seconds after a while.)
    for (const m of order) {
      if (m.status?.title === tid && m.status?.copy === 'checking') { if (!was.checking.has(m.id)) was.checking.set(m.id, performance.now()) }
      else was.checking.delete(m.id)
    }
    seen.current = { first: true, looks, names: new Map(order.map(m => [m.id, m.name] as [string, string])), checking: was.checking }
  })

  // End or Leave, OK once: a second OK within 4 s does it (not one straight after); moving off it takes it back.
  const [confirm, setConfirm] = useState<number | null>(null)
  const asking = confirm !== null && now - confirm < CONFIRM_MS
  const leavePress = () => {
    const t = performance.now()
    if (confirm !== null && t - confirm < CONFIRM_MS) {
      if (t - confirm < CONFIRM_GAP_MS) return
      setConfirm(null)
      if (st.host) party.end(); else party.leave()
      return
    }
    setConfirm(t)
  }

  // This TV's check, step by step, and its verdict.
  const steps = stepsOf({ st, mine, hostName, started, secs: room.checkStartedAt > 0 ? Math.floor((now - room.checkStartedAt) / 1000) : 0,
    freshDone: now - room.checkDoneAt < 1_500, freshShared: room.sharedAt > 0 && now - room.sharedAt < 1_500, ownDiffers: room.ownDiffers })

  // (Seconds counting, an event fading, a confirm lapsing, a check's ticks: drawn again while any shows.)
  const spinning = Array.from(looks.values()).some(l => l.ring === 'spin')
  const ticks = now - room.checkDoneAt < 1_600 || (room.sharedAt > 0 && now - room.sharedAt < 1_600)
  const checkingHere = mine !== null && mine.found === null && !mine.failed
  useEffect(() => {
    if (!resumed) return
    if (!spinning && !asking && !(event && event.until > now) && !ticks && !checkingHere) return
    const t = setTimeout(() => redraw(n => n + 1), ticks ? 400 : 1000)
    return () => clearTimeout(t)
  })

  // Everyone set, for the first time with this title: one chime on the host's TV, and Start swells.
  const chimedFor = useRef<string | null>(null)
  const othersHere = st.members.filter(m => !m.host && m.here)
  const [glow, setGlow] = useState(false)
  useEffect(() => {
    if (!st.host || started || st.ended !== null || othersHere.length === 0 || !allSet(st) || chimedFor.current === tid) return
    chimedFor.current = tid
    if (resumed) sounds.play('ready')
    setGlow(true)
  })
  useEffect(() => {
    if (!glow) return
    const t = setTimeout(() => setGlow(false), 300)
    return () => clearTimeout(t)
  }, [glow])

  // The language sheet: each language the homes have, with how many homes here have it.
  const [langSheet, setLangSheet] = useState(false)
  const languages = room.languagesFor(st)
  const partyLanguage = room.version?.pick.language ?? ''

  // The party's film: Start (the host), "Back to the film" / "Watch with the party", and by itself on a
  // guest's TV when the host starts (once per start; not while Leave asks for its second OK, not when this
  // TV's Nightcap has nothing for it, not before its own match).
  const open = (t: Record<string, unknown> | null | undefined) => {
    const id = titleId(t)
    if (!t || !id || !party.film.open(id)) return
    openFilm(nav, t)
  }
  useEffect(() => {
    const s = st.snap
    if (!resumed || st.host || st.ended !== null || !s || !(s.open || s.playing) || asking) return
    if (mine?.empty || mine?.found?.copy === 'none') return
    if (s.pick && (mine === null || (mine.found === null && !mine.failed))) return
    if (party.film.openedFor === titleId(s.title)) return
    open(s.title)
  })

  const eventNow = event && event.until > now ? event.words : null
  const line = st.ended !== null ? endedWords(st.ended, st.host, hostName, most, snap.lifeMs)
    : st.link === 'connecting' ? 'Connecting to the party…'
    : st.link !== 'connected' ? 'Reconnecting to the party…'
    : asking ? confirmLine('remote', st.host)
    : eventNow ?? standing({ st, looks, tid, hostName, started, mine })

  // The tally: everyone but the host, as their seats go.
  const counted = tid === null || st.ended !== null ? [] : st.members.filter(m => !m.host && looks.has(m.id)).map(m => ({ m, look: looks.get(m.id)! }))

  const card = codeCard(st, started, most)
  const tint = hostM ? profiles.avatar(hostM).tint : '#f6b73c'
  const art = text(title?.art)
  const poster = text(title?.poster)
  const meta = text(title?.episode) ?? text(title?.facts)
  const watching = !pending && text(st.snap?.pick?.language)
  const seats: (Member | number)[] = [...order, ...(order.length < most ? [most - order.length] : [])]
  // (Up to 5 in one row; more shared evenly over two, 6 as 3 + 3.)
  const perRow = seats.length <= 5 ? 5 : Math.ceil(seats.length / 2)
  const rows = [seats.slice(0, perRow), seats.slice(perRow)].filter(r => r.length)
  const leaveLabel = asking ? confirmButton('remote', st.host) : st.host ? 'End party' : 'Leave party'
  // (Start's words: everyone has a good match, still finding one for a while, then the best found.)
  const matching = { quality: room.wantQuality(), waitedMs: now - room.checkStartedAt, goodMatchMs: party.goodMatchMs() }
  const buttons = buttonsOf({ st, title, started, mine, hostName, leave: leaveLabel, langs: languages ? Array.from(languages.keys()).filter(Boolean).length : 0,
    language: partyLanguage, hostsOwn: choices.hostsOwn, ownDiffers: room.ownDiffers, matching })
  // (Its words change once that wait is over: drawn again then, once a check.)
  const goodMatchLeft = st.host ? matching.goodMatchMs - matching.waitedMs : 0
  useEffect(() => {
    if (goodMatchLeft <= 0) return
    const t = setTimeout(() => redraw(n => n + 1), goodMatchLeft + 100)
    return () => clearTimeout(t)
  }, [room.checkStartedAt, st.host])

  // Focus (PA:1012-1039): kept on the same button as they change; a new Start takes it (from nowhere, a
  // button that does nothing, Start, or Leave not asking); else the first of start, again, pick, back, busy,
  // leave. Under the language sheet: given once it closes.
  const row = useRef<HTMLDivElement>(null)
  const startShown = useRef(false)
  const lastTag = useRef<string | null>(null)
  const afterSheet = useRef<string | null>(null)
  const sig = buttons.map(b => `${b.tag}:${b.label}:${b.act !== null}`).join('|')
  const sigWas = useRef('')
  const byTag = (t: string) => row.current?.querySelector<HTMLElement>(`[data-tag="${t}"]`) ?? null
  useEffect(() => {
    if (sig === sigWas.current) return
    sigWas.current = sig
    const at = document.activeElement as HTMLElement | null
    const focused = langSheet ? afterSheet.current ?? lastTag.current : at && row.current?.contains(at) ? at.dataset.tag ?? null : null
    const hasStart = buttons.some(b => b.tag === 'start' && b.act !== null)
    const has = (t: string | null) => t !== null && buttons.some(b => b.tag === t)
    const want = hasStart && !startShown.current && (focused === null || focused === 'busy' || focused === 'start' || focused === 'leave') && !asking ? 'start'
      : has(focused) ? focused
      : FOCUS_ORDER.find(t => has(t)) ?? null
    startShown.current = hasStart
    if (langSheet) afterSheet.current = want
    else if (want && (!at || at.dataset.tag !== want)) focus(byTag(want))
  })
  const closeSheet = () => {
    setLangSheet(false)
    const want = afterSheet.current
    afterSheet.current = null
    if (want) setTimeout(() => focus(byTag(want)), 0)
  }

  const press = (b: Btn) => {
    // (A room button is a party press: the party's sound may start, or wake, inside it.)
    partyAudio()
    switch (b.act) {
      case 'start': if (room.start(st)) open(st.snap?.title); break
      case 'film': open(st.snap?.title); break
      case 'again': room.run(st); break
      // (Home, everything over it closed: HomeActivity is singleTask.)
      case 'pick': nav.popToRoot(); break
      // (Forgotten: the screen closes, Party.tsx.)
      case 'back': party.forget(); break
      case 'lang': afterSheet.current = 'lang'; setLangSheet(true); break
      case 'own': room.toggleOwn(); break
      case 'leave': leavePress(); break
    }
  }
  useKeys(key => {
    // (Back leaves the room, not the party.)
    if (key === 'back') { nav.pop(); return true }
  })

  return (
    <div className={`pt pt-room${many ? ' many' : ''}${resumed ? '' : ' resting'}`}>
      <Aura tint={tint} />
      <Backdrop url={art} />
      <div className="pt-scrim" aria-hidden />
      <div className="pt-floor" aria-hidden />
      <div className="pt-column">
        <span className="pt-eyebrow lamp"><i className="pt-dot" />WATCH PARTY  ·  {st.host ? "YOU'RE HOSTING" : `${hostName.toUpperCase()}'S PARTY`}</span>
        <div className="pt-title-row">
          {poster && <img className="pt-poster" src={poster} alt="" />}
          <div className="pt-info">
            <h1 className="pt-title">{(text(title?.name) ?? 'Nothing picked yet').toUpperCase()}</h1>
            {meta && !many && <p className="pt-meta">{meta}</p>}
            {watching && <p className="pt-watching"><span className="pt-eyebrow">WATCHING IN</span><b>{languageName(watching)}</b></p>}
            {!many && steps.steps.length > 0 && (
              <div className="pt-steps">
                {steps.heading && <span className="pt-eyebrow pt-steps-head">{steps.heading}</span>}
                {steps.steps.map((s, i) => (
                  <p key={i} className={`pt-step ${s.state}`}>
                    {s.state === 'now' ? <RingMark ring="spin" color="rgba(238, 241, 247, 0.9)" size={13} stroke={3} />
                      : s.state === 'done' ? <span className="pt-step-mark"><Icon name="party_check" size={13} /></span>
                      : <i className="pt-step-dot" />}
                    <span>{s.words}</span>
                  </p>
                ))}
              </div>
            )}
            {steps.verdict && <p className="pt-verdict" style={{ color: steps.verdict.color }}><Icon name={steps.verdict.icon as IconName} size={14} />{steps.verdict.head}</p>}
            {steps.verdict?.sub && !many && <p className="pt-verdict-sub">{steps.verdict.sub}</p>}
          </div>
        </div>
        <div className="pt-seats">
          {rows.map((r, i) => (
            <div key={i} className="pt-seat-row">
              {r.map(s => typeof s === 'number'
                ? <Ghost key="ghost" free={s} many={many} />
                : <Seat key={s.id} m={s} you={s.id === st.me} look={looks.get(s.id)!} arrive={order.length > 1} many={many} />)}
            </div>
          ))}
        </div>
        <div className="pt-status">
          <p className={`pt-line${st.ended !== null ? ' ended' : ''}`} role="status">{line}</p>
          {counted.length > 0 && (
            <>
              <p className="pt-tally">{tallyOf(counted.map(c => c.look))}</p>
              <div className="pt-tally-bar" aria-hidden>
                {counted.map(({ m, look }) => <span key={m.id} className={`pt-seg ${segment(look.ring)}`} style={segment(look.ring) === 'on' ? { background: look.color } : undefined} />)}
              </div>
            </>
          )}
        </div>
        <span className="pt-grow" />
        <div ref={row} className="pt-buttons">
          {buttons.map(b => (
            // (One that does nothing yet ("Checking your Nightcap…") still takes focus: a visible, harmless place to
            // rest, so a stray OK never lands on End or Leave.)
            <button key={b.tag} data-f="" data-tag={b.tag}
              className={`pt-pill${b.act === null ? ' dim' : ''}${b.tag === 'start' ? ' start' : ''}${b.tag === 'start' && glow ? ' glow' : ''}`}
              onFocus={() => { lastTag.current = b.tag }}
              onBlur={b.tag === 'leave' ? () => { if (confirm !== null) setConfirm(null) } : undefined}
              onClick={() => { if (b.act !== null) press(b) }}>{b.label}</button>
          ))}
        </div>
      </div>
      <div className={`pt-codecard room${card.small ? ' small' : ''}`}>
        <span className="pt-eyebrow soft">PARTY CODE</span>
        <div className="pt-tiles">
          {st.code.split('').map((c, i) => <span key={i} className={`pt-tile${i === 3 ? ' gap' : ''}`}>{c}</span>)}
        </div>
        <p className="pt-note">{card.hint}</p>
        {snap.relayUrl && <p className="pt-relay">Relay: {snap.relayUrl}</p>}
      </div>
      {langSheet && languages && (
        <Sheet title="Party language" subtitle="Pick it before Start." onClose={closeSheet}
          choices={languageRows(languages, partyLanguage, st.members.filter(m => m.here).length).map(r => ({
            icon: r.chosen ? 'party_check' : 'pl_audio', label: r.label, run: () => { partyAudio(); room.setLanguage(r.code) } }))} />
      )}
    </div>
  )
}

/** The tally bar's segment for a seat: checking breathes, away is outlined, a plain seat faint. */
const segment = (r: Ring) => (r === 'spin' ? 'spin' : r === 'dashed' ? 'dashed' : r === 'plain' ? 'plain' : 'on')

/** The film's own picture behind the room: fades in once it's loaded (600 ms), drifts very slowly. */
function Backdrop({ url }: { url: string | null }) {
  const [loaded, setLoaded] = useState<string | null>(null)
  if (!url) return null
  return <img key={url} className={`pt-art${loaded === url ? ' in' : ''}`} src={url} alt="" aria-hidden onLoad={() => setLoaded(url)} />
}

/** The ring round a seat (PartySeats' RingView), as SVG in dp: checking, an arc going round; a result, the ring
 * closing into its shape (whole; a gap at the top for "may go out of step"; dashed for unknown or away). */
function RingMark({ ring, color, size, stroke = 3, ghost = false }: { ring: Ring | 'ghost'; color: string; size: number; stroke?: number; ghost?: boolean }) {
  const r = (size - stroke) / 2, c = 2 * Math.PI * r
  // (From checking to a result: the arc sweeps closed into it, once.)
  const was = useRef(ring)
  const sweep = was.current === 'spin' && ring !== 'spin'
  was.current = ring
  const mid = size / 2
  const kind = ghost ? 'ghost' : ring
  if (ring === 'spin') {
    return (
      <svg className="pt-ring spin" width={`${size}rem`} height={`${size}rem`} viewBox={`0 0 ${size} ${size}`} aria-hidden>
        <circle cx={mid} cy={mid} r={r} fill="none" stroke="rgba(255, 255, 255, 0.1)" strokeWidth={stroke} />
        <circle cx={mid} cy={mid} r={r} fill="none" stroke={color} strokeWidth={stroke} strokeLinecap="round" strokeDasharray={`${c / 4} ${c}`}
          transform={`rotate(-90 ${mid} ${mid})`} />
      </svg>
    )
  }
  const dashed = ring === 'dashed' || ghost
  const arc = ring === 'warn' ? (c * 300) / 360 : c
  return (
    <svg className={`pt-ring ${kind}`} width={`${size}rem`} height={`${size}rem`} viewBox={`0 0 ${size} ${size}`} aria-hidden>
      <circle ref={sweep ? swept(arc) : undefined} cx={mid} cy={mid} r={r} fill="none" stroke={color} strokeWidth={stroke}
        strokeLinecap={dashed ? 'butt' : 'round'} strokeDasharray={dashed ? '5 5' : `${arc} ${c}`} transform={`rotate(${ring === 'warn' ? -60 : -90} ${mid} ${mid})`} />
    </svg>
  )
}

/** The arc sweeping closed (a quarter of it drawn, to all of it, 300 ms). */
const swept = (arc: number) => (el: SVGCircleElement | null) => {
  if (el && typeof el.animate === 'function') el.animate([{ strokeDashoffset: `${arc * 0.75}` }, { strokeDashoffset: '0' }], { duration: 300 })
}

/** A seat's disc: 80 dp (60 when many), in a frame 14 dp wider for its ring. */
const discOf = (many: boolean) => (many ? 60 : 80)

function Seat({ m, you, look, arrive, many }: { m: Member; you: boolean; look: Look; arrive: boolean; many: boolean }) {
  const pic = profiles.avatar(m)
  // (Arrives: grows in with a small overshoot, when it isn't the only seat.)
  const [grow] = useState(arrive)
  return (
    <div className={`pt-seat${m.here ? '' : ' away'}`}>
      <span className={`pt-frame${grow ? ' arrive' : ''}`}>
        <RingMark ring={look.ring} color={look.color} size={discOf(many) + 14} />
        <span className="pt-disc" style={{ backgroundColor: pic.tint }}><img src={profiles.avatarSrc(pic.image)} alt="" /></span>
        {m.host && <span className="pt-crown"><Icon name="party_crown" size={many ? 10 : 14} /></span>}
      </span>
      <span className="pt-name">{m.name}{you && <span className="pt-you"> · you</span>}</span>
      <span className="pt-seat-status" style={{ color: look.color }}>{look.icon && <Icon name={look.icon as IconName} size={12} />}{look.words}</span>
    </div>
  )
}

function Ghost({ free, many }: { free: number; many: boolean }) {
  return (
    <div className="pt-seat ghost">
      <span className="pt-frame">
        <RingMark ring="dashed" ghost color="rgba(255, 255, 255, 0.3)" size={discOf(many) + 14} />
        <span className="pt-disc plus"><Icon name="party_plus" size={discOf(many) * 0.32} /></span>
      </span>
      <span className="pt-name">Room for {free} more</span>
    </div>
  )
}
