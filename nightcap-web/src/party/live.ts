// A live channel's party, the parts that don't need a screen (the Android TV's LiveParty, rule for rule):
// the channel as the host shares it (its title in the party's snap, made to fit the relay's limit), the
// party's moment in a snap, how a seat is worded and how a few names are said.
//
// Everyone plays the host's links: the host shares the streams its own server gave it for the source
// playing (a recipe stream with its recipe, passed through untouched), and the index of the one it plays.
// A friend's device that can't play that one tries the others, for itself only.

import { momentAt, segment, stamp, target, type Moment, type Seg } from './liveSync'
import { wireSize } from './wire'

type Json = Record<string, unknown>

/** The relay's message limit, less room for the rest of the command around the title. */
export const MAX_TITLE_BYTES = 4096 - 400

/** One shared stream. [recipe]: the household handler's recipe (null for a plain one), as an object. */
export type Link = { url: string; hls: boolean; recipe: Json | null }

/** The channel as shared: its card's [id] and [name], the line under its name ([meta]), its look ([logo],
 * [mono], [hue]), the source playing ([src]), that source's [links] and the one the host plays ([link]). */
export type Title = { id: string; name: string; meta: string; logo: string | null; mono: string; hue: number; src: string; links: Link[]; link: number }

export const playing = (t: Title) => t.links[t.link]

const linkJson = (l: Link): Json => (l.recipe ? { url: l.url, hls: l.hls, recipe: l.recipe } : { url: l.url, hls: l.hls })

/** The title as the snap carries it. */
export function titleJson(t: Title): Json {
  const o: Json = { kind: 'live', id: t.id, name: t.name, meta: t.meta, mono: t.mono, hue: t.hue, src: t.src, link: t.link, links: t.links.map(linkJson) }
  if (t.logo !== null) o.logo = t.logo
  return o
}

/** Whether a party title is a live channel's. */
export const isLive = (title: unknown) => !!title && typeof title === 'object' && (title as Json).kind === 'live'

/** The size [o] goes out at, as a TV's: each "/" written "\/" (once per slash, whoever wrote the JSON). */
export const bytes = (o: Json) => wireSize(JSON.stringify(o))

/** [t] made to fit [max] bytes: its logo goes first, then the links after the one playing (the last first),
 * then those before it. Null when even the one playing alone doesn't fit. */
export function fit(t: Title, max = MAX_TITLE_BYTES): Title | null {
  if (!t.links.length || t.link < 0 || t.link >= t.links.length) return null
  let cur = t
  if (bytes(titleJson(cur)) <= max) return cur
  cur = { ...cur, logo: null }
  while (bytes(titleJson(cur)) > max && cur.links.length > cur.link + 1) cur = { ...cur, links: cur.links.slice(0, -1) }
  while (bytes(titleJson(cur)) > max && cur.link > 0) cur = { ...cur, links: cur.links.slice(1), link: cur.link - 1 }
  return bytes(titleJson(cur)) <= max ? cur : null
}

const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)
/** org.json's optString: a value as text, "" when missing or null. */
const optString = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v))
/** org.json's optInt (with its default). */
const optInt = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : d)

/** A snap's live title, or null when it isn't one (or makes no sense). */
export function parse(o: unknown): Title | null {
  if (!isLive(o)) return null
  const t = o as Json
  if (!Array.isArray(t.links)) return null
  const links: Link[] = []
  for (const l of t.links) {
    if (!isObject(l)) continue
    const url = optString(l.url)
    if (!url) continue
    links.push({ url, hls: l.hls === false ? false : l.hls === 'false' ? false : true, recipe: isObject(l.recipe) ? l.recipe : null })
  }
  const link = optInt(t.link, -1)
  const id = optString(t.id)
  if (!id) return null
  if (link < 0 || link >= links.length) return null
  const str = (k: string) => { const v = optString(t[k]); return v && v !== 'null' ? v : null }
  return { id, name: optString(t.name), meta: str('meta') ?? '', logo: str('logo'), mono: str('mono') ?? 'TV', hue: optInt(t.hue), src: str('src') ?? id, links, link }
}

// ---------- The party's moment ----------

/** The party's anchor in a snap: a segment's number and the ms into it ([seq] given), else a clock stamp;
 * null when the host's stream names no moment (a plain TS stream, or not read yet). */
export function anchorOf(pos: number, seq: number | null): Moment | null {
  if (seq !== null) return segment(seq, pos)
  if (pos > 0) return stamp(pos)
  return null
}

/** A moment as a snap says it: [pos, seq]. */
export function posOf(m: Moment | null): [number, number | null] {
  if (!m) return [0, null]
  return m.kind === 'stamp' ? [m.ms, null] : [m.ms, m.seq]
}

/** The same timeline named afresh at relay time [now] (the host, once a minute). Null when it can't be placed here. */
export function refreshed(anchor: Moment, at: number, now: number, window: Seg[]): Moment | null {
  if (anchor.kind === 'stamp') return stamp(anchor.ms + (now - at))
  const t = target(anchor, at, now, null, window)
  return t === null ? null : momentAt(t, null, window)
}

/** The order a device tries the shared links in: the one the host plays, then the rest in turn. */
export const order = (count: number, link: number) => Array.from({ length: count }, (_, i) => (link + i) % count)

// ---------- Words ----------

/** What a device says of itself (sent only when it changes): its key on the wire, its words on seats. */
export const WORDS = {
  in: 'In step',
  tuning: 'Tuning in…',
  off: 'May be a few seconds off',
  paused: 'Paused',
  slow: 'Slow internet',
  cant: "Can't play here",
  /** Out of the player (another page, another app) but still in the party. */
  away: 'Away',
} as const
export type Word = keyof typeof WORDS

export const status = (w: Word): Json => ({ live: true, word: w })

export type Tone = 'ok' | 'warn' | 'dim' | 'bad'

/** A seat's one word and its colour: Away when not here, else what it last said ("Tuning in…" before it
 * has said anything); the host's starts "Host · ". */
export function seat(host: boolean, here: boolean, st: Json | null | undefined): [string, Tone] {
  if (!here) return ['Away', 'dim']
  // (Its own words only: a stranger's "__proto__" or "toString" isn't one. Not Object.hasOwn: Chromium 68.)
  const key = st && st.live === true && typeof st.word === 'string' && Object.prototype.hasOwnProperty.call(WORDS, st.word) ? (st.word as Word) : 'tuning'
  const tone: Tone = key === 'in' ? 'ok' : key === 'off' || key === 'slow' ? 'warn' : key === 'cant' ? 'bad' : 'dim'
  return [host ? `Host · ${WORDS[key]}` : WORDS[key], tone]
}

/** What a device playing the party's link says after a check. */
export function wordFor(a: { kind: string }): Word {
  if (a.kind === 'behind') return 'slow'
  if (a.kind === 'ahead') return 'off'
  return 'in'
}

/** A few people as one line, the host first. */
export function names(list: string[]): string {
  if (list.length === 0) return ''
  if (list.length === 1) return list[0]
  if (list.length === 2) return `${list[0]} and ${list[1]}`
  return `${list[0]} and ${list.length - 1} others`
}

/** "… is watching" / "… are watching". */
export const watchingLine = (list: string[]) => (list.length ? names(list) + (list.length === 1 ? ' is watching' : ' are watching') : '')
