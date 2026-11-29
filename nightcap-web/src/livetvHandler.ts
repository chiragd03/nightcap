// The hook for opening a Live TV stream that comes with a recipe. A handler gets the stream's playback
// link, its recipe and where the link leads, and gives back an address the player can play (an HLS
// playlist), optionally with hls.js settings of its own (`hls`: its loaders, `xhrSetup`…) so its logic
// runs on every request for that stream; or null if it can't open it, and the player moves on to the
// next stream. Like the household's lists themselves, it's for streams the household has the right to
// watch.

import type { HlsConfig } from 'hls.js'
import type { LiveRecipe } from './api'
import type { LiveTvExtension } from './privateHandler'

export type StreamContext = {
  /** The stream's playback link (this device's, on the server). */
  link: string
  /** Its recipe, as the list describes it. */
  recipe: LiveRecipe
  /** Where the playback link leads (the stream's own address, as the list has it). */
  target: () => Promise<string>
}

/** What a handler gives back: an address to play, or one with hls.js settings of its own for it. */
export type Opened = { url: string; hls?: Partial<HlsConfig> }

/** How to play a stream with a recipe, or null if this handler can't open it. */
export type StreamHandler = (ctx: StreamContext) => Promise<string | Opened | null>

/** A handler's answer as an address and (maybe) settings; null for none. */
export const opened = (r: string | Opened | null | undefined): Opened | null => (!r ? null : typeof r === 'string' ? { url: r } : r.url ? r : null)

// The optional handler: the server's Live TV extension, loaded as the app runs (never built into it), the
// first time a stream needs it. The file needs a ticket (GET /extensions/ticket.json with the device's key,
// good for 5 minutes), given in its address. None: the items that need one are skipped, as ever. A definite
// answer (it loaded; or the file answered 200 or 404 with a ticket in hand) is kept for the page; one that may
// change (no ticket: the server still starting (503), no network; the file not reached, or answering 503, 502,
// 429…; the whole load taking over 10 s) is asked again, at most once a minute (or when the server's
// Retry-After says). One load at a time, the module never imported twice. The ticket is never logged.

/** Where the server gives the extension: always this full path (a relative one from /app/tv/ isn't there). */
export const EXTENSION_URL = '/app/extensions/livetv.js'
/** A failed ask is asked again no sooner than this (or the server's Retry-After, if later). */
export const EXTENSION_RETRY_MS = 60_000
/** The ticket and the import together get this long; past it, none for now (asked again later): a stream
 * waiting on it would otherwise wait with it, before its player's own timers start. */
export const EXTENSION_TIMEOUT_MS = 10_000

/** A ticket for the extension file, as each app asks its server for it (with its device key); throws on
 * failure ([retryAfterMs]: when the server said to ask again). */
export type TicketSource = () => Promise<{ ticket: string }>
/** What the file answered ([retryAfterMs]: the server's Retry-After). */
export type FileAnswer = { status: number; retryAfterMs?: number }
/** How the extension is loaded: its ticket, the module itself, and (after a failed import) what the file
 * answered (throws when it couldn't be reached). Each app sets its ticket source. */
export type ExtensionDeps = { ticket: TicketSource; load: (url: string) => Promise<unknown>; status: (url: string) => Promise<FileAnswer> }

/** A Retry-After header's seconds, in ms (none, or not a number of seconds: undefined). */
export const retryAfterHeader = (v: string | null) => { const s = Number(v); return v && Number.isFinite(s) && s > 0 ? s * 1000 : undefined }

const noTicket: TicketSource = () => Promise.reject(new Error('no ticket source'))
const deps: ExtensionDeps = {
  ticket: noTicket,
  load: url => import(/* @vite-ignore */ url),
  // (Only after the import failed: whether that was the file's real answer (kept) or a passing one, or the
  // way to it (asked again).)
  status: url => fetch(url, { cache: 'no-store', credentials: 'same-origin' })
    .then(r => { void r.body?.cancel(); return { status: r.status, retryAfterMs: retryAfterHeader(r.headers.get('Retry-After')) } }),
}
/** Each app's way to ask its server for a ticket (web: api.ts; Samsung/LG: tv/src/api.ts). */
export function setTicketSource(source: TicketSource) { deps.ticket = source }

let loading: Promise<StreamHandler | null> | null = null
/** Until when the last answer stands (Infinity: for the page). */
let until = 0
/** The newest load's number: only it says what stands (an older one that ran out of time says nothing). */
let loads = 0
/** An import still on its way (one whose load ran out of time may yet get it): waited for again by the next
 * load, never asked twice. */
let importing: { url: string; module: Promise<unknown> } | null = null

const handlerOf = (m: unknown) => {
  const h = (m as Partial<LiveTvExtension> | null)?.handler
  return typeof h === 'function' ? h : null
}

/** The extension's handler (null: none), loaded as said above. [with]: other ways to load it (tests). */
export function extensionHandler(with_: Partial<ExtensionDeps> = {}, now = Date.now): Promise<StreamHandler | null> {
  if (loading && now() < until) return loading
  const d = { ...deps, ...with_ }
  const n = ++loads
  const newest = () => n === loads
  // (Asked again later unless it turns out definite.)
  until = now() + EXTENSION_RETRY_MS
  const later = (after?: unknown) => {
    if (newest()) until = now() + Math.max(EXTENSION_RETRY_MS, typeof after === 'number' && after > 0 ? after : 0)
    return null
  }
  const kept = (h: StreamHandler | null) => {
    if (newest()) { until = Infinity; loading = Promise.resolve(h) }
    return h
  }
  const load = async (): Promise<StreamHandler | null> => {
    let it = importing
    if (!it) {
      let ticket: string
      try {
        const t = await d.ticket()
        if (!t || typeof t.ticket !== 'string' || !t.ticket) return later()
        ticket = t.ticket
      } catch (e) {
        return later((e as { retryAfterMs?: unknown })?.retryAfterMs)
      }
      // (Another load may have started one meanwhile: that one's waited for.)
      if (!newest()) return null
      const url = `${EXTENSION_URL}?t=${encodeURIComponent(ticket)}`
      it = importing = { url, module: d.load(url) }
    }
    try {
      return kept(handlerOf(await it.module))
    } catch {
      // (A 200 that won't run, or a 404 with a ticket in hand (no extension on this server): for the page.
      // Anything else (503 while the server's extensions load, 502, 429…) or not reached: asked again later.)
      const a = await d.status(it.url).catch(() => null)
      return a && (a.status === 200 || a.status === 404) ? kept(null) : later(a?.retryAfterMs)
    } finally {
      if (importing === it) importing = null
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const outOfTime = new Promise<null>(yes => { timer = setTimeout(() => yes(later()), EXTENSION_TIMEOUT_MS) })
  loading = Promise.race([load().finally(() => clearTimeout(timer)), outOfTime])
  return loading
}

/** Forgets the extension loaded (tests). */
export const forgetExtension = () => { loads++; loading = null; until = 0; importing = null }

/** Opens a stream with a recipe: with the extension's handler, or null when there's none. */
export const handler: StreamHandler = async ctx => {
  const h = await extensionHandler()
  return h ? h(ctx) : null
}
