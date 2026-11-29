import { lazy, Suspense, useCallback, useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import * as api from '../api'
import BackButton from '../components/BackButton'
import Icon from '../components/Icon'
import { useNotice } from '../components/Notice'
import Shelf from '../components/Shelf'
import { handler, opened, type Opened } from '../livetvHandler'
import { useSession } from '../session'
import Problem from '../components/Problem'
import Waiting from '../components/Waiting'
import { RowSkeleton } from '../components/RowView'
import { ApiError, errorWords, isOffline } from '../errors'
import { playerShown } from '../appUpdate'
import type { PartyControl } from '../components/PartyLive'
import { loadParty, partyKept, useCanHost, usePartyNow } from '../party/lite'
import { cardOf, hostCard, liveMeta } from '../liveMeta'
import type { Title } from '../party/live'
import type { LivePort } from '../party/liveFollow'
import type { Details } from '../party/hlsWindow'
import type { OfflineCheck, StreamTry } from '../party/liveStream'
import { askAgain, loaded, sameStreams, wireLevels, type LevelSource, type Loaded } from '../liveLoad'
import { partyAudio } from '../pressed'
import './TitlePage.css'
import './Player.css'
import './LiveTv.css'
import { householdKey } from '../signIns'

// (The watch party's parts of the player: only once there's a party, or Watch together is pressed; a
// channel watched alone never loads them.)
const PartyLive = lazy(() => import('../components/PartyLive'))
const LiveTogether = lazy(() => import('../components/LiveTogether'))
const partyStream = () => import('../party/liveStream')

// Live TV: channels from the household's own lists. The page is like
// Home: the channel pointed at on top, then the household's own rows (x-row), My channels and a row
// per kind, each ending in Browse all; a channel plays in a player of its own (LivePlayer).

// ---------- Cards ----------

/** "Live", "Soon · Thu 9:30 PM", "24/7" (a household's own item), or nothing (a plain channel). */
function stateLine(c: api.LiveCard) {
  if (c.state === 'live') return 'Live'
  if (c.state === '24/7') return '24/7'
  if (c.state === 'upcoming') return c.startsAt ? `Soon · ${when(c.startsAt)}` : 'Soon'
  return null
}

/** Upcoming and not on yet, until its start time: then it's tried (as the TV's player). */
const notYet = (c: api.LiveCard) => c.state === 'upcoming' && (c.startsAt ?? Infinity) > Date.now()

/** "Today 9:30 PM", "Tomorrow 3 PM", "Thu 3:30 PM", or, further off, "12 Dec, 5 PM". */
function when(ms: number) {
  const d = new Date(ms), now = new Date()
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 86_400_000)
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: d.getMinutes() ? '2-digit' : undefined })
  if (days === 0) return `Today ${time}`
  if (days === 1) return `Tomorrow ${time}`
  if (days > 1 && days < 7) return `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`
  return `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}, ${time}`
}

/** A channel's picture: its logo on its tint, else its short name. */
function Art({ c, big }: { c: api.LiveCard; big?: boolean }) {
  const [broken, setBroken] = useState(false)
  return (
    <span className={`lv-art${big ? ' big' : ''}`} style={{ '--hue': c.hue } as CSSProperties}>
      {c.logo && !broken ? <img src={c.logo} alt="" loading="lazy" onError={() => setBroken(true)} /> : <b>{c.mono}</b>}
    </span>
  )
}

function LiveCardView({ c, onPeek, onOpen, onStar }: { c: api.LiveCard; onPeek: () => void; onOpen: () => void; onStar?: () => void }) {
  const line = stateLine(c)
  return (
    <div className={`lv-card-wrap${c.favourite ? ' fav' : ''}`}>
    <button className={`lv-card${c.state === 'upcoming' ? ' soon' : ''}`} onMouseEnter={onPeek} onFocus={onPeek} onClick={onOpen}>
      <span className="lv-tile">
        <Art c={c} />
        {line && <span className={`lv-badge ${c.state === 'live' ? 'live' : c.state === 'upcoming' ? 'soon' : ''}`}>{c.state === 'live' && <i aria-hidden />}{line}</span>}
        {c.channels && <span className="lv-count">{c.channels.length} channels</span>}
        {c.favourite && !onStar && <span className="lv-star" aria-label="In My channels"><Icon name="star" size={13} /></span>}
      </span>
      <span className="lv-name">{c.name}</span>
      <span className="lv-sub">{c.about ?? (c.kind === 'other' ? '' : c.kindName)}</span>
    </button>
    {/* (As the TV's long press: in or out of My channels, from the card itself.) */}
    {onStar && (
      <button className={`lv-star lv-star-btn${c.favourite ? ' on' : ''}`} onClick={onStar}
        aria-label={c.favourite ? `Take ${c.name} out of My channels` : `Add ${c.name} to My channels`}
        title={c.favourite ? 'In My channels' : 'Add to My channels'}><Icon name="star" size={13} /></button>
    )}
    </div>
  )
}

/** Opening a card: an upcoming one says when it starts; else its player (an event's, at its first channel). */
function useOpen() {
  const navigate = useNavigate()
  const [notice, notify] = useNotice()
  const open = useCallback((c: api.LiveCard) => {
    if (notYet(c)) return notify(c.startsAt ? `Starts ${when(c.startsAt)}` : "This hasn't started yet")
    navigate(`/live/watch/${c.id}`, { state: { card: c } })
  }, [navigate, notify])
  return [open, notice] as const
}

// ---------- The page ----------

