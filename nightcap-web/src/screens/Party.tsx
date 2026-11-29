import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent } from 'react'
import { Navigate, useNavigate } from 'react-router-dom'
import Icon from '../components/Icon'
import Menu from '../components/Menu'
import Problem from '../components/Problem'
import Waiting from '../components/Waiting'
import { avatarOf, avatarSrc } from '../avatars'
import type { IconName } from '../icons'
import { isChunkError } from '../appUpdate'
import { pathPart } from '../pathPart'
import { loadParty } from '../party/lite'
import { PartyError } from '../party/relayHttp'
import * as party from '../party/store'
import type { State } from '../party/client'
import { isLive, type Member } from '../party/wire'
import { allSet, buttonsOf, codeCard, eventFor, languageName, languageRows, lookOf, seatOrder, standing, stepsOf, tallyOf, titleId, type Btn, type Look } from '../party/room'
import { choices } from '../party/roomCheck'
import * as sounds from '../party/sounds'
import { closeAudio, partyAudio } from '../pressed'
import { ALL_DIGITS, codeAfter, type Edit, confirmButton, confirmLine, ELSEWHERE, endedWords, JOIN_HINT, JOINING, joinProblemWords, TYPE_OR_PASTE, type Press } from '../party/words'
import './Party.css'

// The watch party's own page (the TV's party screen, PartyActivity): joining with a 6-digit code, and
// the party room: the code, what's picked, who's here, and Leave (End for the host). Another tab
// holding the party: only that, said.

/** A second press this soon after the first (a double click) doesn't count. */
const CONFIRM_GAP_MS = 400
/** A first press of End or Leave waits this long for its second. */
const CONFIRM_MS = 4000
/** An event on the room's line ("Sam joined") stays this long. */
const EVENT_MS = 4000

export default function Party() {
  const [failed, setFailed] = useState<unknown>()
  const [loaded, setLoaded] = useState(false)
  useEffect(() => { loadParty().then(() => setLoaded(true), setFailed) }, [])
  if (failed) {
    return <Problem words={isChunkError(failed) ? 'Nightcap was updated. Reload to keep watching together.' : 'Something went wrong. Try again in a moment.'}
      retry={() => location.reload()} back />
  }
  return loaded ? <PartyPage /> : <Waiting after={300} />
}

function PartyPage() {
  const snap = party.useParty()
  if (!snap.ready) return <Waiting after={300} />
  if (snap.where === 'elsewhere') return <div className="pt pt-elsewhere"><p className="pt-sub">{ELSEWHERE}</p></div>
  // (A live channel's party has no room: straight to its player, a friend's or the host's own, as on a TV.)
  const st = snap.state
  if (st && !snap.joining && st.ended === null && isLive(st.snap?.title)) {
    const src = st.snap!.title.src
    if (!st.host) return <Navigate to="/live/party" replace />
    if (typeof src === 'string' && src) return <Navigate to={`/live/watch/${encodeURIComponent(src)}`} replace state={party.liveHost.card ? { card: party.liveHost.card } : undefined} />
  }
  // (Joined, and waiting for the room's welcome: still the code screen, saying so.)
  if (snap.state && !snap.joining) return <Room snap={snap} />
  return <Join awaiting={snap.joining && !!snap.state} />
}

// ---------- Joining ----------

