import { useEffect, useRef } from 'react'
import type { LiveCard } from '../livetv'
import type { Choice } from '../ui/Sheet'
import type { Link, Title } from '../../../src/party/live'
import { offlineCheck } from '../../../src/party/liveCore'
import type { PartyControl } from './PartyLive'

// The live player's party wiring that only a party needs (in the lazy liveStream chunk, so a channel watched
// alone never loads it): Watch together's start and its sheets, the channel as the host shares it, the TV
// going offline and coming back, the host's new source that won't play, and the app hidden (Away).

/** One stream as the live player keeps it: its address as the party shares it, its place, HLS, and its
 * recipe (this household's handler opens it; shared with it, so friends can too). */
export type SharedStream = { url: string; n: number; hls: boolean; recipe?: Record<string, unknown> }

/** The party's links as the player keeps them, their recipes with them (a host back in its party plays them). */
export const streamsOf = (links: Link[]): SharedStream[] => links.map((l, n) => ({ url: l.url, n, hls: l.hls, ...(l.recipe ? { recipe: l.recipe } : {}) }))

/** (The host) the channel as it plays now, for the party: the card, the source playing ([member]), its streams
 * and the one playing ([at]). Null: nothing to share yet. */
export function liveTitle(c: LiveCard | undefined, member: string, streams: SharedStream[], at: number | null, meta: string): Title | null {
  if (!c || !streams.length || at === null) return null
  return {
    id: c.id, name: c.name, meta, logo: c.logo, mono: c.mono, hue: c.hue, src: member,
    links: streams.map(x => ({ url: x.url, hls: x.hls, recipe: x.recipe ?? null })), link: Math.min(Math.max(0, at), streams.length - 1),
  }
}

type Store = typeof import('../party/store')
type Sheet = { title: string; subtitle?: string; choices: Choice[]; busy?: boolean; backCloses?: boolean; lines?: number }

/** Watch together on a channel: a party for it (this TV its host), after the same questions as a title's. */
export async function startLiveParty(o: {
  title: () => Title | null; store: Store; notify: (text: string) => void; sheet: (s: Sheet | null | ((was: Sheet | null) => Sheet | null)) => void
  gone: () => boolean; started: () => void
}): Promise<void> {
  const { store } = o
  if (!o.title()) return o.notify("This channel can't be shared")
  await store.ready()
  const close: Choice = { icon: 'act_close', label: 'Close', run: () => {} }
  const st = store.peek().state
  if (st && st.ended === null) return o.sheet({ title: "You're in a watch party", subtitle: 'Leave it first to start your own.', choices: [close] })
  // (A wait only Cancel ends; Back doesn't leave it running.)
  let waiting = true
  const wait: Sheet = { title: 'Starting the party', subtitle: 'Getting a code for your friends…', busy: true, backCloses: false,
    choices: [{ icon: 'act_close', label: 'Cancel', now: true, run: () => { waiting = false; store.cancelStart() } }] }
  o.sheet(wait)
  const shut = () => { if (waiting) o.sheet(x => (x === wait ? null : x)) }
  store.start().then(() => {
    shut()
    // (The player left meanwhile: the new party is ended and forgotten, silently.)
    if (o.gone()) { store.end(); store.forget(); return }
    o.started()
  }, (e: unknown) => {
    shut()
    const problem = store.problemOf(e)
    if (problem === 'CANCELLED' || o.gone()) return
    const again: Choice[] = problem === 'NO_PARTIES' ? [] : [{ icon: 'party_retry', label: 'Try again', run: () => { void startLiveParty(o) } }]
    o.sheet({ title: "Couldn't start the party", subtitle: store.startProblemWords(problem) ?? '', choices: [...again, close], lines: 3 })
  })
}

/** In a party, offline: tried again this often. */
const OFFLINE_EVERY_MS = 5_000

/** What a stream that won't play in a party is: this TV offline (the offline screen), or the link. */
export const newOfflineCheck = () => offlineCheck()

/** The party's effects on the live player, mounted only in a party: offline at once (the TV's network callback)
 * and back by itself; the host's new source that won't play, back to the shared one; the app hidden, Away
 * (the TV's onStop), shown again, lined up. */
export function LiveWiring(p: {
  host: boolean
  stage: 'loading' | 'playing' | 'nothing' | 'offline'
  member: string
  sources: { id: string; name: string }[]
  control: { current: PartyControl | null }
  offline: { current: { back(): Promise<boolean> } | null }
  goOffline: () => void
  retune: () => void
  backTo: (src: string) => void
}) {
  const props = useRef(p)
  props.current = p
  useEffect(() => {
    const off = () => props.current.goOffline()
    addEventListener('offline', off)
    const shown = () => props.current.control.current?.visible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', shown)
    return () => { removeEventListener('offline', off); document.removeEventListener('visibilitychange', shown) }
  }, [])
  useEffect(() => {
    if (p.stage !== 'offline') return
    let gone = false
    const t = setInterval(() => { void props.current.offline.current?.back().then(on => { if (on && !gone) props.current.retune() }) }, OFFLINE_EVERY_MS)
    return () => { gone = true; clearInterval(t) }
  }, [p.stage])
  useEffect(() => {
    if (!p.host || p.stage !== 'nothing') return
    const was = p.control.current?.sharedSrc()
    if (!was || was === p.member) return
    const bad = p.sources.find(x => x.id === p.member)?.name ?? 'That source'
    const back = p.sources.find(x => x.id === was)?.name
    p.control.current?.note(`${bad} won't play · back to ${back ?? 'the last one'}`, 5_000)
    p.backTo(was)
  }, [p.host, p.stage, p.member])
  return null
}