export default function LiveTv() {
  const [page, setPage] = useState<api.LivePage>()
  const [error, setError] = useState<unknown>()
  // (Try again: asked afresh.)
  const [tries, setTries] = useState(0)
  const [peek, setPeek] = useState<api.LiveCard>()
  const [open, notice] = useOpen()
  const session = useSession()
  const isAdmin = !!session.all.find(p => p.id === session.profileId)?.isAdmin
  useEffect(() => {
    let gone = false, timer: ReturnType<typeof setTimeout> | undefined
    const load = () => api.livePage().then(p => { if (!gone) { setPage(p); setError(undefined) } }, e => {
      if (gone) return
      setError(e)
      // (Asked again by itself while the tab is shown, as the TV's.)
      // (Not when this server has no Live TV (404), as on the TV.)
      if (!(e instanceof api.NotSignedIn) && !(e instanceof ApiError && e.status === 404)) timer = setTimeout(again, RELOAD_MS)
    })
    const again = () => { if (document.visibilityState === 'visible') load(); else document.addEventListener('visibilitychange', shown) }
    const shown = () => {
      if (document.visibilityState !== 'visible') return
      document.removeEventListener('visibilitychange', shown)
      load()
    }
    load()
    return () => { gone = true; clearTimeout(timer); document.removeEventListener('visibilitychange', shown) }
  }, [tries])
  // Every kind there is (the household's countries and languages applied), for More to explore.
  const [kinds_, setKinds] = useState<api.LiveTvOption[]>()
  useEffect(() => { api.liveBrowse({ limit: 1 }).then(r => setKinds(r.options.kinds), () => {}) }, [])

  if (error && !page) {
    const missing = error instanceof ApiError && error.status === 404
    return <Problem words={missing ? "Live TV isn't available on this server." : errorWords(error)} retry={missing ? undefined : () => { setError(undefined); setTries(n => n + 1) }} />
  }
  if (!page) return <div className="lv-loading" role="status" aria-label="Loading Live TV"><RowSkeleton /><RowSkeleton /></div>
  if (page.lists === 0) {
    return (
      <div className="lv-empty">
        <span className="eyebrow title-eyebrow">Live TV</span>
        <h1>No channel lists yet</h1>
        <p>Live TV shows the channels from your household's own channel lists (M3U playlists).
          {isAdmin ? ' Add one in Settings, under Household.' : " Your household's admin can add one in Settings."}</p>
        {isAdmin && <Link className="btn primary" to="/settings#livetv">Add a channel list</Link>}
      </div>
    )
  }
  // A card's star: saved, then the page asked again (My channels comes or goes, and moves).
  const star = (c: api.LiveCard) => api.liveFavourite(c.id, !c.favourite).then(() => api.livePage()).then(setPage, () => {})
  const top = peek ?? page.hero ?? page.rows.find(r => r.channels.length)?.channels[0]
  // As Home: the household's own rows and My channels, then the first few kinds as rows; the rest of
  // the kinds are tiles in one last row, each opening its Browse all.
  // My channels first, and only when this profile has some (as on the TV); then the household's own
  // rows and the kinds, as the server gives them.
  const mine = page.rows.filter(r => r.key === 'mine' && r.channels.length)
  const rows = [...mine, ...page.rows.filter(r => r.key !== 'mine' && r.channels.length)]
  let kinds = 0
  const rowsShown = rows.filter(r => !r.kind || r.row || ++kinds <= KIND_ROWS)
  const rowsLater = rows.filter(r => !rowsShown.includes(r))
  // Kinds with no row on the page at all (the server sends a few): tiles too, after those.
  const kindsLater = (kinds_?.filter(k => k.count > 0 && !rows.some(r => r.kind === k.id && !r.row)) ?? [])
  return (
    <div className="title-page lv-page">
      {/* (A saved copy shown, and asking for it again failed: said.) */}
      {!!error && <div className="waking-line glass" role="status">{isOffline(error) ? "Can't reach Nightcap right now. Showing what was here." : "Couldn't refresh this page. Showing what was here."}</div>}
      {top && <Top c={top} onPlay={() => open(top)} />}
      {rowsShown.map(r => (
        <Shelf key={r.key} title={r.title} className="lv-cards" extra={<RowCount r={r} />}>
          {r.channels.map(c => <LiveCardView key={c.id} c={c} onPeek={() => setPeek(c)} onOpen={() => open(c)} onStar={() => star(c)} />)}
          {r.key !== 'mine' && (
            <Link className="lv-card lv-all" state={{ title: r.title }} to={browseTo(r)}>
              <span className="lv-tile">
                {/* (A few of the row's own, dimmed behind how many there are.) */}
                <span className="lv-all-mosaic" aria-hidden>{mosaic(r.channels).map((c, i) => <span key={i}><Art c={c} /></span>)}</span>
                <span className="lv-all-face"><b>{(r.count ?? r.channels.length).toLocaleString()}</b><small>channels</small></span>
                <span className="lv-all-go" aria-hidden><Icon name="chevron" size={16} /></span>
              </span>
              <span className="lv-name">Browse all</span>
              <span className="lv-sub">{r.title}</span>
            </Link>
          )}
        </Shelf>
      ))}
      {rowsLater.length + kindsLater.length > 0 && (
        <Shelf title="More to explore" className="lv-cards lv-kind-tiles">
          {rowsLater.map(r => (
            <Link key={r.key} className="lv-card lv-all lv-kind" state={{ title: r.title }} to={browseTo(r)}>
              <span className="lv-tile">
                <span className="lv-all-mosaic" aria-hidden>{mosaic(r.channels).map((c, i) => <span key={i}><Art c={c} /></span>)}</span>
                <span className="lv-all-face"><b className="lv-kind-name">{r.title}</b><small>{(r.count ?? r.channels.length).toLocaleString()} {(r.count ?? r.channels.length) === 1 ? 'channel' : 'channels'}</small></span>
                <span className="lv-all-go" aria-hidden><Icon name="chevron" size={16} /></span>
              </span>
            </Link>
          ))}
          {kindsLater.map(k => (
            <Link key={k.id} className="lv-card lv-all lv-kind" state={{ title: k.name }} to={`/live/browse?kind=${encodeURIComponent(k.id)}`}>
              <span className="lv-tile lv-kind-plain" style={{ '--hue': hueOf(k.id) } as CSSProperties}>
                <span className="lv-all-face"><b className="lv-kind-name">{k.name}</b><small>{k.count.toLocaleString()} {k.count === 1 ? 'channel' : 'channels'}</small></span>
                <span className="lv-all-go" aria-hidden><Icon name="chevron" size={16} /></span>
              </span>
            </Link>
          ))}
        </Shelf>
      )}
      {/* Every channel at once: a wide card over a wall of their logos, at the foot of the page. */}
      <Link className="lv-every" to="/live/browse">
        <span className="lv-every-wall" aria-hidden>
          {wall(page.rows.flatMap(r => r.channels).filter(c => c.logo)).map((c, i) => <span key={i}><Art c={c} /></span>)}
        </span>
        <span className="lv-every-text">
          <small>Every channel</small>
          <b>Browse all {page.shown.toLocaleString()} {page.shown === 1 ? 'channel' : 'channels'}</b>
          <span>Search by name, or look through every kind.</span>
        </span>
        <span className="lv-every-go">Browse all<Icon name="chevron" size={16} /></span>
      </Link>
      {page.hidden > 0 && <p className="lv-foot">{page.hidden} {page.hidden === 1 ? "channel didn't" : "channels didn't"} play on this device and {page.hidden === 1 ? 'is' : 'are'} hidden here for a while.</p>}
      {notice}
    </div>
  )
}

