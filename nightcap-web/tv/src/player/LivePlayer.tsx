import { useEffect, useRef, useState } from 'react'
import { handler, opened, type Opened } from '../../../src/livetvHandler'
import { focus as focusEl } from '../focus'
import { Clock } from '../home/Widgets'
import * as live from '../livetv'
import type { LiveCard } from '../livetv'
import { useKeys, useNav, usePlayerScreen } from '../nav'
import { holdAwake, isAsking, setPlaying } from '../playing'
import * as profiles from '../profiles'
import Icon from '../ui/Icon'
import { notify } from '../ui/Notice'
import { ChannelTile, glow, metaOf, MyChannelsSheet } from '../screens/LiveTv'
import { createEngine, type Engine } from './engine'
import Sheet, { type Choice } from '../ui/Sheet'
import { canHost, loadParty } from '../party/lite'
import type { Title } from '../../../src/party/live'
import type { LivePort } from '../../../src/party/liveFollow'
import type { LiveStage, PartyControl } from './PartyLive'
import '../screens/LiveTv.css'
import './Player.css'

// Watching a channel, as on the Android TV. While it plays,
// any key first only brings up its name (top left), the buttons in the middle (Pause, an event's
// Sources, My channels; Pause focused) and the row's channels at the bottom, so nothing changes
// unseen. Down goes from the buttons to the row (Left/Right along it, OK watches one, held: My
// channels), Up back. While it starts the middle shows a turning light; when there's nothing to watch
// (not on yet, off air) it says so there, with the row up and no buttons. The remote's own play/pause
// and channel keys work at once. Each channel's streams are tried best first; one that doesn't start
// within a while counts as failed, and when none plays the server is told (only while the TV is
// online, so a dropped connection never hides a channel).
//
// In a watch party (LivePlayerActivity's party mode): the host shares the channel it plays (Watch together,
// then Party (n)); a guest plays only the host's links (never asking its own server, never reporting to it),
// from the host's link on, in turn. No row and no channel keys; Back twice leaves; the party's parts over it
// (PartyLive, loaded only then). A guest's party over: it plays on with Pause only.

const START_WITHIN_MS = 15_000
/** Playing this long since a reconnect: a later drop is tried again once more. */
const CALM_MS = 30_000
const INFO_FOR_MS = 4_000
const REPORT_EVERY_S = 60
const MIN_REPORT_S = 5
const LONG_PRESS_MS = 500
const PICKS = 'nightcap.tv.live.picks'

type Stage = { s: 'loading' | 'playing' | 'nothing' | 'offline'; eyebrow?: string; title?: string; sub?: string }
/** One stream to try: its address as the party shares it, its place in its list, whether it's HLS, and how
 * this TV opens it (null: it can't). */
type Try = { url: string; n: number; hls: boolean; open: () => Promise<{ url: string; hls?: object } | null>; recipe?: Record<string, unknown> }
type LiveMod = typeof import('../party/liveStream')
type StoreMod = typeof import('../party/store')
/** Offline in a party: tried again this often. */

/** A party's channel as its title says it (the guest's only channel, LPA channelOf). */
export function channelOf(t: Title): LiveCard {
  return { id: t.id, name: t.name, logo: t.logo, mono: t.mono, hue: t.hue, kind: '', kindName: '', countries: [], languages: [], favourite: false, about: t.meta }
}

/** Each profile's last channel of each event, so an event opens on it again. */
const pickKey = (c: LiveCard) => `${profiles.currentId() ?? ''}:${c.id}`
function picks(): Record<string, string> { try { return JSON.parse(localStorage.getItem(PICKS) ?? '{}') } catch { return {} } }
function savePick(c: LiveCard, member: string) { try { localStorage.setItem(PICKS, JSON.stringify({ ...picks(), [pickKey(c)]: member })) } catch { /* storage off */ } }
/** The channel an event's card opens on: this profile's last pick, else its first. */
function memberOf(c: LiveCard) {
  if (!c.channels || c.channels.length < 2) return c.id
  const last = picks()[pickKey(c)]
  return c.channels.find(x => x.id === last)?.id ?? c.channels[0].id
}

