// Every call to the Nightcap server goes through here, so login (a cookie or token) can be
// added in one place later. Paths are relative: the app works wherever the server serves it.
//
// The server needs to know whose request it is. This browser joins a household once, like a TV
// (POST /join), and sends the key it gets in X-Device-Key on every request; then X-Profile names
// who's watching. A key the server no longer knows (401, X-Join-Again) means joining again. It may join
// several households, one sign-in each (signIns.ts); each tab uses one, and switches between them.

import { limits } from './limits'
import { pathPart } from './pathPart'
import type { Card, Feed, Item, Page, Play, Profile } from './types'
import { linkPath } from './player/link'
import type { SkipAnswer } from './player/skips'
import { ApiError, errorWords, offline, Said, type Body } from './errors'
import { forgetKept } from './kept'
import { relaysBody } from './partyRelays'
import { ACTIVE, EARLIER, fingerprint, householdPrefix, signIns as makeSignIns, type SignIn } from './signIns'
import { noticeAfterReload } from './appNotice'
import { scopePrefix } from './party/scope'
import { setTicketSource } from './livetvHandler'

/** This browser's sign-ins, as kept now (read afresh: another tab may have changed them). */
const signIns = () => makeSignIns(localStorage, sessionStorage)

/** This tab's household's key (null: none: it joins or picks one). Forgotten when the server no longer
 * knows it: that sign-in goes, the others stay. */
export const device = {
  get: () => signIns().active()?.key ?? null,
  forget: () => { const s = signIns(), id = s.activeId(); if (id !== null) s.remove(id); changed() },
}
/** The profile watching in this tab's household. */
export const profile = {
  get: () => signIns().active()?.profile ?? null,
  set: (id: string) => { signIns().setProfile(id); changed() },
  forget: () => { signIns().setProfile(null); changed() },
}

// The admin session the admin profile's PIN unlocks: kept for this
// tab only, so closing it locks admin again; it also ends on the server after 30 idle minutes.
export const adminSession = {
  get: () => { try { return sessionStorage.getItem('nightcap.admin') } catch { return null } },
  set: (token: string) => { try { sessionStorage.setItem('nightcap.admin', token) } catch { /* private mode */ } },
  forget: () => { try { sessionStorage.removeItem('nightcap.admin') } catch { /* private mode */ } },
}

/** An admin action that needs the PIN first: [pinUnset] when the admin profile has none yet. */
export class AdminLocked extends Said {
  pinUnset: boolean
  constructor(pinUnset: boolean) { super(pinUnset ? 'Set the admin PIN first' : 'Unlock admin with the PIN first'); this.pinUnset = pinUnset }
}

// Screens listen for this to notice the device key or profile changing (or being dropped).
const listeners = new Set<() => void>()
let seen = ''
function changed() {
  try { seen = fingerprint(signIns().active()) } catch { /* storage blocked */ }
  listeners.forEach(l => l())
}
export function onIdentityChange(l: () => void) {
  listeners.add(l)
  return () => { listeners.delete(l) }
}
// (Another tab signed out of this tab's household, or removed it, or its key or profile changed there.)
if (typeof window !== 'undefined') {
  try { seen = fingerprint(signIns().active()) } catch { /* storage blocked */ }
  addEventListener('storage', e => {
    if (e.storageArea !== localStorage || (e.key !== null && !e.key.startsWith('nightcap.signIn'))) return
    let now = ''
    try { now = fingerprint(signIns().active()) } catch { /* storage blocked */ }
    if (now !== seen) changed()
  })
}

export class NotSignedIn extends Said {
  constructor() { super('This browser needs to join its household again.') }
}

/** Who's asking, for the server: this browser's key and the profile watching. [owner]: the owner key too
 * (see ownerKeyFor). */
function whoHeaders(init?: HeadersInit, owner: string | null = null) {
  const headers = new Headers(init)
  const key = device.get(), p = profile.get()
  if (key) headers.set('X-Device-Key', key)
  if (p) headers.set('X-Profile', p)
  const admin = adminSession.get()
  if (admin) headers.set('X-Admin-Session', admin)
  if (owner) headers.set('X-Owner-Key', owner)
  return headers
}

/** An answer for the household this tab has switched away from since it was asked: never used. */
export class SwitchedAway extends Said {
  constructor() { super('This tab moved to another household.') }
}

