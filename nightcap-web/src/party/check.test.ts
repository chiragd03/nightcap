import { describe, expect, it } from 'vitest'
import type { Stream } from '../types'
import { copies, copiesOf, files, MAX_BYTES, member, pickJson, pickOf, playableLanguages, TV_FACTS, type Facts, type PlayAnswer } from './check'
import { fileOf, version, type Home, type Local, type Pick } from './match'

// Ported from the Android TV's PartyCheckTest, case for case; then what a browser adds: only what it can
// play, in the languages it can play.

const code = '482917'
const hash = 'b'.repeat(40)
type S = Record<string, unknown>
const answer = (...s: S[]): PlayAnswer => ({ streams: s })
const src = (url: string, name: string, o: { size?: number; ih?: string; res?: string; service?: string | null } = {}): S =>
  ({ url, filename: name, size: o.size ?? 4_000_000_000, sizeExact: true, resolution: o.res ?? '1080p', cached: true,
    ...(o.ih ? { infoHash: o.ih } : {}), ...(o.service === null ? {} : { service: o.service ?? 'servicea' }) })
const homeOf = (id: string, host: boolean, json: PlayAnswer, facts: Facts = TV_FACTS): Home =>
  ({ id, host, files: host ? files(code, json, facts).map(([f]) => f) : copiesOf(copies(code, json, facts)) })
/** The party's file as the host would pick it (the host the home marked so), as its command carries it. */
function pickFor(hostJson: PlayAnswer, homes: Home[], o: { language?: string | null; hostsOwn?: boolean; facts?: Facts } = {}): Pick {
  const local = new Map<string, Local>(files(code, hostJson, o.facts).flatMap(([f, l]) => f.ids.map(id => [id, l] as [string, Local])))
  return pickOf(pickJson(version(homes, local, o.language ?? null, [], 'en', o.hostsOwn ?? false)!.pick))!
}
const found = (link: string | null, copy: string, sources: number, quality: string, size: number) => ({ link, copy, sources, quality, size, unplayable: false })

