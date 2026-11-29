// A live stream's window as hls.js describes it (the LEVEL_LOADED / LEVEL_UPDATED payload's details, never
// hls.levels[currentLevel], which isn't set at first): what a live party needs to name and find moments
// (party/liveSync.ts), as the Android TV reads its HLS media playlist. Times are the <video>'s own (seconds
// there, ms here).

import type { Range, Seg } from './liveSync'

/** The parts of hls.js's LevelDetails used here. */
export type Details = { live: boolean; fragments: { sn: number | 'initSegment'; start: number; duration: number; programDateTime: number | null }[] }

/** A live window: the clock stamp of the video's time 0 (null without EXT-X-PROGRAM-DATE-TIME), its segments
 * (numbered as the playlist numbers them), and how far the video may move (up to a second before its newest,
 * null when it can't). Null when the stream isn't live. */
export type Window = { windowStartMs: number | null; segs: Seg[]; seekable: Range | null }

export function windowOf(d: Details | null | undefined): Window | null {
  if (!d || !d.live) return null
  const frags = d.fragments.filter(f => typeof f.sn === 'number')
  const segs: Seg[] = frags.map(f => ({ seq: f.sn as number, startMs: Math.round(f.start * 1000), durMs: Math.round(f.duration * 1000) }))
  // (The stamp of the video's time 0: any stamped segment's stamp less its own start.)
  const stamped = frags.find(f => typeof f.programDateTime === 'number' && Number.isFinite(f.programDateTime))
  const windowStartMs = stamped ? Math.round(stamped.programDateTime! - stamped.start * 1000) : null
  const first = segs[0], last = segs[segs.length - 1]
  const end = last ? last.startMs + last.durMs : 0
  const seekable = first && end - first.startMs > 1_000 ? { first: first.startMs, last: end - 1_000 } : null
  return { windowStartMs, segs, seekable }
}