/** A tint of its own for a kind's tile (the same each time). */
function hueOf(id: string) {
  let h = 0
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 360
  return h
}

// (How many kinds are rows of their own; any more are tiles in More to explore.)
const KIND_ROWS = 6
/** A first load that failed: asked again after this. */
const RELOAD_MS = 10_000

/** Where a row's Browse all goes: its own channels (a household row's, or a kind's). */
const browseTo = (r: api.LiveRow) => `/live/browse?${r.row ? `row=${encodeURIComponent(r.key)}` : r.kind ? `kind=${encodeURIComponent(r.kind)}` : ''}`

/** Six of a row's channels for its Browse all tile (a short row's again, to fill it). */
const mosaic = (cs: api.LiveCard[]) => (cs.length ? Array.from({ length: 6 }, (_, i) => cs[i % cs.length]) : [])

/** Forty channels for the wall behind Browse all channels (fewer again, to fill it). */
const wall = (cs: api.LiveCard[]) => (cs.length ? Array.from({ length: 40 }, (_, i) => cs[i % cs.length]) : [])

const RowCount = ({ r }: { r: api.LiveRow }) => (r.count && r.count > r.channels.length ? <span className="lv-rowcount">{r.count.toLocaleString()}</span> : null)

/** The card pointed at, large: its picture, name, what it is, and Play. */
function Top({ c, onPlay }: { c: api.LiveCard; onPlay: () => void }) {
  const line = stateLine(c)
  // (A household's own item's kind is just "Other": not worth saying.)
  const where = [c.kind === 'other' ? null : c.kindName, ...c.countries.map(x => x.name).slice(0, 2), ...c.languages.map(x => x.name).slice(0, 2)]
  return (
    <section className="title-top lv-top">
      <div className="title-art lv-top-art" style={{ '--hue': c.hue } as CSSProperties}><Art c={c} big /></div>
      <div className="title-text">
        <div className={`eyebrow title-eyebrow${c.state === 'live' ? ' lv-live' : ''}`}>{c.state === 'live' && <i aria-hidden />}{line ?? 'Live TV'}</div>
        <h1 className={c.name.length > 18 ? 'long' : ''}>{c.name}</h1>
        <div className="title-meta">{where.filter(Boolean).join('  ·  ')}</div>
        {c.about && <p className="title-reason">{c.about}</p>}
        {c.channels && <p className="lv-chans">{c.channels.map(x => x.name).join('  ·  ')}</p>}
        <div className="title-actions">
          <button className="btn primary" onClick={onPlay} disabled={notYet(c)}>
            <Icon name="play" size={18} /> {notYet(c) ? (c.startsAt ? `Starts ${when(c.startsAt)}` : 'Not started') : 'Watch'}
          </button>
        </div>
      </div>
    </section>
  )
}

// ---------- Browse all ----------

const PAGE = 60

export function LiveBrowse() {
  const [search] = useSearchParams()
  const location = useLocation()
  const row = search.get('row') ?? undefined
  // (The row it was opened from names the page; the household's places, set by its admin, apply.)
  const rowTitle = (location.state as { title?: string } | null)?.title
  const [kind, setKind] = useState(search.get('kind') ?? '')
  const [q, setQ] = useState('')
  const [typed, setTyped] = useState('')
  const [found, setFound] = useState<api.LiveBrowse>()
  const [more, setMore] = useState<api.LiveCard[]>([])
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<unknown>()
  const [tries, setTries] = useState(0)
  const [moreNotice, notifyMore] = useNotice()
  // Stars changed here (the cards keep what the server said until asked again).
  const [starred, setStarred] = useState<Record<string, boolean>>({})
  const [open, notice] = useOpen()
  // (Typing settles for a moment before it's asked.)
  useEffect(() => { const t = setTimeout(() => setQ(typed.trim()), 350); return () => clearTimeout(t) }, [typed])
  const ask = useCallback((offset: number) => api.liveBrowse({
    row, kind: row ? undefined : kind || undefined, q: q || undefined, offset, limit: PAGE,
  }), [row, kind, q])
  useEffect(() => {
    let gone = false
    setBusy(true); setFailed(undefined)
    ask(0).then(r => { if (!gone) { setFound(r); setMore([]) } }, e => { if (!gone) setFailed(e) }).finally(() => !gone && setBusy(false))
    return () => { gone = true }
  }, [ask, tries])
  const all = [...(found?.channels ?? []), ...more]
  const kindName = found?.options.kinds.find(k => k.id === kind)?.name
  const title = row ? rowTitle ?? 'Browse all' : kindName ?? 'All channels'
  return (
    <div className="lv-browse">
      <div className="lv-browse-head">
        <BackButton />
        <div className="lv-browse-title">
          <h1>{title}</h1>
          {found && <span className="lv-rowcount">{found.count.toLocaleString()} {found.count === 1 ? 'channel' : 'channels'}</span>}
        </div>
      </div>
      <div className="lv-browse-tools">
        <label className="lv-find">
          <Icon name="search" size={18} />
          <input type="search" value={typed} onChange={e => setTyped(e.target.value)} placeholder={`Search ${(kindName ?? rowTitle ?? 'channels').toLowerCase()}`}
            aria-label="Search channels" autoComplete="off" spellCheck={false} />
        </label>
        {!row && !rowTitle && found && found.options.kinds.length > 1 && (
          <KindStrip kinds={found.options.kinds} kind={kind} onPick={setKind} />
        )}
      </div>
      {!!failed && !found && <Problem words={errorWords(failed)} retry={() => setTries(n => n + 1)} />}
      {!found && !failed && busy && <Waiting after={300} />}
      <div className="lv-grid">
        {all.map(c => <LiveCardView key={c.id} c={{ ...c, favourite: starred[c.id] ?? c.favourite }} onPeek={() => {}} onOpen={() => open(c)}
          onStar={() => { const on = !(starred[c.id] ?? c.favourite); setStarred(x => ({ ...x, [c.id]: on })); api.liveFavourite(c.id, on).catch(() => setStarred(x => ({ ...x, [c.id]: !on }))) }} />)}
      </div>
      {found && !all.length && !busy && <p className="lv-none">{q ? `Nothing called “${q}” here.` : 'No channels here.'}</p>}
      {found && all.length < found.count && (
        <button className="btn lv-more" disabled={busy} onClick={() => { setBusy(true); ask(all.length).then(r => setMore(m => [...m, ...r.channels]), e => notifyMore(errorWords(e))).finally(() => setBusy(false)) }}>
          {busy ? 'Loading…' : 'Show more'}
        </button>
      )}
      {notice}
      {moreNotice}
    </div>
  )
}