/** [asAdmin]: a page load that needs the household's admin (the owner key goes with it, when it may). */
async function call<T>(path: string, init?: RequestInit, asAdmin = false): Promise<T> {
  const method = (init?.method ?? 'GET').toUpperCase()
  const owner = await ownerKeyFor(path, method, asAdmin)
  const headers = whoHeaders(init?.headers, owner)
  // (The sign-in it was asked as: an answer for another household's, switched from meanwhile, changes nothing
  // here, and isn't used.)
  const asked = headers.get('X-Device-Key')
  // Always check with the server: answers may be kept a minute (max-age), and right after a change
  // (marked watched, a setting) the page must show the new state, not the kept one.
  const res = await fetch(path, { cache: 'no-cache', ...init, headers }).catch(e => { throw offline(e) })
  // (A household route says it took the owner key as none (wrong, or held back after too many wrong ones):
  // never sent again, in any tab: each one is counted against the owner's tries.)
  if (res.headers.get('X-Owner-Key') === 'refused') dropOwnerKey()
  if (asked !== device.get()) throw new SwitchedAway()
  if (res.headers.get('X-Join-Again')) {
    // This browser's key isn't known (any more) in this household: that sign-in goes (the others stay).
    if (asked !== null && asked === device.get()) {
      forgetKept()
      device.forget()
    }
    throw new NotSignedIn()
  }
  if (res.headers.get('X-Admin-Locked') || res.headers.get('X-Admin-Pin-Unset')) {
    // The admin session ended (or there's no PIN yet): the screen asks for the PIN and tries again.
    adminSession.forget()
    throw new AdminLocked(!!res.headers.get('X-Admin-Pin-Unset'))
  }
  if (res.headers.get('X-Profile-Unknown') && asked === device.get()) {
    // The server doesn't know this profile any more: ask who's watching again.
    const p = profile.get()
    if (p) forgetKept(p)
    profile.forget()
  }
  // An answer that isn't JSON (a page from a proxy, a server half-way through restarting) is an
  // error, not an empty answer: screens show it instead of breaking on missing fields.
  const { body, kind } = await read(res)
  // (Live TV not ready on the server (its extension still loading, not loaded, or the channel not openable
  // now): "try again later", not a failure.)
  if (res.status === 503 && /^\/(livetv|household\/livetv)\//.test(path)) throw new LiveStarting(retryAfterMs(res.headers), body?.reason, body?.error)
  if (!res.ok) throw new ApiError(body?.error ?? `Request failed (${res.status})`, res.status, kind, res.headers, body)
  if (body === undefined || body === null || typeof body !== 'object') throw new ApiError('The server answered something unexpected', res.status, kind, res.headers)
  // (The owner key sent, and the household's admin status says it wasn't the owner's: refused.)
  if (owner && path === '/household/admin.json' && (body as { owner?: unknown }).owner !== true) dropOwnerKey()
  return body as T
}

/** An answer's body, and what it was (the server's JSON, a web page, or nothing). */
async function read(res: Response): Promise<{ body: any; kind: Body }> {
  const type = res.headers.get('content-type') ?? ''
  const body = await res.json().catch(() => undefined)
  return { body, kind: body !== undefined ? 'json' : type.includes('text/html') ? 'html' : 'none' }
}

/** A failed answer as an ApiError (the server's text kept in it). */
async function failed(res: Response, fallback: string) {
  const { body, kind } = await read(res)
  return new ApiError(body?.error ?? `${fallback} (${res.status})`, res.status, kind, res.headers)
}

export const get = <T>(path: string) => call<T>(path)
/** An episode's intro and credits times for a file [lengthMs] long (player/skips.ts). */
export const skipTimes = (episode: string, lengthMs: number, signal: AbortSignal) =>
  call<SkipAnswer>(`/launcher/skips/${encodeURIComponent(episode)}.json?length=${Math.round(lengthMs)}`, { signal })
/** A page load that needs the household's admin: the owner key goes with it, when it may (ownerKeyFor). */
const getAsAdmin = <T>(path: string) => call<T>(path, undefined, true)

export const post = <T>(path: string, body: unknown) =>
  call<T>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

export const homeFeed = () => get<Feed>('/launcher/home.json')
/** Brings this profile's Home up to date (recommendations too, when due) and answers it: up to a minute or two. */
export const refreshHome = () => post<Feed>('/launcher/refresh', {})
/** Home's two pages: Shows ("tv") and Movies ("movie"), each with its own rows, as Home is. */
export type PageKind = 'tv' | 'movie'
export const pageFeed = (kind: PageKind) => get<Feed>(`/launcher/page/${kind}.json`)
/** Brings the Shows or Movies page up to date and answers it (it asks the AI nothing). */
export const refreshPage = (kind: PageKind) => post<Feed>(`/launcher/page/${kind}/refresh`, {})

export const isTitle = (i: Item) => i.type === 'movie' || i.type === 'series'

// ---------- Joining a household ----------

export type Household = { id: string; name: string }

/** What joining this server takes: the households to pick from (at home), or a join code. */
export const households = () =>
  get<{ server: string; mode: 'home' | 'cloud'; codeRequired: boolean; households: Household[] }>('/join/households.json')

/** An id this browser keeps between joins (never forgotten with the key): joining again with it
 * replaces this browser's old entry on the Devices page instead of adding another. */
function installId() {
  let id = localStorage.getItem('nightcap.install')
  if (!id) {
    // getRandomValues, not randomUUID: the home server is plain http, where randomUUID is missing.
    id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
    localStorage.setItem('nightcap.install', id)
  }
  return id
}

/** Joins a household (by picking it, or by its code) and keeps the key the server hands out, alongside the
 * households joined before (none is left): this tab uses it now, as a switch does. [name]: what this
 * browser is called there (its Devices page), else "Chrome on macOS" and the like. */
export async function join(how: { household: string } | { code: string }, name = deviceName()) {
  const r = await post<{ household: Household; key: string; madeRoom?: string }>('/join', { ...how, device: name, kind: 'browser', install: installId() })
  // (Only once the new one has let it in, so a wrong code changes nothing.)
  await leaveTab()
  const s = signIns()
  s.add({ id: r.household.id, name: r.household.name ?? null, key: r.key })
  // (A household full of devices: the server removed a long-unused browser to let this one in. Said, once the
  // app has opened in the household.)
  if (typeof r.madeRoom === 'string' && r.madeRoom) noticeAfterReload(madeRoomWords(r.madeRoom))
  changed()
  return { ...r.household, madeRoom: r.madeRoom ?? null }
}

/** What's said when joining removed a long-unused browser to make room. */
export const madeRoomWords = (name: string) => `Made room by removing ${name}, unused for a while`

/** This browser's households (the active one's [active] true), the one used last first. */
export function myHouseholds(): (SignIn & { active: boolean })[] {
  const s = signIns()
  const id = s.activeId()
  return s.all().map(x => ({ ...x, active: x.id === id })).sort((a, b) => (b.at - a.at) || (Number(b.active) - Number(a.active)))
}

/** This tab moves to another of this browser's households, as a sign-in change: a watch party is left
 * (ended, for its host) first, and what was kept for the last one goes; the app shows the new one. */
export async function switchHousehold(id: string) {
  const s = signIns()
  if (s.activeId() === id || !s.all().some(x => x.id === id)) return
  await leaveTab()
  signIns().use(id)
  changed()
}

/** Which household each sign-in is, as the server says it (profiles.json, asked with each one's own key): the
 * one kept from before households were told apart named and identified, every name brought up to date, and one
 * kept twice for a household (the same household joined again) kept once, the one whose key still works. A key
 * the server no longer knows: that sign-in goes. */
export async function identifyAll() {
  for (const { key } of signIns().all()) {
    // (By key: one found twice may have gone meanwhile.)
    if (!signIns().all().some(x => x.key === key)) continue
    const res = await fetch('/launcher/profiles.json', { cache: 'no-cache', headers: { 'X-Device-Key': key } }).catch(() => null)
    if (!res) continue
    if (res.headers.get('X-Join-Again')) {
      // (Not this tab's: its own calls handle that.)
      const gone = signIns().all().find(x => x.key === key)
      if (gone && key !== device.get()) { signIns().remove(gone.id); changed() }
      continue
    }
    const body = res.ok ? await res.json().catch(() => null) : null
    noteHousehold(key, body?.household)
  }
}

/** profiles.json's household for the sign-in with [key]: kept as its id and name. */
function noteHousehold(key: string | null, h: unknown) {
  const x = h as { id?: unknown; name?: unknown } | null
  if (!key || !x || typeof x.id !== 'string' || !x.id) return
  if (signIns().identify(key, x.id, typeof x.name === 'string' ? x.name : null)) changed()
}

/** This tab sets its household aside to join another (it stays joined: switched back to from the list). */
export async function joinAnother() {
  await leaveTab()
  signIns().leave()
  changed()
}

/** What this tab had of its household goes (not its sign-in): a watch party left first, then its party
 * state, what was kept to show at once, and the admin's unlock. */
async function leaveTab() {
  if (device.get()) await beforeLeaving()
  // (This household's party state only: another household's, in another tab, is its own. scope.ts. What's
  // kept to show at once is per household: kept for when it's switched back to.)
  for (const store of [localStorage, sessionStorage]) forgetWhere(store, k => k.startsWith(scopePrefix()))
  adminSession.forget()
}

/** The app opened afresh at [path] in this tab's household now: after a switch, a join or a sign-out, so
 * everything of the last one (its watch party's tabs and channel, what screens hold) is gone. */
export function reloadAt(path: string) {
  location.replace(`${import.meta.env.BASE_URL}${path.replace(/^\//, '')}`)
}

const signingOut: (() => Promise<unknown>)[] = []
/** Kept when signing out (party/client.ts KEYS.pendingEnd, under its household: scope.ts). */
const KEEP_SIGNED_OUT = '.pendingEnd'
/** [fn] runs first when this browser signs out, joins another household or switches to one (a watch party is
 * left), waited for at most 3 s. */
export function beforeSignOut(fn: () => Promise<unknown>) { signingOut.push(fn) }
const beforeLeaving = () => Promise.race([Promise.allSettled(signingOut.map(f => f())), new Promise(done => setTimeout(done, 3000))])

/** Takes the keys [which] picks out of [store], except a watch party's End still on its way (its host's
 * friends mustn't wait half an hour). */
export function forgetWhere(store: Pick<Storage, 'removeItem'> & { [k: string]: unknown }, which: (k: string) => boolean) {
  try { Object.keys(store).filter(k => which(k) && !(k.startsWith('nightcap.party.') && k.endsWith(KEEP_SIGNED_OUT))).forEach(k => store.removeItem(k)) } catch { /* storage blocked */ }
}

/** "Sign out of this browser": it leaves this tab's household (the server removes it, so its key stops
 * working), and everything the app kept for it goes. The other households joined here stay. */
export async function signOut() {
  await beforeLeaving()
  await post<Ok>('/launcher/leave', {}).catch(() => {})
  const s = signIns(), id = s.activeId()
  if (id !== null) s.remove(id)
  // (This tab stays signed out: never into the household another tab used last. signIns.ts)
  s.leave()
  // What was kept for this household goes; other households' (their party, their profiles) stay. In this tab,
  // everything but its signed-out mark: the admin's unlock, and the owner key (whoever uses the browser next
  // isn't the owner).
  forgetWhere(localStorage, k => k.startsWith(scopePrefix()) || (id !== null && k.startsWith(householdPrefix(id))))
  forgetWhere(sessionStorage, k => k.startsWith('nightcap.') && k !== ACTIVE)
  changed()
}

/** Another of this browser's households leaves (its key stops working there), and its sign-in goes. The one
 * this tab uses: as signing out. */
export async function leaveHousehold(id: string) {
  const s = signIns()
  if (s.activeId() === id) return signOut()
  const it = s.all().find(x => x.id === id)
  if (!it) return
  // (As that household's device: its own key and profile, not this tab's.)
  await fetch('/launcher/leave', { method: 'POST', cache: 'no-cache',
    headers: { 'Content-Type': 'application/json', 'X-Device-Key': it.key, ...(it.profile ? { 'X-Profile': it.profile } : {}) }, body: '{}' }).catch(() => {})
  signIns().remove(id)
  changed()
}

/** The owner opens a household from the owner's page: the first time this browser joins it as "Server
 * owner" (an invite of the owner's own, used at once), afterwards it just switches to it. */
export async function openAsOwner(household: string): Promise<string | null> {
  // (Each sign-in as the server says it: one kept from before households were told apart may be this one.)
  if (signIns().all().some(x => x.id === EARLIER || x.name === null)) await identifyAll()
  if (signIns().all().some(x => x.id === household)) { await switchHousehold(household); return null }
  const invites = ownerInvites(household)
  // (An open "Server owner" invite from an Open that didn't get through: its code was shown to nobody (only
  // its hash is kept), so it's cancelled rather than left counting towards the household's open invites.)
  const left = await invites.list().catch(() => [] as Invite[])
  await Promise.all(left.filter(i => i.state === 'open' && i.label === OWNER_DEVICE && !i.for).map(i => invites.cancel(i.id).catch(() => {})))
  const invite = await invites.make(OWNER_DEVICE)
  try {
    return (await join({ code: invite.code }, OWNER_DEVICE)).madeRoom
  } catch (e) {
    // (Not joined: the invite made for it goes too.)
    await invites.cancel(invite.id).catch(() => {})
    throw e
  }
}
/** What the owner's browser is called in a household it opened. */
export const OWNER_DEVICE = 'Server owner'

/** What this browser is called on the household's Devices page ("Chrome on macOS"). */
function deviceName() {
  const ua = navigator.userAgent
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser'
  const os = /Mac OS/.test(ua) ? (/iPhone|iPad/.test(ua) ? 'iOS' : 'macOS') : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : ''
  return `${browser}${os ? ` on ${os}` : ''}`
}

/** The household's profiles, which one is watching (none until one is chosen), and the server's watch
 * party settings ([party], read by party/lite.ts: unknown here). */
export async function profiles(): Promise<{ profiles: Profile[]; me?: Profile; party: unknown }> {
  const key = device.get()
  const r = await get<{ profiles: Profile[]; me: string | null; party?: unknown; household?: unknown }>('/launcher/profiles.json')
  // (Which household this sign-in is: named, and told apart from the others.)
  noteHousehold(key, r.household)
  const id = profile.get() ?? r.me
  return { profiles: r.profiles, me: r.profiles.find(p => p.id === id), party: r.party ?? null }
}

// ---------- Title, person and Browse pages ----------

// (Every part of a path from a title encoded: pathPart.ts.)
const seg = pathPart
export const titlePage = (type: string, id: string) => get<Page>(`/launcher/title/${seg(type)}/${seg(id)}.json`)
export const personPage = (id: string) => get<Page>(`/launcher/person/${seg(id)}.json`)
export const browsePage = (key: string) => get<Page>(`/launcher/browse/${encodeURIComponent(key)}.json`)

/** Similar titles: the AI's picks once ready (ai: true, with the id of its answer), until then TMDB's own list. */
export const similar = (type: string, id: string) => get<{ ai: boolean; items: Card[]; requestId?: string }>(`/launcher/similar/${seg(type)}/${seg(id)}.json`)
/** Works out the AI's picks for More like this now (a few seconds); TMDB's list again without the AI. */
export const rankSimilar = (type: string, id: string) => post<{ ai: boolean; items: Card[]; requestId?: string }>(`/launcher/similar/${seg(type)}/${seg(id)}/rank`, {})

// ---------- Watch state ----------

type Ok = { ok: true }
/** An episode, a season ([season]), a whole show (the show's id) or a film, watched or not. */
export const markWatched = (type: string, id: string, watched: boolean, season?: number) =>
  post<Ok>('/launcher/watched', { type, id, watched, ...(season != null ? { season } : {}) })
export const setNotify = (id: string, on: boolean) => post<Ok>('/launcher/notify', { id, on })
export const rate = (id: string, value: -1 | 1 | 2 | null) => post<Ok>('/launcher/rating', { id, value })
/** Puts a title on this profile's My List ([on]) or takes it off (Home and the title's page are then stale). */
export const setMyList = (id: string, type: 'movie' | 'series', on: boolean) => post<Ok>('/launcher/mylist', { id, type, on })
export const notInterested = (id: string, type: string, name: string, row?: string) =>
  post<Ok>('/launcher/hide', { id, kind: 'notInterested', hidden: true, name, type, ...(row ? { row } : {}) })
/** A Home row opened (a Browse tile): when each row was last used, as the TVs report it. */
export const rowOpened = (row: string) => post<Ok>('/launcher/opened', { row }).catch(() => {})
/** A title opened (for the recommendations): from where, and the AI's answer it came from, if any. */
export const opened = (id: string, origin: string, row?: string, slot?: number, requestId?: string) =>
  post<Ok>('/launcher/interaction', { id, kind: 'opened', origin, row, slot, requestId }).catch(() => {})

// ---------- Playback ----------

/** Ranked sources and subtitles; [binge] keeps the same release through a season. Slow: add-ons take a while.
 * [audio]: always sent: the language picked in the player ("hi"), "*" for the one saved for this show, or
 * "" after the profile's own was picked (the server puts files in it first). */
export const play = (type: string, vid: string, o: { binge?: string | null; more?: boolean; audio?: string | null; all?: boolean
  again?: string; pending?: number; signal?: AbortSignal } = {}) => {
  // (all: every add-on's (a watch party's); again: asked again under the links' token while add-ons are still
  // answering, held by the server until one more has.)
  const q = new URLSearchParams({ audio: o.audio ?? '*', ...(o.binge ? { binge: o.binge } : {}), ...(o.more ? { more: '1' } : {}),
    ...(o.all ? { all: '1' } : {}), ...(o.again ? { again: o.again, pending: String(o.pending ?? 0) } : {}) }).toString()
  // (A watch party's check calls its lookup off when it's no longer wanted.)
  return call<Play>(`/launcher/play/${seg(type)}/${seg(vid)}.json?${q}`, o.signal ? { signal: o.signal } : undefined).then(devLinks)
}

export { askLink, linkPath, type LinkAnswer } from './player/link'

/** New links for a play's same files (its token renewed, no new lookup): the new token and when it expires. */
export const renewLinks = (token: string, runtimeMs: number) =>
  post<{ token: string; linksExpireAt: number }>('/launcher/play/renew', { token, runtimeMs })

/** What each of these versions really is, read from its own file: its audio languages (null: unread), how long
 * it runs (s, null: not known) and why it couldn't be read (null: it was). [fresh]: each link followed again
 * (a version about to be switched to). */
export const audioLanguages = (links: string[], fresh = false) =>
  post<{ languages: (string[] | null)[]; seconds?: (number | null)[]; why?: (string | null)[] }>('/launcher/audio-languages',
    { links: links.map(linkPath), ...(fresh ? { fresh: true } : {}) })

/** A source that wouldn't play, so add-ons with many dead ones can be found (never "dead": a browser
 * can't tell a gone file from one it can't play). */
export const sourceFailed = (id: string, addon: string, error: string, filename?: string) =>
  post<Ok>('/launcher/source-failed', { id, addon, error, ...(filename ? { filename: filename.slice(0, 300) } : {}) }).catch(() => {})

/** A direct file whose host said it's gone (a 404 or 410 the page could read): seen gone, for the household. */
export const sourceGone = (id: string, addon: string, key: string) =>
  post<Ok>('/launcher/source-failed', { id, addon: addon || '?', key, dead: true }).catch(() => {})

/** A file the play answer marked seen gone (or dead) played after all: no longer held back. */
export const sourcePlayed = (id: string, key: string) => post<Ok>('/launcher/source-played', { id, key }).catch(() => {})

/** In development, playback links go through the dev server too (vite.config.ts), so they're on the
 * page's own address as they are in production: the smart player can only read them that way. */
function devLinks(p: Play): Play {
  if (!import.meta.env.DEV) return p
  const here = (u: string) => u.replace(/^https?:\/\/[^/]+(?=\/s\/)/, '')
  return { ...p, streams: p.streams.map(s => s.url ? { ...s, url: here(s.url) } : s), subtitles: p.subtitles.map(s => ({ ...s, url: here(s.url) })) }
}

export type Progress = {
  type: string; id: string; position: number; duration: number; played: number; origin?: string
  /** The audio language picked in the player for this show, once heard ("hi"; "" clears it). */
  audioPick?: string
  /** The subtitles picked in the player for this show ("eng", "pt-br", "off"). */
  subtitlePick?: string
}

/** Where playback is up to (and a pick for the show, if one is waiting). keepalive lets the last one go out
 * as the page closes. True once saved: a pick that couldn't be saved answers 503, and is sent again. */
export const saveProgress = (p: Progress, leaving = false) => {
  const sent = call('/launcher/progress', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p), keepalive: leaving,
  }).then(() => true, () => false)
  saving.add(sent)
  sent.then(() => saving.delete(sent))
  return sent
}
/** Progress saves on their way (the player just closed). */
const saving = new Set<Promise<boolean>>()
/** Resolves once every progress save on its way has had its answer: a page showing progress waits for
 * the player's last one, so it isn't shown from before it. */
