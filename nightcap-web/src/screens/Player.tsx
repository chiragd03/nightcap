import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { SoundCheck } from '../soundCheck'
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import * as api from '../api'
import { Drag } from '../player/drag'
import { fit, hlsJsOk, isHls, smartSupported } from '../compat'
import type { AudioInfo, Probe } from '../smartplay'
import BackButton from '../components/BackButton'
import Icon from '../components/Icon'
import type { IconName } from '../icons'
import PlayOnTv from '../components/PlayOnTv'
import {
  BACK_NOTE_MS, NOT_IN_BROWSER, OTHER_EPISODES, COULDNT_PLAY_NOW, QUALITY_NAMES, TRY_ANOTHER, Session, languageName, trackLanguages,
  type Carry, type View,
} from '../player/session'
import type { Card, Header, Play, Stream, Subtitle } from '../types'
import { YouTubeVideo } from '../youtube'
import { webHost } from '../player/webHost'
import { Progress, SAVE_EVERY_MS, SwitchMark, nearEnd, sameSubtitle as same, subtitleText, watchdog } from '../player/playback'
import { NextUp, enterIsThePlayers, nextUpAt, skipWindow } from '../player/skips'
import { wide } from '../images'
import { isChunkError, playerShown } from '../appUpdate'
import Problem from '../components/Problem'
import Waiting from '../components/Waiting'
import type { PlayerParty, PlayerPort } from '../party/inPlayer'
import { sawReadable } from '../smartReadable'
import { KEEPS_UP } from '../smartSpeed'
import './Player.css'

// The Nightcap player for the browser, as the Android TV's: a calm loading screen (the
// title's picture, its name and one line), controls over the bottom (the gold play button on the timeline,
// Audio, Subtitles, Quality, Picture, Episodes and Next), panels over the picture, and Up next near the
// end of an episode. Which file plays, and everything about trying, waiting and giving up, is the
// session's (player/session.ts); this draws it and plays what it asks for.
//
// A file is played as it is, or the smart way (smartplay.ts) when the browser would play it wrongly (its
// first audio track isn't the wanted language, or its sound or container is one the browser can't
// handle): the smart way also switches audio tracks inside a file, as the TV does.

const SOUND_CHECK_MS = 4_000     // Chromium: no sound decoded by then means it can't play the sound
const PROBE_MS = 8_000           // looking into a file takes longer than this: it's played as it is
const HIDE_CONTROLS_MS = 3_000
/** The keys Up next takes (the remote's arrows and OK). */
const NEXT_UP_KEYS: Record<string, 'up' | 'down' | 'left' | 'right' | 'ok'> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', Enter: 'ok' }
/** A phone or tablet: taps show and hide the controls, a double tap on a side skips 10 s. (Followed as it
 * changes: a laptop turned into a tablet, a trackpad put on an iPad.) */
const coarse = typeof matchMedia === 'function' ? matchMedia('(pointer: coarse)') : null
function useTouch() {
  const [touch, setTouch] = useState(!!coarse?.matches)
  useEffect(() => {
    if (!coarse) return
    const change = () => setTouch(coarse.matches)
    coarse.addEventListener('change', change)
    return () => coarse.removeEventListener('change', change)
  }, [])
  return touch
}
/** Whether this browser lets the page itself go full screen (an iPhone doesn't). */
const CAN_FULLSCREEN = typeof document !== 'undefined' && !!document.fullscreenEnabled
const DOUBLE_TAP_MS = 280
/** Whether this browser can put the video in a small window of its own (picture-in-picture). */
const CAN_PIP = typeof document !== 'undefined' && !!(document as { pictureInPictureEnabled?: boolean }).pictureInPictureEnabled
/** In a party, no first picture this long after the file's start was asked for: played muted to get one (iOS). */
const IOS_FIRST_PICTURE_MS = 3_000
const noSubscribe = () => () => {}
const noWhere = () => null

// The smart way's code (Mediabunny) is fetched only once a player needs it, not with the app.
let smartLib: Promise<typeof import('../smartplay')> | undefined
const loadSmart = () => (smartLib ??= import('../smartplay'))

type Panel = 'audio' | 'subtitles' | 'quality' | 'picture' | 'episodes' | null
type Fit = 'contain' | 'cover' | 'fill'

/** The watch party's part of the player, fetched only when it opens for a party. */
type PartyMod = typeof import('../party/inPlayer')
const loadPartyMod = () => import('../party/inPlayer')

/** A new player for each title (its own session): the page's state starts afresh. Opened for a watch
 * party (from its room): the party's part first, then the film in it, if this tab is still in that party. */
export default function Player() {
  const { type = 'movie', vid = '' } = useParams()
  useEffect(playerShown, [])
  const forParty = !!(useLocation().state as { party?: boolean } | null)?.party
  const [mod, setMod] = useState<PartyMod | null | undefined>(forParty ? undefined : null)
  const [failed, setFailed] = useState<unknown>()
  useEffect(() => {
    if (!forParty) return
    let off = false
    loadPartyMod().then(async m => { await m.prepare(); if (!off) setMod(m.playsIn(vid) ? m : null) }, e => { if (!off) setFailed(e) })
    return () => { off = true }
  }, [forParty, vid])
  if (failed) {
    return <Problem words={isChunkError(failed) ? 'Nightcap was updated. Reload to keep watching together.' : 'Something went wrong. Try again in a moment.'}
      retry={() => location.reload()} back />
  }
  if (mod === undefined) return <Waiting after={300} />
  return <PlayerView key={`${type}/${vid}${mod ? ' party' : ''}`} type={type} vid={vid} party={mod} />
}