/** Every kind on one line that scrolls sideways (the wheel too), the one shown lit and in sight; an
 * arrow, and a fade, on whichever side has more. */
function KindStrip({ kinds, kind, onPick }: { kinds: api.LiveTvOption[]; kind: string; onPick: (k: string) => void }) {
  const strip = useRef<HTMLDivElement>(null)
  const [more, setMore] = useState({ left: false, right: false })
  const measure = useCallback(() => {
    const el = strip.current
    if (el) setMore({ left: el.scrollLeft > 4, right: el.scrollLeft + el.clientWidth < el.scrollWidth - 4 })
  }, [])
  useEffect(() => {
    const el = strip.current
    if (!el) return
    el.querySelector<HTMLElement>('.on')?.scrollIntoView({ block: 'nearest', inline: 'center' })
    measure()
    // (A mouse wheel turned up or down moves it sideways.)
    const wheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && el.scrollWidth > el.clientWidth) { e.preventDefault(); el.scrollLeft += e.deltaY }
    }
    el.addEventListener('wheel', wheel, { passive: false })
    window.addEventListener('resize', measure)
    return () => { el.removeEventListener('wheel', wheel); window.removeEventListener('resize', measure) }
  }, [measure, kinds.length])
  const step = (dir: 1 | -1) => strip.current?.scrollBy({ left: dir * strip.current.clientWidth * 0.7, behavior: 'smooth' })
  return (
    <div className={`lv-kinds-wrap${more.left ? ' more-left' : ''}${more.right ? ' more-right' : ''}`}>
      <div ref={strip} className="lv-kinds" role="radiogroup" aria-label="Kind" onScroll={measure}>
        <button role="radio" aria-checked={!kind} className={!kind ? 'on' : ''} onClick={() => onPick('')}>All</button>
        {kinds.map(k => (
          <button role="radio" aria-checked={kind === k.id} key={k.id} className={kind === k.id ? 'on' : ''} onClick={() => onPick(k.id)}>{k.name}</button>
        ))}
      </div>
      {more.left && <button className="lv-kinds-step left" aria-label="Earlier kinds" onClick={() => step(-1)}><Icon name="chevron" size={16} /></button>}
      {more.right && <button className="lv-kinds-step right" aria-label="More kinds" onClick={() => step(1)}><Icon name="chevron" size={16} /></button>}
    </div>
  )
}

// ---------- The player ----------

const START_MS = 20_000          // a stream that hasn't started by then: the next one
const PARTY_START_MS = 15_000    // a party's link that hasn't started by then: the next one (the TV's)
const CALM_MS = 30_000           // playing this long since a reconnect: a later drop is tried again once more
const WATCHING_EVERY_MS = 60_000 // watch time is said this often (and as the player closes)
const OFFLINE_EVERY_MS = 5_000   // offline in a party: online again is looked for this often
// (This household's: another's channels are other channels.)
const PICKS = householdKey('live.picks')
// (In a party, hls.js never speeds up or jumps to the live moment by itself: the party's timeline does,
// whatever a handler's own settings say. These are hls.js's defaults; spread last.)
const PARTY_HLS = { liveMaxLatencyDurationCount: Infinity, maxLiveSyncPlaybackRate: 1 }

/** Which channel of an event this browser last watched (by the event's first channel). */
const lastPick = (eventId: string) => { try { return JSON.parse(localStorage.getItem(PICKS) ?? '{}')[eventId] as string | undefined } catch { return undefined } }
const savePick = (eventId: string, channel: string) => {
  try { const all = JSON.parse(localStorage.getItem(PICKS) ?? '{}'); all[eventId] = channel; localStorage.setItem(PICKS, JSON.stringify(all)) } catch { /* storage off */ }
}

export type Stage = 'opening' | 'reconnecting' | 'playing' | 'blocked' | 'none' | 'offline'
/** What plays now: hls.js (where the live moment is), whether the stream is live at all (a stream can be a
 * plain video: that's never "behind"), and its playlist as hls.js last read it (a party's live window). */
type Engine = { hls?: { liveSyncPosition: number | null; currentLevel: number; loadLevel: number }; live: boolean; details: Details | null
  /** (A party started on this stream) its playlist read from now on. */
  follow?: () => void }

/** The channel's streams played into [video], each in turn (best first) until one plays: [load] gives them
 * (again whenever [run] changes; null: none to load yet). [report]: the channel this household's server is
 * told about (watch time, a channel that played nothing); null for a party's guest, which never tells its
 * own server anything. [party]: the party's rules (its hls.js settings; offline isn't a failed stream). */