export const progressSaved = () => Promise.all(Array.from(saving)).then(() => undefined)

// ---------- Settings ----------

export type Usage = {
  month: string; month_cost: number; month_calls: number; today_calls: number; today_cost: number
  /** Calls to a model without a price: their cost isn't in the totals (so a total is "at least"). */
  month_unpriced_calls?: number; today_unpriced_calls?: number
  /** Whether the household's model has a price now (the limit isn't applied while it hasn't). */
  priced?: boolean
  daily: { date: string; cost: number; calls: number; unpriced?: number }[]
  by_profile: { name: string; cost: number; calls: number; unpriced?: number }[]
  limit?: number | null; limitReached?: boolean
}

export type Location = { lat: number; lon: number; city: string; countryCode: string }

export type HouseholdSettings = {
  timezone?: string; country?: string; location?: Location | null
  aiLimit?: number | null
  home_defaults?: { languages?: string[]; top10_countries?: string[] }
}

export type ProfilePage = Profile & {
  still?: string | null
  weatherCity?: string | null
  usage?: Usage | null
  account?: HouseholdSettings | null
  settings: {
    languages: string[]; top10_countries: string[]; show_weather: boolean; showAi: boolean
    audio_language?: string; subtitles?: string; quality?: string
  }
  options: { languages: { code: string; name: string }[]; countries: { code: string; name: string }[] }
}

