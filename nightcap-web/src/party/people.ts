// The party player's people list: each person's words and colour (WatchActivity partyPerson), and the
// film clock it uses. Pure, for tests.
import type { Member } from './wire'

/** m:ss (h:mm:ss past an hour). */
export function clock(ms: number) {
  const t = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

const OK = '#7edfa3', BAD = '#ff8a80', LAMP = 'var(--lamp)', MUTED = 'var(--muted)'

export function personWords(m: Member, you: boolean, title: string): [string, string] {
  const s = m.status && m.status.title === title ? m.status : null
  const behind = typeof s?.behindMs === 'number' ? s.behindMs : 0
  if (!m.here) return ['Away', MUTED]
  // (The host left the film for another page or app, still in the party: as a live party says it.)
  if (m.host && s?.watching === false) return ['Host · Away', MUTED]
  if (m.host) return ['Host', LAMP]
  if (you) return behind > 3_000 ? [`${clock(behind)} behind`, LAMP] : s?.paused === true ? ['Paused', MUTED] : ['In sync', OK]
  if (!s) return ['In the room', MUTED]
  // (Left the film for another page or app, still in the party.)
  if (s.watching === false) return ['Away', MUTED]
  const copy = s.copy
  if (copy === 'none') return ["Doesn't have it", BAD]
  if (copy === 'unknown') return ["Couldn't check", MUTED]
  if (copy === 'checking' || copy === 'waiting') return ['Checking…', MUTED]
  if (copy === 'notReady') return ['Downloading', MUTED]
  if (s.ready !== true) return ['Opening…', MUTED]
  if (behind > 3_000) return [`${clock(behind)} behind`, LAMP]
  if (s.paused === true) return ['Paused', MUTED]
  if (copy === 'other' || copy === 'different') return ['May go out of step', LAMP]
  if (copy === 'language') return ['Different language', LAMP]
  return ['In sync', OK]
}