function Join({ awaiting }: { awaiting: boolean }) {
  const navigate = useNavigate()
  const [digits, setDigits] = useState('')
  const [note, setNote] = useState(JOIN_HINT)
  const [joining, setJoining] = useState(false)
  /** The code shown didn't work: a digit typed now starts a new one. */
  const failedCode = useRef(false)
  const input = useRef<HTMLInputElement>(null)
  const busy = joining || awaiting

  const tryJoin = useCallback((code: string) => {
    if (code.length < 6) return
    // (This press is the party's: its sound may start now, inside it, as WebKit requires.)
    partyAudio()
    setJoining(true)
    setNote(JOINING)
    party.join(code).then(() => setJoining(false), e => {
      setJoining(false)
      // (The digits stay: one wrong digit is fixed, not all six typed again. Or a digit typed starts a new code.)
      failedCode.current = true
      if (!party.peek().state || party.peek().state?.ended !== null) closeAudio()
      setNote(joinProblemWords(e instanceof PartyError ? e.problem : 'OFFLINE'))
    })
  }, [])

  /** The code as typed, pasted or pressed: the sixth digit joins. */
  const change = (edit: Edit) => {
    if (busy) return
    const next = codeAfter(digits, failedCode.current, edit)
    failedCode.current = false
    setNote(JOIN_HINT)
    setDigits(next.code)
    if (next.join) tryJoin(next.code)
  }
  const press = (key: string) => {
    if (busy) return
    if (key === 'Delete') return change({ value: digits.slice(0, -1) })
    if (key === 'Join') return digits.length < 6 ? setNote(ALL_DIGITS) : tryJoin(digits)
    change({ key })
  }

  // Esc while joining calls it off and leaves the page (the page's own leaving does the rest).
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !busy) return
      if ((window.history.state?.idx ?? 0) > 0) navigate(-1)
      else navigate('/', { replace: true })
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [busy, navigate])
  // (Leaving the page while joining: that join is for nobody; a party joined but not let in yet is
  // left, never stayed in unseen.)
  useEffect(() => () => {
    const { state: s, joining } = party.peek()
    if (!joining) return
    party.cancelJoin()
    if (s && s.ended === null) { party.leave(); party.forget() }
    closeAudio()
  }, [])
  useEffect(() => { input.current?.focus({ preventScroll: true }) }, [])

  return (
    <div className="pt pt-join" style={{ '--aura': 'var(--lamp)' } as CSSProperties}>
      <div className="pt-aura" aria-hidden />
      <div className="pt-head">
        <span className="pt-eyebrow"><i aria-hidden />WATCH PARTY  ·  JOIN</span>
        <h1 className="pt-title">JOIN A PARTY</h1>
        <p className="pt-sub">Ask the host for their 6-digit code.</p>
      </div>
      <div className="pt-card glass-party pt-join-card">
        <span className="eyebrow">Party code</span>
        <label className="pt-tiles big">
          <input ref={input} className="pt-code-input" inputMode="numeric" autoComplete="off" aria-label="Party code" value={digits}
            disabled={busy} aria-describedby="pt-note"
            onChange={e => change({ value: e.target.value })}
            onPaste={e => { e.preventDefault(); change({ paste: e.clipboardData.getData('text') }) }} onKeyDown={e => { if (e.key === 'Enter') press('Join') }} />
          {Array.from({ length: 6 }, (_, i) => (
            <span key={i} className={`pt-tile${i === digits.length && !busy ? ' next' : ''}`} aria-hidden>{digits[i] ?? ''}</span>
          ))}
        </label>
        <p className="pt-note" id="pt-note" aria-live="polite">{awaiting ? JOINING : note}</p>
      </div>
      <div className="pt-keys">
        <div className="pt-pad">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9', 'Delete', '0', 'Join'].map(k => (
            <button key={k} type="button" className="pt-pill" disabled={busy} onClick={() => press(k)}>{k}</button>
          ))}
        </div>
        <span className="pt-keys-hint">{TYPE_OR_PASTE}</span>
      </div>
    </div>
  )
}

// ---------- The party room ----------

const text = (v: unknown) => (typeof v === 'string' && v && v !== 'null' ? v : null)
/** The tally bar's segment for a seat: checking breathes, away is outlined, a plain seat faint. */
const segment = (l: Look) => (l.ring === 'spin' ? 'spin' : l.ring === 'dashed' ? 'dashed' : l.ring === 'plain' ? 'plain' : 'on')