/** This profile's settings page: who it is, its settings, and (for the admin) the household. */
export async function profilePage(): Promise<ProfilePage> {
  const raw = await get<Record<string, any>>('/launcher/profile.json')
  return {
    ...raw,
    settings: { ...raw.settings, showAi: !!raw.settings?.show_ai },
    account: raw.account && { ...raw.account, aiLimit: raw.account.ai_monthly_limit_usd ?? null },
  } as ProfilePage
}

/** Changes a profile (yours, or any as the admin): name, avatar and/or some settings. */
export const changeProfile = (change: { id?: string; name?: string; avatar?: string; settings?: Record<string, unknown> }) =>
  post<Profile>('/launcher/profile', change)

export const saveSettings = (settings: Record<string, unknown>, id?: string) => changeProfile({ id, settings })

/** Whether the TV's Home shows the AI spend widget for this profile. */
export const saveShowAi = (on: boolean, id?: string) => saveSettings({ show_ai: on }, id)

export const addProfile = (name: string, avatar: string) => post<Profile>('/launcher/profiles', { name, avatar })
export const removeProfile = (id: string) => post<Ok>('/launcher/profiles/delete', { id })

/** The household's own settings (admin only). */
export const saveHousehold = (change: Record<string, unknown>) => post<unknown>('/launcher/account', change)
export const saveAiLimit = (usd: number | null) => saveHousehold({ ai_monthly_limit_usd: usd })

// ---------- The household: devices, join code, sources and keys ----------

/** A device's latest play, for the admin: what it's watching now, or watched last. */
export type Activity = {
  /** Playing now; [paused]: open on it, but not moving. */
  watching: boolean; paused?: boolean; id: string; type: 'movie' | 'series'; title: string; episode?: string; episodeName?: string
  picture?: string; poster?: string; position: number; duration: number; finished: boolean; at: string
  /** When it began, and when its position last moved. */
  started?: string; movedAt?: string | null
  profile: { id: string; name: string; avatar?: string | null }
}
export type Device = { id: string; name: string; kind: 'tv' | 'browser'; joined: string; lastUsed: string | null; thisDevice: boolean
  /** Only for the admin with the PIN unlocked; null when it hasn't played anything yet. */
  activity?: Activity | null }

// Devices without a kind of their own say "tv"; one named like "Chrome on macOS" is a browser.
export const deviceKind = (d: Device): 'tv' | 'browser' =>
  d.kind === 'browser' || /chrome|safari|firefox|edge|browser|\bweb\b/i.test(d.name) ? 'browser' : 'tv'

/** Every TV and browser in the household (any device may list them). */
export const devices = () => get<{ devices: Device[] }>('/household/devices.json').then(r => r.devices)
/** The devices with what each is playing (the admin's Devices page); [activityUnavailable]: that couldn't be read. */
export const devicesActivity = (poll = false) => (poll ? get : getAsAdmin)<{ devices: Device[]; activityUnavailable?: boolean }>('/household/devices.json')
/** Removes the household's devices not used for [days] (at least 7; admin profile), never this one: their names. */
export const removeUnusedDevices = (days: number) => post<{ removed: string[] }>('/household/devices/remove-unused', { days }).then(r => r.removed)
/** Removes a device (admin profile): its key stops working at once. */
export const removeDevice = (id: string) => post<Ok>(`/household/devices/${id}/remove`, {})
/** A one-time sign-in code for a device that lost its key (admin profile): entered on it, it comes back
 * as itself, its name and history kept. Shown this once; a newer one cancels the older. */