describe('the check (PartyCheckTest)', () => {
  it('files say no name or link, and leave out what can’t play', () => {
    const a = copies(code, answer(src('', 'NoLink.mkv'), { ...src('https://a/1', 'Film.2010.1080p.mkv', { ih: hash }), seconds: 7_740 },
      { ...src('https://a/2', 'Show.S01E05.mkv'), otherEpisode: 'S1 E5' }))
    expect(a).toHaveLength(1)
    const text = JSON.stringify(a)
    expect(text.includes('Film') || text.includes('https') || text.includes(hash)).toBe(false)
    expect(fileOf(a[0])!.seconds).toBe(7_740)
  })
  it('the same file through two services is said once', () => {
    const a = copies(code, answer({ ...src('https://a/1', 'Film.mkv', { ih: hash }), cached: false }, src('https://a/2', 'Film.mkv', { ih: hash, service: 'serviceb' })))
    expect(a).toHaveLength(1)
    expect(fileOf(a[0])!.ready).toBe(2)
  })
  it('files stay under their size', () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ ...src(`https://a/${i + 1}`, `Film.${i + 1}.mkv`, { ih: (i + 1).toString(16).padStart(40, '0') }), seconds: 7_740, fileAudio: ['en', 'hi', 'ta'] }))
    const a = copies(code, answer(...many))
    expect(a.length).toBeGreaterThanOrEqual(40)
    expect(a.length).toBeLessThanOrEqual(200)
    expect(JSON.stringify(a).length).toBeLessThanOrEqual(MAX_BYTES)
    // (With the title around it, within the relay's limit.)
    expect(JSON.stringify({ title: 'tt0000000:10:100', list: a }).length).toBeLessThanOrEqual(3584)
  })
  it('files it can play now are said first, so a late good one isn’t cut', () => {
    // 200 not downloaded, then one ready that came late (another add-on's): the ready one is first.
    const slow = Array.from({ length: 200 }, (_, i) => ({ ...src(`https://a/${i + 1}`, `Film.${i + 1}.mkv`, { ih: (i + 1).toString(16).padStart(40, '0') }), cached: false, seconds: 7_740, fileAudio: ['en', 'hi', 'ta'] }))
    const late = { ...src('https://b/1', 'Film.Late.mkv', { ih: 'f'.repeat(40) }), seconds: 7_740 }
    const a = copies(code, answer(...slow, late))
    expect(fileOf(a[0])!.ready).toBe(2)
    expect(a.slice(1).every(t => fileOf(t)!.ready === 0)).toBe(true)
    expect(JSON.stringify(a).length).toBeLessThanOrEqual(MAX_BYTES)
  })
  it('the host’s quality, after how many homes have it (PartyMatchTest)', () => {
    // Both homes have a 4K and a 1080p; the host lists the 4K first.
    const k4 = { ids: ['aaaaaaaaaaaa'], quality: '4K', languages: ['en'], ready: 2, seconds: 0 }
    const hd = { ids: ['bbbbbbbbbbbb'], quality: '1080p', languages: ['en'], ready: 2, seconds: 0 }
    const homes: Home[] = [{ id: 'h', host: true, files: [k4, hd] }, { id: 'm', host: false, files: [k4, hd] }]
    const first = (q: string | null) => version(homes, new Map(), null, [], 'en', false, q)!.pick.files[0]
    expect(first('1080p')).toEqual(hd.ids)
    expect(first('best')).toEqual(k4.ids)
    expect(first(null)).toEqual(k4.ids)
    // (Fewer homes with it: how many homes have a file still comes first.)
    const few: Home[] = [{ id: 'h', host: true, files: [k4, hd] }, { id: 'm', host: false, files: [k4] }]
    expect(version(few, new Map(), null, [], 'en', false, '1080p')!.pick.files[0]).toEqual(k4.ids)
    // ("best": the sharpest, when the host lists it second.)
    const hdFirst: Home[] = [{ id: 'h', host: true, files: [hd, k4] }, { id: 'm', host: false, files: [hd, k4] }]
    expect(version(hdFirst, new Map(), null, [], 'en', false, 'best')!.pick.files[0]).toEqual(k4.ids)
    expect(version(hdFirst, new Map(), null, [], 'en', false, null)!.pick.files[0]).toEqual(hd.ids)
  })
  it('everyone plays the file they all have', () => {
    // The host and Leo both have the 1080p file; Leo lists a 4K first that the host hasn't: the 1080p, for both.
    const host = answer({ ...src('https://h/1', 'Film.2010.1080p.mkv', { ih: hash }), seconds: 7_740 })
    const leo = answer({ ...src('https://l/4k', 'Film.2010.2160p.mkv', { size: 20_000_000_000, res: '4K' }), seconds: 7_742 },
      { ...src('https://l/1', 'Film.2010.1080p.mkv', { ih: hash }), seconds: 7_740 })
    const pick = pickFor(host, [homeOf('h', true, host), homeOf('l', false, leo)])
    expect(member(code, leo, pick)).toEqual(found('https://l/1', 'exact', 2, '1080p', 4_000_000_000))
    expect(member(code, host, pick).link).toBe('https://h/1')
  })
  it('the file most homes have wins over the host’s first', () => {
    // The host lists A first, then B; two others have only B: B, the host's second.
    const a = src('https://h/a', 'Film.A.mkv')
    const b = (url: string) => src(url, 'Film.B.mkv', { size: 5_000_000_000 })
    const host = answer(a, b('https://h/b'))
    const pick = pickFor(host, [homeOf('h', true, host), homeOf('x', false, answer(b('https://x/b'))), homeOf('y', false, answer(b('https://y/b')))])
    expect(member(code, host, pick).link).toBe('https://h/b')
    expect(member(code, answer(b('https://x/b')), pick).copy).toBe('exact')
    // "Match my copy": the host's own first file.
    const own = pickFor(host, [homeOf('h', true, host), homeOf('x', false, answer(b('https://x/b')))], { hostsOwn: true })
    expect(member(code, host, own).link).toBe('https://h/a')
  })
  it('a reliable file beats a free site’s one', () => {
    // Both homes have both files; the first is on a free site (no service) at both: the debrid one.
    const free = (url: string) => src(url, 'Film.Free.mkv', { service: null })
    const deb = (url: string) => src(url, 'Film.Debrid.mkv', { size: 3_000_000_000 })
    const host = answer(free('https://h/f'), deb('https://h/d'))
    const pick = pickFor(host, [homeOf('h', true, host), homeOf('m', false, answer(free('https://m/f'), deb('https://m/d')))])
    expect(member(code, host, pick).link).toBe('https://h/d')
  })
  it('the homes’ own rankings break a tie', () => {
    // Both homes have A and B; the host lists A first, the two others B first: B.
    const a = (url: string) => src(url, 'Film.A.mkv')
    const b = (url: string) => src(url, 'Film.B.mkv', { size: 5_000_000_000 })
    const host = answer(a('https://h/a'), b('https://h/b'))
    const pick = pickFor(host, [homeOf('h', true, host), homeOf('x', false, answer(b('https://x/b'), a('https://x/a'))),
      homeOf('y', false, answer(b('https://y/b'), a('https://y/a')))])
    expect(member(code, host, pick).link).toBe('https://h/b')
  })
  it('a failed file goes to the same backup everywhere', () => {
    // The party's file and a backup of the same torrent: a device that can't use the first takes the backup.
    const one = (url: string) => ({ ...src(url, 'Film.One.mkv', { ih: hash }), seconds: 7_740 })
    const two = (url: string) => ({ ...src(url, 'Film.Two.mkv', { size: 3_000_000_000, ih: hash }), seconds: 7_741 })
    const host = answer(one('https://h/1'), two('https://h/2'))
    const pick = pickFor(host, [homeOf('h', true, host), homeOf('m', false, answer(one('https://m/1'), two('https://m/2')))])
    expect(pick.files).toHaveLength(2)
    expect(member(code, answer(two('https://m/2')), pick)).toEqual(found('https://m/2', 'close', 1, '1080p', 3_000_000_000))
  })
  it('nobody sharing a file: the host’s cut most homes have', () => {
    const cut = (url: string, s: number) => ({ ...src(url, `Film.${url.at(-1)}.mkv`, { size: 5_000_000_000 + s }), seconds: s })
    const host = answer(cut('https://h/1', 7_740))
    const a = answer(cut('https://a/2', 7_745))
    const b = answer(cut('https://b/3', 9_000))
    const pick = pickFor(host, [homeOf('h', true, host), homeOf('a', false, a), homeOf('b', false, b)])
    // The host's file first (it keeps the party's time); the other home of its cut a close copy.
    expect(member(code, host, pick).copy).toBe('exact')
    expect(member(code, a, pick).copy).toBe('close')
    // Another cut: it keeps time, maybe a little off.
    expect(member(code, b, pick).copy).toBe('other')
    // Two members share a cut the host hasn't: still the host's, which keeps the party's time.
    const b2 = answer(cut('https://c/4', 9_001))
    const p2 = pickFor(host, [homeOf('h', true, host), homeOf('b', false, b), homeOf('c', false, b2)])
    expect(member(code, host, p2).copy).toBe('exact')
  })
  it('everyone hears the same language', () => {
    // Two homes have Hindi, one English only: Hindi; the English-only home has no file in it.
    const hi = (url: string) => ({ ...src(url, `Film.${url}.mkv`, { ih: hash }), fileAudio: ['hi'], seconds: 7_740 })
    const en = answer({ ...src('https://e/1', 'Film.E.mkv', { ih: hash }), fileAudio: ['en'], seconds: 7_740 })
    const pick = pickFor(en, [homeOf('h', true, en), homeOf('a', false, answer(hi('https://a/1'))), homeOf('b', false, answer(hi('https://b/1')))])
    expect(pick.language).toBe('hi')
    expect(member(code, en, pick).copy).toBe('language')
    // The host picks English: the Hindi homes don't have it.
    const english = pickFor(en, [homeOf('h', true, en), homeOf('a', false, answer(hi('https://a/1')))], { language: 'en' })
    expect(english.language).toBe('en')
    expect(member(code, en, english).copy).toBe('exact')
  })
  it('an undetermined language tag says nothing', () => {
    const und = answer({ ...src('https://h/1', 'Film.A.mkv', { ih: hash }), fileAudio: ['und'], seconds: 7_740 })
    const en = answer({ ...src('https://e/1', 'Film.A.mkv', { ih: hash }), fileAudio: ['en'], seconds: 7_740 })
    const pick = pickFor(und, [homeOf('h', true, und), homeOf('e', false, en)])
    expect(pick.language).toBe('en')
    expect(member(code, und, pick).copy).toBe('exact')
  })
  it('nothing to compare by is unsure', () => {
    const pick = pickOf(pickJson({ files: [], torrent: '', quality: '', size: 0, lengthMs: 0, language: '', original: '' }))!
    expect(member(code, answer(src('https://m/1', 'Film.mkv')), pick).copy).toBe('unsure')
  })
  it('nobody at all, and not ready', () => {
    expect(member(code, answer(), { files: [['x']], torrent: '', quality: '', size: 0, lengthMs: 0, language: '', original: '' }).copy).toBe('none')
    const host = answer(src('https://h/1', 'Film.A.mkv'))
    const pick = pickFor(host, [homeOf('h', true, host)])
    // The party's very file, not downloaded here yet: said so, and left to the player's own order.
    const later = member(code, answer({ ...src('https://m/2', 'Film.A.mkv'), cached: false }), pick)
    expect(later.copy).toBe('notReady')
    expect(later.link).toBeNull()
  })
})

