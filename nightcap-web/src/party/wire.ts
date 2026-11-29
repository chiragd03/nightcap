// The party's messages (nightcap-party/PROTOCOL.md): what this browser sends, built exactly as the
// Android TV builds them (Party.kt), and what the relay sends, read as the TV reads it, so a party
// of TVs and browsers sees one room.

import { shortName } from './names'

type Json = Record<string, unknown>

/** Exactly this text: the Cloudflare relay answers it without waking the room. */
export const PING = '{"t":"ping"}'
/** What the relay takes: a message, a status inside one, and copies (core.ts). */
export const MAX_MESSAGE = 4096
export const MAX_STATUS = 512
export const MAX_COPIES = 3584

/** A message's size as a TV counts it: its UTF-8 bytes, each "/" twice (Android's JSON writes "\/"),
 * so what fits from a browser is exactly what fits from a TV. */
export function wireSize(text: string): number {
  let slashes = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 47) slashes++
  return new TextEncoder().encode(text).length + slashes
}

export type Member = {
  id: string
  name: string
  host: boolean
  here: boolean
  status: Json | null
  /** Their profile picture's name, when their device said one. */
  avatar: string | null
  /** Their copies of a title ({title, list}), when their device said them. */
  copies: Json | null
}

/** The host's latest command: [title] and [pick] as the host sent them; playing or paused at [pos] ms
 * into the file as of relay time [at]; [n]: the room's number for it, only ever higher. */
export type Snap = {
  n: number
  title: Json
  pick: Json | null
  playing: boolean
  pos: number
  at: number
  /** Everyone's player opens it now (the host pressed Start); before that the room just shows it. */
  open: boolean
  /** This title has had its first start: a device opening it now doesn't wait for one. */
  started: boolean
  /** A pause the host's device made while it catches up, not the host's own. */
  stall: boolean
  /** The host's own timings (ms): everyone follows the host's. */
  jumpWait: number
  countdown: number
  /** A live channel's party: the HLS segment number of its moment; null for a clock stamp or a film. */
  seq: number | null
}

/** The room's limits, as its relay's welcome says them (these until the first welcome). */
export type Limits = { maxPeople: number; lifeMs: number; awayMs: number; liveLifeMs: number }
export const LIMITS: Limits = { maxPeople: 10, lifeMs: 6 * 3600_000, awayMs: 30 * 60_000, liveLifeMs: 12 * 3600_000 }

const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)
/** A whole number as org.json's optLong reads it (anything else: 0). */
const long = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : 0)

// ---------- Sent ----------

/** The first message on every socket. [hostToken]: the host's, on every hello (its rights come from it). */
export function buildHello(o: { client: string; session: string; name: string; avatar: string; hostToken: string | null }): Json {
  const hello: Json = { t: 'hello', proto: 1, client: o.client, session: o.session, name: o.name, avatar: o.avatar }
  if (o.hostToken) hello.hostToken = o.hostToken
  return hello
}

export type Command = {
  title: Json
  pick: Json | null
  playing: boolean
  pos: number
  at: number
  open: boolean
  stall?: boolean
  seq?: number | null
}

/** The host's command, as Party.command builds it, or null when it can't go (not a whole position,
 * or too big for the relay). [started]: the title has had its first start. */
export function buildCmd(c: Command, timings: { jumpWaitMs: number; countdownMs: number }, started: boolean): { cmd: Json; text: string } | null {
  if (!Number.isFinite(c.pos) || !Number.isFinite(c.at)) return null
  const snap: Json = { title: c.title, playing: c.playing, pos: Math.max(0, Math.round(c.pos)), at: Math.round(c.at), open: c.open,
    started: c.open && started }
  if (c.pick) snap.pick = c.pick
  if (c.seq !== undefined && c.seq !== null) snap.seq = c.seq
  // (The host fell behind and holds everyone while it catches up: the others say so, not "paused".)
  if (c.stall) snap.stall = true
  // (The host's timings: everyone follows these, whatever their own server says.)
  snap.jumpWait = timings.jumpWaitMs
  snap.countdown = timings.countdownMs
  const cmd = { t: 'cmd', snap }
  const text = JSON.stringify(cmd)
  return wireSize(text) > MAX_MESSAGE ? null : { cmd, text }
}

// ---------- Received ----------

/** A film's or show's id as the server names titles ("tt0111161", "tt0903747:5:13"): letters, digits and
 * . _ : - only, never just dots (so it can't step out of a path it goes into). */