export const deviceCode = (id: string) => post<NewInvite>(`/household/devices/${id}/code`, {})
/** Gives a device a name of its own (admin profile). */
export const renameDevice = (id: string, name: string) => post<Ok>(`/household/devices/${id}/rename`, { name })

/** An invite, as the owner and the admin see it (never its code): one device, once, within 24 hours.
 * [label] is who it's for, and the name of the device that joined with it. */
export type Invite = {
  id: string; label: string | null; madeBy: 'owner' | 'admin'; created: string; expiresAt: string
  state: 'open' | 'used' | 'expired'; usedAt: string | null; device: { id: string; name: string } | null
  /** A device's own sign-in code: the device it's for (it signs back in as itself). */
  for?: { id: string; name: string } | null
}
/** A just-made invite: its code is shown this once (the server keeps only a hash). */
export type NewInvite = { id: string; code: string; path: string; label: string | null; expiresAt: string; for?: { id: string; name: string } | null }
/** The ways to make, list and cancel a household's invites: the owner's, or its admin's. */
export type InviteMaker = {
  list: () => Promise<Invite[]>
  make: (label: string | null) => Promise<NewInvite>
  cancel: (id: string) => Promise<Ok>
  /** A used or expired one taken off the list, and all of them (the admin's; finished ones also go by
   * themselves after 7 days). */
  remove?: (id: string) => Promise<Ok>
  clear?: () => Promise<{ removed: number }>
}
/** The household's admin profile (unlocked with the PIN) makes invites for its own household. */
export const adminInvites: InviteMaker = {
  list: () => getAsAdmin<{ invites: Invite[] }>('/household/invites.json').then(r => r.invites),
  make: label => post<NewInvite>('/household/invites', { label }),
  cancel: id => post<Ok>(`/household/invites/${id}/cancel`, {}),
  remove: id => post<Ok>(`/household/invites/${id}/remove`, {}),
  clear: () => post<{ removed: number }>('/household/invites/clear', {}),
}


export type Addon = { id: string; address: string; /** Only asked when nothing else is verified (a plugin), and asleep most of the time. */ lastResort?: boolean }
export type Sources = {
  /** Where streams come from: every one is asked at once. An AIOStreams of its own is one of them. */
  streamAddons: Addon[]
  subtitleAddons: Addon[]
  /** The household's AI. [provider] and [providerName] are null for a key saved without its
   * provider (the key is needed again); [model] null: none chosen yet (no AI until then); [baseUrl] masked,
   * only for "other"; [price] [input, output] US$ per million tokens, null when it isn't known (the AI
   * still works; spending isn't counted). */
  ai: { provider: string | null; providerName: string | null; key: string; model: string | null; baseUrl: string | null; price: [number, number] | null } | null
  providers: AiProvider[]
  failedLately: { addon: string; kind: 'lookup_failed' | 'lookup_timed_out' | 'wont_play'; times: number; last: string }[]
}
export type AddonKind = 'stream' | 'subtitle'
export type AiProvider = { id: string; name: string; needsBaseUrl: boolean; needsModel: boolean; defaultModel: string | null }
/** A model a key can use: [price] [input, output] US$ per million tokens, null when Nightcap doesn't know it. */
export type AiModel = { id: string; price: [number, number] | null; known: boolean }
/** What's saved for the household's AI: [key] null keeps the saved key (same provider; for "other", the
 * saved address); no [model] with [key] null removes the AI. */
export type AiSave = { provider: string; key: string | null; model?: string; baseUrl?: string | null; price?: [number, number] | null }

/** Where streams, subtitles and the AI come from (admin profile); addresses and keys come back masked. */
export const sources = () => getAsAdmin<Sources>('/household/sources.json')

// ---------- Live TV: watching (every profile) ----------

/** A channel (or a household's own item) as a card. An event's card lists its channels, each played by its id. */
export type LiveCard = {
  id: string; name: string; logo: string | null; mono: string; hue: number
  kind: string; kindName: string
  countries: { id: string; name: string }[]; languages: { id: string; name: string }[]
  favourite: boolean
  /** A household's own item: live, upcoming (shown, not played) or 24/7, its times (ms), and a line. */
  state?: 'live' | 'upcoming' | '24/7'; startsAt?: number; endsAt?: number; about?: string
  channels?: { id: string; name: string }[]
}
export type LiveRow = { key: string; title: string; kind?: string; row?: string; channels: LiveCard[]; count?: number }
export type LivePage = { lists: number; hero: LiveCard | null; rows: LiveRow[]; shown: number; total: number; hidden: number }
export type LiveBrowse = {
  channels: LiveCard[]; count: number; total: number; offset: number; hidden: number
  languagesSaid?: boolean
  filters: { kind?: string | null; countries?: string[]; languages?: string[]; q?: string }
  options: { kinds: LiveTvOption[]; countries: LiveTvOption[]; languages: LiveTvOption[] }
}
/** What a stream's handler needs to open it, as the list describes it (read only by the handler). */
export type LiveRecipe = Record<string, unknown>
/** [shareUrl] (development only): a stream's link as the server gave it, for a watch party (its [url]
 * goes through the dev server). */
export type LivePlay = { live: true; channel: LiveCard; streams: { url: string; name: string; hls: boolean; recipe?: LiveRecipe; shareUrl?: string }[]; linksExpireAt?: number }

export const livePage = () => get<LivePage>('/livetv/page.json')
export const liveBrowse = (q: { kind?: string; row?: string; countries?: string; languages?: string; q?: string; offset?: number; limit?: number }) => {
  const params = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [k, String(v)]))
  return get<LiveBrowse>(`/livetv/browse.json?${params}`)
}
/** Why Live TV answered 503 ("reason"): its extension still loading as the server starts; not loaded (until the
 * server restarts: its log says why); or this channel's streams not openable now. None or another: starting. */
export type LiveNotReady = 'starting' | 'not_loaded' | 'cannot_open'
/** Live TV not ready (503): the same again later may work; not a channel failing, never reported or hidden.
 * [retryAfterMs]: when to ask again (starting: when the server's Retry-After says; the others: every minute).
 * The words: starting's and cannot_open's the apps' own, not_loaded's the server's (shown as plain text). */
export class LiveStarting extends Said {
  reason: LiveNotReady
  retryAfterMs: number
  constructor(retryAfterMs = 60_000, reason?: unknown, said?: unknown) {
    const why: LiveNotReady = reason === 'not_loaded' || reason === 'cannot_open' ? reason : 'starting'
    super(why === 'cannot_open' ? "This channel can't be opened now. Trying again in a minute."
      : why === 'not_loaded' ? (typeof said === 'string' && said.trim() ? said.trim() : "Live TV can't be loaded on this server now. Trying again in a minute.")
      : 'Live TV is starting up, try again in a minute')
    this.reason = why
    this.retryAfterMs = why === 'starting' ? retryAfterMs : 60_000
  }
}
const retryAfterMs = (h: Headers) => { const s = Number(h.get('Retry-After')); return Number.isFinite(s) && s > 0 ? s * 1000 : 60_000 }

/** A ticket for the server's extension files (/app/extensions/{name}.js?t=): never logged. */
export const extensionTicket = () => get<{ ticket: string; expiresAt: number }>('/extensions/ticket.json')
  .catch(e => Promise.reject(e instanceof ApiError && e.status === 503 ? Object.assign(e, { retryAfterMs: retryAfterMs(e.headers) }) : e))
setTicketSource(extensionTicket)

/** A channel that isn't on any more: it ended, or a list read again changed it (the play's 404). */
export class LiveGone extends Said {
  constructor() { super('Not on any more. It has ended, or its list changed.') }
}
/** A channel's streams. A play may wait a while (up to 15 s) as the server reads an overdue list again; a
 * page's muted preview ([preview]) isn't waited for. LiveGone: it's not on any more. */