function useLiveStream(video: RefObject<HTMLVideoElement | null>, o: {
  run: string | null; load: () => Promise<Loaded<StreamTry>>; report: string | null; party: boolean; startMs: number
  /** (A party) the browser let it play only without sound. */
  onMuted?: () => void
  /** (The host) whether the streams tried are its own shared links again: one that won't play now isn't the
   * channel's fault. */
  replaying?: () => boolean
}) {
  const [stage, setStage] = useState<Stage>('opening')
  const [why, setWhy] = useState<string>()
  /** The stream playing: its link and its place. */
  const [now, setNow] = useState<{ url: string; n: number } | null>(null)
  const engine = useRef<Engine>({ live: false, details: null })
  const opts = useRef(o)
  opts.current = o
  const [tries, setTries] = useState(0)
  // (In a party: whether a failing stream is this browser offline. Kept across tries: its count goes on.)
  const offline = useRef<OfflineCheck | null>(null)

  useEffect(() => {
    const v = video.current
    if (!v || o.run === null) return
    const { report, party, startMs } = opts.current
    let gone = false, hls: { destroy(): void } | undefined, timer: ReturnType<typeof setTimeout> | undefined
    let ticker: ReturnType<typeof setInterval> | undefined, since = 0
    // The channel's stream played this time (so a failure after is a drop, tried again once). Its one
    // retry comes back only after a while playing well: a stream that keeps dropping moves on to the next.
    let played = false, reconnected = false, calm: ReturnType<typeof setTimeout> | undefined
    // (A stream was really tried; the server asked once more after none played: once a play.)
    let attempted = false, reasked = false
    setStage('opening'); setWhy(undefined); setNow(null)
    const said = () => { if (since && report) { const s = Math.round((Date.now() - since) / 1000); since = Date.now(); if (s > 0) api.liveWatching(report, Math.min(600, s)) } }
    const stop = () => { clearTimeout(timer); hls?.destroy(); hls = undefined; engine.current = { live: false, details: null }; v.removeAttribute('src'); v.load() }
    const tryFrom = async (streams: StreamTry[], i: number): Promise<void> => {
      stop()
      if (gone) return
      if (i >= streams.length) {
        // Its addresses may have expired, or its list been read again meanwhile: the server once more, from the
        // first, before it's said not to play (not in a party, nor a party's guest: there, Try again does it).
        if (askAgain({ party, guest: report === null, attempted, reasked })) {
          reasked = true
          setStage('opening')
          return void loaded(opts.current.load, () => gone).then(fresh => {
            if (!fresh || gone) return
            // (The same addresses again: they won't play now either.)
            if (!fresh.length || sameStreams(fresh, streams)) return noneWorked()
            attempted = false
            tryFrom(fresh, 0)
          }, e => { if (!gone) e instanceof api.LiveStarting ? starting(e) : e instanceof api.LiveGone ? goneNow() : noneWorked() })
        }
        return noneWorked()
      }
      const s = streams[i]
      let got: Opened | null
      try { got = await s.open() } catch { got = null }
      if (gone) return
      if (!got) return tryFrom(streams, i + 1)
      attempted = true
      const address = got.url
      // (Each try acts on its failure once: a fatal hls.js error and the video's own error can both come.)
      let handled = false, checked = false
      const next = () => { if (gone || handled) return; handled = true; tryFrom(streams, i + 1) }
      // (In a party, a browser gone offline isn't a stream failing: it waits to be online again, on the
      // offline screen; else [then], as outside a party.)
      const check = party ? offline.current : null
      const unlessOffline = (then: () => void) => {
        if (!check) return then()
        handled = true
        clearTimeout(timer)
        void check.failed().then(off => {
          if (gone) return
          if (off) { stop(); setStage('offline') } else { handled = false; then() }
        })
      }
      const failed = () => {
        if (gone || handled) return
        clearTimeout(calm)
        if (check && !checked) { checked = true; return unlessOffline(failed) }
        // It was playing and dropped (a short outage at the source): the same stream again, once, before
        // the next (the start limit still guards it).
        if (played && !reconnected) {
          reconnected = true
          handled = true
          v.onerror = null
          v.onplaying = null
          setStage('reconnecting')
          tryFrom(streams, i)
          return
        }
        next()
      }
      timer = setTimeout(() => unlessOffline(next), startMs)
      v.onplaying = () => {
        clearTimeout(timer)
        if (gone) return
        played = true
        offline.current?.played()
        clearTimeout(calm)
        calm = setTimeout(() => { reconnected = false }, CALM_MS)
        setStage('playing')
        setNow(n => (n?.url === s.url && n.n === s.n ? n : { url: s.url, n: s.n }))
        if (!since) since = Date.now()
      }
      v.onerror = failed
      const { default: Hls } = await import('hls.js')
      if (gone) return
      // (A handler's own settings need hls.js: where there's none, not this stream.)
      if (got.hls && !Hls.isSupported()) return next()
      if (Hls.isSupported()) {
        const h = new Hls({ maxBufferLength: 20, liveSyncDurationCount: 3, ...got.hls, ...(party ? PARTY_HLS : {}) })
        h.on(Hls.Events.ERROR, (_e, data) => { if (data.fatal) failed() })
        engine.current = { hls: h, live: false, details: null }
        // (Whether it's live; in a party, or once one starts on this stream, its playlist too.)
        engine.current.follow = wireLevels(h as unknown as LevelSource<Details>, Hls.Events, engine.current, party)
        h.loadSource(address)
        h.attachMedia(v)
        hls = h
      } else {
        // (Safari plays HLS itself: a live stream's length is endless.)
        v.src = address
        v.onloadedmetadata = () => { engine.current.live = v.duration === Infinity }
      }
      const blocked = (e: unknown) => {
        // (The browser wants a click first: that's not the stream failing.)
        if ((e as Error).name === 'NotAllowedError' && !gone) { clearTimeout(timer); setStage('blocked') }
      }
      v.play().catch(e => {
        // (In a party, the channel starts without sound rather than not at all: "Sound is off · Turn on".)
        if (party && (e as Error).name === 'NotAllowedError' && !gone && !v.muted) {
          v.muted = true
          v.play().then(() => opts.current.onMuted?.(), blocked)
        } else blocked(e)
      })
    }
    const noneWorked = () => {
      setStage('none'); setWhy("None of its streams played here. It may play on the TV.")
      // (Not one that played here and then dropped: that's the source's outage, not a dead channel. Nor the
      // host's own shared links played again.)
      if (!played && report && !opts.current.replaying?.()) api.liveFailed(report)
    }
    /** The channel isn't on any more: it ended, or its list changed. */
    const goneNow = () => { stop(); setStage('none'); setWhy(new api.LiveGone().message) }
    /** Live TV still starting on the server: said, and asked again when it says (never reported, never hidden). */
    const starting = (e: api.LiveStarting) => {
      stop(); setStage('none'); setWhy(e.message)
      retry = setTimeout(() => { if (!gone) setTries(n => n + 1) }, e.retryAfterMs)
    }
    let retry: ReturnType<typeof setTimeout> | undefined
    const begin = async () => {
      if (party) offline.current ??= (await partyStream()).offlineCheck()
      // (What came back is used only while this is still the stream asked for: not a channel left meanwhile.)
      return loaded(opts.current.load, () => gone)
    }
    begin().then(streams => { if (streams) return tryFrom(streams, 0) }, e => {
      if (gone) return
      if (party && isOffline(e)) return setStage('offline')
      if (e instanceof api.LiveStarting) return starting(e)
      setStage('none'); setWhy(errorWords(e))
    })
    if (report) ticker = setInterval(said, WATCHING_EVERY_MS)
    return () => { gone = true; said(); clearInterval(ticker); clearTimeout(calm); clearTimeout(retry); stop() }
  }, [o.run, tries, video])

  // (A party started on the stream playing: its playlist is read from now on.)
  useEffect(() => { if (o.party) engine.current.follow?.() }, [o.party])

  // (Offline in a party: tried again once the browser is online and the party's relay answers.)
  useEffect(() => {
    if (stage !== 'offline') return
    let gone = false
    const t = setInterval(() => { void offline.current?.back().then(on => { if (on && !gone) setTries(n => n + 1) }) }, OFFLINE_EVERY_MS)
    return () => { gone = true; clearInterval(t) }
  }, [stage])

  return { stage, setStage, why, now, engine, again: () => setTries(n => n + 1) }
}