describe('what a browser adds', () => {
  const mkvOnly: Facts = { canPlay: s => !(s.filename ?? '').endsWith('.mkv'), langsOf: TV_FACTS.langsOf }
  const none: Pick = { files: [['x']], torrent: '', quality: '', size: 0, lengthMs: 0, language: '', original: '' }

  it('files this browser can’t play aren’t said, and nothing playable is "none" (with its own words)', () => {
    const a = answer({ ...src('https://a/1', 'Film.mkv', { ih: hash }), seconds: 7_740 }, { ...src('https://a/2', 'Film.mp4'), seconds: 7_740 })
    const said = copies(code, a, mkvOnly)
    expect(said).toHaveLength(1)
    // (The mp4's ids only: its name and exact size.)
    expect(fileOf(said[0])!.ids).toHaveLength(1)
    const onlyMkv = answer({ ...src('https://a/1', 'Film.mkv', { ih: hash }), seconds: 7_740 })
    expect(copies(code, onlyMkv, mkvOnly)).toEqual([])
    const f = member(code, onlyMkv, none, mkvOnly)
    expect(f.copy).toBe('none')
    expect(f.unplayable).toBe(true)
    // (Nothing at all on the server: none, and not a browser's fault.)
    expect(member(code, answer(), none, mkvOnly).unplayable).toBe(false)
  })

  it('the party’s file this browser can’t play: its backup or a close copy, never the one it can’t', () => {
    const host = answer({ ...src('https://h/1', 'Film.mkv', { ih: hash }), seconds: 7_740 })
    const pick = pickFor(host, [homeOf('h', true, host)])
    const mine = answer({ ...src('https://m/1', 'Film.mkv', { ih: hash }), seconds: 7_740 }, { ...src('https://m/2', 'Film.mp4', { size: 1_000_000_000 }), seconds: 7_741 })
    const f = member(code, mine, pick, mkvOnly)
    expect(f.link).toBe('https://m/2')
    expect(f.copy).toBe('close')
  })

  it('a host browser picks only a file it can play, even one fewer homes have', () => {
    const mkv = (url: string) => ({ ...src(url, 'Film.mkv', { ih: hash }), seconds: 7_740 })
    const mp4 = (url: string) => ({ ...src(url, 'Film.mp4', { size: 3_000_000_000 }), seconds: 7_741 })
    const host = answer(mkv('https://h/1'), mp4('https://h/2'))
    const pick = pickFor(host, [homeOf('h', true, host, mkvOnly), homeOf('x', false, answer(mkv('https://x/1'))), homeOf('y', false, answer(mkv('https://y/1')))], { facts: mkvOnly })
    expect(member(code, host, pick, mkvOnly)).toMatchObject({ link: 'https://h/2', copy: 'exact' })
    // (A TV with only the mkv: the same cut, a close copy.)
    expect(member(code, answer(mkv('https://x/1')), pick).copy).toBe('close')
  })

  it('only the languages this browser can play are said', () => {
    const multi = { fileAudio: ['hi', 'en'], languages: ['ta'] }
    expect(playableLanguages(multi, true)).toEqual(['hi', 'en'])
    expect(playableLanguages(multi, false)).toEqual(['hi'])
    expect(playableLanguages({ languages: ['ta', 'en'] }, false)).toEqual(['ta'])
    expect(playableLanguages({}, false)).toEqual([])
    // (Two of a service's files couldn't be read this play: its files count for their first track only.)
    expect(playableLanguages({ ...multi, service: 'svc' }, true, 1)).toEqual(['hi', 'en'])
    expect(playableLanguages({ ...multi, service: 'svc' }, true, 2)).toEqual(['hi'])
    expect(playableLanguages(multi, true, 5)).toEqual(['hi', 'en'])
    const facts: Facts = { canPlay: () => true, langsOf: s => playableLanguages(s, false) }
    const a = answer({ ...src('https://a/1', 'Film.mkv', { ih: hash }), seconds: 7_740, fileAudio: ['hi', 'en'] })
    expect(fileOf(copies(code, a, facts)[0])!.languages).toEqual(['hi'])
    // (An English party: this browser plays only the Hindi track of that file.)
    expect(member(code, a, { ...none, lengthMs: 7_740_000, language: 'en' }, facts).copy).toBe('language')
  })

  it('a version converted for browsers (webUrl) has the same ids as the file', () => {
    const plain = answer({ ...src('https://a/1', 'Film.mkv', { ih: hash }), seconds: 7_740 })
    const web = answer({ ...src('https://a/1', 'Film.mkv', { ih: hash }), seconds: 7_740, webUrl: 'https://a/1/web' })
    expect(copies(code, web)).toEqual(copies(code, plain))
  })

  it('the player’s own first choice goes first (the title’s saved language)', () => {
    const a = { ...answer({ ...src('https://a/1', 'Film.A.mkv'), fileAudio: ['en'], seconds: 7_000 }, { ...src('https://a/2', 'Film.B.mkv'), fileAudio: ['hi'], seconds: 7_100 }), titleAudio: 'hi' }
    expect(copies(code, a).map(c => fileOf(c)!.seconds)).toEqual([7_100, 7_000])
  })

  it('a stream the injected facts are asked about is the server’s own object', () => {
    const seen: Stream[] = []
    copies(code, answer(src('https://a/1', 'Film.mkv')), { canPlay: s => { seen.push(s); return true }, langsOf: () => [] })
    expect(seen[0].url).toBe('https://a/1')
  })
})
