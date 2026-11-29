// The Live TV player's streams for a channel, and what else its server's answer changes on the page (the
// channel's card, its star): applied only while the player still wants that answer, so a late answer for a
// source left meanwhile changes nothing. And what it hears of hls.js's playlists (wireLevels).

/** A load's answer: the streams to try, and what it changes on the page (applied only if still wanted). */
export type Loaded<T> = { streams: T[]; apply?: () => void }

/** The streams from [load], its changes applied; null (nothing applied) when [gone] by the time it answered. */
export async function loaded<T>(load: () => Promise<Loaded<T>>, gone: () => boolean): Promise<T[] | null> {
  const r = await load()
  if (gone()) return null
  r.apply?.()
  return r.streams
}

/** None of a channel's streams played: whether its server is asked once more (its addresses may have expired,
 * or its list been read again meanwhile), as the Android TV does: once a play, only after a stream was really
 * tried, never in a party or as a party's guest (there, Try again does it). */
export const askAgain = (o: { party: boolean; guest: boolean; attempted: boolean; reasked: boolean }) =>
  !o.party && !o.guest && o.attempted && !o.reasked

/** Whether a second answer gives the same addresses as the first (they won't play now either). */
export const sameStreams = (a: { url: string }[], b: { url: string }[]) => a.length === b.length && a.every((x, i) => x.url === b[i].url)

/** The parts of hls.js the live player listens to. */
export type LevelSource<D> = {
  on(event: string, listener: (event: unknown, data: { details: D }) => void): void
  levels?: { details?: D }[]
  currentLevel?: number
}

/** hls.js's playlist news for the live player: whether the stream is live (always, as ever); and only in a
 * party, the playlist itself (its live window), kept in [engine.details]. [party]: from the start; else the
 * returned call starts it (a party begun on this stream), from what hls.js read already. */
export function wireLevels<D extends { live: boolean }>(h: LevelSource<D>, events: { LEVEL_LOADED: string; LEVEL_UPDATED: string },
  engine: { live: boolean; details: D | null }, party: boolean): () => void {
  h.on(events.LEVEL_LOADED, (_e, data) => { engine.live = !!data.details.live })
  let following = false
  const follow = () => {
    if (following) return
    following = true
    const keep = (_e: unknown, data: { details: D }) => { engine.details = data.details }
    engine.details = h.levels?.[h.currentLevel ?? -1]?.details ?? engine.details
    h.on(events.LEVEL_LOADED, keep)
    h.on(events.LEVEL_UPDATED, keep)
  }
  if (party) follow()
  return follow
}
