import { describe, expect, it } from 'vitest'
import type { LinkAnswer } from '../player/link'
import { cantPlayLine, planFor, playbackPath, type LinkEnv } from './liveLinks'

// How a live party's guest opens each of the host's links: this page's own server asked first (X-Where),
// another server's link by its own address (CORS since R2), a stream's own address as it is, never http on
// an https page; native HLS only without hls.js.

const ORIGIN = 'https://web.home.test'
const TOKEN = 'abcdefghijklmnopqrstuv'
const answer = (status: number, headers: Record<string, string> = {}, where?: { url: string; direct: boolean }): LinkAnswer => {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  const after = Number(h.get('retry-after'))
  return { status, retryAfter: Number.isFinite(after) && after > 0 ? after : null, header: n => h.get(n.toLowerCase()) ?? null, where }
}
const env = (replies: (LinkAnswer | Error)[], o: Partial<LinkEnv> = {}) => {
  const asked: string[] = []
  const sleeps: number[] = []
  const e: LinkEnv = {
    https: true, hlsJs: true, nativeHls: false,
    ask: async path => { asked.push(path); const r = replies.length > 1 ? replies.shift()! : replies[0]; if (r instanceof Error) throw r; return r },
    sleep: async ms => { sleeps.push(ms) },
    ...o,
  }
  return { e, asked, sleeps }
}
const link = (url: string, recipe: Record<string, unknown> | null = null) => ({ url, hls: true, recipe })

describe('a live party guest’s links', () => {
  it('this server’s link (200), whatever host its address carries: through this server by its path', async () => {
    const { e, asked } = env([answer(200, {}, { url: 'https://cdn.test/live.m3u8', direct: true })])
    const p = await planFor(link(`https://other-name.test/s/${TOKEN}/0`, { k: 1 }), ORIGIN, e)
    expect(p).toEqual({ open: 'here', path: `/s/${TOKEN}/0`, recipe: { k: 1 }, native: false })
    expect(asked).toEqual([`/s/${TOKEN}/0`])
  })
  it('410 here: another server’s link, by its own address (a recipe one to this household’s handler)', async () => {
    const { e } = env([answer(410)])
    expect(await planFor(link(`https://far.test/s/${TOKEN}/1`), ORIGIN, e)).toEqual({ open: 'there', url: `https://far.test/s/${TOKEN}/1`, recipe: null, native: false })
    expect(await planFor(link(`https://far.test/s/${TOKEN}/1`, { k: 2 }), ORIGIN, env([answer(410)]).e)).toMatchObject({ open: 'there', recipe: { k: 2 } })
  })
  it('502 here: this server’s link failing now: the next one', async () => {
    expect(await planFor(link(`/s/${TOKEN}/0`), ORIGIN, env([answer(502)]).e)).toEqual({ open: 'skip', browser: false })
  })
  it('503 saying to come back soon: waited for once, then asked again; still 503: the next', async () => {
    const a = env([answer(503, { 'Retry-After': '3' }), answer(200, {}, { url: 'https://cdn.test/x.m3u8', direct: true })])
    expect(await planFor(link(`/s/${TOKEN}/0`), ORIGIN, a.e)).toMatchObject({ open: 'here' })
    expect(a.sleeps).toEqual([3_000])
    expect(a.asked.length).toBe(2)
    const b = env([answer(503, { 'Retry-After': '2' }), answer(503, { 'Retry-After': '2' })])
    expect(await planFor(link(`/s/${TOKEN}/0`), ORIGIN, b.e)).toEqual({ open: 'skip', browser: false })
    expect(b.asked.length).toBe(2)
    // (Busy for longer than a moment: not waited for.)
    expect(await planFor(link(`/s/${TOKEN}/0`), ORIGIN, env([answer(503, { 'Retry-After': '60' })]).e)).toEqual({ open: 'skip', browser: false })
  })
  it('http on an https page: never (the address fetched: the link’s target, or the link)', async () => {
    expect(await planFor(link('http://iptv.test/live.m3u8'), ORIGIN, env([answer(200)]).e)).toEqual({ open: 'skip', browser: true })
    expect(await planFor(link(`/s/${TOKEN}/0`), ORIGIN, env([answer(200, {}, { url: 'http://iptv.test/a.m3u8', direct: true })]).e)).toEqual({ open: 'skip', browser: true })
    // (On an http page (a home server): fine.)
    expect(await planFor(link('http://iptv.test/live.m3u8'), 'http://192.168.1.5', env([answer(200)], { https: false }).e)).toMatchObject({ open: 'there' })
  })
  it('a stream’s own address isn’t asked about', async () => {
    const a = env([answer(200)])
    expect(await planFor(link('https://cdn.test/live.m3u8'), ORIGIN, a.e)).toMatchObject({ open: 'there', url: 'https://cdn.test/live.m3u8' })
    expect(a.asked).toEqual([])
  })
  it('native HLS only without hls.js; neither: not here', async () => {
    expect(await planFor(link('https://cdn.test/live.m3u8'), ORIGIN, env([answer(200)], { hlsJs: false, nativeHls: true }).e)).toMatchObject({ native: true })
    expect(await planFor(link('https://cdn.test/live.m3u8'), ORIGIN, env([answer(200)], { hlsJs: false, nativeHls: false }).e)).toEqual({ open: 'skip', browser: true })
  })
  it('this server not answering at all: the next', async () => {
    expect(await planFor(link(`/s/${TOKEN}/0`), ORIGIN, env([new TypeError('offline')]).e)).toEqual({ open: 'skip', browser: false })
  })
  it('playback paths', () => {
    expect(playbackPath(`https://x.test/s/${TOKEN}/3?fresh=1`, ORIGIN)).toBe(`/s/${TOKEN}/3?fresh=1`)
    expect(playbackPath('https://x.test/live/index.m3u8', ORIGIN)).toBe(null)
  })
  it('Can’t play here, as a TV says it, this device a browser', () => {
    expect(cantPlayLine('Nova', 'Sam', true)).toBe("Nova won't play in this browser.\nYou're still in the party. If Sam changes the source, your browser tries it too.")
    expect(cantPlayLine('Nova', 'Sam', false)).toBe("Nova won't play in this browser.\nYou're still in the party.")
  })
})