function PlayerView({ type, vid, party }: { type: string; vid: string; party: PartyMod | null }) {
  const [search] = useSearchParams()
  const navigate = useNavigate()
  // The loading picture: the episode's still, else the show's backdrop; nothing when neither loads.
  const sent = useLocation().state as { art?: string; fallback?: string; carry?: Carry; fromRoom?: boolean } | null
  // (Opened from a link or a reload, nothing was sent: the title's own name and backdrop, while it loads.)
  const [header, setHeader] = useState<Header | null>(null)
  useEffect(() => {
    if (sent?.art) return
    let off = false
    api.titlePage(type, vid.split(':')[0]).then(p => { if (!off) setHeader(p.header) }, () => {})
    return () => { off = true }
  }, [])
  const arts = [...new Set([sent?.art, sent?.fallback, header?.backdrop].filter((x): x is string => !!x))]
  const [artAt, setArtAt] = useState(0)
  const art = arts[artAt]
  const fallback = sent?.fallback

  // ---------- The session ----------

  // In a watch party: the party's film player, and the session's host made the party's (party/inPlayer.ts).
  const pp = useRef<PlayerParty | null>(null)
  const port = useRef<PlayerPort>(null as unknown as PlayerPort)
  if (party && !pp.current) pp.current = party.forPlayer(vid, webHost, {
    timeMs: () => port.current.timeMs(), lengthMs: () => port.current.lengthMs(), isPlaying: () => port.current.isPlaying(),
    buffering: () => port.current.buffering(), play: () => port.current.play(), pause: () => port.current.pause(),
    seekTo: ms => port.current.seekTo(ms), setRate: r => port.current.setRate(r), setMuted: m => port.current.setMuted(m),
    note: t => port.current.note(t), title: () => port.current.title(), otherTitle: () => port.current.otherTitle(),
  })
  const fp = pp.current?.film ?? null
  // (Whether the party is on now (it may end, or another tab take it), and where it's held: drawn again
  // when either changes.)
  const partyNow = useSyncExternalStore(party ? party.subscribe : noSubscribe,
    party ? () => `${party.peek().where}|${!!fp?.inParty}` : noWhere)
  const inParty = !!fp?.inParty
  const elsewhere = !!fp && partyNow?.startsWith('elsewhere') === true
  /** In a party now (read when called: a callback may run after it ended). */
  const partyOn = () => !!fp?.inParty
  // (Everyone hears the party's language, whatever this profile usually picks; never kept as its pick.)
  const carried = (): Carry => {
    const language = pp.current?.language()
    return language ? { ...sent?.carry, pick: language } : sent?.carry ?? {}
  }
  const fresh = () => new Session(type, vid, pp.current ? null : search.get('binge'), carried(), null, pp.current?.host ?? webHost)
  const session = useRef<Session>(null as unknown as Session)
  if (!session.current) session.current = fresh()
  const s = session.current
  const [view, setView] = useState<View>(s.view)
  useEffect(() => {
    // (React may run this twice in development, closing the first: a closed one is made again.)
    let ses = session.current
    if (ses.isClosed()) { ses = fresh(); session.current = ses }
    ses.onChange(setView)
    api.profilePage().then(p => { const want = p.settings?.subtitles; ses.setProfileSubs(typeof want === 'string' ? want : null) }, () => {})
    void ses.load()
    return () => ses.close()
  }, [])
  const play = view.play
  const open = view.open
  // (The file playing now: more sources may have moved it in the list since it was opened.)
  const stream = open ? s.stream() : undefined

  // ---------- The video ----------

  const video = useRef<HTMLVideoElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const [paused, setPaused] = useState(false)
  const [blocked, setBlocked] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const [time, setTime] = useState(0)
  const [length, setLength] = useState(0)
  const [muted, setMuted] = useState(false)
  const [picture, setPicture] = useState<Fit>('contain')
  // In a party: its own mute while a file opens; the sound off because the browser wouldn't start it with
  // sound ("Sound is off · Turn on", owner decision D8); the browser wouldn't start it at all (a click does).
  const [partyMuted, setPartyMuted] = useState(false)
  const [soundOff, setSoundOff] = useState(false)
  const [partyBlocked, setPartyBlocked] = useState(false)
  const waitingNow = useRef(false)
  waitingNow.current = waiting

  // How the file is played: as it is, or the smart way (its audio track chosen). Worked out before its
  // <video> is put on the page. The file's tracks, once read, stay for switching audio inside it.
  const [mode, setMode] = useState<{ attempt: number; smart?: { found: Probe; audio: AudioInfo } }>()
  const probed = useRef<{ attempt: number; found: Probe; languages: (string | null)[]; switchable: boolean[] } | null>(null)
  useEffect(() => {
    setMode(undefined)
    setBlocked(false)
    setWaiting(false)
    if (probed.current && !probed.current.found.input.disposed) probed.current.found.input.dispose()
    probed.current = null
    if (!open) return
    const st = s.stream()
    // (An HLS stream, YouTube, or no smart way here: played as it is.)
    if (!st || open.youtube || !smartSupported() || isHls(st)) { setMode({ attempt: open.attempt }); return }
    let gone = false, settled = false, reading: { dispose(): void; disposed: boolean } | undefined
    // (Looking into it took too long: played as it is; a late answer lists its tracks, and puts the wanted
    // language right if it's another of them.)
    const plain = () => { if (!gone && !settled) { settled = true; setMode({ attempt: open.attempt }) } }
    const timer = setTimeout(plain, PROBE_MS)
    loadSmart().then(lib => lib.probe(open.url, i => { reading = i })).then(f => {
      clearTimeout(timer)
      if (gone) return f.input.dispose()
      // Each track's language as the server reads it (its own name when its tag says nothing or English),
      // and which the smart way can switch to.
      const languages = trackLanguages(f.audio, st.fileAudio)
      const switchable = f.audio.map(a => f.videoPlayable && a.convertible)
      probed.current = { attempt: open.attempt, found: f, languages, switchable }
      // (This page may read files of its kind: a party counts their other tracks from now on.)
      sawReadable(st, true)
      // (The track that was playing in this very file, or a picked one carried in the same release; else the
      // wanted language, the title's own, or the first: one the smart way can play.)
      const kept = s.trackToOpen()
      const by = (code: string | null) => (code ? languages.findIndex((l, i) => l === code && (i === 0 || switchable[i])) : -1)
      const at = [kept ?? -1, by(s.wantedAudio()), by(s.originalAudio()), 0].find(i => i >= 0 && !!f.audio[i] && (i === 0 || switchable[i]))!
      if (settled) {
        s.setTracks(open.attempt, { languages, playing: 0, switchable })
        // (Playing its first track already: the wanted one, if it's another, switched to from where it is.)
        const want = by(s.wantedAudio())
        if (want > 0) s.switchTo_(languages[want]!, () => switchTrack(want))
        return
      }
      settled = true
      const audio = f.audio[at]
      const smart = f.videoPlayable && !!audio && (at !== 0 || !audio.playable || fit(st) === 'no')
      s.setTracks(open.attempt, { languages, playing: smart ? at : 0, switchable })
      setMode(smart ? { attempt: open.attempt, smart: { found: f, audio } } : { attempt: open.attempt })
    }, e => {
      clearTimeout(timer)
      // (The host sends no CORS headers: a TypeError, while online; an HTTP status was readable, so not that.)
      if (e instanceof TypeError && navigator.onLine && !/Error fetching/.test(e.message)) { s.unreadable(open.attempt); sawReadable(st, false) }
      plain()
    })
    return () => { gone = true; clearTimeout(timer); if (reading && !reading.disposed && !probed.current) reading.dispose() }
    // (The file to open, by its attempt: nothing else restarts it.)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open?.attempt])
  useEffect(() => () => { if (probed.current && !probed.current.found.input.disposed) probed.current.found.input.dispose() }, [])
  const ready = !!open && mode?.attempt === open.attempt
  const smart = ready ? mode?.smart : undefined
  // (Its time to start counts from here: looking into the file took some of it.)
  useEffect(() => { if (ready && open) s.begin(open.attempt) }, [ready, open?.attempt])

  // The smart way: Mediabunny feeds the <video> from where playback is up to. If it fails before playing,
  // the file is played as it is; after, as any file that stopped playing.
  const smartFrom = useRef(0)
  const switchMark = useRef(new SwitchMark()).current
  const stayPaused = useRef(false)
  // (Another file: no switch of the last one's under way.)
  useEffect(() => { switchMark.clear(); stayPaused.current = false }, [open?.attempt])
  /** The smart way's player, while one plays (a party's jumps ask it where they'll land). */
  const smartPlayer = useRef<import('../smartplay').SmartPlayer | null>(null)
  useEffect(() => {
    const v = video.current
    if (!smart || !v || !open) return
    let player: { destroy(): void } | undefined, gone = false
    // (In a party: from the party's spot as it is now, moved on to the next keyframe, so the first picture
    // is exactly there and waits in place for the party.)
    const party = !smartFrom.current && partyOn() ? fp!.openAt() : null
    const from = smartFrom.current > 0 ? smartFrom.current : (party ?? open.at) / 1000
    smartFrom.current = 0
    const at = from < smart.found.duration - 10 ? from : 0
    loadSmart().then(async lib => {
      if (gone) return
      const start = party !== null && at > 0 ? await lib.keyAtOrAfter(smart.found, at) : at
      if (gone) return
      player = smartPlayer.current = new lib.SmartPlayer(v, smart.found, smart.audio, start, () => {
        if (s.isStarted()) return s.error(open.attempt, 'stopped playing (smart)')
        // (Played as it is instead: its first track is what's heard.)
        const p = probed.current
        if (p) s.setTracks(open.attempt, { languages: p.languages, playing: 0, switchable: p.switchable })
        setMode(m => (m?.smart === smart ? { attempt: open.attempt } : m))
      })
      // (With the watch party's debug log on: the smart way's player, to look at from the console.)
      try { if (localStorage.getItem('nightcap.party.debug') === '1') (window as unknown as Record<string, unknown>).nightcapSmart = player } catch { /* storage blocked */ }
    }, e => {
      // (In a party, a deploy took the code away: Reload, never a file that failed.)
      if (gone) return
      if (partyOn() && isChunkError(e)) setChunkGone(true)
      else setMode(m => (m?.smart === smart ? { attempt: open.attempt } : m))
    })
    return () => { gone = true; player?.destroy(); smartPlayer.current = null }
  }, [smart])
  // (In a party: a file the smart way converts slower than it plays can never keep up with the others; it
  // would fall behind, be lined up and fall behind again for ever. Given up on, as a file that doesn't
  // play in this browser: the next one in the party's version, or the usual order.)
  useEffect(() => {
    if (!smart || !open || !fp) return
    const at = open.attempt
    const t = setInterval(() => {
      const sp = smartPlayer.current
      const speed = sp?.speed()
      if (!partyOn() || speed == null || speed >= KEEPS_UP) return
      clearInterval(t)
      s.error(at, `converts slower than it plays (smart, ${speed.toFixed(2)}x)`, { retry: false, network: false })
    }, 5_000)
    return () => clearInterval(t)
  }, [smart])

  /** Audio: a track of this file, switched to the smart way from where it is. */
  const switchTrack = (track: number) => {
    const p = probed.current
    const found = p?.found
    const v = video.current
    if (!p || !found || !open || !found.audio[track] || !p.switchable[track]) return false
    smartFrom.current = v?.currentTime ?? 0
    switchMark.set(smartFrom.current)
    // (Switched while paused: it stays paused once the new track is in.)
    stayPaused.current = !!v?.paused
    s.setTracks(open.attempt, { languages: p.languages, playing: track, switchable: p.switchable })
    setMode({ attempt: open.attempt, smart: { found, audio: found.audio[track] } })
    return true
  }

  const [chunkGone, setChunkGone] = useState(false)
  // An HLS stream: hls.js feeds the <video> wherever it can run (compat.ts). A fatal error is the file failing.
  const hlsJs = ready && !!stream && isHls(stream) && hlsJsOk && !smart && !open?.youtube
  useEffect(() => {
    const v = video.current
    if (!hlsJs || !v || !open) return
    let hls: { destroy(): void } | undefined, gone = false
    import('hls.js').then(({ default: Hls }) => {
      if (gone) return
      // (In a party: loaded from the party's spot, not from the start and then moved.)
      const from = pp.current ? (pp.current.film.openAt() ?? open.at) / 1000 : -1
      const h = new Hls({ maxBufferLength: 30, ...(from > 0 ? { startPosition: from } : {}) })
      h.on(Hls.Events.ERROR, (_e, data) => { if (data.fatal && !gone) s.error(open.attempt, "couldn't be opened (hls)") })
      h.loadSource(open.url)
      h.attachMedia(v)
      hls = h
    }, e => {
      if (gone) return
      // (In a party, a deploy took the code away: Reload, never a file that failed.)
      if (pp.current && isChunkError(e)) setChunkGone(true)
      else s.error(open.attempt, "couldn't be opened (hls)")
    })
    return () => { gone = true; hls?.destroy() }
  }, [hlsJs, open?.attempt])

  // A YouTube video: YouTube's own player, looking to the rest of the player like its <video> (youtube.ts).
  const ytBox = useRef<HTMLDivElement>(null)
  const handlers = useRef({ meta: () => {}, playing: () => {}, time: () => {}, ended: () => {}, pause: () => {}, waiting: () => {}, error: () => {},
    data: () => {}, play: () => {}, progress: () => {} })
  const yt = ready ? open?.youtube : undefined
  useEffect(() => {
    const el = ytBox.current
    if (!yt || !el || !open) return
    // (In a party: held on its first picture at the party's spot as it is when it gets there.)
    const v = new YouTubeVideo(el, yt, open.at / 1000, partyOn() ? { hold: () => (fp!.openAt() ?? open.at) / 1000 } : {})
    ;(video as { current: unknown }).current = v
    const on = (t: string, fn: keyof typeof handlers.current) => v.addEventListener(t, () => handlers.current[fn]())
    on('loadedmetadata', 'meta'); on('playing', 'playing'); on('timeupdate', 'time'); on('ended', 'ended')
    on('pause', 'pause'); on('waiting', 'waiting'); on('error', 'error')
    on('loadeddata', 'data'); on('play', 'play'); on('progress', 'progress')
    return () => { v.destroy(); if ((video as { current: unknown }).current === v) (video as { current: unknown }).current = null; el.innerHTML = '' }
  }, [yt, open?.attempt])

  // ---------- Subtitles: fetched as text and handed to the video as a local file ----------

  const [subtitle, setSubtitle] = useState<Subtitle | null>(null)
  const [subtitleSrc, setSubtitleSrc] = useState<string>()
  // The subtitles wanted (picked for this show, else the profile's), once the play answer is in.
  useEffect(() => {
    if (!play) return
    const want = s.subsWant()
    setSubtitle(want === 'off' ? null : s.subtitleList().find(x => x.lang === want) ?? null)
  }, [play?.id, view.everStarted])
  // (Subtitles that came late, add-ons still answering: picked as they would have been, when none is showing.)
  const subsCount = play?.subtitles.length ?? 0
  useEffect(() => {
    if (!play || subtitle || !view.everStarted) return
    const want = s.subsWant()
    const there = want === 'off' ? undefined : s.subtitleList().find(x => x.lang === want)
    if (there) setSubtitle(there)
  }, [subsCount])
  useEffect(() => {
    setSubtitleSrc(undefined)
    if (!subtitle) return
    let url: string | undefined, gone = false
    subtitleText(s, subtitle, () => gone).then(text => {
      if (gone) return
      url = URL.createObjectURL(new Blob([text.startsWith('WEBVTT') ? text : srtToVtt(text)], { type: 'text/vtt' }))
      setSubtitleSrc(url)
    }).catch(() => { if (!gone) { setSubtitle(null); s.note("Couldn't load those subtitles", BACK_NOTE_MS) } })
    return () => { gone = true; if (url) URL.revokeObjectURL(url) }
  }, [subtitle])
  useEffect(() => {
    const tracks = video.current?.textTracks
    if (tracks?.[0]) tracks[0].mode = 'showing'
  }, [subtitleSrc, open?.attempt, mode])

  // ---------- Progress ----------

  const progress = useRef(new Progress()).current
  /** The file's length as it opened (a smart conversion may end the video early: not the file's end). */
  const lengthNow = useRef(0)
  /** The length of the file that last played well (s): what a save measures against while another opens. */
  const goodLength = useRef(0)
  const partyFurthest = useRef(0)
  const save = useCallback((leaving = false, finished = false) => {
    if (!play) return
    const v = video.current
    // (Mid-switch or reconnecting: where it had got to.)
    // (Measured against the file that last played well while another opens: an error clip's length
    // never makes where it got to look like the end.)
    const started = s.isStarted() && !!v
    const position = started ? v.currentTime * 1000 : s.resumeFrom()
    // (A party never moves this profile's saved place back: joining one at 0:20 keeps 1:40, and a host's
    // jump back keeps the furthest place reached.)
    const p = pp.current
    if (p && p.film.inParty && !finished) {
      if (position < Math.max(p.resumeAt(), partyFurthest.current)) return
      partyFurthest.current = Math.max(partyFurthest.current, position)
    }
    const part = progress.next(s, position, (started ? v.duration || length : goodLength.current) * 1000, finished)
    if (!part) return
    api.saveProgress({ type: play.type, id: play.id, origin: 'direct', ...part }, leaving).then(ok => progress.answered(s, part, ok))
  }, [play, length, s])
  const saveNow = useRef(save)
  saveNow.current = save
  // Handing over to another episode, or finished: its last save made; leaving doesn't overwrite it.
  const leaving = useRef(false)
  useEffect(() => {
    if (!view.everStarted) return
    const t = setInterval(() => { if (!leaving.current) saveNow.current() }, SAVE_EVERY_MS)
    const bye = () => { if (!leaving.current) saveNow.current(true) }
    window.addEventListener('pagehide', bye)
    return () => { clearInterval(t); window.removeEventListener('pagehide', bye); if (!leaving.current) saveNow.current(true) }
  }, [view.everStarted])

  // ---------- Video events ----------

  const attempt = open?.attempt ?? -1
  const onMeta = () => {
    const v = video.current!
    if (v.duration && isFinite(v.duration)) {
      // (Kept only once the session takes it: an error clip's length is never the film's.)
      s.length(attempt, v.duration * 1000)
      if (s.attemptNow() === attempt) {
        setLength(v.duration)
        lengthNow.current = v.duration
        if (s.isStarted()) goodLength.current = v.duration
        // (Its length known: a copy that runs much longer or shorter than the host's is another version.)
        // (The smart way's video may end early (where its conversion got to): the file's own length.)
        // (Its tracks as it plays: every one the smart way, the first as it is, so its seat never says it's
        // in step in a language it doesn't play.)
        if (partyOn()) fp!.copy = pp.current!.copyOf(s.stream(), (smart ? smart.found.duration : v.duration) * 1000, !!smart)
      }
    }
    // (Found not to be the video, or another file opening meanwhile: this one isn't started.)
    if (s.attemptNow() !== attempt) return
    // In a party: moved to the party's spot as it is now, and held on its first picture, never played.
    if (partyOn()) return partyMeta()
    // (Another tab holds the party: this one only says so; its film doesn't play, and waits as a start
    // waiting for a click does, never a file that failed.)
    if (elsewhere) { setPaused(true); s.blocked(attempt); return }
    // (The smart way starts where playback is up to by itself.)
    const at = open ? open.at / 1000 : 0
    if (!smart && at > 0 && (!v.duration || at < v.duration - 10)) v.currentTime = at
    if (stayPaused.current && s.isStarted()) { stayPaused.current = false; setPaused(true); return }
    v.play().catch(e => {
      if ((e as Error).name === 'NotAllowedError') { setBlocked(true); s.blocked(attempt) }
      setPaused(true)
    })
  }
  const soundCheck = useRef(new SoundCheck())
  const onPlaying = () => {
    setBlocked(false)
    setWaiting(false)
    setPaused(false)
    if (fp && (partyOn() || first.current)) { if (partyPlaying()) return }
    else if (!s.isStarted()) {
      s.startedPlaying(attempt, (video.current?.currentTime ?? 0) * 1000)
      if (s.isStarted()) { goodLength.current = lengthNow.current || video.current?.duration || 0; soundCheck.current.started() }
    }
    // Chromium plays an MKV's picture even when it can't decode its sound: check there's sound, at the
    // file's first real playing (in a party that's after its held first picture; not after a reconnect).
    if (!s.isStarted() || !soundCheck.current.due()) return
    const v = video.current as HTMLVideoElement & { webkitAudioDecodedByteCount?: number }
    const at = attempt
    setTimeout(() => {
      if (v && v.webkitAudioDecodedByteCount === 0 && !v.paused) s.error(at, 'no sound in this browser', { retry: false, network: false })
    }, SOUND_CHECK_MS)
  }

  // ---------- The film in a watch party ----------

  /** The file being opened and its first picture, still to come: from where (s), and by which event. */
  const first = useRef<{ attempt: number; at: number; fallback: boolean; pausing?: boolean } | null>(null)
  const fallbackTimer = useRef(0)
  /** iOS doesn't load a picture without playing: if none comes in a few seconds, the file is played
   * muted, paused at once, and moved to the party's spot (owner plan N-S4). */
  const armFallback = () => {
    clearTimeout(fallbackTimer.current)
    const at = attempt
    fallbackTimer.current = window.setTimeout(() => {
      const f = first.current, v = video.current
      if (!f || f.attempt !== at || !v || s.attemptNow() !== at) return
      if (!partyOn()) return
      f.fallback = true
      setPartyMuted(true)
      v.muted = true
      v.play()?.catch(() => {})
    }, IOS_FIRST_PICTURE_MS)
  }
  // (A party file's <video> is on the page: its first picture is waited for from now.)
  useEffect(() => {
    if (!partyOn() || !ready || !open || open.youtube) return
    first.current = { attempt: open.attempt, at: -1, fallback: false }
    return () => clearTimeout(fallbackTimer.current)
  }, [ready, open?.attempt])
  const partyMeta = () => {
    const v = video.current!
    const at = (fp!.openAt() ?? open?.at ?? 0) / 1000
    first.current = { attempt, at, fallback: first.current?.attempt === attempt && first.current.fallback }
    // (YouTube's player says its details only once held at the spot: its first picture follows at once.
    // The smart way puts the picture at its own start, a keyframe at the party's spot, by itself: its first
    // picture is waited for there; the timeline moves it if the party has gone on meanwhile.)
    if (open?.youtube) return
    if (smart) {
      if (v.readyState >= 2 && !v.seeking && v.currentTime > 0) partyFirstPicture()
      return
    }
    // (Already in place for the party (hls.js or the smart way loaded from its spot, a moment ahead): left there,
    // it waits in place; moved only when it's elsewhere, and the smart way to a keyframe.)
    const near = v.currentTime > 0 && fp!.opensNear(v.currentTime * 1000)
    if (at > 0 && !near && (!v.duration || at < v.duration - 1) && Math.abs(v.currentTime - at) > 0.05) port.current.seekTo(at * 1000)
    else if (v.readyState >= 2) return partyFirstPicture()
    // (No picture within a few seconds of the file's details (iOS loads none without playing): played muted.)
    armFallback()
  }
  /** Its picture is up at the party's spot: the session's start (no "Resumed at"; its own place isn't
   * the party's), shown paused, and the party's timeline takes over. */
  const partyFirstPicture = () => {
    const f = first.current, v = video.current
    if (!f || f.attempt !== attempt || !v || !fp || v.seeking || f.at < 0) return
    first.current = null
    setWaiting(false)
    clearTimeout(fallbackTimer.current)
    s.startedPlaying(attempt, -1)
    if (s.isStarted()) { goodLength.current = lengthNow.current || v.duration || 0; soundCheck.current.started() }
    setPaused(true)
    fp.firstPicture()
  }
  /** The video plays: the iOS fallback's muted play (paused at once, moved to the spot), or the party's. */
  const partyPlaying = (): boolean => {
    const f = first.current, v = video.current
    if (f && f.attempt === attempt && v) {
      // (Paused at once; the first picture follows that pause's own event (onPause), so the event can
      // never arrive after the film is the party's and be taken for the viewer's.)
      if (f.fallback && !f.pausing) { f.pausing = true; v.pause() }
      return true
    }
    setPartyBlocked(false)
    fp!.playing()
    return false
  }
  /** A pause in a party: whose it was. Before the first picture it's this page's own (the iOS start's);
   * after, the film player tells its own from the viewer's. */
  const partyPause = (v: { currentTime: number; duration: number; ended?: boolean }) => {
    setWaiting(false)
    const f = first.current
    if (f && f.attempt === attempt) {
      if (f.pausing) {
        f.pausing = false
        const at = (fp!.openAt() ?? f.at * 1000) / 1000
        if (at > 0 && Math.abs(v.currentTime - at) > 0.05) v.currentTime = at
        else partyFirstPicture()
      }
      return
    }
    fp!.paused(!!v.ended || (!!v.duration && v.duration - v.currentTime < 0.5))
    save()
  }
  /** The party's play: with sound after a press on the page, else muted with "Sound is off · Turn on"; one
   * the browser refuses even muted waits for a click. */
  const partyPlay = (): Promise<void> | undefined => {
    const v = video.current
    if (!v) return
    const ua = (navigator as { userActivation?: { hasBeenActive: boolean } }).userActivation
    if (ua && !ua.hasBeenActive && !v.muted) { v.muted = true; setSoundOff(true) }
    const refused = (e: unknown) => { if (video.current === v) { setPartyBlocked(true); fp?.blocked() } throw e }
    // (Answered once the browser has played it, with sound or muted; refused only when muted won't do either.)
    return v.play()?.catch(e => {
      if ((e as Error).name !== 'NotAllowedError' || video.current !== v) throw e
      if (v.muted) return refused(e)
      v.muted = true
      setSoundOff(true)
      return v.play()?.catch(refused)
    })
  }
  const partyTitle = () => {
    const t: Record<string, unknown> = { kind: 'vod', id: vid, type, name: play?.name ?? header?.name ?? '' }
    if (play?.episode) t.episode = play.episode
    if (art) t.art = art
    return t
  }
  /** The time last shown (a jump the video made by itself is measured from it). */
  const shownAt = useRef(0)
  port.current = {
    timeMs: () => (video.current?.currentTime ?? 0) * 1000,
    lengthMs: () => { const d = video.current?.duration; return d && isFinite(d) ? d * 1000 : 0 },
    isPlaying: () => !!video.current && !video.current.paused,
    buffering: () => waitingNow.current,
    play: partyPlay,
    pause: () => { video.current?.pause() },
    // (The smart way: where it lands as asked (converted already, or the next keyframe); the film then waits
    // in place for the party rather than landing on an earlier picture.)
    seekTo: ms => {
      const v = video.current
      if (!v) return
      switchMark.clear()
      const sp = smartPlayer.current
      if (!sp) { v.currentTime = ms / 1000; return }
      void sp.landingFor(ms / 1000).then(t => { if (video.current === v && smartPlayer.current === sp) v.currentTime = t })
    },
    setRate: r => { const v = video.current; if (v && !open?.youtube) v.playbackRate = r },
    // (YouTube's player has no speeds between 1 and 1.25: the party lines it up by jumps only.)
    canRate: () => !open?.youtube,
    // (Set on the element too: the iOS start muted it there, and the party ending must give the sound back.)
    setMuted: m => { setPartyMuted(m); const v = video.current; if (v) v.muted = m || muted || soundOff },
    note: t => pp.current?.say(t),
    title: partyTitle,
    otherTitle: () => toRoom(),
  }
  // (Each file opened or swapped: hands off until its first picture; its copy for the room.)
  useEffect(() => {
    if (!partyOn()) return
    fp!.opening()
    if (open) fp!.copy = pp.current!.copyOf(s.stream(), 0)
  }, [open?.attempt])
  // (Every source failed: the others see it isn't playable here.)
  useEffect(() => { if (partyOn() && view.ended) fp!.copy = 'none' }, [view.ended])
  /** Back to the party's room: the entry before when the film was opened from it (no second room in the
   * history: Back there goes where the room came from), else in the film's place. */
  const leftForRoom = useRef(false)
  const toRoom = () => {
    // (Once: two calls before the page changes (a burst of party news) must not go back two pages.)
    if (leftForRoom.current) return
    leftForRoom.current = true
    if (sent?.fromRoom && (window.history.state?.idx ?? 0) > 0) navigate(-1)
    else navigate('/party', { replace: true })
  }
  // The party's film on the page: it follows the party; closed, it lets go (a host's start not begun yet
  // is taken back, unless the host moved the party to another episode).
  const movedOn = useRef(false)
  useEffect(() => {
    const p = pp.current
    if (!p) return
    p.mount()
    const wake = () => { if (document.visibilityState === 'visible') p.film.wake(); else p.film.hid() }
    document.addEventListener('visibilitychange', wake)
    addEventListener('pageshow', wake)
    return () => { document.removeEventListener('visibilitychange', wake); removeEventListener('pageshow', wake); p.unmount(!movedOn.current) }
  }, [])
  // (Play, pause and jumps from the system: the keyboard's media keys, picture-in-picture's buttons, a
  // phone's lock screen. In a party they're the viewer's own presses, owner decision D18.)
  // (Once the party is over, the player's own: the Android TV's WatchActivity sends them to the party only
  // while in one.)
  const media = useRef({ play: () => {}, pause: () => {}, seekBy: (_by: number) => {}, seekTo: (_t: number) => {} })
  useEffect(() => {
    const ms = (navigator as { mediaSession?: MediaSession }).mediaSession
    if (!fp || !ms) return
    const set = (a: MediaSessionAction, h: MediaSessionActionHandler | null) => { try { ms.setActionHandler(a, h) } catch { /* not supported */ } }
    set('play', () => media.current.play())
    set('pause', () => media.current.pause())
    set('seekbackward', d => media.current.seekBy(-(d.seekOffset ?? 10)))
    set('seekforward', d => media.current.seekBy(d.seekOffset ?? 10))
    set('seekto', d => { if (d.seekTime != null) media.current.seekTo(d.seekTime) })
    return () => { for (const a of ['play', 'pause', 'seekbackward', 'seekforward', 'seekto'] as MediaSessionAction[]) set(a, null) }
  }, [])
  // (Another tab took the party: this film stops, and says so.)
  useEffect(() => { if (elsewhere) video.current?.pause() }, [elsewhere])
  // (The party ended while a file waited on its first picture, held: it plays as any file does.)
  useEffect(() => {
    if (!fp || inParty || elsewhere) return
    if (first.current) { first.current = null; clearTimeout(fallbackTimer.current); video.current?.play()?.catch(() => {}) }
  }, [inParty])
  // Mid-film, waiting with nothing arriving for a while: the connection dropped, though the browser
  // may never say so (the TV's watchdog). The same file is opened again from where it was.
  const dog = useRef<{ arriving(): void } | null>(null)
  useEffect(() => {
    if (!waiting || paused || !view.everStarted || !open) return
    const at = open.attempt
    // (Data still arriving, a slow connection, is waited for: only nothing at all for a while is a drop.)
    const d = watchdog({
      arrived: () => { const b = video.current?.buffered; let total = 0; if (b) for (let i = 0; i < b.length; i++) total += b.end(i) - b.start(i); return total },
      // (YouTube's ad playing, its time standing still: waited for, as it isn't the connection.)
      switching: () => switchMark.active || !!(video.current as { inAd?: boolean } | null)?.inAd,
      fail: () => s.error(at, 'stopped arriving'),
    })
    dog.current = d
    return () => { d.stop(); dog.current = null }
  }, [waiting, paused, view.everStarted, open?.attempt])
  // Up next (Next Up), near the end of an episode or at its credits (player/skips.ts).
  const [, redrawNext] = useState(0)
  const [nextUp] = useState(() => new NextUp(() => redrawNext(n => n + 1)))
  const upNext = nextUp.view.shown ? nextUp.view : null
  // Skip intro: pressed for this intro (it stays away until playback is past the intro, or back before it).
  const skippedIntro = useRef(false)
  const onTime = () => {
    // (An old file's last word while the next one takes its place: nothing to show.)
    const v = video.current
    if (!v) return
    const now = v.currentTime
    progress.tick(now, v.paused)
    dog.current?.arriving()
    setTime(now)
    // (Switching tracks, the video restarts its source from 0 for a moment: where it was stays.)
    if (switchMark.time(s, now)) s.time(attempt, now * 1000)
    shownAt.current = now * 1000
    // (Skip intro's times, asked once the length has stayed the same a while; the button's window.)
    const lenMs = goodLength.current * 1000
    s.skipsTick(attempt, now * 1000, lenMs)
    skippedIntro.current = skipWindow(s.skips(lenMs), now * 1000, skippedIntro.current).skipped
    // (In a party nothing comes next by itself: the host picks what's next.)
    if (partyOn()) return
    // Up next, near the end of an episode or at its credits; back out of it, it goes (and may come again).
    const left = v.duration ? v.duration - now : Infinity
    nearEnd(s, play?.next?.id, left)
    if (play?.next && v.duration) nextUp.tick(now * 1000, v.duration * 1000, s.skips(lenMs), { started: s.isStarted(), mayShow: panel == null && !drag.on })
  }
  // (Finished only from the credits on, or Up next: Next pressed early keeps this one's place.)
  const goNext = useCallback((finished?: boolean) => {
    if (!play?.next) return
    const v = video.current
    // (The language heard kept as the show's, however early, and sent with this save: session.ts.)
    s.leavingForNext()
    save(false, finished ?? (!!v?.duration && v.currentTime * 1000 >= nextUpAt(v.duration * 1000, s.skips(goodLength.current * 1000))))
    leaving.current = true
    const binge = s.stream()?.bingeGroup
    navigate(`/watch/series/${play.next.id}${binge ? `?binge=${encodeURIComponent(binge)}` : ''}`,
      { replace: true, state: { art: fallback ?? art, fallback, carry: s.carry() } })
  }, [play, stream, save, navigate, art, fallback, s])
  // (Counting down only while it plays: not paused, not reconnecting; stopped by a key, it waits.)
  const counting = !!upNext && !upNext.choosing, count = upNext?.count
  useEffect(() => {
    if (!counting || paused || view.loading) return
    const t = setTimeout(() => { if (nextUp.second()) goNext(true) }, 1000)
    return () => clearTimeout(t)
  }, [counting, count, paused, goNext, view.loading])
  const onEnded = () => {
    const v = video.current
    // (Where it got to before the end, against the length it opened with: a dropped stream "ends" early.)
    if (!s.ended(attempt, s.resumeFrom(), (lengthNow.current || v?.duration || length) * 1000)) return
    if (partyOn()) fp!.ended()
    // (Up next put away with Cancel still plays the next episode at the end.)
    else if (play?.next) return goNext(true)
    save(false, true)
    setPaused(true)
  }
  // (YouTube's player: its own code, so the failure says why, and one it will always give isn't retried.)
  const onError = () => {
    const v = video.current
    if (v instanceof YouTubeVideo) return s.youTubeError(attempt, v.errorCode)
    s.error(attempt, "couldn't be opened")
  }

  handlers.current = {
    meta: onMeta, playing: onPlaying, time: onTime, ended: onEnded, error: onError,
    pause: () => {
      setPaused(true)
      const v = video.current
      // (In a party: the same rules as a <video>'s pause.)
      if (partyOn() && v) return partyPause(v)
      save()
    },
    waiting: () => setWaiting(true),
    // (In a party: its first picture, held at the party's spot; a play it didn't ask for; still opening
    // (an ad before the film): no stall meanwhile.)
    data: () => { if (partyOn()) partyFirstPicture() },
    play: () => { if (partyOn()) fp!.played() },
    progress: () => { if (s.attemptNow() === attempt && !s.isStarted()) s.begin(attempt) },
  }
  useEffect(() => { if (yt && video.current) (video.current as { muted: boolean }).muted = muted || partyMuted || soundOff }, [yt, muted, partyMuted, soundOff])

  // ---------- Controls ----------

  // (In a party every press is the viewer's intent: the party's film player decides what it does.)
  const toggle = () => {
    // (Another tab holds the party: this one shows only that, its film doesn't play.)
    if (elsewhere) return
    if (fp?.inParty) return fp.intent({ kind: 'toggle' })
    const v = video.current; if (v) v.paused ? v.play()?.catch(() => {}) : v.pause()
  }
  const seek = (by: number) => {
    if (elsewhere) return
    if (fp?.inParty) return fp.intent({ kind: 'seekBy', ms: by * 1000 })
    const v = video.current; if (v) { switchMark.clear(); v.currentTime = Math.max(0, Math.min(v.duration, v.currentTime + by)) }
  }
  const seekTo = (t: number) => {
    if (elsewhere) return
    if (fp?.inParty) return fp.intent({ kind: 'seekTo', ms: t * 1000 })
    if (video.current) { switchMark.clear(); video.current.currentTime = t }
  }
  const TOUCH = useTouch()
  const fullscreen = () => {
    // (An iPhone has no full screen for a page.)
    if (!CAN_FULLSCREEN) return
    if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return }
    box.current?.requestFullscreen()
      // (A phone turns sideways for the film, where it can.)
      .then(() => { if (TOUCH) (screen.orientation as { lock?: (o: string) => Promise<void> })?.lock?.('landscape').catch(() => {}) })
      .catch(() => {})
  }
  media.current = {
    play: () => { if (elsewhere) return; if (partyOn()) fp!.intent({ kind: 'play' }); else video.current?.play()?.catch(() => {}) },
    pause: () => { if (partyOn()) fp!.intent({ kind: 'pause' }); else video.current?.pause() },
    seekBy: by => seek(by),
    seekTo,
  }
  // (In a party: back to its room. Leaving the film doesn't leave the party.)
  const pip = () => {
    const v = video.current as (HTMLVideoElement & { requestPictureInPicture?: () => Promise<unknown> }) | null
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {})
    else v?.requestPictureInPicture?.().catch(() => {})
  }
  const leave = () => (fp?.inParty ? toRoom() : (window.history.state?.idx ?? 0) > 0 ? navigate(-1) : navigate('/'))
  const [panel, setPanel] = useState<Panel>(null)
  const loadingNow = useRef(true)
  loadingNow.current = view.loading
  // (A panel left open closes once the screen goes to loading: a pick then would drop a reconnect.)
  useEffect(() => { if (view.loading) setPanel(null) }, [view.loading])
  const [controls, setControls] = useState(true)
  const [onTv, setOnTv] = useState(false)
  const hideTimer = useRef(0)
  const wake = useCallback(() => {
    setControls(true)
    clearTimeout(hideTimer.current)
    hideTimer.current = window.setTimeout(() => setControls(false), HIDE_CONTROLS_MS)
  }, [])
  useEffect(() => () => clearTimeout(hideTimer.current), [])

  // A tap on the picture: with a mouse, play or pause; on a touch screen, show or hide the controls, and
  // a double tap on its left or right third skips back or on 10 s (a second double tap, 10 s more).
  const lastTap = useRef({ at: 0, side: 0 })
  const tapTimer = useRef(0)
  const [skipped, setSkipped] = useState<{ side: number; n: number } | null>(null)
  const skipTimer = useRef(0)
  useEffect(() => () => { clearTimeout(tapTimer.current); clearTimeout(skipTimer.current) }, [])
  const tap = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (loading) return
    if (!TOUCH) { toggle(); wake(); return }
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const x = (e.clientX - r.left) / r.width
    const side = x < 1 / 3 ? -1 : x > 2 / 3 ? 1 : 0
    const now = Date.now()
    const again = now - lastTap.current.at < DOUBLE_TAP_MS && side !== 0 && side === lastTap.current.side
    lastTap.current = { at: now, side }
    clearTimeout(tapTimer.current)
    if (again || (skipped && skipped.side === side && side !== 0)) {
      seek(side * 10)
      setSkipped(k => ({ side, n: k && k.side === side ? k.n + 1 : 1 }))
      clearTimeout(skipTimer.current)
      skipTimer.current = window.setTimeout(() => setSkipped(null), 700)
      return
    }
    // (Waits a moment: a second tap makes it a skip, not a show-and-hide.)
    tapTimer.current = window.setTimeout(() => {
      if (shownRef.current && !paused && !panel) { clearTimeout(hideTimer.current); setControls(false) } else wake()
    }, side === 0 ? 0 : DOUBLE_TAP_MS)
  }
  const shownRef = useRef(true)
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.tagName === 'INPUT') return
      // (Before the picture, only Back counts: a pause then would only look like a file that didn't start.)
      if (loadingNow.current && e.key !== 'Escape') return
      // (A card's or a panel's button takes Space and Enter itself: Space presses "Keep trying".)
      if ((e.key === ' ' || e.key === 'Enter') && target?.closest?.('.player-loading, .player-panel')) return
      // (Enter on the pill or the card's own buttons: the browser presses them.)
      if (e.key === 'Enter' && target?.closest?.('.skip-intro, .up-next')) return
      // (Enter is the player's only with nothing focused a press would go to: on Subtitles, Episodes… it
      // presses that, as ever.)
      const playersEnter = enterIsThePlayers(target, document.body)
      // Up next: Esc puts it away (as Back); the first fresh arrow or Enter stops its countdown and offers
      // Play now and Cancel (the picked one focused, so Enter or a click presses it), then Left and Right pick
      // and Enter does it. Space still plays and pauses. (Never in a party: no card there.)
      if (nextUp.view.shown && !partyOn()) {
        // (A panel open over it: Esc closes the panel first.)
        if (e.key === 'Escape' && !panel) { e.preventDefault(); cancelNextRef.current(); return }
        const k = NEXT_UP_KEYS[e.key]
        if (k && (k !== 'ok' || playersEnter)) {
          e.preventDefault()
          const does = nextUp.press(k, !e.repeat, e.timeStamp)
          if (does === 'play') goNextRef.current(true)
          else if (does === 'scrub') seek(10)
          else if (does === 'stop' || does === 'pick') {
            const i = nextUp.view.onCancel ? 1 : 0
            setTimeout(() => document.querySelectorAll<HTMLElement>('.up-next-buttons button')[i]?.focus(), 0)
          }
          return
        }
      }
      // Skip intro: Enter skips (it never skips by itself).
      if (e.key === 'Enter' && playersEnter && skipShownRef.current) { e.preventDefault(); skipIntroRef.current(); return }
      wake()
      // (A held key acts once: no flicker of pause and play.)
      if (e.key === ' ' || e.key === 'k') { e.preventDefault(); if (!e.repeat) toggle() }
      else if (e.key === 'ArrowRight') seek(10)
      else if (e.key === 'ArrowLeft') seek(-10)
      else if (e.key === 'f') fullscreen()
      else if (e.key === 'm') setMuted(m => !m)
      else if (e.key === 'Escape') panel ? setPanel(null) : s.cancelSwitch() || document.fullscreenElement ? null : leave()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [panel, wake])

  // A note over the picture, for its time.
  const [note, setNote] = useState<string | null>(null)
  useEffect(() => {
    if (!view.note) return
    setNote(view.note.text)
    const t = setTimeout(() => setNote(null), view.note.ms + 400)
    return () => clearTimeout(t)
  }, [view.note?.n])

  // ---------- Drawing ----------

  const [show, epName] = splitEpisode(play)
  const loading = view.loading
  const [partyPanel, setPartyPanel] = useState(false)
  const shown = controls || paused || panel != null || loading || partyPanel
  shownRef.current = shown
  // What a switch to a better version (one that came late) looks at: whether the film plays, and whether a
  // panel, Up next or a jump is under way.
  const menuOpen = useRef(false)
  menuOpen.current = panel != null || upNext != null || partyPanel
  // (A jump being made: the timeline dragged, the video seeking, or the party's jump still landing.)
  const [drag] = useState(() => new Drag(window))
  useEffect(() => () => drag.end(), [drag])
  useEffect(() => {
    s.setPage({ moment: () => ({ playing: port.current.isPlaying(), busy: menuOpen.current || drag.on || !!video.current?.seeking || fp?.seeking != null,
      timeMs: port.current.timeMs(), lengthMs: port.current.lengthMs() }) })
  }, [s])
  const isSeries = play?.type === 'series'
  // (A party's film: the browser's own menu on the video (its play, speed, loop) isn't offered; every
  // press goes through the party.)
  const noMenu = fp ? (e: React.MouseEvent) => e.preventDefault() : undefined
  const unblock = () => {
    const v = video.current
    // (Played inside the click, as a browser needs; then lined up with the party.)
    v?.play()?.then(() => { setPartyBlocked(false); fp?.unblocked() }, () => {})
  }

  // Skip intro: while the intro plays, nothing else up (a panel, Up next, a card); in a party, the host's only.
  const skipTimes = s.skips(goodLength.current * 1000)
  const skipShown = skipWindow(skipTimes, time * 1000, skippedIntro.current, {
    clear: view.everStarted && !loading && !view.card && !view.ended && !elsewhere && panel == null && !partyPanel && !upNext,
    inParty, host: !!fp?.host,
  }).show
  const skipShownRef = useRef(false)
  skipShownRef.current = skipShown
  /** To the intro's end, as any seek goes (a party's host: everyone); it stays away for this intro. */
  const skipIntro = () => {
    const i = s.skips(goodLength.current * 1000)?.intro
    if (!i) return
    skippedIntro.current = true
    seekTo(i.endMs / 1000)
    redrawNext(n => n + 1)
  }
  const skipIntroRef = useRef(skipIntro)
  skipIntroRef.current = skipIntro
  /** Cancel (or Esc): the card goes; the next episode still plays at the end. */
  const cancelNext = () => { nextUp.cancel((video.current?.currentTime ?? 0) * 1000) }
  // (A party started with the card up: put away, as the Android TV's; no card in a party.)
  useEffect(() => { if (inParty) nextUp.party((video.current?.currentTime ?? 0) * 1000) }, [inParty, nextUp])
  // (Full screen left with Esc: the browser takes that Esc itself, so the card goes here, as Esc would put it away.)
  useEffect(() => {
    const left = () => { if (!document.fullscreenElement && nextUp.view.shown) cancelNextRef.current() }
    document.addEventListener('fullscreenchange', left)
    return () => document.removeEventListener('fullscreenchange', left)
  }, [nextUp])
  const cancelNextRef = useRef(cancelNext)
  cancelNextRef.current = cancelNext
  const goNextRef = useRef(goNext)
  goNextRef.current = goNext

  return (
    <div ref={box} className={`player${shown ? '' : ' idle'}${TOUCH ? ' touch' : ''}`} onMouseMove={TOUCH ? undefined : wake} onClick={wake} onContextMenu={noMenu}>
      {yt && (
        <div key={`yt ${open?.attempt}`} ref={ytBox} className="player-video player-yt-box"
          onDoubleClick={TOUCH ? undefined : fullscreen} onClick={tap} />
      )}
      {ready && open && !open.youtube && (
        <video
          key={`${open.attempt}${smart ? ' smart' : ''}`}
          ref={video}
          className="player-video"
          style={{ objectFit: picture }}
          src={smart || hlsJs ? undefined : open.url}
          muted={muted || partyMuted || soundOff}
          playsInline
          preload="auto"
          onLoadedMetadata={onMeta}
          onLoadedData={fp ? () => { if (partyOn()) partyFirstPicture() } : undefined}
          onSeeked={fp ? () => { if (partyOn()) partyFirstPicture() } : undefined}
          onPlaying={onPlaying}
          onWaiting={() => setWaiting(true)}
          onPause={e => {
            // (The element being replaced, a smart fallback say: not a pause.)
            if (e.currentTarget !== video.current) return
            setPaused(true)
            // (In a party: its film player knows whose pause it was; one before the picture is its own.)
            if (partyOn()) return partyPause(e.currentTarget)
            // (Paused before the picture, by a key or the browser in a background tab: waiting for you, as a
            // blocked start, not a file that didn't start.)
            if (!s.isStarted() && s.attemptNow() === attempt) { setBlocked(true); s.blocked(attempt) }
            save()
          }}
          onPlay={() => { setPaused(false); if (blocked) { setBlocked(false); s.unblocked(attempt) } if (partyOn()) fp!.played() }}
          onRateChange={fp ? e => fp.rateChanged(e.currentTarget.playbackRate) : undefined}
          onSeeking={fp ? e => fp.sought(shownAt.current, e.currentTarget.currentTime * 1000) : undefined}
          onTimeUpdate={onTime}
          onEnded={onEnded}
          onError={onError}
          onDoubleClick={TOUCH ? undefined : fullscreen}
          onClick={tap}
        >
          {subtitleSrc && <track kind="subtitles" src={subtitleSrc} srcLang={subtitle?.lang} label={subtitle?.language} default />}
        </video>
      )}

      {loading && (
        <div className="player-loading">
          {/* (Mid-film too, the title's picture behind the one line, as on the Android TV: the
              video itself is black while a file changes.) */}
          {art && <img key={art} className="player-art" {...wide(art)} alt="" onError={() => setArtAt(i => i + 1)} />}
          <div className="player-loading-card">
            <div className="eyebrow player-eyebrow">{show || (header ? (type === 'movie' ? 'Film' : header.name) : '')}</div>
            <h1>{epName || play?.name || (type === 'movie' ? header?.name : '') || ''}</h1>
            {view.card ? (
              <ChoiceCard card={view.card} onPlay={() => (view.card === 'keepTrying' ? s.keepTrying() : s.playOtherEpisodes())} onBack={leave} />
            ) : view.ended ? (
              <>
                <p className="player-note">{view.ended}</p>
                <div className="player-other">
                  <button className="btn" onClick={leave}>Back</button>
                  {play && play.releases == null && (view.ended === NOT_IN_BROWSER || play.streams.length > 0) && (
                    <button className="btn primary" onClick={() => setOnTv(true)}>Play on TV</button>
                  )}
                </div>
              </>
            ) : blocked && open ? (
              <button className="btn primary player-start" onClick={() => { video.current?.play()?.catch(() => {}); s.unblocked(open.attempt) }}>
                <Icon name="play" size={20} /> Play
              </button>
            ) : view.line ? (
              <p className="player-note breathing">{view.line}</p>
            ) : null}
          </div>
        </div>
      )}

      <div className="player-top">
        {/* (Back while switching to a version you picked: back on the one you were watching.) */}
        {/* (In a party: back to its room.) */}
        <div onClickCapture={e => {
          if (s.cancelSwitch() || inParty) { e.preventDefault(); e.stopPropagation() }
          if (inParty) leave()
        }}><BackButton /></div>
      </div>

      {!loading && TOUCH && !upNext && (
        <div className="player-center">
          <button className="player-round skip" aria-label="Back 10 seconds" onClick={() => { seek(-10); wake() }}><Skip back /></button>
          {/* (Waiting for the picture: the button turns, so a stall right after a tap shows.) */}
          <button className={`player-play big${waiting ? ' waiting' : ''}`} aria-label={paused ? 'Play' : 'Pause'} onClick={() => { toggle(); wake() }}>
            <Icon name={paused ? 'pl_play' : 'pl_pause'} size={30} />
          </button>
          <button className="player-round skip" aria-label="Forward 10 seconds" onClick={() => { seek(10); wake() }}><Skip /></button>
        </div>
      )}
      {skipped && <div className={`player-skipped ${skipped.side < 0 ? 'left' : 'right'}`} key={skipped.n}>{skipped.side < 0 ? '−' : '+'}{skipped.n * 10} s</div>}

      {!loading && (
        <div className="player-bottom">
          <div className="eyebrow player-eyebrow">{show}</div>
          <h2>{epName || play?.name}</h2>
          {stream && <div className="player-source">{releaseLine(stream)}</div>}
          <div className="player-line">
            <button className="player-play" aria-label={paused ? 'Play' : 'Pause'} onClick={toggle}>
              <Icon name={paused ? 'pl_play' : 'pl_pause'} size={22} />
            </button>
            <Timeline time={fp?.seeking != null ? fp.seeking / 1000 : time} length={length} onActive={wake} onSeek={seekTo} onPress={() => drag.start()} />
          </div>
          <div className="player-buttons">
            <Chip icon="pl_audio" label="Audio" onClick={() => setPanel('audio')} />
            <Chip icon="pl_subtitles" label="Subtitles" on={!!subtitle} onClick={() => setPanel('subtitles')} />
            <Chip icon="pl_quality" label="Quality" onClick={() => setPanel('quality')} />
            <Chip icon="pl_picture" label="Picture" onClick={() => setPanel('picture')} />
            <span className="player-spacer" />
            {/* (In a party only the host picks what's on; nothing comes next by itself.) */}
            {isSeries && (!inParty || fp!.host) && <Chip icon="pl_episodes" label="Episodes" onClick={() => setPanel('episodes')} />}
            {play?.next && !inParty && <Chip icon="pl_next" label="Next episode" onClick={() => goNext()} />}
            {/* (A phone's own buttons set its sound.) */}
            {!TOUCH && (
              <button className="player-round" aria-label={muted ? 'Sound on' : 'Mute'} onClick={() => setMuted(m => !m)}>
                <Icon name={muted ? 'sound_off' : 'sound_on'} size={20} />
              </button>
            )}
            {/* (In a party the browser's menu is off, which is where picture-in-picture usually is: its own button, D18.) */}
            {fp && CAN_PIP && !open?.youtube && (
              <button className="player-round" aria-label="Picture in picture" onClick={pip}>⧉</button>
            )}
            {CAN_FULLSCREEN && <button className="player-round" aria-label="Full screen" onClick={fullscreen}>⛶</button>}
          </div>
        </div>
      )}

      {waiting && !loading && <span className="spinner big player-buffering" />}
      {(view.held || note) && <div className="player-note-over glass">{view.held ?? note}</div>}

      {pp.current && party && (
        <>
          <party.PartyFilm pp={pp.current} shown={shown && !loading} onPanel={setPartyPanel} />
          {/* (The browser wouldn't start the film even muted: a click starts it, then it lines up.) */}
          {partyBlocked && inParty && !loading && (
            <div className="pf-blocked">
              <button className="btn primary player-start" onClick={e => { e.stopPropagation(); unblock() }}><Icon name="play" size={20} /> Play</button>
            </div>
          )}
          {soundOff && !loading && (
            <button className="pf-sound" onClick={e => { e.stopPropagation(); setSoundOff(false); setMuted(false); if (video.current) video.current.muted = false }}>
              <Icon name="sound_off" size={18} /> Sound is off  ·  <b>Turn on</b>
            </button>
          )}
          {chunkGone && (
            <div className="pf-elsewhere">
              <p>Nightcap was updated. Reload to keep watching together.</p>
              <button className="btn primary" onClick={() => location.reload()}>Reload</button>
            </div>
          )}
          {elsewhere && (
            <div className="pf-elsewhere">
              <p>{party.ELSEWHERE}</p>
              <button className="btn" onClick={() => navigate('/', { replace: true })}>Back</button>
            </div>
          )}
        </>
      )}

      {skipShown && (
        <button className="skip-intro" onClick={e => { e.stopPropagation(); skipIntro() }}>Skip intro</button>
      )}

      {upNext && play?.next && !inParty && (
        <div className="up-next glass">
          {play.next.thumbnail && <img src={play.next.thumbnail} alt="" onError={e => { e.currentTarget.style.display = 'none' }} />}
          <div>
            <div className="eyebrow">Up next · {play.next.episode}</div>
            <b>{play.next.name}</b>
            <div className="up-next-buttons">
              {/* (Counting down: Play now is the one. A key stops it, and Left and Right pick between the two.) */}
              <button className={`btn${upNext.onCancel ? '' : ' primary'}`} aria-pressed={!upNext.onCancel} onClick={() => goNext(true)}>
                Play now{upNext.choosing || paused ? '' : ` (${upNext.count})`}
              </button>
              <button className={`btn${upNext.onCancel ? ' primary' : ''}`} aria-pressed={upNext.onCancel} onClick={cancelNext}>Cancel</button>
            </div>
            {/* (Said to a screen reader as it counts: when the next episode starts, or that it waits.) */}
            <div className="sr-only" aria-live="polite" aria-atomic="true">
              {upNext.choosing || paused ? `${play.next.episode} waits: Play now or Cancel` : `${play.next.episode} starts in ${upNext.count} seconds`}
            </div>
          </div>
        </div>
      )}

      {onTv && play && (
        <PlayOnTv what={api.titleToPlay(play.type, play.id.split(':')[0], play.type === 'series' ? play.id : undefined)}
          name={[play.name, play.episode].filter(Boolean).join('  ·  ')} onClose={() => setOnTv(false)} />
      )}

      {panel && play && (
        <div className="player-panel-scrim" onClick={() => setPanel(null)}>
          <aside className="player-panel glass" onClick={e => e.stopPropagation()}>
            <button className="player-panel-close" onClick={() => setPanel(null)} aria-label="Close"><Icon name="act_close" size={18} /></button>
            <div className="player-panel-body">
              {panel === 'audio' ? (
                <AudioPanel session={s} close={() => setPanel(null)} switchTrack={switchTrack} party={inParty && fp!.copy !== 'language' ? pp.current!.language() : null} />
              ) : panel === 'quality' ? (
                <QualityPanel session={s} close={() => setPanel(null)} only={inParty ? pp.current!.inVersion : undefined} />
              ) : panel === 'subtitles' ? (
                <SubtitlePanel subs={s.subtitleList()} chosen={subtitle} onPick={x => {
                  setSubtitle(x)
                  s.pickSubtitles(x ? x.lang : 'off')
                  setPanel(null)
                  if (x) s.note(`Subtitles: ${x.language}`)
                }} />
              ) : panel === 'picture' ? (
                <PicturePanel now={picture} onPick={f => { setPicture(f); setPanel(null) }} />
              ) : (
                <EpisodesPanel play={play} onPick={card => {
                  setPanel(null)
                  if (card.id === play.id) return
                  // (The host in a party: the party moves to it; everyone checks and starts it from the room.)
                  if (inParty && fp!.host && party) {
                    save()
                    leaving.current = true
                    movedOn.current = true
                    const title: Record<string, unknown> = { kind: 'vod', id: card.id, type: 'series', name: play.name }
                    const ep = [card.episode, card.name].filter(Boolean).join('  ·  ')
                    if (ep) title.episode = ep
                    if (art) title.art = art
                    party.moveTo(title)
                    return toRoom()
                  }
                  save()
                  leaving.current = true
                  const binge = s.stream()?.bingeGroup
                  navigate(`/watch/series/${card.id}${binge ? `?binge=${encodeURIComponent(binge)}` : ''}`,
                    { replace: true, state: { art: card.thumbnail ?? fallback ?? art, fallback, carry: s.carry() } })
                }} />
              )}
            </div>
          </aside>
        </div>
      )}
    </div>
  )
}