function Room({ snap }: { snap: ReturnType<typeof party.useParty> }) {
  const navigate = useNavigate()
  const st = snap.state as State
  const room = party.room
  const [, redraw] = useState(0)
  const now = performance.now()

  // The check (D14: only while this room is on screen): its answer, and the host's version, redraw.
  useEffect(() => {
    room.show()
    const off = party.onRoomChange(() => redraw(n => n + 1))
    return () => { room.hide(); off() }
  }, [room])
  // (Every time the room is drawn, as the TV's render: the check once per title, the match, the version.)
  useEffect(() => { room.update(st) })

  const pending = room.pending(st)
  const title = pending ?? st.snap?.title ?? null
  const tid = titleId(title)
  const hostM = st.members.find(m => m.host)
  const hostName = hostM?.name || 'the host'
  // (Not started until the room has the host's pick.)
  const started = st.snap?.open === true && !pending
  const mine = room.mine(st)
  const most = snap.maxPeople

  // Seats, and events for the room's line: arrivals, departures, results (as the TV says them).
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
      for (const m of order) if (!was.looks.has(m.id) && m.id !== st.me) { say(`${m.name} joined`); sounds.play('join') }
      for (const [id] of was.looks) if (!order.some(m => m.id === id)) { const n = was.names.get(id); if (n) say(`${n} left`) }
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
    seen.current = { first: true, looks, names: new Map(order.map(m => [m.id, m.name])), checking: was.checking }
  })

  // End or Leave, pressed once: a second press within a few seconds does it (not one straight after).
  const [confirm, setConfirm] = useState<{ at: number; by: Press } | null>(null)
  const pointer = useRef<Press>('mouse')
  const asking = !!confirm && now - confirm.at < CONFIRM_MS
  const leaveClick = (e: MouseEvent) => {
    const t = performance.now()
    if (asking) {
      if (t - confirm!.at < CONFIRM_GAP_MS) return
      setConfirm(null)
      if (st.host) party.end(); else party.leave()
      return
    }
    // (What made the press says what to ask for: a click, a tap, or a key.)
    setConfirm({ at: t, by: e.detail === 0 ? 'key' : pointer.current })
  }
  const notePointer = (e: PointerEvent) => { pointer.current = e.pointerType === 'touch' || e.pointerType === 'pen' ? 'touch' : 'mouse' }

  // This browser's check, step by step, and its verdict.
  const many = st.members.length + (st.members.length < most ? 1 : 0) > 5
  const steps = stepsOf({ st, mine, hostName, started, secs: room.checkStartedAt > 0 ? Math.floor((now - room.checkStartedAt) / 1000) : 0,
    freshDone: now - room.checkDoneAt < 1_500, freshShared: room.sharedAt > 0 && now - room.sharedAt < 1_500, ownDiffers: room.ownDiffers })

  // (Seconds counting, an event fading, a confirm lapsing, a check's ticks: drawn again while any shows.)
  const spinning = [...looks.values()].some(l => l.ring === 'spin')
  const ticks = now - room.checkDoneAt < 1_600 || (room.sharedAt > 0 && now - room.sharedAt < 1_600)
  const checkingHere = mine !== null && mine.found === null && !mine.failed
  useEffect(() => {
    if (!spinning && !asking && !(event && event.until > now) && !ticks && !checkingHere) return
    const t = setTimeout(() => redraw(n => n + 1), ticks ? 400 : 1000)
    return () => clearTimeout(t)
  })

  // A hidden "Copy log" for bug reports: d, with the debug log on.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'd' || e.ctrlKey || e.metaKey || (e.target as HTMLElement)?.tagName === 'INPUT') return
      const log = party.debugLog()
      if (log) navigator.clipboard?.writeText(log).catch(() => {})
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [])

  // Everyone set, for the first time with this title: one chime on the host's, and Start glows.
  const chimedFor = useRef<string | null>(null)
  const othersHere = st.members.filter(m => !m.host && m.here)
  const [glow, setGlow] = useState(false)
  useEffect(() => {
    if (!st.host || started || st.ended !== null || othersHere.length === 0 || !allSet(st) || chimedFor.current === tid) return
    chimedFor.current = tid
    sounds.play('ready')
    setGlow(true)
  })
  // (The swell goes back once it has grown: 300 ms out, 300 ms back, as the TV's.)
  useEffect(() => {
    if (!glow) return
    const t = setTimeout(() => setGlow(false), 300)
    return () => clearTimeout(t)
  }, [glow])

  // The language sheet: each language the homes have, with how many homes here have it.
  const [langSheet, setLangSheet] = useState(false)
  const closeLang = useCallback(() => setLangSheet(false), [])
  const languages = room.languagesFor(st)
  const partyLanguage = room.version?.pick.language ?? ''

  // The party's film: opened by Start (the host), "Back to the film" / "Watch with the party", and by
  // itself on a member's browser when the host starts (once per start; not while Leave asks to be
  // pressed again, not when this browser has nothing for it, not before its own match), as on a TV.
  const openFilm = (t: Record<string, unknown> | null | undefined) => {
    const id = titleId(t)
    if (!t || !id || !party.film.open(id)) return
    const type = text(t.type) ?? (id.includes(':') ? 'series' : 'movie')
    // (Its Back returns to this room's own entry, not a new one: fromRoom.)
    navigate(`/watch/${pathPart(type)}/${pathPart(id)}`, { state: { party: true, fromRoom: true, art: text(t.art) ?? undefined } })
  }
  useEffect(() => {
    const s = st.snap
    if (st.host || st.ended !== null || !s || !(s.open || s.playing) || asking) return
    if (mine?.empty || mine?.found?.copy === 'none') return
    if (s.pick && (mine === null || (mine.found === null && !mine.failed))) return
    if (party.film.openedFor === titleId(s.title)) return
    openFilm(s.title)
  })

  const back = () => {
    party.forget()
    if ((window.history.state?.idx ?? 0) > 0) navigate(-1)
    else navigate('/', { replace: true })
  }

  const eventNow = event && event.until > now ? event.words : null
  const line = st.ended !== null ? endedWords(st.ended, st.host, hostName, most, snap.lifeMs)
    : st.link === 'connecting' ? 'Connecting to the party…'
    : st.link !== 'connected' ? 'Reconnecting to the party…'
    : asking ? confirmLine(confirm!.by, st.host)
    : eventNow ?? standing({ st, looks, tid, hostName, started, mine })

  // The tally: everyone but the host, as their seats go.
  const counted = tid === null || st.ended !== null ? [] : st.members.filter(m => !m.host && looks.has(m.id)).map(m => ({ m, look: looks.get(m.id)! }))

  const card = codeCard(st, started, most)
  const tint = hostM ? avatarOf(hostM.avatar, hostM.id).tint : 'var(--lamp)'
  const art = text(title?.art)
  const poster = text(title?.poster)
  const meta = text(title?.episode) ?? text(title?.facts)
  const watching = !pending && text(st.snap?.pick?.language)
  const seats: (Member | number)[] = [...order, ...(order.length < most ? [most - order.length] : [])]
  const perRow = seats.length <= 5 ? 5 : Math.ceil(seats.length / 2)
  const rows = [seats.slice(0, perRow), seats.slice(perRow)].filter(r => r.length)
  const leaveLabel = asking ? confirmButton(confirm!.by, st.host) : st.host ? 'End party' : 'Leave party'
  // (Start's words: everyone has a good match, still finding one for a while, then the best found.)
  const matching = { quality: room.wantQuality(), waitedMs: now - room.checkStartedAt, goodMatchMs: party.goodMatchMs() }
  const buttons = buttonsOf({ st, title, started, mine, hostName, leave: leaveLabel, langs: languages ? [...languages.keys()].filter(Boolean).length : 0,
    language: partyLanguage, hostsOwn: choices.hostsOwn, ownDiffers: room.ownDiffers, matching })
  // (Its words change once that wait is over: drawn again then, once a check.)
  const goodMatchLeft = st.host ? matching.goodMatchMs - matching.waitedMs : 0
  useEffect(() => {
    if (goodMatchLeft <= 0) return
    const t = setTimeout(() => redraw(n => n + 1), goodMatchLeft + 100)
    return () => clearTimeout(t)
  }, [room.checkStartedAt, st.host])

  // A new Start takes focus (from nowhere in particular, a button that did nothing, or Leave not asking).
  const startShown = useRef(false)
  const startButton = useRef<HTMLButtonElement>(null)
  const hasStart = buttons.some(b => b.tag === 'start' && b.act === 'start')
  useEffect(() => {
    if (hasStart && !startShown.current && !asking && !langSheet) {
      const at = document.activeElement
      if (!at || at === document.body || (at as HTMLElement).dataset?.tag === 'leave') startButton.current?.focus({ preventScroll: true })
    }
    startShown.current = hasStart
  })

  const press = (b: Btn) => {
    // (A room button is a party press: the party's sound may start, or wake, inside it.)
    partyAudio()
    switch (b.act) {
      case 'start': if (room.start(st)) openFilm(st.snap?.title); break
      case 'film': openFilm(st.snap?.title); break
      case 'again': room.run(st); break
      case 'pick': navigate('/'); break
      case 'back': back(); break
      case 'lang': setLangSheet(true); break
      case 'own': room.toggleOwn(); break
    }
  }

  return (
    <div className={`pt pt-room${many ? ' many' : ''}`} style={{ '--aura': tint } as CSSProperties}>
      <div className="pt-aura" aria-hidden />
      {art && <img key={art} className="pt-art" src={art} alt="" aria-hidden />}
      <div className="pt-head">
        <span className="pt-eyebrow"><i aria-hidden />WATCH PARTY  ·  {st.host ? "YOU'RE HOSTING" : `${hostName.toUpperCase()}'S PARTY`}</span>
        <div className="pt-title-row">
          {poster && <img className="pt-poster" src={poster} alt="" />}
          <div className="pt-info">
            <h1 className="pt-title">{(text(title?.name) ?? 'Nothing picked yet').toUpperCase()}</h1>
            {meta && !many && <p className="pt-sub">{meta}</p>}
            {watching && <p className="pt-watching"><span className="eyebrow">Watching in</span>{languageName(watching)}</p>}
            {steps.heading && !many && <span className="eyebrow pt-steps-head">{steps.heading}</span>}
            {!many && steps.steps.length > 0 && (
              <ol className="pt-steps">
                {steps.steps.map((s, i) => (
                  <li key={i} className={`pt-step ${s.state}`}>
                    <span className="pt-step-mark" aria-hidden>{s.state === 'done' && <Icon name="party_check" size={13} />}</span>{s.words}
                  </li>
                ))}
              </ol>
            )}
            {steps.verdict && (
              <div className="pt-verdict">
                <p className="pt-verdict-head" style={{ color: steps.verdict.color }}><Icon name={steps.verdict.icon as IconName} size={14} />{steps.verdict.head}</p>
                {steps.verdict.sub && !many && <p className="pt-sub">{steps.verdict.sub}</p>}
              </div>
            )}
          </div>
        </div>
      </div>
      <CodeCard code={st.code} relay={snap.relayUrl} small={card.small} hint={card.hint} />
      <div className="pt-seats">
        {rows.map((row, i) => (
          <div key={i} className="pt-seat-row">
            {row.map(s => typeof s === 'number'
              ? <Ghost key="ghost" free={s} />
              : <Seat key={s.id} m={s} you={s.id === st.me} look={looks.get(s.id)!} />)}
          </div>
        ))}
      </div>
      <div className="pt-status-box">
        <p className={`pt-line${st.ended !== null ? ' ended' : ''}`} aria-live="polite">{line}</p>
        {counted.length > 0 && (
          <>
            <p className="pt-tally">{tallyOf(counted.map(c => c.look))}</p>
            <div className="pt-tally-bar" aria-hidden>
              {counted.map(({ m, look }) => <span key={m.id} className={`pt-seg ${segment(look)}`} style={{ '--seg': look.color } as CSSProperties} />)}
            </div>
          </>
        )}
      </div>
      <div className="pt-buttons">
        {buttons.map(b => b.tag === 'leave' ? (
          <button key="leave" data-tag="leave" className={`pt-pill${asking ? ' asking' : ''}`} onPointerDown={notePointer} onClick={leaveClick}
            onMouseLeave={() => asking && setConfirm(null)} onBlur={() => asking && setConfirm(null)} aria-live="polite">{b.label}</button>
        ) : b.act === null ? (
          // (Nothing to press yet: words, not a button.)
          <span key={b.tag} className="pt-pill placeholder" data-tag={b.tag}>{b.label}</span>
        ) : (
          <button key={b.tag} ref={b.tag === 'start' ? startButton : undefined} data-tag={b.tag}
            className={`pt-pill${b.tag === 'start' ? ' start' : ''}${b.tag === 'start' && glow ? ' glow' : ''}`} onClick={() => press(b)}>{b.label}</button>
        ))}
      </div>
      {langSheet && languages && (
        <Menu title="Party language" subtitle="Pick it before Start." onClose={closeLang}
          actions={languageRows(languages, partyLanguage, st.members.filter(m => m.here).length).map(r => ({
            icon: r.chosen ? 'party_check' : 'pl_audio', label: r.label, run: () => { partyAudio(); room.setLanguage(r.code) } }))} />
      )}
    </div>
  )
}

