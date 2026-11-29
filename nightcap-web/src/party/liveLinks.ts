// How a live party's guest plays one of the host's shared links (PLAN §4.3.2). The host's links are its
// own server's playback links (/s/…), or a stream's own address. A guest never asks its own server for the
// channel, and never renews a link: it only finds out how this page can open the one it was given.
//
// (a) A /s/ link is asked about first on this page's own server (X-Where: 2, by its path): one this server
//     knows is played through it, whatever host name its address carries (the same household, or another on
//     the same cloud server). A server waking (503) is waited for once; still failing, or a 502: the next.
//     410: not this server's (or gone): on to (b).
// (b) Another server's /s/ link: its server lets other pages read it (CORS, since R2), so it's opened by its
//     own address: hls.js follows it to the stream, which must let the page read it too; one with a recipe
//     goes to this household's handler with that address.
// (c) A stream's own address: as is, unless it's http on an https page (the browser blocks it).
// Native HLS only where hls.js can't run (iPhone Safari before 17.1).

import type { LinkAnswer } from '../player/link'
import { deviceWords } from './deviceWords'

type Json = Record<string, unknown>

/** How to open a link here. [path]: through this page's own server (its playback link by path). [url]: by
 * its own address. [recipe]: for this household's handler. [native]: the browser's own HLS. */
export type Plan =
  | { open: 'here'; path: string; recipe: Json | null; native: boolean }
  | { open: 'there'; url: string; recipe: Json | null; native: boolean }
  /** Not here: [browser] when it's this browser that can't (http on https, no player), else its server failing. */
  | { open: 'skip'; browser: boolean }

export type LinkEnv = {
  /** The page is https (an http address is blocked on it). */
  https: boolean
  /** hls.js can run here; else the browser's own HLS, if any. */
  hlsJs: boolean
  nativeHls: boolean
  /** Asks this page's server where a playback link (by path) leads (X-Where: 2). Throws when it can't be asked. */
  ask: (path: string) => Promise<LinkAnswer>
  sleep: (ms: number) => Promise<void>
}

/** A server waking up says to come back this soon: waited for, once. */
const WAIT_MOST_S = 5
const PLAYBACK = /^\/s\/[A-Za-z0-9_-]{16,64}\/\d+$/

/** The path of a playback link (/s/{token}/{n}), or null when [url] isn't one. */
export function playbackPath(url: string, origin: string): string | null {
  try {
    const u = new URL(url, origin)
    return PLAYBACK.test(u.pathname) ? u.pathname + u.search : null
  } catch { return null }
}

const isHttp = (url: string) => /^http:/i.test(url)

/** How this page opens one shared link: see above. */
export async function planFor(link: { url: string; hls: boolean; recipe: Json | null }, origin: string, env: LinkEnv): Promise<Plan> {
  // (No player for it here at all: neither hls.js nor the browser's own HLS.)
  if (!env.hlsJs && !env.nativeHls) return { open: 'skip', browser: true }
  const native = !env.hlsJs
  const path = playbackPath(link.url, origin)
  if (path !== null) {
    let waited = false
    for (;;) {
      let a: LinkAnswer
      try { a = await env.ask(path) } catch { return { open: 'skip', browser: false } }
      if (a.status === 200) {
        // (Where it leads must be one this page may fetch: never http on an https page.)
        if (env.https && a.where?.url && isHttp(a.where.url)) return { open: 'skip', browser: true }
        return { open: 'here', path, recipe: link.recipe, native }
      }
      const soon = a.status === 503 && a.retryAfter !== null && a.retryAfter <= WAIT_MOST_S ? a.retryAfter : null
      if (soon !== null && !waited) {
        waited = true
        await env.sleep(Math.max(1, soon) * 1000)
        continue
      }
      if (a.status === 410 || a.status === 404) break
      return { open: 'skip', browser: false }
    }
  }
  // (Another server's link, or a stream's own address: by that address.)
  if (env.https && isHttp(link.url)) return { open: 'skip', browser: true }
  return { open: 'there', url: link.url, recipe: link.recipe, native }
}

/** The words when no link plays here: Android's "Can't play here" (owner decision D5: nothing web-only),
 * this device called a browser (D2). */
export function cantPlayLine(channel: string, host: string, guest: boolean): string {
  const w = deviceWords()
  return `${w.wontPlay(channel)}\nYou're still in the party.` + (guest ? w.triesToo(host) : '')
}
