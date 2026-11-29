import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { anchorOf, bytes, fit, isLive, MAX_TITLE_BYTES, names, order, parse, playing, posOf, refreshed, seat, status, titleJson, watchingLine, wordFor, type Link, type Title } from './live'
import { place, segment, stamp, type Moment, type Seg } from './liveSync'
import { shortName } from './names'

// A live channel's party, the parts without a screen: the Android TV's LivePartyTest, case for case, and
// every LiveParty.fit answer in its golden file.

const link = (n: number, long = 0): Link => ({ url: `https://cdn${n}.example/live/${'x'.repeat(long)}/index.m3u8`, hls: true, recipe: null })
const title = (links: Link[], l = 0, logo: string | null = 'https://logos.example/nova.png'): Title =>
  ({ id: 'ev1', name: 'LDLC ASVEL vs Milan', meta: 'EuroLeague  ·  Nova Sports', logo, mono: 'NS', hue: 210, src: 'ch7', links, link: l })

describe('LivePartyTest', () => {
  it('a title goes out and comes back the same', () => {
    const recipe: Link = { url: 'https://home.example/s/abc', hls: true, recipe: { k: 'v' } }
    const t = title([link(1), recipe, link(3)], 1)
    const back = parse(JSON.parse(JSON.stringify(titleJson(t))))
    expect(back).toEqual(t)
    expect(playing(back!)).toEqual(recipe)
    expect(isLive(titleJson(t))).toBe(true)
    expect(isLive({ kind: 'vod' })).toBe(false)
  })
  it('a title that makes no sense is none', () => {
    expect(parse({ kind: 'vod', id: 'x' })).toBe(null)
    expect(parse({ ...titleJson(title([link(1)])), link: 3 })).toBe(null)
    expect(parse({ ...titleJson(title([link(1)])), id: '' })).toBe(null)
    const t = parse({ kind: 'live', id: 'c1', name: 'News', link: 0, links: [{ url: 'https://a.example/x.m3u8' }] })!
    expect(t.logo).toBe(null)
    expect(t.mono).toBe('TV')
    expect(t.src).toBe('c1')
    expect(playing(t).hls).toBe(true)
  })
  it('a small title is sent whole', () => {
    const t = title([link(1), link(2)])
    expect(fit(t)).toEqual(t)
  })
  it('too big loses the logo first, then the links after the one playing', () => {
    const t = title([link(1, 700), link(2, 700), link(3, 700), link(4, 700)], 1)
    const fitted = fit(t, 2_400)!
    expect(fitted.logo).toBe(null)
    expect(playing(fitted)).toEqual(playing(t))
    expect(fitted.links).toEqual([t.links[0], t.links[1]])
    expect(bytes(titleJson(fitted))).toBeLessThanOrEqual(2_400)
    const roomy = fit(t, bytes(titleJson(t)) - 10)!
    expect(roomy.logo).toBe(null)
    expect(roomy.links.length).toBe(4)
  })
  it('then the links before it, and none when the one playing alone is too big', () => {
    const t = title([link(1, 700), link(2, 700), link(3, 700)], 2)
    const fitted = fit(t, 1_200)!
    expect(fitted.links).toEqual([playing(t)])
    expect(fitted.link).toBe(0)
    expect(fit(title([link(1, 5_000)]), 1_200)).toBe(null)
    expect(fit(title([]))).toBe(null)
  })
  it('the size counts each "/" once more (as a TV’s JSON writes "\\/"), never twice more', () => {
    const o = { u: 'a/b/c' }
    expect(bytes(o)).toBe(new TextEncoder().encode(JSON.stringify(o)).length + 2)
    expect(bytes(o)).toBe(new TextEncoder().encode('{"u":"a\\/b\\/c"}').length)
  })
  it('the anchor is a segment, a stamp or nothing', () => {
    expect(anchorOf(2_500, 120)).toEqual(segment(120, 2_500))
    expect(anchorOf(1_732_000_000_000, null)).toEqual(stamp(1_732_000_000_000))
    expect(anchorOf(0, null)).toBe(null)
    expect(posOf(segment(120, 2_500))).toEqual([2_500, 120])
    expect(posOf(stamp(1_000))).toEqual([1_000, null])
    expect(posOf(null)).toEqual([0, null])
    const m = segment(7, 300)
    const [pos, seq] = posOf(m)
    expect(anchorOf(pos, seq)).toEqual(m)
  })
  it('a fresh anchor is the same timeline', () => {
    expect(refreshed(stamp(1_000), 5_000, 65_000, [])).toEqual(stamp(61_000))
    const window: Seg[] = Array.from({ length: 6 }, (_, i) => ({ seq: 110 + i, startMs: 60_000 + i * 6_000, durMs: 6_000 }))
    const fresh = refreshed(segment(100, 1_000), 0, 62_000, window) as Extract<Moment, { kind: 'segment' }>
    expect(fresh).toEqual(segment(110, 3_000))
    expect(place(fresh, window)).toBe(63_000)
    expect(refreshed(segment(1, 0), 0, 1_000, window)).toBe(null)
  })
  it('links are tried from the one playing', () => {
    expect(order(4, 2)).toEqual([2, 3, 0, 1])
    expect(order(1, 0)).toEqual([0])
  })
  it('seats say one thing', () => {
    expect(seat(true, true, status('in'))).toEqual(['Host · In step', 'ok'])
    expect(seat(false, true, status('in'))).toEqual(['In step', 'ok'])
    expect(seat(true, false, status('in'))).toEqual(['Away', 'dim'])
    expect(seat(false, true, null)).toEqual(['Tuning in…', 'dim'])
    expect(seat(false, true, status('off'))).toEqual(['May be a few seconds off', 'warn'])
    expect(seat(false, true, status('slow'))).toEqual(['Slow internet', 'warn'])
    expect(seat(false, true, status('cant'))).toEqual(["Can't play here", 'bad'])
    expect(seat(false, true, status('paused'))).toEqual(['Paused', 'dim'])
    expect(seat(false, true, { ready: true })).toEqual(['Tuning in…', 'dim'])
    expect(seat(false, true, { live: true, word: 'dancing' })).toEqual(['Tuning in…', 'dim'])
    // (A stranger's word that names something every object has: never drawn as a word.)
    for (const word of ['__proto__', 'toString', 'constructor', 'hasOwnProperty']) expect(seat(false, true, { live: true, word })).toEqual(['Tuning in…', 'dim'])
    expect(JSON.stringify(status('tuning')).length).toBeLessThan(40)
  })
  it('a check’s word comes from what it did', () => {
    expect(wordFor({ kind: 'behind' })).toBe('slow')
    expect(wordFor({ kind: 'ahead' })).toBe('off')
    expect(wordFor({ kind: 'rate' })).toBe('in')
    expect(wordFor({ kind: 'seek' })).toBe('in')
  })
  it('names: one, two, or the first and a count', () => {
    expect(names([])).toBe('')
    expect(names(['Test'])).toBe('Test')
    expect(names(['Test', 'Rohan'])).toBe('Test and Rohan')
    expect(names(['Test', 'Rohan', 'Leo'])).toBe('Test and 2 others')
    expect(names(Array.from({ length: 9 }, (_, i) => (i === 0 ? 'Test' : `P${i}`)))).toBe('Test and 8 others')
    expect(watchingLine(['Test'])).toBe('Test is watching')
    expect(watchingLine(['Test', 'Rohan', 'Leo'])).toBe('Test and 2 others are watching')
    expect(names([shortName('A very long name indeed, really')])).toBeTruthy()
  })
  it('the title limit is 4096 less 400', () => expect(MAX_TITLE_BYTES).toBe(3_696))
})

type Json = Record<string, unknown>
const golden = (JSON.parse(readFileSync(fileURLToPath(new URL('../../../nightcap-party/golden/party-tv.json', import.meta.url)), 'utf8')) as { liveFit: { in: Json; out: unknown }[] }).liveFit

describe('the TV’s own LiveParty.fit answers (party-tv.json)', () => {
  it('every case', () => {
    expect(golden.length).toBe(12)
    for (const c of golden) {
      const t = c.in.title as Json
      // (A title whose link is out of range, as the TV builds it: its links as they are.)
      const links = (t.links as Json[]).map(l => ({ url: l.url as string, hls: l.hls !== false, recipe: (l.recipe as Json | undefined) ?? null }))
      const title: Title = { id: t.id as string, name: t.name as string, meta: t.meta as string, logo: (t.logo as string | undefined) ?? null,
        mono: t.mono as string, hue: t.hue as number, src: t.src as string, links, link: t.link as number }
      const got = fit(title, c.in.max as number)
      expect(got && titleJson(got), (t.id as string) + ' ' + c.in.max).toEqual(c.out)
    }
  })
})
