// The server's watch party settings, as the profile list sends them ("party"), read as the TV reads
// them (Profiles.kt partySettingsOf), so the web offers the same buttons the household's TVs do.

import { relayHome } from './address'

/** A party relay: its address (https, or http on a home network address: [home]), its name, and (the
 * server's own) its id. */
export type Relay = { url: string; name: string; home: boolean; relayId: string | null }

/** How the TVs time a party (ms). */
export type Timings = {
  /** A film's first start is counted down this long (3-2-1) on every device. */
  countdownMs: number
  /** A jump in a playing party lands this far ahead, and everyone starts there together. */
  jumpWaitMs: number
  /** The host, fallen behind, holds everyone paused at most this long. */
  stallWaitMs: number
  /** Further behind than this is "behind". */
  behindMs: number
  /** A party this device can't get into in this long (its relay unreachable) is given up on. */
  joinGiveUpMs: number
  /** The host's Start says "still finding a good match" this long, then "the best found". */
  goodMatchMs: number
}

/** Where parties are started ([host]; null: none on this server) and found ([host] and [join]). */
export type Settings = { host: Relay | null; join: Relay[]; timings: Timings }

/** Every relay a code is looked for on: the server's, then the household's. */
export const relaysOf = (s: Settings) => (s.host ? [s.host, ...s.join] : s.join)

/** A relay as the server sends it ({url, name, home, relayId}): its address re-checked for safety,
 * [home] from that check; null when it fails. */
export function relayOf(o: unknown): Relay | null {
  if (!o || typeof o !== 'object') return null
  const r = o as Record<string, unknown>
  const url = typeof r.url === 'string' ? r.url : ''
  const home = relayHome(url)
  if (home === null) return null
  const name = typeof r.name === 'string' && r.name.trim() ? r.name : url.slice(url.indexOf('://') + 3)
  const relayId = typeof r.relayId === 'string' && r.relayId ? r.relayId : null
  return { url, name, home, relayId }
}

/** The profile list's "party": the server's relay and the household's, each address that fails the
 * check left out (and the server's own or a repeat not twice), and the timings in whole seconds, each
 * there and above 0; else null (no parties). */
export function parseSettings(o: unknown): Settings | null {
  if (!o || typeof o !== 'object') return null
  const p = o as Record<string, unknown>
  const ms = (name: string) => {
    const v = p[name]
    return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v * 1000 : null
  }
  const t = [ms('countdownSeconds'), ms('jumpWaitSeconds'), ms('stallWaitSeconds'), ms('behindSeconds'), ms('joinGiveUpSeconds'), ms('goodMatchSeconds')]
  if (t.some(v => v === null)) return null
  const [countdownMs, jumpWaitMs, stallWaitMs, behindMs, joinGiveUpMs, goodMatchMs] = t as number[]
  const host = relayOf(p.host)
  const seen = new Set(host ? [host.url] : [])
  const join: Relay[] = []
  for (const entry of Array.isArray(p.join) ? p.join : []) {
    const r = relayOf(entry)
    if (!r || seen.has(r.url)) continue
    seen.add(r.url)
    join.push(r)
  }
  return { host, join, timings: { countdownMs, jumpWaitMs, stallWaitMs, behindMs, joinGiveUpMs, goodMatchMs } }
}