export const livePlay = (channel: string, preview = false) => get<LivePlay>(`/livetv/play/${encodeURIComponent(channel)}.json${preview ? '?preview=true' : ''}`)
  .catch(e => Promise.reject(e instanceof ApiError && e.status === 404 ? new LiveGone() : e))
  // (In development, its links go through the dev server too, as a title's do: see devLinks.)
  .then(p => (import.meta.env.DEV ? { ...p, streams: p.streams.map(x => ({ ...x, url: x.url.replace(/^https?:\/\/[^/]+(?=\/s\/)/, ''), shareUrl: x.url })) } : p))
export const liveFavourite = (channel: string, on: boolean) => post<Ok>('/livetv/favourite', { channel, on })
export const liveWatching = (channel: string, seconds: number) => post<Ok>('/livetv/watching', { channel, seconds }).catch(() => {})
export const liveFailed = (channel: string) => post<Ok>('/livetv/failed', { channel }).catch(() => {})
/** Where a playback link leads (X-Where: 1), as the redirect would: a stream handler's [target]. */
export const linkTarget = async (link: string) => {
  const r = await fetch(link, { headers: { 'X-Where': '1' }, cache: 'no-store' }).catch(e => { throw offline(e) })
  if (!r.ok) throw await failed(r, 'The playback link answered')
  return ((await r.json()) as { url: string }).url
}

// ---------- Live TV: the household's channel lists (M3U), admin profile ----------

/** A list as Settings shows it: its address masked by the server (it may carry a paid account). */
export type LiveTvList = { id: string; name: string; address: string; channels: number; readAt: string | null; error?: string | null
  /** Advanced: how often it's read again (its setting, null: not set; and what's used now)… */
  refreshMinutes: number | null; everyMinutes: number
  /** …and which attribute plays each role now, the roles set away from their default, and the attributes
   * its items have (names only, most used first). */
  fields: Record<string, string>; fieldsSet: string[]; fieldsFound: { name: string; count: number }[] }
export type LiveTvOption = { id: string; name: string; count: number }
/** GET /household/livetv.json; every change answers with it again. */
export type LiveTvSettings = {
  lists: LiveTvList[]
  maxLists: number
  /** Where the page's channels come from: two-letter countries (INT: international), languages (none:
   * not said); empty means any. */
  places: { countries: string[]; languages: string[] }
  hidden: number
  /** Whether the lists say channels' languages enough for a language choice to mean something. */
  languagesSaid: boolean
  options: { kinds: LiveTvOption[]; countries: LiveTvOption[]; languages: LiveTvOption[] }
  /** What a list's attributes can mean (row, start…), with the attribute each reads by default. */
  roles: { id: string; name: string; default: string }[]
  refreshChoices: number[]
  defaultRefreshMinutes: number
}
export const liveTv = () => getAsAdmin<LiveTvSettings>('/household/livetv.json')
/** Adds a list: the server reads it at once (a few seconds); a 400 says why it couldn't. */
export const addLiveTvList = (url: string, name?: string) =>
  post<LiveTvSettings>('/household/livetv/lists', { url, ...(name ? { name } : {}) })
export const readLiveTvList = (id: string) => post<LiveTvSettings>(`/household/livetv/lists/${encodeURIComponent(id)}/read`, {})
export const removeLiveTvList = (id: string) => post<LiveTvSettings>(`/household/livetv/lists/${encodeURIComponent(id)}/remove`, {})
/** A list's Advanced settings: [refreshMinutes] one of refreshChoices (null: the default); [fields] the
 * roles read from another attribute than their default (a changed one reads the list again: 400 says why). */
export const setLiveTvListSettings = (id: string, refreshMinutes: number | null, fields: Record<string, string>) =>
  post<LiveTvSettings>(`/household/livetv/lists/${encodeURIComponent(id)}/settings`, { refreshMinutes, fields })
export const setLiveTvPlaces = (countries: string[], languages: string[]) =>
  post<LiveTvSettings>('/household/livetv/places', { countries, languages })
// Each change answers with the whole sources.json again.
/** An add-on, after the others of its kind (a stream add-on: last in the order). */
export const addAddon = (kind: AddonKind, url: string) => post<Sources>(`/household/sources/addons/${kind}`, { url })
export const removeAddon = (kind: AddonKind, id: string) => post<Sources>(`/household/sources/addons/${kind}/${id}/remove`, {})
export const setAi = (body: AiSave) => post<Sources>('/household/sources/ai', body)
/** The chat models [key] can use (no key: the saved one, when it's that provider's). */
export const aiModels = (provider: string, key?: string | null, baseUrl?: string | null) =>
  post<{ models: AiModel[] }>('/household/sources/ai/models', { provider, ...(key ? { key } : {}), ...(baseUrl ? { baseUrl } : {}) }).then(r => r.models)

export type TestResult = { ok: boolean; name?: string; version?: string; error?: string; lastResort?: boolean }
/** Tests a saved source ({what, id?}), or one before it's saved ({what, url}; {what: 'ai', provider, key,
 * model, baseUrl}; or {what: 'ai', provider, model}: that model with the saved key). */
export const testSource = (what: Record<string, string | null | undefined>) => post<TestResult>('/household/sources/test', what)

/** Posters for a setting's preview: a language row's titles (lang:hi) or a country's Top 10 (top10:IN). */
export const settingPreview = (key: string) => get<{ posters: string[] }>(`/launcher/preview/${key}.json`)

// ---------- Search ----------

export type QuickResults = { titles: Card[]; people: Card[] }
/** As you type: titles and people from TMDB. */
export const quickSearch = (q: string) => get<QuickResults>(`/launcher/search/quick.json?q=${encodeURIComponent(q)}`)
/** Smart Search: the AI reads a description ("anime like Death Note"); [note] says when it can't. */
export const smartSearch = (q: string) => get<{ items: Card[]; note?: string; requestId?: string }>(`/launcher/search/ai.json?q=${encodeURIComponent(q)}`)
/** This profile's recent searches (each profile has its own), and keeping one. */
/** What Search needs when it opens: recent searches, and whether this household has the AI (it's
 * optional: without a key, nothing about Smart Search shows). A server that doesn't say has it. */
export const searchStart = () => get<{ recent: string[]; aiAvailable?: boolean }>('/launcher/recent.json')
  .then(r => ({ recent: r.recent, ai: r.aiAvailable !== false }))
export const rememberSearch = (q: string) => post<{ recent: string[] }>('/launcher/recent', { q }).then(r => r.recent)
/** A title opened from Search (for the recommendations): which results ("titles", "ai": the Smart
 * picks), where in them, and the AI's answer they came from. */
export const searchedOpened = (id: string, row: string, slot: number, requestId?: string) =>
  post<Ok>('/launcher/interaction', { id, kind: 'searched_opened', origin: 'search', row, slot, requestId }).catch(() => {})

// ---------- Play on TV ----------

export type PlayWhat = { title: { type: 'movie' | 'series'; id: string } } | { link: { url: string; name?: string } }
export type PlayStatus = 'waiting' | 'shown' | 'accepted' | 'declined' | 'unreachable'

export class TvOff extends Said {}

/** A title to send: a series goes with an episode ([episode], else its first: S1 E1). */
export const titleToPlay = (type: 'movie' | 'series', id: string, episode?: string): PlayWhat =>
  ({ title: { type, id: type === 'series' ? episode ?? (id.includes(':') ? id : `${id}:1:1`) : id } })