// ---------- Pieces ----------

function Chip({ icon, label, on, onClick }: { icon: IconName; label: string; on?: boolean; onClick: () => void }) {
  return (
    <button className={`player-chip${on ? ' on' : ''}`} aria-label={label} onClick={onClick}>
      <Icon name={icon} size={17} /> <span className="chip-label">{label}</span>
    </button>
  )
}

/** "Couldn't play this right now." with Keep trying or Back; or "Only other episodes were found. Play one anyway?" */
function ChoiceCard({ card, onPlay, onBack }: { card: 'keepTrying' | 'otherEpisodes'; onPlay: () => void; onBack: () => void }) {
  const go = useRef<HTMLButtonElement>(null)
  useEffect(() => { go.current?.focus() }, [card])
  return (
    <>
      <p className="player-note">{card === 'keepTrying' ? COULDNT_PLAY_NOW : OTHER_EPISODES}</p>
      <div className="player-other">
        <button ref={go} className="btn primary" onClick={onPlay}><Icon name="pl_play" size={16} /> {card === 'keepTrying' ? 'Keep trying' : 'Play'}</button>
        <button className="btn" onClick={onBack}>Back</button>
      </div>
    </>
  )
}

/** The release line under the title: what it is ("1080p · WEB-DL"), never where it comes from. */
function releaseLine(st: { resolution?: string; hdr?: string[]; source?: string | null; label?: string; plugin?: boolean; youtube?: string }) {
  if (st.youtube) return 'YouTube'
  if (st.plugin) return 'Auto quality'
  return [st.resolution, ...(st.hdr ?? []), st.source].filter(Boolean).join('  ·  ') || ''
}