export default function LivePlayer({ list, at, row, party: partyAs, title: partyTitle }: {
  list: LiveCard[]; at: number; row: string
  /** Opened in a live party (from its room): as its guest, or its host back in it; [title]: the party's channel. */
  party?: 'guest' | 'host'; title?: Title
}) {
  const nav = useNav()
  // (A note left for later waits for the screen after it.)
  usePlayerScreen()
  const box = useRef<HTMLDivElement>(null)
  const engine = useRef<Engine | null>(null)
  const ready = useRef<Promise<Engine> | null>(null)
  // (Closed for Play on TV: no stream opens in the moment before the screen goes.)
  const closed = useRef(false)
  const [channels, setChannels] = useState(list)
  const [index, setIndex] = useState(() => Math.min(Math.max(0, at), list.length - 1))
  const [picked, setPicked] = useState(index)
  const [member, setMember] = useState<string>(() => partyTitle?.src ?? memberOf(list[index]))
  const [stage, setStage] = useState<Stage>({ s: 'loading', eyebrow: 'Tuning in' })
  const [state, setState] = useState('STARTING')
  const [infoOn, setInfoOn] = useState(true)
  const [shown, setShown] = useState(false)
  const [inRow, setInRow] = useState(false)
  const [paused, setPaused] = useState(false)
  const [panel, setPanel] = useState(false)
  const [menu, setMenu] = useState<LiveCard | null>(null)
  const [attempt, setAttempt] = useState(0)
  // ---------- The watch party ----------
  /** The party's code (loaded once in a party), and this TV's role in it now. */
  const [mods, setMods] = useState<{ lp: LiveMod; store: StoreMod } | null>(null)
  const [role, setRole] = useState<'guest' | 'host' | 'over' | null>(partyAs ?? null)
  const guest = role === 'guest' || role === 'over'
  const inParty = role === 'guest' || role === 'host'
  /** (A guest) the channel the host shares: its links are all it plays. */
  const [follows, setFollows] = useState<Title | null>(partyTitle ?? null)
  const followsRef = useRef(follows)
  followsRef.current = follows
  const [count, setCount] = useState(1)
  const [sheet, setSheet] = useState<{ title: string; subtitle?: string; choices: Choice[]; busy?: boolean; backCloses?: boolean; lines?: number } | null>(null)
  const control = useRef<PartyControl | null>(null)
  const tries = useRef<Try[]>([])
  const [playingTry, setPlayingTry] = useState<{ url: string; n: number } | null>(null)
  const playingRef = useRef(playingTry)
  playingRef.current = playingTry
  const waiting = useRef(false)
  useEffect(() => {
    if (!partyAs) return
    Promise.all([loadParty(), import('../party/liveStream')]).then(([store, lp]) => setMods({ lp, store }), () => {})
  }, [])
  const modsRef = useRef(mods)
  modsRef.current = mods
  const guestNow = useRef(guest)
  guestNow.current = guest
  const inPartyRef = useRef(inParty)
  inPartyRef.current = inParty
  /** (The host back in its party's player) its shared links are played, not asked of its server again. */
  const hostBackRef = useRef(partyAs === 'host')
  /** (The host's Try again) its server is asked afresh, not the links it shared. */
  const askServer = useRef(false)
  /** In a party: whether a stream that won't play is this TV offline (the party's offline screen). */
  const offline = useRef<{ failed(): Promise<boolean>; played(): void; back(): Promise<boolean> } | null>(null)
  useEffect(() => { if (mods && inParty && !offline.current) offline.current = mods.lp.offlineCheck() }, [mods, inParty])
  const ch = channels[index]
  const buttonsOn = stage.s === 'playing'
  const actions = useRef<HTMLDivElement>(null)
  const lastButton = useRef<HTMLElement | null>(null)
  const rowForced = useRef(false)
  const swallowed = useRef<number | null>(null)
  const seconds = useRef(0)
  const playingId = useRef(member)
  playingId.current = member
  const now = useRef({ stage, shown, inRow, paused, panel, picked, index, buttonsOn, channels })
  now.current = { stage, shown, inRow, paused, panel, picked, index, buttonsOn, channels }

  // The TV's player, once; it's told what plays now (Play on TV pauses it while it asks).
  const onPlaying = useRef<() => void>(() => {})
  const onError = useRef<() => void>(() => {})
  useEffect(() => {
    // (hls.js where the TV has it, Samsung too: a stream's handler may give it settings.)
    const p = createEngine(box.current!, {
      playing: () => { setPaused(false); onPlaying.current() },
      paused: () => setPaused(true),
      time() {}, length() {}, buffering() {}, tracks() {}, cue() {},
      ended: () => onError.current(),
      error: () => onError.current(),
    }, true)
    ready.current = p
    p.then(e => { engine.current = e })
    const letGo = holdAwake()
    const unregister = setPlaying({
      pause: () => { const e = engine.current; if (!e || e.isPaused()) return false; e.pause(); return true },
      resume: () => engine.current?.play(),
      // (Play on TV: what it played is told now, under the profile that watched it.)
      close: () => { closed.current = true; report(); engine.current?.stop(); nav.pop() },
    })
    // How long it played, told every minute (and when it changes or closes).
    const tick = setInterval(() => {
      const e = engine.current
      if (e && !e.isPaused() && now.current.stage.s === 'playing') { seconds.current++; if (seconds.current >= REPORT_EVERY_S) report() }
    }, 1000)
    return () => { clearInterval(tick); report(); letGo(); unregister(); p.then(e => e.destroy()) }
  }, [])
  const report = () => {
    const s = seconds.current
    seconds.current = 0
    // (A guest never tells its own server anything: the channel is the host's.)
    if (guestNow.current) return
    if (s >= MIN_REPORT_S && playingId.current) live.watching(playingId.current, s)
  }

  // ---------- Playing ----------

  /** Watch [i] (round the row), an event at [pick] or its last pick. */
  const play = (i: number, pick?: string) => {
    report()
    const n = now.current.channels.length
    const to = ((i % n) + n) % n
    setIndex(to)
    setPicked(to)
    setMember(pick ?? memberOf(now.current.channels[to]))
    setAttempt(a => a + 1)
  }

  // The channel's streams, best first, until one plays.
  useEffect(() => {
    const c = channels[index]
    if (!c) return
    let gone = false, timer: ReturnType<typeof setTimeout> | undefined, attempted = false
    // The channel's stream played this time (so a failure after is a drop, tried again once). Its one
    // retry comes back only after a while playing well: a stream that keeps dropping moves on to the next.
    let played = false, reconnected = false, calm: ReturnType<typeof setTimeout> | undefined
    // (The server asked once more after none of its streams played: once a play. The host playing its own
    // shared links again: one that won't play now isn't the channel's fault.)
    let reasked = false, replaying = false, retry: ReturnType<typeof setTimeout> | undefined
    setPaused(false)
    engine.current?.stop()
    setInfoOn(true)
    // (Not on yet, until its start time: then it's tried.)
    if (c.state === 'upcoming' && (c.startsAt ?? Infinity) > Date.now()) {
      setState('SOON')
      setStage({ s: 'nothing', eyebrow: 'Starts', title: c.startsAt ? live.timeText(c.startsAt) : 'Later', sub: "It isn't on yet. Pick another from the row below." })
      return
    }
    setState('STARTING')
    setStage({ s: 'loading', eyebrow: 'Tuning in' })
    const asGuest = guestNow.current
    const tryFrom = async (streams: Try[], i: number): Promise<void> => {
      clearTimeout(timer)
      const e = await ready.current!
      if (gone || closed.current) return
      const s = streams[i]
      if (!s) {
        e.stop()
        // (Its addresses may have expired, or its list been read again meanwhile: the server once more, from
        // the first, before it's said not to play. In a party, Try again does this.)
        if (!inPartyRef.current && !asGuest && attempted && !reasked) return askAgain(streams)
        noneWorked()
        return
      }
      let got: Opened | null
      try { got = await s.open() } catch { got = null }
      if (gone || closed.current) return
      // (One this TV can't open: on to the next, not counted as a failure.)
      if (!got) return tryFrom(streams, i + 1)
      attempted = true
      const next = () => {
        if (gone || closed.current) return
        onPlaying.current = () => {}
        onError.current = () => {}
        if (now.current.stage.s === 'playing') setStage({ s: 'loading', eyebrow: 'Tuning in' })
        tryFrom(streams, i + 1)
      }
      const failedNow = () => {
        if (gone || closed.current) return
        clearTimeout(calm)
        // (In a party: this TV offline isn't the link failing: the offline screen, which comes back by itself.)
        if (inPartyRef.current && offline.current) {
          const check = offline.current
          void check.failed().then(off => {
            if (gone) return
            if (off) { e.stop(); setStage({ s: 'offline' }); return }
            again()
          })
          return
        }
        again()
      }
      const again = () => {
        // It was playing and dropped (a short outage at the source): the same stream again, once, before
        // the next (the start limit still guards it).
        if (played && !reconnected) {
          reconnected = true
          onPlaying.current = () => {}
          onError.current = () => {}
          setStage({ s: 'loading', eyebrow: 'Reconnecting' })
          tryFrom(streams, i)
          return
        }
        next()
      }
      onPlaying.current = () => {
        clearTimeout(timer)
        // (No subtitles on live channels, as on the Android TV: none the stream carries are shown.)
        e.selectText(null)
        if (gone || now.current.stage.s !== 'loading') return
        played = true
        offline.current?.played()
        setPlayingTry({ url: s.url, n: s.n })
        clearTimeout(calm)
        calm = setTimeout(() => { reconnected = false }, CALM_MS)
        setState('LIVE')
        setStage({ s: 'playing' })
      }
      onError.current = failedNow
      timer = setTimeout(next, START_WITHIN_MS)
      e.open(got!.url, 0, s.hls, undefined, got!.hls)
    }
    function noneWorked() {
      setState('NOT PLAYING')
      setPlayingTry(null)
      setStage({ s: 'nothing', eyebrow: 'Off air', title: attempted ? 'Not playing right now' : "Can't play on this TV",
        sub: asGuest ? 'Press Back to leave.' : 'Pick another from the row below.' })
      // Only a real failure (a stream was tried and the TV is online) hides the channel. (Not one that
      // played here and then dropped: that's the source's outage, not a dead channel. Never a guest's:
      // its links are the host's; nor the host's own shared links played again.)
      if (!asGuest && !replaying && attempted && !played && navigator.onLine !== false) live.failed(member)
    }
    /** The channel isn't on any more: it ended, or its list changed. */
    function goneNow() {
      engine.current?.stop()
      setState('NOT PLAYING')
      setPlayingTry(null)
      setStage({ s: 'nothing', eyebrow: 'Not on any more', title: 'It has ended, or its list changed', sub: 'Pick another from the row below.' })
    }
    /** Live TV not ready on the server (503: starting, not loaded, or this channel not openable now): said, and
     *  asked again when it says (never reported, never hidden). */
    function startingNow(err: live.Starting) {
      engine.current?.stop()
      setState('NOT PLAYING')
      setPlayingTry(null)
      setStage({ s: 'nothing', ...live.notReadyWords(err) })
      retry = setTimeout(() => { if (!gone && !closed.current) setAttempt(a => a + 1) }, err.retryAfterMs)
    }
    /** None of the channel's streams played: the server asked once more for them, from the first. */
    function askAgain(was: Try[]) {
      reasked = true
      setStage({ s: 'loading', eyebrow: 'Tuning in' })
      live.play(member).then(p => {
        if (gone || closed.current) return
        // (The same addresses again: they won't play now either.)
        if (!p.streams.length || live.sameStreams(p.streams, was)) return noneWorked()
        const list = triesOf(p)
        tries.current = list
        attempted = false
        tryFrom(list, 0)
      }, err => {
        if (gone || closed.current) return
        if (err instanceof live.Starting) return startingNow(err)
        if (err instanceof live.Gone) return goneNow()
        noneWorked()
      })
    }
    const triesOf = (p: live.LivePlay): Try[] => p.streams.map((x, n) => ({
      url: x.url, n, hls: x.hls,
      open: async () => (x.recipe ? opened(await handler({ link: x.url, recipe: x.recipe, target: () => live.linkTarget(x.url) })) : { url: x.url }),
      recipe: x.recipe,
    }))
    const lp = modsRef.current?.lp
    // (A host whose party is on: the channel it shares (its links, with their recipes).)
    const hosted = !asGuest && hostBackRef.current && modsRef.current ? lp!.parse(modsRef.current.store.peek().state?.snap?.title) : null
    const f = followsRef.current ?? hosted
    if (asGuest || (hostBackRef.current && !askServer.current && f && f.src === member)) {
      // (A guest: the host's links, from the one it plays, then the rest in turn. The host back in its own
      // party on the same source: the links it shared, so its friends don't tune in again.)
      if (!f || !lp) return
      replaying = !asGuest
      void (async () => {
        const env = await lp.linkEnv()
        const order = asGuest ? lp.order(f.links.length, f.link) : f.links.map((_, n) => n)
        const list = order.map(n => ({ ...lp.sharedLink(f.links[n], n, env), hls: f.links[n].hls }))
        if (gone) return
        tries.current = lp.streamsOf(f.links).map(x => ({ ...x, open: async () => null }))
        tryFrom(list, 0)
      })()
    } else {
      askServer.current = false
      live.play(member).then(p => {
        if (gone) return
        const list = triesOf(p)
        tries.current = list
        tryFrom(list, 0)
      }, err => {
        if (gone) return
        if (err instanceof live.Starting) return startingNow(err)
        // (In a party there's no row: offline, it comes back by itself.)
        if (!inPartyRef.current && err instanceof live.Gone) return goneNow()
        setState('NOT PLAYING')
        setStage(inPartyRef.current ? { s: 'offline' } : { s: 'nothing', eyebrow: "Can't connect", title: 'Server not reachable', sub: 'Try again in a moment, or pick another from the row below.' })
      })
    }
    return () => { gone = true; clearTimeout(timer); clearTimeout(calm); clearTimeout(retry); onPlaying.current = () => {}; onError.current = () => {} }
  }, [attempt])
  // (A guest's party code in: its channel is tuned.)
  useEffect(() => { if (mods && guestNow.current && !playingRef.current) setAttempt(a => a + 1) }, [mods])

  // ---------- What's on screen ----------

  // The name, buttons and row go after a while (not while paused, nothing plays, or a panel or menu is up).
  const [wake, setWake] = useState(0)
  const laterHide = () => setWake(w => w + 1)
  useEffect(() => {
    if (paused || stage.s === 'nothing' || panel || menu) return
    const t = setTimeout(hideControls, INFO_FOR_MS)
    return () => clearTimeout(t)
  }, [wake, paused, stage.s, panel, menu, shown])

  const firstButton = () => actions.current?.querySelector<HTMLElement>('[data-f]') ?? null
  /** The name and row up, and the buttons while something plays (Pause first); else the row has the keys. */
  function showControls() {
    setShown(true)
    setInfoOn(true)
    setPicked(now.current.index)
    if (!now.current.buttonsOn) { if (!now.current.inRow && !noRow.current) { setInRow(true); rowForced.current = true } }
    else if (rowForced.current) { rowForced.current = false; setInRow(false); setTimeout(() => focusEl(firstButton()), 0) }
    else if (!now.current.inRow && !actions.current?.contains(document.activeElement)) setTimeout(() => focusEl(firstButton()), 0)
    laterHide()
  }
  /** Back to the picture: the buttons and row go; the name too, unless a stream is starting. */
  function hideControls() {
    if (now.current.stage.s === 'nothing') return
    setShown(false)
    setInRow(false)
    rowForced.current = false
    if (now.current.stage.s === 'playing') setInfoOn(false)
    ;(document.activeElement as HTMLElement | null)?.blur?.()
  }
  // A stage that comes: nothing to watch brings the row (with its keys); the buttons come and go with it.
  useEffect(() => {
    if (stage.s === 'nothing' || now.current.shown) showControls()
    else if (stage.s === 'playing') laterHide()
  }, [stage])

  const toRow = (on: boolean) => {
    if (!on && !now.current.buttonsOn) return
    setInRow(on)
    setPicked(now.current.index)
    if (on) {
      lastButton.current = actions.current?.contains(document.activeElement) ? document.activeElement as HTMLElement : null
      ;(document.activeElement as HTMLElement | null)?.blur?.()
    } else setTimeout(() => focusEl(lastButton.current?.isConnected ? lastButton.current : firstButton()), 0)
  }

  const togglePause = () => {
    const e = engine.current
    if (!e || !now.current.buttonsOn) return
    // (In a party: Pause pauses only this TV; Play takes it back to everyone.)
    if (inPartyRef.current && control.current) control.current.toggle()
    else if (e.isPaused()) e.play(); else e.pause()
    showControls()
  }
  useEffect(() => { if (stage.s === 'playing') setState(paused ? 'PAUSED' : 'LIVE') }, [paused])

  const toggleFavourite = (i: number) => {
    const c = channels[i]
    if (!c) return
    const on = !c.favourite
    live.favourite(c.id, on).then(() => {
      // (Saved after this player was left: nothing to say on another screen.)
      if (closed.current) return
      setChannels(cs => cs.map((x, n) => (n === i ? { ...x, favourite: on } : x)))
      notify(on ? 'Added to My channels' : 'Taken out of My channels')
    }, () => notify("Couldn't save that. Try again."))
  }
  const backToSources = () => setTimeout(() => focusEl(actions.current?.querySelector<HTMLElement>('[data-act="sources"]') ?? firstButton()), 0)

  // ---------- The watch party ----------

  /** No row (and no channel keys): in a party, or a guest's party over. */
  const noRow = useRef(false)
  noRow.current = inParty || guest
  /** (The host) the channel as it plays now, for the party: the card, the source playing, its streams and the
   * one playing. */
  const titleOf = (lp: LiveMod): Title | null => {
    const c = now.current.channels[now.current.index]
    const ev = c?.channels && c.channels.length > 1 ? c : undefined
    const name = ev?.channels?.find(x => x.id === playingId.current)?.name
    const meta = !c ? '' : c.state ? [c.about, name].filter(Boolean).join('  ·  ') : metaOf(c)
    return lp.liveTitle(c, playingId.current, tries.current, playingRef.current?.n ?? null, meta)
  }
  const titleNow = () => (modsRef.current ? titleOf(modsRef.current.lp) : null)
  /** The player as the party moves it (party/liveFollow.ts). */
  const port = useRef<LivePort | null>(null)
  if (!port.current) port.current = {
    posMs: () => engine.current?.time() ?? 0,
    wantsPlay: () => !!engine.current && !engine.current.isPaused(),
    buffering: () => engine.current?.isBuffering() ?? false,
    window: () => (modsRef.current ? modsRef.current.lp.windowOf((engine.current?.liveDetails?.() ?? null) as Parameters<LiveMod['windowOf']>[0]) : null),
    started: () => now.current.stage.s === 'playing',
    seek: ms => engine.current?.seek(ms),
    setRate: r => engine.current?.setRate(r),
    play: () => engine.current?.play(),
    pause: () => engine.current?.pause(),
  }
  void waiting

  /** Watch together (its start and sheets in the party's own code, loaded only now). */
  const startParty = async () => {
    let store: StoreMod, lp: LiveMod
    try { [store, lp] = await Promise.all([loadParty(), import('../party/liveStream')]) } catch { return notify('Something went wrong. Try again in a moment.') }
    await lp.startLiveParty({
      title: () => titleOf(lp), store, notify, sheet: setSheet, gone: () => closed.current,
      started: () => {
        offline.current = lp.offlineCheck()
        // (From now on, a failover or a return from offline plays the links it shared: friends don't re-tune.)
        hostBackRef.current = true
        setMods({ lp, store })
        setRole('host')
      },
    })
  }
  /** (A guest) the host's new link or source: followed at once; only its line under the name: redrawn. */
  const follow = (t: Title) => {
    const was = followsRef.current
    setFollows(t)
    followsRef.current = t
    if (was && was.src === t.src && was.links[was.link]?.url === t.links[t.link]?.url) return
    setAttempt(a => a + 1)
  }
  const liveStage: LiveStage = stage.s === 'offline' ? 'offline' : stage.s === 'nothing' ? 'none' : stage.s === 'playing' ? 'playing'
    : stage.eyebrow === 'Reconnecting' ? 'reconnecting' : 'opening'

  // ---------- Keys ----------

  // OK in the row: short watches the picked one, held (500 ms) opens its My channels menu.
  const press = useRef<{ timer: ReturnType<typeof setTimeout>; long: boolean } | null>(null)
  useEffect(() => {
    const up = (e: KeyboardEvent) => {
      // (Play on TV asking over the channel: its question's keys, not this row's.)
      if (isAsking()) { press.current = null; return }
      // (A key whose press only brought the controls up: its release does nothing.)
      if (swallowed.current != null && e.keyCode === swallowed.current) { swallowed.current = null; return }
      if (e.keyCode !== 13 && e.key !== 'Enter') return
      const p = press.current
      if (!p) return
      press.current = null
      clearTimeout(p.timer)
      const { picked: k, index: i, stage: st } = now.current
      if (p.long) { if (st.s !== 'nothing') laterHide() }
      // (The same one, not playing: OK tries it again.)
      else if (k !== i || st.s === 'nothing') play(k)
    }
    window.addEventListener('keyup', up)
    return () => window.removeEventListener('keyup', up)
  }, [])

  useKeys((key, e) => {
    if (menu || sheet || isAsking()) return
    const s = now.current
    const first = !e.repeat
    // In a party: its code, panel or screens take the keys first; Back twice leaves; no channel keys, no row.
    if (inPartyRef.current && control.current) {
      if (first && control.current.key(key)) return true
      if (key !== 'back') control.current.disarm()
      if (key === 'chup' || key === 'chdown') return true
      if (key === 'back' && !s.panel) { if (first) { showControls(); control.current.back() } return true }
      if (key === 'down' && !s.panel) return true
    }
    if (noRow.current && (key === 'chup' || key === 'chdown')) return true
    // The remote's own keys say what they do: at once.
    if (key === 'playpause' || key === 'play' || key === 'pause') {
      if (first) {
        const p = engine.current
        if (p && (key === 'playpause' || p.isPaused() === (key === 'play'))) togglePause(); else showControls()
      }
      return true
    }
    if (key === 'chup' || key === 'chdown') {
      if (first) {
        // (An open channel panel was the last one's: it goes.)
        if (s.panel) { setPanel(false); backToSources(); laterHide() }
        play(s.index + (key === 'chup' ? 1 : -1))
      }
      return true
    }
    if (s.panel) {
      if (key === 'back') { setPanel(false); backToSources(); laterHide(); return true }
      return
    }
    if (!s.shown) {
      if (key === 'back') return
      // Hidden: a key only brings up the name, buttons and row, so nothing changes unseen.
      if (first) { swallowed.current = e.keyCode; showControls() }
      return true
    }
    if (s.stage.s !== 'nothing' && !s.paused) laterHide()
    if (s.inRow) {
      switch (key) {
        case 'up': if (first) toRow(false); return true
        case 'back':
          if (s.stage.s === 'nothing') return
          if (s.buttonsOn) toRow(false); else hideControls()
          return true
        case 'left': case 'right': {
          rowForced.current = false        // looking along it now: stay there when it starts
          const n = s.channels.length
          setPicked(p => (((p + (key === 'right' ? 1 : -1)) % n) + n) % n)
          return true
        }
        case 'ok': {
          if (e.repeat || press.current) return true
          const p = { long: false, timer: setTimeout(() => { p.long = true; setMenu(now.current.channels[now.current.picked]) }, LONG_PRESS_MS) }
          press.current = p
          return true
        }
      }
      return true
    }
    switch (key) {
      case 'down': if (first) { toRow(true); rowForced.current = false } return true
      case 'up': return true
      case 'back': hideControls(); return true
    }
  })

  // ---------- Drawing ----------

  const event = ch?.channels && ch.channels.length > 1 ? ch : undefined
  const playingName = event?.channels?.find(x => x.id === member)?.name
  const meta = ch ? (ch.state ? [ch.about, playingName].filter(Boolean).join('  ·  ') : metaOf(ch)) : ''

  // The row kept on the picked one.
  const strip = useRef<HTMLDivElement>(null)
  const [stripShift, setStripShift] = useState(0)
  useEffect(() => {
    // (As the Android TV's: the picked one a little in from the left.)
    const el = strip.current?.children[picked] as HTMLElement | undefined
    if (el) setStripShift(Math.max(0, el.offsetLeft - 48 - 120))
  }, [picked, shown])

  return (
    <div className="player lp">
      <div ref={box} className="player-box lp-box" />
      {stage.s !== 'playing' && stage.s !== 'offline' && !(inParty && stage.s === 'nothing') && ch && (
        <div className={`lp-stage ${stage.s}`}>
          <span className="lp-stage-glow" style={{ background: glow(ch.hue, 0x38, 230, '50%', '50%') }} />
          <div className="lp-stage-body">
            {stage.s === 'loading' && <span className="lp-spinner" />}
            <span className="lp-stage-eyebrow">{stage.eyebrow}</span>
            {stage.title && <b className="lp-stage-title">{stage.title}</b>}
            {stage.sub && <span className="lp-stage-sub">{stage.sub}</span>}
          </div>
        </div>
      )}
      <div className={`lp-info${infoOn ? ' on' : ''}`}>
        <span className="lp-top-shade" />
        {ch && (
          <div className="lp-name">
            <span className="lp-name-tile">
              <span className="lc-tint" style={{ background: glow(ch.hue, 0x5c, 60) }} />
              <NameTileArt c={ch} />
            </span>
            <span className="lp-name-text">
              <span className="lp-state"><i className="live-dot" />{state}</span>
              <b className="lp-title">{ch.name}</b>
              {(guest ? follows?.meta : meta) && <span className="lp-meta">{guest ? follows?.meta : meta}</span>}
            </span>
          </div>
        )}
        <span className="lp-clock"><Clock /></span>
        {shown && buttonsOn && ch && (
          <div ref={actions} className="lp-actions" data-scope={!panel && !inRow ? '' : undefined}>
            <Action icon={paused ? 'play' : 'pause'} label={paused ? 'Play' : 'Pause'} onClick={togglePause} />
            {event && !guest && <Action act="sources" icon="channels" label="Sources" onClick={() => setPanel(true)} />}
            {!inParty && !guest && <Action icon={ch.favourite ? 'star' : 'star_outline'} gold={ch.favourite} label={ch.favourite ? 'In My channels' : 'My channels'} onClick={() => toggleFavourite(index)} />}
            {!inParty && !guest && canHost() && <Action icon="nav_party" label="Watch together" onClick={() => { void startParty() }} />}
            {inParty && <Action icon="nav_party" label="Party" badge={count} onClick={() => control.current?.openPanel()} />}
          </div>
        )}
      </div>
      {!inParty && !guest && <div className={`lp-strip${shown ? ' on' : ''}`}>
        <span className="lp-strip-title">{row}  ·  {picked + 1} of {channels.length}</span>
        <div className="lp-strip-scroll">
          <div ref={strip} className="lp-strip-items" style={{ transform: `translateX(${-stripShift}px)` }}>
            {channels.map((c, n) => (
              <span key={`${c.id}:${n}`} className={`lp-strip-item${n === picked ? ' picked' : ''}${n === picked && inRow ? ' lifted' : ''}`}>
                <ChannelTile c={c} small load={Math.abs(n - picked) < 10} />
              </span>
            ))}
          </div>
        </div>
        <span className={`lp-strip-keys${inRow ? ' on' : ''}`}>◀▶  Look along the row      OK  Watch{buttonsOn ? '      ▲  Back to the buttons' : ''}</span>
      </div>}
      {panel && event?.channels && (
        <SourcesPanel channels={event.channels} member={member} onPick={id => {
          setPanel(false)
          backToSources()
          laterHide()
          if (id === member) return
          savePick(event, id)
          play(index, id)
        }} />
      )}
      {mods && role !== null && ch && port.current && (
        <mods.lp.PartyLive port={port.current} look={{ name: ch.name, logo: ch.logo, mono: ch.mono, hue: ch.hue }} stage={liveStage} playing={playingTry}
          host={role === 'host'} shown={shown || infoOn} titleNow={titleNow} control={control} setCount={setCount} pin={() => engine.current?.pinLevel?.()}
          follow={follow} retry={() => { if (role === 'host') askServer.current = true; setAttempt(a => a + 1) }} close={() => { closed.current = true; nav.pop() }}
          over={() => { setRole(r => (r === 'guest' ? 'over' : null)); setPanel(false) }} />
      )}
      {mods && inParty && (
        <mods.lp.LiveWiring host={role === 'host'} stage={stage.s} member={member} sources={ch?.channels ?? []} control={control} offline={offline}
          goOffline={() => { engine.current?.stop(); setPlayingTry(null); setStage({ s: 'offline' }) }} retune={() => setAttempt(a => a + 1)}
          backTo={src => { setMember(src); setAttempt(a => a + 1) }} />
      )}
      {sheet && <Sheet key={sheet.title} title={sheet.title} subtitle={sheet.subtitle} choices={sheet.choices} busy={sheet.busy} backCloses={sheet.backCloses}
        lines={sheet.lines} onClose={() => setSheet(x => (x === sheet ? null : x))} />}
      {menu && <MyChannelsSheet card={menu} onToggle={() => toggleFavourite(channels.indexOf(menu))} onClose={() => setMenu(null)} />}
    </div>
  )
}

