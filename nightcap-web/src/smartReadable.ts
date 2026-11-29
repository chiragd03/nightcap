// Whether this page may read a source's files itself (its host sends CORS headers), which the smart way
// needs to pick an audio track inside a file. Not known before one of its files has been opened; then
// remembered for the page, by the file's service (or, for a direct file, its host). A watch party counts
// a file's other tracks only once its kind has been read here: until then, as the plain way plays it, its
// first track only.

import type { Stream } from './types'

const known = new Map<string, boolean>()
const listeners = new Set<() => void>()

/** Files of the same kind as [s] (its service, else its address's host). */
function kindOf(s: Pick<Stream, 'service' | 'url'>): string | null {
  if (s.service) return 's:' + s.service
  try { return s.url ? 'h:' + new URL(s.url, location.href).host : null } catch { return null }
}

/** A file of [s]'s kind was read (true) or couldn't be (false). Told to whoever listens when it changes. */
export function sawReadable(s: Pick<Stream, 'service' | 'url'>, readable: boolean) {
  const k = kindOf(s)
  if (!k || known.get(k) === readable) return
  known.set(k, readable)
  listeners.forEach(l => l())
}

/** Whether files of [s]'s kind are known to be readable here. */
export const provenReadable = (s: Pick<Stream, 'service' | 'url'>) => { const k = kindOf(s); return !!k && known.get(k) === true }

export const onReadable = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