/** Audio: one list of languages, as Netflix's. This file's switch in it (the smart way); one only another
 * version has switches to that version. Which file it is never shows. */
function AudioPanel({ session, close, switchTrack, party }: { session: Session; close: () => void; switchTrack: (track: number) => boolean; party?: string | null }) {
  const [, redraw] = useState(0)
  // (More sources may bring more languages: the list fills in when they come.)
  useEffect(() => { const t = setInterval(() => redraw(n => n + 1), 1000); return () => clearInterval(t) }, [])
  // (A party: everyone hears the language picked in its room. Changing it means a new party.)
  if (party) {
    return (
      <>
        <h3>Audio</h3>
        <div className="panel-item on"><span>{languageName(party)}</span><small>Same for everyone in the party</small></div>
      </>
    )
  }
  const { here, elsewhere } = session.audioChoices()
  return (
    <>
      <h3>Audio</h3>
      {!here.length && !elsewhere.length && <div className="panel-item dim"><span>Only one audio track</span></div>}
      {here.map(h => (
        <button key={`h${h.track}`} className={`panel-item${h.on ? ' on' : ''}`} onClick={() => {
          close()
          session.pickTrack(h.code, h.on, h.track, () => switchTrack(h.track))
        }}>
          <span>{h.code ? languageName(h.code) : `Audio ${h.track + 1}`}</span>
        </button>
      ))}
      {elsewhere.map(code => (
        <button key={code} className="panel-item" onClick={() => { close(); session.findVersion(code) }}>
          <span>{languageName(code)}</span>
        </button>
      ))}
    </>
  )
}