/** The name's tile: the logo, else (none, or it doesn't load) the short name. */
function NameTileArt({ c }: { c: LiveCard }) {
  const [broken, setBroken] = useState<string | null>(null)
  return c.logo && broken !== c.logo ? <img key={c.logo} src={c.logo} alt="" onError={() => setBroken(c.logo)} /> : <b>{c.mono}</b>
}

/** A button in the middle: a glass disc (white when focused, a soft light round it) and its label. */
function Action({ icon, label, onClick, gold, act, badge }: { icon: 'play' | 'pause' | 'channels' | 'star' | 'star_outline' | 'nav_party'; label: string; onClick: () => void; gold?: boolean; act?: string
  /** A count on the disc (Party: how many are in it). */
  badge?: number }) {
  return (
    <button className="lp-act" data-f="" data-act={act} onClick={onClick}>
      <span className="lp-act-box">
        <span className="lp-halo" />
        <span className={`lp-disc${gold ? ' gold' : ''}`}><Icon name={icon} size={24} /></span>
        {badge != null && <span className="lp-badge">{badge}</span>}
      </span>
      <span className="lp-act-label">{label}</span>
    </button>
  )
}

/** An event's channels, popped up over its Sources button (as the player's Source panel), the one playing ticked. */
function SourcesPanel({ channels, member, onPick }: { channels: { id: string; name: string }[]; member: string; onPick: (id: string) => void }) {
  const list = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null)
  useEffect(() => {
    const b = document.querySelector<HTMLElement>('[data-act="sources"]')?.getBoundingClientRect()
    const stage = document.getElementById('root')?.getBoundingClientRect()
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize)
    if (b && stage) setPos({ left: Math.min((b.left - stage.left) / rem, 960 - 300 - 24), bottom: (stage.bottom - b.top) / rem + 10 })
    setTimeout(() => focusEl(list.current?.querySelector<HTMLElement>('[data-chosen]') ?? list.current?.querySelector<HTMLElement>('[data-f]')), 0)
  }, [])
  return (
    <div className="player-panel lp-panel" style={pos ? { left: `${pos.left}rem`, bottom: `${pos.bottom}rem` } : undefined} data-scope="">
      <b className="player-panel-title">Sources</b>
      <div ref={list} className="player-panel-list">
        {channels.map(c => (
          <button key={c.id} className="player-panel-row" data-f="" data-chosen={c.id === member ? '' : undefined} onClick={() => onPick(c.id)}>
            <span className="tick">{c.id === member ? '✓' : ''}</span>
            <span className="player-panel-text"><span>{c.name}</span></span>
          </button>
        ))}
      </div>
    </div>
  )
}