/** Sends a title (an episode: "tt…:season:episode") or a link to one of the household's TVs, as this profile. */
export async function playOnTv(deviceId: string, what: PlayWhat) {
  try {
    return await post<{ request: number; status: PlayStatus }>(`/household/devices/${deviceId}/play`, what)
  } catch (e) {
    // The TV hasn't been used for a few minutes (off or asleep): said at once.
    if (e instanceof ApiError && e.headers.get('X-TV-Off')) throw new TvOff(e.message)
    throw e
  }
}
/** What became of a request: check every couple of seconds while it's waiting or shown. */
export const playStatus = (request: number) => get<{ status: PlayStatus }>(`/household/play/${request}.json`).then(r => r.status)

// ---------- Links played on the TV ----------

export type SentLink = {
  id: string; url: string; name: string
  position: number; duration: number  // ms
  sent_at: number; played_at: number | null  // seconds since 1970
  thumb: boolean
}

/** This profile's links (any video or .m3u8 address), most recently sent first. */
export const sentLinks = () => get<{ items: SentLink[] }>('/launcher/sent.json').then(r => r.items)
export const removeSent = (id: string) => post<Ok>(`/launcher/sent/${id}/delete`, {})

/** The picture the TV grabbed while playing a link, as an address for <img> (it needs who's asking). */
export async function sentThumb(id: string) {
  const res = await fetch(`/launcher/sent/${id}.jpg`, { headers: whoHeaders() }).catch(e => { throw offline(e) })
  if (!res.ok) throw await failed(res, 'No picture')
  return URL.createObjectURL(await res.blob())
}

// ---------- The server's owner (whoever deployed it) ----------
// The owner proves it with the owner key (X-Owner-Key), set when the server was deployed. No
// device key or profile: the owner looks after households, not inside one.

// The owner key, the server's master key: kept for this tab only (sessionStorage), so it's gone when
// the tab closes and asked for again next time. One in localStorage is cleared.
try { localStorage.removeItem('nightcap.owner') } catch { /* storage blocked */ }
export const ownerKey = {
  get: () => { try { return sessionStorage.getItem('nightcap.owner') } catch { return null } },
  // (A key given anew: not sent on household calls until the owner's pages have taken it.)
  set: (key: string) => { try { sessionStorage.setItem('nightcap.owner', key); sessionStorage.removeItem(OWNER_OK) } catch { /* storage blocked */ } },
  /** Locks the owner tools: in this tab, and every other tab of this browser too. */
  forget: () => dropOwnerKey(),
}
/** When the owner's pages last took this tab's key (ms); gone when they, or a household, refuse it. */
const OWNER_OK = 'nightcap.owner.ok'
const ownerKeyTaken = (ok: boolean) => { try { if (ok) sessionStorage.setItem(OWNER_OK, String(Date.now())); else sessionStorage.removeItem(OWNER_OK) } catch { /* storage blocked */ } }
/** How long a key the owner's pages took is trusted before it's checked with them again. */
export const OWNER_RECHECK_MS = 60_000

/** The owner key dropped (refused, or the tools locked): in this tab, and told to the others (never the key
 * itself: only that it's dropped). */
function dropOwnerKey(tell = true) {
  try { sessionStorage.removeItem('nightcap.owner'); sessionStorage.removeItem(OWNER_OK) } catch { /* storage blocked */ }
  if (tell) ownerNews?.post()
}
const ownerNews: { post(): void } | null = (() => {
  const hear = () => dropOwnerKey(false)
  if (typeof BroadcastChannel === 'function') {
    const c = new BroadcastChannel('nightcap.owner')
    c.onmessage = e => { if (e.data === 'drop') hear() }
    return { post: () => c.postMessage('drop') }
  }
  if (typeof window === 'undefined') return null
  const KEY = 'nightcap.owner.drop'
  addEventListener('storage', e => { if (e.key === KEY && e.newValue) hear() })
  return { post: () => { try { localStorage.setItem(KEY, String(Math.random())); localStorage.removeItem(KEY) } catch { /* storage blocked */ } } }
})()

/** Whether [path] is one of a household's admin routes (where the owner key makes the owner its admin). */
const adminRoute = (path: string) => path.startsWith('/household/') || path === '/launcher/account' || path === '/launcher/profiles' ||
  path === '/launcher/profiles/delete' || path === '/stats.json'

/** The owner key to send with a household call, or null. Only on what needs the admin: an action (a POST to an
 * admin route) or a page load that asks for it ([asAdmin]), never a poll or a viewer's call; only while the
 * owner is signed in in this tab and the owner's pages took the key, checked with them again when that was
 * over a minute ago (every wrong key a household is sent counts against the owner's tries there). The server
 * lets the owner act as the household's admin with it, with no PIN. */
export async function ownerKeyFor(path: string, method: string, asAdmin: boolean): Promise<string | null> {
  if (!adminRoute(path) || !(method === 'POST' || asAdmin)) return null
  const key = ownerKey.get()
  let at: number
  try { at = Number(sessionStorage.getItem(OWNER_OK) ?? 0) } catch { return null }
  if (!key || !at) return null
  if (Date.now() - at > OWNER_RECHECK_MS) {
    // (A cheap owner call: taken, the key goes; refused, it's dropped everywhere.)
    try { await ownerVersion() } catch { return null }
  }
  return ownerKey.get()
}

export class WrongOwnerKey extends Said {
  /** Whether a key was given (none: the owner's pages simply asked for one). */
  hadKey = false
}

async function owner<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    cache: 'no-cache',
    headers: { 'X-Owner-Key': ownerKey.get() ?? '', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(e => { throw offline(e) })
  // (Refused: not sent on household calls any more, in any tab.)
  if (res.status === 403) {
    const e = new WrongOwnerKey(await ownerRefusal(res))
    e.hadKey = !!ownerKey.get()
    dropOwnerKey()
    throw e
  }
  if (!res.ok) throw await failed(res, 'Request failed')
  ownerKeyTaken(true)
  return (await read(res)).body as T
}

/** Why the owner key was refused: the server's words (no key set on the server, one too short to be
 * used), else that it isn't the key. */
async function ownerRefusal(res: Response) {
  const { body } = await read(res)
  return typeof body?.error === 'string' && /^[A-Z]/.test(body.error) ? body.error : "That isn't the owner key."
}

export type OwnedHousehold = {
  id: string; name: string; created: string
  admin: { id: string; name: string } | null
  profiles: number; devices: number
  /** How many of its invites are open (made, not used yet, not expired). */
  openInvites: number
}

export const ownerHouseholds = () => owner<{ server: string; mode: 'home' | 'cloud'; households: OwnedHousehold[] }>('/server/households.json')
/** This server's version and the newest out (latest null: it couldn't be told), for its owner. */
export const ownerVersion = () => owner<{ version: string; latest: string | null; update: boolean }>('/server/version.json')
/** A new household with its admin profile, and its first invite, named for who it's for ([invite]). */
export const ownerCreate = (name: string, admin: string, invite: string, avatar?: string) =>
  owner<OwnedHousehold & { invite: NewInvite }>('/server/households', { name, admin, invite, avatar })
export const ownerRename = (id: string, name: string) => owner<Ok>(`/server/households/${id}/rename`, { name })
/** Deletes a household and everything in it ([confirm] is its name); its devices stop at once. */
export const ownerDelete = (id: string, confirm: string) => owner<Ok>(`/server/households/${id}/delete`, { confirm })
export const ownerProfiles = (id: string) => owner<{ profiles: Profile[] }>(`/server/households/${id}/profiles.json`).then(r => r.profiles)
export const ownerSetAdmin = (id: string, profileId: string) => owner<Ok>(`/server/households/${id}/admin`, { profile: profileId })
/** This server's own watch party relay, as its owner's page shows it (never its secret): where TVs start
 * parties. [note]: what to know about it (a home network relay), or null. */