/** Quality: Auto, each quality there's a file of in the language playing, and "Try another version". */
function QualityPanel({ session, close, only }: { session: Session; close: () => void; only?: (s: Stream) => boolean }) {
  // (A party: only the files of its version (owner decision D17); never another version.)
  const { auto, qualities, another: anyOther } = session.qualityChoices(only)
  const another = anyOther && !only
  const want = session.qualityWant
  return (
    <>
      <h3>Quality</h3>
      <button className={`panel-item${want == null ? ' on' : ''}`} onClick={() => { close(); session.pickAuto() }}>
        <span>Auto</span>{want == null && auto && <small>{auto}</small>}
      </button>
      {qualities.map(q => (
        <button key={q} className={`panel-item${want === q ? ' on' : ''}`} onClick={() => { close(); session.pickQuality(q, only) }}>
          <span>{QUALITY_NAMES[q] ?? q}</span>
        </button>
      ))}
      {another && (
        <button className="panel-item" onClick={() => { close(); session.tryAnother() }}><span>{TRY_ANOTHER}</span></button>
      )}
    </>
  )
}

function SubtitlePanel({ subs, chosen, onPick }: { subs: Subtitle[]; chosen: Subtitle | null; onPick: (s: Subtitle | null) => void }) {
  // Grouped by language; the best match for this release first within each (server order).
  const groups = subs.reduce<Record<string, Subtitle[]>>((g, s) => ((g[s.language] ??= []).push(s), g), {})
  // (By what it is: renewed links change a subtitle's address.)
  return (
    <>
      <h3>Subtitles</h3>
      <button className={`panel-item${!chosen ? ' on' : ''}`} onClick={() => onPick(null)}><span>Off</span></button>
      {Object.entries(groups).map(([language, list]) => (
        <details key={language} open={list.some(s => same(chosen, s))}>
          <summary className="panel-group">{language} <span>{list.length}</span></summary>
          {list.slice(0, 12).map(s => (
            <button key={s.url} className={`panel-item${same(chosen, s) ? ' on' : ''}`} onClick={() => onPick(s)}>
              <span>{releaseName(s.release) || language}</span>
            </button>
          ))}
        </details>
      ))}
    </>
  )
}

