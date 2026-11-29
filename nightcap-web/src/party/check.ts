// A watch party's check before it starts: a port of the Android TV's PartyCheck. Each device reads its
// own server's sources for the title (the play answer its player then uses) and tells the room every file it
// can play; the host picks the party's file from everyone's (match.ts version); then each device, the host's
// too, finds that file (or its backups, in order) among its own.
//
// What a browser adds: only files THIS browser can play count, in the audio languages it can switch to.
// Those facts come in as parameters ([Facts]: the web player's own rules, given by the room), so this
// file stays pure and is tested against the TV's own answers with every file playable.

import * as PlayOrder from '../playOrder'
import type { Stream } from '../types'
import { emptyPick, choose, fileOf, fileText, infoOf, MAX_PICK_FILES, speaks, torrent, type Copy, type FileInfo, type Local, type Pick, type Source } from './match'

type Json = Record<string, unknown>

/** What this browser can do with a source: play it at all, and which of its audio languages it can play. */
export type Facts = { canPlay: (s: Stream) => boolean; langsOf: (s: Stream) => string[] }

/** As a TV: every file plays, in every language it says (fileAudio, else languages). */
export const TV_FACTS: Facts = {
  canPlay: () => true,
  langsOf: s => (Array.isArray(s.fileAudio) ? strings(s.fileAudio) : strings(s.languages)),
}

/** A file's languages as this browser can play them (the player's own rule, shared). */
export const playableLanguages = PlayOrder.playableLanguages

/** The most a device's files take in its `copies` (the relay takes 3.5 KB with the title around them). */
export const MAX_BYTES = 3400
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/

// ---------- Reading JSON as the TV's org.json does ----------

const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)
const optString = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '')
/** A value that's there and not null, as text; null when empty. */
const text = (o: Json, k: string): string | null => { const v = o[k]; return v === null || v === undefined ? null : optString(v) || null }
function optLong(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v)
  if (typeof v === 'string' && v.trim() !== '') { const n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : 0 }
  return 0
}
function optBoolean(v: unknown, fallback = false): boolean {
  if (typeof v === 'boolean') return v
  if (typeof v === 'string') { const t = v.toLowerCase(); if (t === 'true') return true; if (t === 'false') return false }
  return fallback
}
function strings(a: unknown): string[] {
  return Array.isArray(a) ? a.map(x => (x === null || x === undefined ? '' : optString(x))) : []
}

// ---------- Candidates ----------

/** One source of the play answer, as the check needs it. [link]: its address, or YouTube id. */
export type Candidate = {
  link: string
  match: Source
  file: PlayOrder.File
  /** One the party plays on a TV: a link, and its name doesn't say it's another episode or title, not dead. */
  tvUsable: boolean
  /** ...and this browser plays it. */
  usable: boolean
}

/** What a device found: its file's link (to play first) and how it stands against the party's version;
 * how many sources its Nightcap has for the title, and the chosen file's quality and size. [unplayable]:
 * its Nightcap has copies, but none plays in this browser (the room says so; the wire says "none"). */
export type Found = { link: string | null; copy: Copy; sources: number; quality: string; size: number; unplayable: boolean }

/** A play answer (the server's JSON: api.play's, or the TV's in its tests). */
export type PlayAnswer = { streams?: unknown; audioLanguage?: unknown; originalLanguage?: unknown; titleAudio?: unknown
  /** Add-ons still answering, the links' token to ask again under, the profile's quality ("best": the sharpest). */
  pending?: unknown; linksToken?: unknown; quality?: unknown }

export function candidates(play: PlayAnswer, facts: Facts = TV_FACTS): Candidate[] {
  const a = Array.isArray(play.streams) ? play.streams : []
  const out: Candidate[] = []
  a.forEach((raw, i) => {
    if (!isObject(raw)) return
    const s = raw as Json
    const stream = s as unknown as Stream
    // (A YouTube id the player wouldn't take: no link, as there.)
    const yt = text(s, 'youtube')
    const youtube = yt && YOUTUBE_ID.test(yt) ? yt : null
    const link = youtube ?? text(s, 'url') ?? ''
    const languages = facts.langsOf(stream)
    const cachedSaid = s.cached !== undefined && s.cached !== null
    const match: Source = {
      filename: optString(s.filename), size: optLong(s.size), sizeExact: optBoolean(s.sizeExact), infoHash: text(s, 'infoHash'),
      resolution: optString(s.resolution), cached: cachedSaid ? optBoolean(s.cached) : null, plugin: optBoolean(s.plugin), youtube,
      seconds: optLong(s.seconds), languages, service: text(s, 'service'), kind: text(s, 'kind'),
    }
    const suspect = text(s, 'otherEpisode') !== null || text(s, 'otherLength') !== null
    const dead = !!s.dead
    const plays = link !== '' && facts.canPlay(stream)
    const file: PlayOrder.File = {
      key: String(i), verified: optBoolean(s.verified, true), suspect, notDownloaded: cachedSaid && !optBoolean(s.cached),
      openable: plays, languages, fromHeader: Array.isArray(s.fileAudio), resolution: optString(s.resolution),
      service: text(s, 'service'), kind: text(s, 'kind'), seen: !!s.seen, dead,
    }
    const tvUsable = link !== '' && !suspect && !dead
    out.push({ link, match, file, tvUsable, usable: tvUsable && plays })
  })
  return out
}

/** The title's own language, as the player takes it: the last of the profile's and the title's. */
const originalOf = (play: PlayAnswer) => {
  const l = [text(play as Json, 'audioLanguage'), text(play as Json, 'originalLanguage')].filter((x): x is string => !!x)
  return l.length ? l[l.length - 1] : null
}