const TITLE_ID = /^(?!\.+$)[A-Za-z0-9._:-]{1,64}$/

/** Whether this browser acts on a party title from the room (a stranger's, maybe): a live channel's (its
 * own checks: live.ts), or a film's or show's of a known type with an id of the usual form. Others are
 * ignored: their type and id go into this server's addresses and the app's routes. */
export function safeTitle(t: Json): boolean {
  if (t.kind === 'live') return typeof t.id === 'string' && t.id.length > 0 && t.id.length <= 256
  if (t.kind !== 'vod') return false
  if (t.type !== undefined && t.type !== null && t.type !== 'movie' && t.type !== 'series') return false
  return typeof t.id === 'string' && TITLE_ID.test(t.id)
}

/** A command as the room holds it; null when it isn't one a TV would follow (no title, or without
 * the host's timings), or its title isn't one this browser acts on (safeTitle). */
export function snapOf(n: unknown, o: unknown): Snap | null {
  const num = long(n)
  if (!isObject(o) || num <= 0) return null
  if (!isObject(o.title) || !safeTitle(o.title)) return null
  const jumpWait = long(o.jumpWait), countdown = long(o.countdown)
  if (jumpWait <= 0 || countdown <= 0) return null
  return {
    n: num, title: o.title, pick: isObject(o.pick) ? o.pick : null, playing: o.playing === true, pos: long(o.pos), at: long(o.at),
    open: o.open === undefined ? true : o.open === true, started: o.started === true, stall: o.stall === true, jumpWait, countdown,
    seq: 'seq' in o ? long(o.seq) : null,
  }
}

/** A member as the relay describes it (welcome, joined). */
export function memberOf(o: Json): Member {
  const avatar = typeof o.avatar === 'string' && o.avatar && o.avatar !== 'null' ? o.avatar : null
  return {
    id: typeof o.id === 'string' ? o.id : '', name: shortName(typeof o.name === 'string' ? o.name : ''), host: o.host === true,
    here: o.here === undefined ? true : o.here === true, status: isObject(o.status) ? o.status : null, avatar,
    copies: isObject(o.copies) ? o.copies : null,
  }
}

/** The most people a relay lets into a room (its PARTY_MAX_PEOPLE can't go above it). */
export const MAX_PEOPLE = 10
/** The biggest frame a relay sends (a welcome: everyone's seat, status and copies, and the command) is
 * well under this; anything bigger isn't read. */
export const MAX_FRAME = 64 * 1024

export const membersOf = (a: unknown): Member[] => (Array.isArray(a) ? a.filter(isObject).slice(0, MAX_PEOPLE).map(memberOf) : [])

/** The welcome's limits; null unless all four make sense. */
export function limitsOf(o: unknown): Limits | null {
  if (!isObject(o)) return null
  const l = { maxPeople: Math.min(MAX_PEOPLE, long(o.maxPeople)), lifeMs: long(o.lifeMs), awayMs: long(o.awayMs), liveLifeMs: long(o.liveLifeMs) }
  return l.maxPeople > 0 && l.lifeMs > 0 && l.awayMs > 0 && l.liveLifeMs > 0 ? l : null
}

/** Whether a command sent is the one the room now holds (as the relay sends it back). */
export function sameSnap(sent: Json | null | undefined, snap: Snap | null | undefined): boolean {
  if (!sent || !snap) return false
  const title = isObject(sent.title) ? sent.title : null
  return long(sent.pos) === snap.pos && long(sent.at) === snap.at && (sent.playing === true) === snap.playing
    && title?.id === snap.title.id && (sent.open === undefined ? true : sent.open === true) === snap.open
    && JSON.stringify(sent.pick ?? null) === JSON.stringify(snap.pick ?? null)
    && ('seq' in sent ? long(sent.seq) : null) === snap.seq
}

/** Whether a title is a live channel's (its party runs on the live rules). */
export const isLive = (title: Json | null | undefined) => title?.kind === 'live'

/** The relay's own check of a command's snapshot (core.ts validSnap): what it refuses as "bad". */
export function validSnap(s: unknown): boolean {
  if (!isObject(s) || !isObject(s.title)) return false
  const t = s.title
  return typeof t.kind === 'string' && t.kind.length <= 16 && typeof t.id === 'string' && typeof s.playing === 'boolean'
    && typeof s.pos === 'number' && Number.isFinite(s.pos) && s.pos >= 0 && typeof s.at === 'number' && Number.isFinite(s.at)
}