function PicturePanel({ now, onPick }: { now: Fit; onPick: (f: Fit) => void }) {
  const ways: [Fit, string, string][] = [
    ['contain', 'Fit', 'The whole picture, black bars if needed'],
    ['cover', 'Fill screen', 'No black bars, edges cropped'],
    ['fill', 'Stretch', 'Fill the screen, picture stretched'],
  ]
  return (
    <>
      <h3>Picture</h3>
      {ways.map(([f, label, detail]) => (
        <button key={f} className={`panel-item${now === f ? ' on' : ''}`} onClick={() => onPick(f)}>
          <span>{label}</span><small>{detail}</small>
        </button>
      ))}
    </>
  )
}

/** The episodes of this season: watched ones ticked, this one marked. */
function EpisodesPanel({ play, onPick }: { play: Play; onPick: (c: Card) => void }) {
  const [imdb, season] = play.id.split(':')
  const [episodes, setEpisodes] = useState<Card[] | null | 'failed'>(null)
  useEffect(() => {
    api.titlePage('series', imdb).then(p => setEpisodes(p.sections.find(x => x.id === `s${season}`)?.items ?? 'failed'), () => setEpisodes('failed'))
  }, [imdb, season])
  return (
    <>
      <h3>Season {season}</h3>
      {episodes == null ? <div className="panel-item dim"><span className="breathing">Loading episodes…</span></div>
        : episodes === 'failed' || !episodes.length ? <div className="panel-item dim"><span>Couldn't load the episodes</span></div>
          : episodes.map(e => {
            const here = e.id === play.id
            const state = here ? 'Playing now' : e.upcoming ? (e.aired ? `Not out yet · ${e.aired}` : 'Not out yet')
              : e.watched ? '✓ Watched' : e.progress != null ? `${Math.floor(e.progress * 100)}% watched` : e.aired ?? ''
            return (
              <button key={e.id} className={`panel-item${here ? ' on' : ''}${e.upcoming ? ' dim' : ''}`} disabled={!!e.upcoming && !here}
                onClick={() => onPick(e)}>
                <span>{[e.episode?.split(' ').pop(), e.name].filter(Boolean).join('  ·  ')}</span>
                {state && <small>{state}</small>}
              </button>
            )
          })}
    </>
  )
}