/** Kotlin's Char.isLetterOrDigit, one UTF-16 unit at a time (half of a pair is neither). */
const LETTER_OR_DIGIT = /^[\p{L}\p{Nd}]$/u

/** This device's files for the room, with what it keeps to itself about each (its torrent id and size): the
 * usable ones, its player's first choice first (the saved language for this title, the title's own
 * language), then in its server's order; the same file seen through several services once (ready if any is). */
export function files(partyCode: string, play: PlayAnswer, facts: Facts = TV_FACTS, now = Date.now()): [FileInfo, Local][] {
  const all = candidates(play, facts)
  const first = PlayOrder.next(all.map(c => c.file), new Set(), { want: text(play as Json, 'titleAudio'), quality: null, original: originalOf(play), now })
  const order = [...(first >= 0 ? [first] : []), ...all.map((_, i) => i).filter(i => i !== first)]
  const out: [FileInfo, Local][] = []
  for (const i of order) {
    const c = all[i]
    if (!c?.usable) continue
    const info = infoOf(partyCode, c.match)
    if (!info) continue
    const f: FileInfo = { ...info, quality: [...info.quality.split('')].filter(ch => LETTER_OR_DIGIT.test(ch)).join('').slice(0, 12),
      seconds: info.seconds <= 1_000_000 ? info.seconds : 0 }
    const local: Local = { torrent: torrent(partyCode, c.match), size: c.match.size }
    const at = out.findIndex(([o]) => o.ids.some(x => f.ids.includes(x)))
    if (at < 0) out.push([f, local])
    else {
      const [o, l] = out[at]
      out[at] = [{ ...o, ids: [...new Set([...o.ids, ...f.ids])].slice(0, 3), ready: Math.max(o.ready, f.ready), seconds: o.seconds > 0 ? o.seconds : f.seconds }, l]
    }
  }
  return out
}

/** This device's files as said to the room (fileText), never more than [MAX_BYTES] in all: those it could
 * play now first (ready 1 or 2), then the rest, each in [files]' order (so a good file that came late isn't
 * cut for one that isn't downloaded yet). */
export function copies(partyCode: string, play: PlayAnswer, facts: Facts = TV_FACTS, now = Date.now()): string[] {
  const out: string[] = []
  let bytes = 2
  const all = files(partyCode, play, facts, now)
  // (Not sort: Chromium 68's isn't stable.)
  for (const [f] of [...all.filter(([x]) => x.ready !== 0), ...all.filter(([x]) => x.ready === 0)]) {
    const t = fileText(f)
    if (bytes + t.length + 3 > MAX_BYTES) break
    bytes += t.length + 3
    out.push(t)
  }
  return out
}

/** A home's files as its device said them (anything odd left out). */
export const copiesOf = (a: unknown): FileInfo[] =>
  (Array.isArray(a) ? a.flatMap(x => { const f = typeof x === 'string' ? fileOf(x) : null; return f ? [f] : [] }) : [])

/** The party's file as the host's command carries it. */
export const pickJson = (p: Pick): Json =>
  ({ files: p.files, torrent: p.torrent, quality: p.quality, size: p.size, length: p.lengthMs, language: p.language, original: p.original })

/** The party's file from a command; null when it has none. */
export function pickOf(o: unknown): Pick | null {
  if (!isObject(o)) return null
  const files = (Array.isArray(o.files) ? o.files : []).flatMap(a => {
    if (!Array.isArray(a)) return []
    const ids = strings(a).filter(x => x !== '')
    return ids.length ? [ids] : []
  }).slice(0, MAX_PICK_FILES)
  return { files, torrent: text(o, 'torrent') ?? '', quality: optString(o.quality), size: optLong(o.size), lengthMs: optLong(o.length),
    language: text(o, 'language') ?? '', original: text(o, 'original') ?? '' }
}

/** The title's own language, and the host's wish for its language (its saved pick for this title, then
 * its profile's language), for choosing the party's language. */
export const original = (play: PlayAnswer) => text(play as Json, 'originalLanguage')
export const wanted = (play: PlayAnswer) =>
  [text(play as Json, 'titleAudio'), text(play as Json, 'audioLanguage')].filter((x, i, l): x is string => !!x && l.indexOf(x) === i)

/** This device's file for the party's [pick] (the host's too): one of the version, by its own order;
 * not downloaded yet; another copy of the title (it keeps time, maybe a little off); or none at all. */
export function member(partyCode: string, play: PlayAnswer, pick: Pick, facts: Facts = TV_FACTS): Found {
  const all = candidates(play, facts)
  const open = all.filter(c => c.usable)
  const sources = all.length
  const none = { link: null, sources, quality: '', size: 0, unplayable: false }
  if (open.length === 0) return { ...none, copy: 'none', unplayable: all.some(c => c.tvUsable) }
  // (Nobody's copies could be compared: each plays its own first choice.)
  if (emptyPick(pick)) return { ...none, copy: 'unsure' }
  // (Copies, but none in the party's language.)
  if (!open.some(c => speaks(c.match, pick.language, pick.original))) return { ...none, copy: 'language' }
  const r = choose(partyCode, open.map(c => c.match), pick)
  if (!r) return { ...none, copy: 'other' }
  const [at, copy] = r
  // (The host's file not downloaded yet: the player's own order decides, as it does in the film.)
  return { link: copy !== 'notReady' ? open[at].link : null, copy, sources, quality: open[at].match.resolution, size: open[at].match.size, unplayable: false }
}

/** Whether nothing in the answer could be played by the party (here). */
export const nothingUsable = (play: PlayAnswer, facts: Facts) => !candidates(play, facts).some(c => c.usable)

