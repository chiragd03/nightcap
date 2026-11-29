// The live player's party parts that aren't drawn (loaded only in a party, so a channel watched alone never
// fetches them): how this page opens a party's shared links (liveLinks.ts), the live window hls.js reads
// (hlsWindow.ts), and whether this device is offline (the offline screen) or a link just won't play. Shared
// by the web app (party/liveStream.ts) and the Samsung/LG app: each sets its own server and party up (setUp).

import { handler, opened, type Opened } from '../livetvHandler'
import { askLink } from '../player/link'
import { parse, type Link, type Title } from './live'
import { planFor, playbackPath, type LinkEnv } from './liveLinks'
import { OfflineCheck } from './liveOffline'
import { relayTime } from './relayHttp'

export { windowOf } from './hlsWindow'
export { parse, order } from './live'
export { OfflineCheck } from './liveOffline'

/** What this app gives: where one of its server's playback links leads (X-Where: 1), and its party now. */
let linkTarget: (link: string) => Promise<string> = async l => l
let peek: () => { state: { ended: string | null; host: boolean; snap: { title: Record<string, unknown> } | null } | null; relayUrl: string | null; [k: string]: unknown }
let ready: () => Promise<unknown> = async () => {}
export function setUp(o: { linkTarget: typeof linkTarget; peek: typeof peek; ready: typeof ready; subscribe: typeof subscribe }) {
  linkTarget = o.linkTarget
  peek = o.peek
  ready = o.ready
  subscribe = o.subscribe
}
let subscribe: (l: () => void) => () => void = () => () => {}

/** One stream to try: [url] its link (as a party shares it), [n] its place in the list it came from, and
 * how this page opens it (null: it can't). */
export type StreamTry = { url: string; n: number; open: () => Promise<Opened | null> }

/** How this page opens a party's shared link, as its guest does. */
export function sharedLink(l: Link, n: number, env: LinkEnv): StreamTry {
  return {
    url: l.url, n,
    open: async () => {
      const p = await planFor(l, location.origin, env)
      if (p.open === 'skip') return null
      const address = p.open === 'here' ? p.path : p.url
      if (!l.recipe) return { url: address }
      // (A recipe's link goes to this household's handler, with where it leads: a playback link is asked
      // (its server lets other pages ask), a stream's own address is where it leads.)
      const target = p.open === 'here' || playbackPath(address, location.origin) !== null ? () => linkTarget(address) : async () => address
      return opened(await handler({ link: address, recipe: l.recipe, target }))
    },
  }
}

/** This page's ways of playing a link. */
export async function linkEnv(): Promise<LinkEnv> {
  const { default: Hls } = await import('hls.js')
  const never = new AbortController().signal
  return {
    https: location.protocol === 'https:',
    hlsJs: Hls.isSupported(),
    nativeHls: !!document.createElement('video').canPlayType('application/vnd.apple.mpegurl'),
    ask: path => askLink(path, never),
    sleep: ms => new Promise(r => setTimeout(r, ms)),
  }
}

/** The check for this page's party: its relay's clock answering. */
export const offlineCheck = () => new OfflineCheck({
  online: () => navigator.onLine,
  reachable: async () => {
    const relay = peek().relayUrl
    return !!relay && (await relayTime(fetch, relay, 3000)) !== null
  },
})

/** (The host) the channel its live party shares, when this browser hosts one: after a reload too (its
 * welcome, with the room's command, waited for a moment). Null when it doesn't. */
export async function hostedTitle(wait = 3_000): Promise<Title | null> {
  await ready()
  const got = () => { const st = peek().state; return st && st.ended === null && st.host ? parse(st.snap?.title) : null }
  if (got() || !peek().state) return got()
  return new Promise(done => {
    const timer = setTimeout(() => { off(); done(null) }, wait)
    const off = subscribe(() => { const t = got(); if (t) { clearTimeout(timer); off(); done(t) } })
  })
}