function splitEpisode(play?: Play): [string, string] {
  if (!play) return ['', '']
  if (play.type === 'movie') return ['Film', play.name]
  const [num, name] = (play.episode ?? '').split('·').map(x => x.trim())
  return [`${play.name}  ·  ${num ?? ''}`, name || num || play.name]
}

/** A round arrow with 10 in it: back (anticlockwise) or on. */
function Skip({ back }: { back?: boolean }) {
  return (
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"
      style={back ? undefined : { transform: 'scaleX(-1)' }} aria-hidden="true">
      <path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3" />
      <path d="M6.2 3.2v3.6h3.6" />
      <text x="12" y="15.6" textAnchor="middle" fill="currentColor" stroke="none" fontSize="8.5" fontWeight="700"
        style={back ? undefined : { transform: 'scaleX(-1)', transformOrigin: '12px 12px' }}>10</text>
    </svg>
  )
}

function Timeline({ time, length, onSeek, onActive, onPress }: { time: number; length: number; onSeek: (t: number) => void; onActive: () => void
  onPress: () => void }) {
  const pct = length ? (time / length) * 100 : 0
  return (
    <div className="timeline">
      <input
        type="range" min={0} max={length || 0} step={1} value={time} aria-label="Position"
        style={{ '--pct': `${pct}%` } as React.CSSProperties}
        // (Dragged by a finger, nothing else keeps the controls up meanwhile.)
        onPointerDown={() => { onActive(); onPress() }}
        onChange={e => { onActive(); onSeek(Number(e.target.value)) }}
      />
      <div className="timeline-times">
        <span className="timeline-time">{clock(time)}</span>
        <span className="timeline-time">−{clock(Math.max(0, length - time))}</span>
      </div>
    </div>
  )
}

function clock(sec: number) {
  const t = Math.floor(sec || 0)
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), x = t % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`
}

/** "The.Office.US.S05E13.720p.WEB-DL.en.srt" as "The Office US S05E13 720p WEB-DL". */
function releaseName(raw: string) {
  return (raw || '').replace(/(\.[a-z]{2,3})?\.(srt|vtt|ass|sub)$/i, '').replace(/[._]+/g, ' ').trim()
}

/** SRT to WebVTT: a header, and dots instead of commas in the times. */
function srtToVtt(srt: string) {
  return 'WEBVTT\n\n' + srt.replace(/\r/g, '').replace(/(\d\d:\d\d:\d\d),(\d\d\d)/g, '$1.$2')
}