/** The party's own player on a friend's browser (/live/party): the host's channel, from its links. */
export function LivePartyPlayer() {
  const [m, setM] = useState<{ party: PartyStore; parse: (o: unknown) => Title | null }>()
  const navigate = useNavigate()
  useEffect(() => {
    Promise.all([loadParty(), partyStream()]).then(([party, lp]) => party.ready().then(() => setM({ party, parse: lp.parse })), () => navigate(-1))
  }, [navigate])
  if (!m) return <div className="lv-player" />
  const st = m.party.peek().state
  const t = st && st.ended === null && !st.host ? m.parse(st.snap?.title) : null
  // (Not a friend's live party (it ended, or this browser hosts it): nothing to follow here.)
  if (!t) return <Navigate to="/party" replace />
  return <LivePlayer guest={t} />
}

type PartyStore = Awaited<ReturnType<typeof loadParty>>

export function LivePlayer({ guest }: { guest?: Title }) {
  const { channel: routeChannel = '' } = useParams()
  // (A friend's: the host's source.)
  const channel = guest ? guest.src : routeChannel
  useEffect(playerShown, [])
  const location = useLocation()
  const navigate = useNavigate()
  const card = guest ? undefined : (location.state as { card?: api.LiveCard } | null)?.card
  // An event: its channels stay offered while one of them plays.
  const event = card?.channels && card.channels.length > 1 ? card : undefined
  const [playing, setPlaying] = useState(() => (event ? lastPick(event.id) ?? channel : channel))
  const [info, setInfo] = useState<api.LiveCard | undefined>(card ?? (guest && cardOf(guest)))
  const [favourite, setFavourite] = useState(card?.favourite ?? false)
  const [paused, setPaused] = useState(false)
  const [muted, setMuted] = useState(false)
  // (A party's channel the browser started without sound: the chip to turn it on.)
  const [soundOff, setSoundOff] = useState(false)
  // Behind the live moment (paused a while, or a slow connection): LIVE becomes "Go live".
  const [behind, setBehind] = useState(false)
  const [idle, setIdle] = useState(false)
  // The channels panel (an event's), open.
  const [panel, setPanel] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const video = useRef<HTMLVideoElement>(null)

  // ---------- The watch party ----------
  // (This browser hosts this channel's party; or follows a friend's ([guest]: the title it follows now).
  // A friend's that ended plays on, with only Pause.)
  const partyNow = usePartyNow()
  const canHost = useCanHost()
  const [hosting, setHosting] = useState(false)
  const hostParty = !guest && partyNow.inParty && partyNow.host && (partyNow.live || hosting)
  const [follows, setFollows] = useState<Title | undefined>(guest)
  // (The host's party's channel as the room has it, when this player was opened again for it.)
  const [hostTitle, setHostTitle] = useState<Title | null>(null)
  const [ended, setEnded] = useState(false)
  const inParty = hostParty || (!!guest && !ended)
  const [hadParty, setHadParty] = useState(!!guest)
  useEffect(() => { if (hostParty) setHadParty(true) }, [hostParty])
  const control = useRef<PartyControl | null>(null)
  const [count, setCount] = useState(0)
  const [notice, notify] = useNotice()
  // (Watch together pressed: the party's start, its sheets drawn while it lasts. Each press counts.)
  const [together, setTogether] = useState<{ n: number; title: Title } | null>(null)
  const streams = useRef<api.LivePlay['streams']>([])
  // (The host's Try again: its server is asked afresh, not the links it shared.)
  const askServer = useRef(false)
  // (The host playing its own shared links again: one that won't play now isn't the channel's fault.)
  const replaying = useRef(false)

  const s = useLiveStream(video, {
    run: guest ? (follows ? JSON.stringify([follows.links, follows.link]) : null) : playing,
    report: guest ? null : playing,
    party: inParty,
    startMs: guest ? PARTY_START_MS : START_MS,
    onMuted: () => { setMuted(true); setSoundOff(true) },
    replaying: () => replaying.current,
    load: async () => {
      if (guest) {
        // (The host's links, from the one it plays, then the rest in turn.)
        const t = follows!
        const lp = await partyStream()
        const env = await lp.linkEnv()
        return { streams: lp.order(t.links.length, t.link).map(n => lp.sharedLink(t.links[n], n, env)) }
      }
      // (The host back in its party's player (after a reload too): the party's channel, as the TV's
      // channelOf; on the same source, the links it shared, so its friends don't tune in again; its server
      // is asked only for another source.)
      let hosted: Title | null = null
      if ((hostParty || partyKept()) && !askServer.current) {
        await loadParty()
        const lp = await partyStream()
        hosted = await lp.hostedTitle()
        const t = hosted
        if (t && t.src === playing) {
          const env = await lp.linkEnv()
          replaying.current = true
          return {
            streams: t.links.map((l, n) => lp.sharedLink(l, n, env)),
            apply: () => {
              streams.current = t.links.map(l => ({ url: l.url, name: '', hls: l.hls, ...(l.recipe ? { recipe: l.recipe } : {}) }))
              setHostTitle(t)
              setInfo(i => i ?? cardOf(t))
            },
          }
        }
      }
      askServer.current = false
      replaying.current = false
      const p = await api.livePlay(playing)
      const party = hosted
      return {
        streams: p.streams.map((x, n) => ({
          url: x.shareUrl ?? x.url, n,
          open: async () => {
            if (!x.recipe) return { url: x.url }
            return opened(await handler({ link: x.url, recipe: x.recipe, target: () => api.linkTarget(x.url) }))
          },
        })),
        // (Only while this source is still the one asked for: a quick switch's late answer changes nothing.)
        apply: () => {
          setInfo(i => (i && i.id === p.channel.id ? i : p.channel))
          setFavourite(p.channel.favourite)
          streams.current = p.streams
          if (party) setHostTitle(party)
        },
      }
    },
  })
  const { stage, why, engine } = s

  /** (The host) the channel as it plays now, for the party: the event's (or channel's) card, the source
   * playing, its streams and the one playing. */
  const titleNow = (): Title | null => {
    // (The channel this player came with; reopened as a party's host without it, the party's own (the TV's
    // hostChannel, else channelOf).)
    const c = hostCard(event, hostTitle, info)
    const list = streams.current
    if (!c || !list.length || !s.now) return null
    return {
      id: c.id, name: c.name, meta: liveMeta(c, playing), logo: c.logo, mono: c.mono, hue: c.hue, src: playing,
      links: list.map(x => ({ url: x.shareUrl ?? x.url, hls: x.hls, recipe: x.recipe ?? null })),
      link: Math.min(Math.max(0, s.now.n), list.length - 1),
    }
  }
  const startParty = () => {
    const t = titleNow()
    if (!t) return notify("This channel can't be shared")
    // (This press is the party's: its sound may start now, inside it, as WebKit requires.)
    partyAudio()
    setTogether(x => ({ n: (x?.n ?? 0) + 1, title: t }))
  }
  // (The host's new source that won't play: back to the one the party is on.)
  useEffect(() => {
    if (!hostParty || stage !== 'none') return
    const was = control.current?.sharedSrc()
    if (!was || was === playing) return
    const names = event?.channels ?? []
    const bad = names.find(x => x.id === playing)?.name ?? 'That source'
    const back = names.find(x => x.id === was)?.name
    control.current?.note(`${bad} won't play · back to ${back ?? 'the last one'}`, 5_000)
    setPlaying(was)
  }, [hostParty, stage, playing, event])

  /** The live moment: where hls.js would sync to, else the end of what's there (less a little). */
  const liveEdge = () => {
    const v = video.current, h = engine.current.hls
    if (!v) return null
    if (h?.liveSyncPosition != null) return h.liveSyncPosition
    return v.seekable.length ? v.seekable.end(v.seekable.length - 1) - 3 : null
  }
  const goLive = () => {
    if (inParty) return
    const v = video.current, edge = liveEdge()
    if (v && edge != null && engine.current.live) v.currentTime = edge
    if (v?.paused) v.play().catch(() => {})
    setBehind(false)
  }

  // Paused, then played again: on from where it stopped (as far back as the stream still keeps). How
  // far behind the live moment it is, every couple of seconds: paused, or more than BEHIND_S, LIVE
  // becomes Go live, the way to the live moment (not in a party: its timeline says where to be).
  const partyRef = useRef(inParty)
  partyRef.current = inParty
  const waiting = useRef(false)
  useEffect(() => {
    const v = video.current
    if (!v) return
    const onPause = () => setPaused(true)
    const onPlay = () => setPaused(false)
    const onWaiting = () => { waiting.current = true }
    const onPlaying = () => { waiting.current = false }
    v.addEventListener('pause', onPause)
    v.addEventListener('play', onPlay)
    v.addEventListener('waiting', onWaiting)
    v.addEventListener('playing', onPlaying)
    const check = setInterval(() => {
      const edge = liveEdge()
      setBehind(!partyRef.current && engine.current.live && edge != null && (v.paused || edge - v.currentTime > BEHIND_S))
    }, 2000)
    return () => {
      v.removeEventListener('pause', onPause); v.removeEventListener('play', onPlay)
      v.removeEventListener('waiting', onWaiting); v.removeEventListener('playing', onPlaying)
      clearInterval(check)
    }
  }, [])
  useEffect(() => { if (video.current) video.current.muted = muted }, [muted])

  // (A party's live window, from the playlist hls.js read: its code loaded once there's a party.)
  const windowOf = useRef<((d: Details | null) => ReturnType<LivePort['window']>) | null>(null)
  useEffect(() => { if (hadParty && !windowOf.current) void partyStream().then(lp => { windowOf.current = lp.windowOf }) }, [hadParty])
  /** The player as the party moves it (party/liveFollow.ts). */
  const port = useRef<LivePort>(null as unknown as LivePort)
  port.current ??= {
    posMs: () => (video.current?.currentTime ?? 0) * 1000,
    wantsPlay: () => !!video.current && !video.current.paused,
    buffering: () => waiting.current,
    window: () => windowOf.current?.(engine.current.details) ?? null,
    started: () => stageRef.current === 'playing',
    seek: ms => { if (video.current) video.current.currentTime = ms / 1000 },
    setRate: r => { if (video.current && video.current.playbackRate !== r) video.current.playbackRate = r },
    play: () => { video.current?.play().catch(() => {}) },
    pause: () => video.current?.pause(),
  }
  const stageRef = useRef(stage)
  stageRef.current = stage
  // (A segments-only stream: its moments are numbered by the variant playing, so it stays on that one.)
  const pin = () => {
    const h = engine.current.hls
    const w = port.current.window()
    if (h && w && w.windowStartMs === null && h.currentLevel >= 0) h.loadLevel = h.currentLevel
  }

  // The controls fade after a few seconds without the pointer moving (not while paused or opening).
  const hideTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const wake = useCallback(() => {
    setIdle(false)
    clearTimeout(hideTimer.current)
    hideTimer.current = setTimeout(() => setIdle(true), HIDE_MS)
  }, [])
  useEffect(() => { wake(); return () => clearTimeout(hideTimer.current) }, [wake])

  // (In a party, Pause pauses only this browser, and Play goes back to everyone.)
  const toggle = () => {
    const v = video.current
    if (!v) return
    if (inParty && control.current) return control.current.toggle()
    if (v.paused) v.play().catch(() => {}); else v.pause()
  }
  const fullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : box.current?.requestFullscreen())
  const pick = (id: string) => { if (event) savePick(event.id, id); setPlaying(id) }
  const star = () => {
    const on = !favourite
    setFavourite(on)
    api.liveFavourite(playing, on).catch(() => setFavourite(!on))
  }
  // (A friend's browser: the host's channel only, nothing of its own server's. The host keeps its Sources.)
  const sources = !guest && event?.channels ? event.channels : undefined
  // Keys: space plays and pauses, 1-9 an event's channels (C its list), M mute, F full screen, L the live
  // moment, Esc back. (In a party: no Go live, no channel keys; Esc is the party's.)
  const panelOpen = useRef(panel)
  panelOpen.current = panel
  const keys = useRef({ toggle, pick, fullscreen, goLive, inParty })
  keys.current = { toggle, pick, fullscreen, goLive, inParty }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      wake()
      const party = keys.current.inParty
      if (e.key === 'Escape' && panelOpen.current) setPanel(false)
      else if (e.key === 'Escape' && !document.fullscreenElement) navigate(-1)
      else if (e.key === 'c' && sources && !party) setPanel(p => !p)
      else if (e.key === ' ') { e.preventDefault(); keys.current.toggle() }
      else if (e.key === 'f') keys.current.fullscreen()
      else if (e.key === 'm') setMuted(m => !m)
      else if (e.key === 'l' && !party) keys.current.goLive()
      else if (sources && !party && /^[1-9]$/.test(e.key)) { const x = sources[Number(e.key) - 1]; if (x) keys.current.pick(x.id) }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [navigate, sources, wake])

  const shown = event ?? info
  const hidden = idle && stage === 'playing' && !paused && !panel
  const look = { name: shown?.name ?? 'Live TV', logo: shown?.logo ?? null, mono: shown?.mono ?? 'TV', hue: shown?.hue ?? 0 }
  return (
    <div ref={box} className={`lv-player${hidden ? ' idle' : ''}`} onMouseMove={wake} onClick={wake}>
      <video ref={video} className="lv-video" playsInline onClick={toggle} onDoubleClick={fullscreen} />
      <div className="lv-player-top">
        <button className="lv-round" aria-label="Back" onClick={() => navigate(-1)}><Icon name="chevron" size={20} /></button>
        <div className="lv-player-title">
          <b>{shown?.name ?? 'Live TV'}</b>
          {shown?.about && <small>{shown.about}</small>}
        </div>
        {!guest && (
          <button className={`lv-round${favourite ? ' on' : ''}`} aria-label={favourite ? 'Take out of My channels' : 'Add to My channels'}
            title={favourite ? 'In My channels' : 'Add to My channels'} onClick={star}><Icon name="star" size={18} /></button>
        )}
      </div>
      {stage === 'playing' && (
        <div className="lv-bar">
          <button className="player-round big" aria-label={paused ? 'Play' : 'Pause'} onClick={toggle}>
            {paused ? <Icon name="play" size={26} /> : <span className="pause-bars" />}
          </button>
          {shown?.state === '24/7'
            ? <span className="lv-onair">24/7</span>
            : behind && !inParty
              ? <button className="lv-onair behind" onClick={goLive} title="Back to the live moment (L)"><i aria-hidden />Go live</button>
              : <span className="lv-onair"><i aria-hidden />Live</span>}
          <span className="player-spacer" />
          {sources && (
            <button className="player-chip lv-channel-chip" onClick={() => setPanel(true)} title={inParty ? 'Channels' : 'Channels (C)'}>
              <small>Channel</small><span>{sources.find(x => x.id === playing)?.name ?? ''}</span>
              <em>{sources.length}</em>
            </button>
          )}
          {inParty
            ? <button className="player-chip" onClick={() => control.current?.openPanel()}><Icon name="nav_party" size={18} /> Party · {Math.max(1, count)}</button>
            : !guest && canHost && <button className="player-chip" onClick={startParty}><Icon name="nav_party" size={18} /> Watch together</button>}
          <button className="player-round" aria-label={muted ? 'Sound on' : 'Mute'} onClick={() => setMuted(m => !m)}>
            <Icon name={muted ? 'sound_off' : 'sound_on'} size={20} />
          </button>
          <button className="player-round" aria-label="Full screen" onClick={fullscreen}>⛶</button>
        </div>
      )}
      {stage !== 'playing' && !(inParty && (stage === 'none' || stage === 'offline')) && (
        <div className="lv-player-note">
          {stage === 'opening' || stage === 'reconnecting'
            ? <><span className="lv-spin" aria-hidden /> {stage === 'reconnecting' ? 'Reconnecting…' : 'Opening…'}</>
            : stage === 'blocked' ? <button className="btn primary" onClick={() => video.current?.play()}><Icon name="play" size={18} /> Play</button>
            : <p>{guest ? 'Off air. Press Back to leave.' : why}</p>}
          {sources && stage === 'none' && (
            <button className="player-chip" onClick={() => setPanel(true)}>Try another channel</button>
          )}
        </div>
      )}
      {panel && sources && (
        <div className="player-panel-scrim" onClick={() => setPanel(false)}>
          <aside className="player-panel glass" aria-label="Channels" onClick={e => e.stopPropagation()}>
            <button className="player-panel-close" onClick={() => setPanel(false)} aria-label="Close"><Icon name="act_close" size={18} /></button>
            <h3>Channels</h3>
            <div className="player-panel-body" role="radiogroup">
              {sources.map((x, n) => (
                <button key={x.id} role="radio" aria-checked={x.id === playing} className={`panel-item lv-channel${x.id === playing ? ' on' : ''}`}
                  onClick={() => { pick(x.id); setPanel(false) }}>
                  <span>{x.name}</span>
                  {/* (Its key, for the first nine.) */}
                  {n < 9 && !inParty && <kbd>{n + 1}</kbd>}
                </button>
              ))}
            </div>
          </aside>
        </div>
      )}
      {hadParty && (
        <Suspense fallback={null}>
          <PartyLive port={port.current} look={look} card={card} stage={stage} playing={s.now} host={!guest} shown={!hidden}
            titleNow={titleNow} control={control} setCount={setCount} pin={pin}
            follow={t => { setFollows(t); setInfo(cardOf(t)) }} play={() => { video.current?.play().catch(() => {}) }}
            retry={() => {
              // (The host asks its server afresh: new links are shared; a friend tries the shared links again.)
              if (!guest) askServer.current = true
              s.again()
            }}
            over={() => { if (guest) setEnded(true); else setHosting(false) }} />
        </Suspense>
      )}
      {soundOff && muted && stage === 'playing' && (
        <button className="pf-sound" onClick={e => { e.stopPropagation(); setSoundOff(false); setMuted(false) }}>
          <Icon name="sound_off" size={18} /> Sound is off  ·  <b>Turn on</b>
        </button>
      )}
      {together && (
        <Suspense fallback={null}>
          <LiveTogether key={together.n} title={together.title} notify={notify} started={() => setHosting(true)} />
        </Suspense>
      )}
      {notice}
    </div>
  )
}


const BEHIND_S = 15   // further behind the live moment than this: "Go live"
const HIDE_MS = 3500  // the controls fade after this long without the pointer moving