export type ServerRelay = { url: string; name: string; home: boolean; relayId: string; keyId: string }
export type ServerRelayPage = { relay: ServerRelay | null; note: string | null }
export const ownerPartyRelay = () => owner<ServerRelayPage>('/server/party/relay.json')
/** Saves the relay in a connection code (the relay's setup makes it) as this server's; answers as GET. */
export const ownerSavePartyRelay = (code: string) => owner<ServerRelayPage>('/server/party/relay', { code })
/** No relay for this server: its TVs start no parties (they may still join the households' own). */
export const ownerTurnOffPartyRelay = () => owner<ServerRelayPage>('/server/party/relay/delete', {})
/** Why a connection code wasn't saved: the server's own words (what's wrong with the code, too many changes, no
 * SECRETS_KEY to keep its secret), else the usual ones. */
export function relayRefusal(e: unknown): string {
  if (e instanceof ApiError && e.body === 'json' && (e.status === 400 || e.status === 429 || e.status === 503) && e.message) return e.message
  return errorWords(e)
}

/** The owner's way to make, list and cancel one household's invites. */
export const ownerInvites = (household: string): InviteMaker => ({
  list: () => owner<{ invites: Invite[] }>(`/server/households/${household}/invites.json`).then(r => r.invites),
  make: label => owner<NewInvite>(`/server/households/${household}/invite`, { label }),
  cancel: id => owner<Ok>(`/server/households/${household}/invites/${id}/cancel`, {}),
})

/** The web app's page for an invite: the code after #, which browsers never send to the server (so
 * it can't end up in a log). */
export const inviteLink = (code: string) => `${location.origin}${import.meta.env.BASE_URL}join#${code}`

// ---------- Moving households to another server (the owner) ----------

/** Every household ([ids] null) or some, as one file locked with [password]: answers the file and its name. */
export async function ownerExport(ids: string[] | null, password: string) {
  const res = await fetch('/server/export', {
    method: 'POST', cache: 'no-store',
    headers: { 'X-Owner-Key': ownerKey.get() ?? '', 'Content-Type': 'application/json' },
    body: JSON.stringify({ households: ids, password }),
  }).catch(e => { throw offline(e) })
  if (!res.ok) {
    if (res.status === 403) throw new WrongOwnerKey(await ownerRefusal(res))
    throw await failed(res, 'Export failed')
  }
  const name = res.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] ?? 'nightcap.nightcap'
  return { blob: await res.blob(), name }
}

/** A household in an import file: new here, or already here (under [nameHere], which can differ). */
export type InFile = { id: string; name: string; here: boolean; nameHere: string | null; profiles: number; devices: number }
export type Imported = InFile & { status: 'created' | 'replaced' | 'skipped' }

/** The households in an exported file. First with [check] (nothing changes: which are new, which are
 * here already); then the import: new ones are created, ones here replaced if their id is in
 * [replace], else skipped. Wrong password: an error saying so. */
// The server takes import bodies up to [maxImportBytes] (its limits; 100 MB by default); base64 makes
// the file a third bigger, so the file itself can be about three quarters of that.
export const importMaxFileBytes = (maxImportBytes = limits().maxImportBytes) => Math.floor((maxImportBytes * 3) / 4) - 4096

export async function ownerImport(file: File, password: string, how: { check: true } | { replace: string[] }) {
  const most = importMaxFileBytes()
  if (file.size > most) {
    throw new Said(`That file is ${Math.round(file.size / 1048576)} MB; the server takes files up to about ${Math.floor(most / 1048576)} MB.`)
  }
  const bytes = new Uint8Array(await file.arrayBuffer())
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  try {
    const answer = await owner<{ households?: InFile[]; imported?: Imported[] }>('/server/import', { file: btoa(binary), password, ...how })
    return (answer.imported ?? answer.households ?? []) as Imported[]
  } catch (e) {
    // The server answers 403 for a wrong password too (the owner key was right to get this far).
    if (e instanceof WrongOwnerKey) throw new Said("Wrong password, or that isn't an exported file.")
    if (e instanceof ApiError && e.status === 413) throw new Said('The server says the file is too big to take in one go.')
    throw e
  }
}

// ---------- The admin PIN ----------

/** Whether the admin profile has a PIN, and whether this tab is unlocked now. */
export const adminStatus = () => getAsAdmin<AdminStatus>('/household/admin.json')
/** [owner]: unlocked as the server owner (the owner key, signed in in this tab), with no PIN. */
export type AdminStatus = { pinSet: boolean; unlocked: boolean; owner?: boolean }

export class WrongPin extends Said {
  triesLeft: number
  constructor(triesLeft: number) { super("That isn't the admin PIN."); this.triesLeft = triesLeft }
}
export class PinLocked extends Said {
  seconds: number
  constructor(seconds: number) { super('Too many wrong PINs.'); this.seconds = seconds }
}

/** Unlocks admin on this device with the PIN (kept for this tab). */
export async function adminUnlock(pin: string) {
  const res = await fetch('/household/admin/unlock', {
    method: 'POST', cache: 'no-store',
    headers: whoHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ pin }),
  }).catch(e => { throw offline(e) })
  const { body = {}, kind } = await read(res)
  if (res.status === 429) throw new PinLocked(body.lockedFor ?? 900)
  if (res.headers.get('X-Admin-Pin-Unset')) throw new AdminLocked(true)
  if (!res.ok) {
    if (typeof body.triesLeft === 'number') throw new WrongPin(body.triesLeft)
    throw new ApiError(body.error ?? `Couldn't unlock (${res.status})`, res.status, kind, res.headers)
  }
  adminSession.set(body.session)
}

/** Sets the admin PIN (the first one freely; a new one while unlocked), and unlocks this tab. */
export async function adminSetPin(pin: string) {
  const r = await post<{ session: string }>('/household/admin/pin', { pin })
  adminSession.set(r.session)
}

/** Locks admin again on this device. */
export async function adminLock() {
  await post<Ok>('/household/admin/lock', {}).catch(() => {})
  adminSession.forget()
}

/** The owner clears a household admin profile's forgotten PIN. */
export const ownerResetPin = (id: string) => owner<Ok>(`/server/households/${id}/admin-pin/reset`, {})

// ---------- Watch party: the household's party relays ----------

/** What the server found when it asked a relay: none (it answered as one, or it's a home one never asked). */
export type RelayWarning = 'unreachable' | 'not_a_relay' | 'not_public'
export type PartyRelay = { url: string; name: string; home: boolean; warning: RelayWarning | null }
/** The household's party relays (up to 5, for joining friends' parties) and this server's own relay
 * (null: this server can't start parties). A save also says which relays it couldn't check. */
export type PartyRelays = {
  relays: PartyRelay[]
  host: { url: string; name: string; home: boolean } | null
  warnings?: { url: string; warning: RelayWarning; message: string }[]
}
export const partyRelays = () => get<PartyRelays>('/launcher/party/relays')
/** A ticket to start one party room on this server's relay (for 5 minutes), with the relay it's for:
 * read by party/relayHttp.ts ticketOf. 503 not_setup: the server has no party relay. */
export const partyTicket = (signal: AbortSignal) => call<unknown>('/launcher/party/ticket', { method: 'POST', signal })
/** Saves the whole list (in its order): any profile may. Refused whole, with the entry at fault
 * (ApiError.data.index, 0-based; null for the list itself). */
export const savePartyRelays = (relays: { url: string; name?: string }[]) =>
  // (The server asks each new relay as it saves: a few seconds at most; past 15 s it's stuck.)
  call<PartyRelays>('/launcher/party/relays', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(relaysBody(relays)), signal: AbortSignal.timeout(15_000) })