function CodeCard({ code, relay, hint, small }: { code: string; relay: string | null; hint: string; small: boolean }) {
  const [copied, setCopied] = useState(false)
  const copy = () => navigator.clipboard?.writeText(code).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000) }, () => {})
  return (
    <div className={`pt-card glass-party pt-code-card${small ? ' small' : ''}`}>
      <span className="eyebrow">Party code</span>
      <div className="pt-tiles" aria-label={`Party code ${code.split('').join(' ')}`} role="img">
        {code.split('').map((c, i) => <span key={i} className="pt-tile" aria-hidden>{c}</span>)}
      </div>
      <p className="pt-note">{hint}</p>
      {relay && <p className="pt-relay">Relay: {relay}</p>}
      <button className="pt-copy" onClick={copy}>{copied ? 'Copied' : 'Copy code'}</button>
    </div>
  )
}

function Seat({ m, you, look }: { m: Member; you: boolean; look: Look }) {
  const pic = avatarOf(m.avatar, m.id)
  return (
    <div className={`pt-seat${m.here ? '' : ' away'}`}>
      <span className={`pt-ring ${look.ring}`} style={{ '--ring': look.color, '--tint': pic.tint } as CSSProperties}>
        <span className="pt-disc"><img src={avatarSrc(pic.image)} alt="" /></span>
        {m.host && <span className="pt-crown" title="Host"><Icon name="party_crown" size={14} /></span>}
      </span>
      <span className="pt-name">{m.name}{you && <span className="pt-you"> · you</span>}</span>
      <span className="pt-status" style={{ color: look.color }}>{look.icon && <Icon name={look.icon as IconName} size={12} />}{look.words}</span>
    </div>
  )
}

function Ghost({ free }: { free: number }) {
  return (
    <div className="pt-seat ghost">
      <span className="pt-ring ghost"><span className="pt-disc"><Icon name="party_plus" size={22} /></span></span>
      <span className="pt-name">Room for {free} more</span>
    </div>
  )
}
