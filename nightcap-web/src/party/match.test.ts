import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { hex, hmacSha256, sha256 } from './hmac'
import { afterOpening, choose, fileOf, fileText, ids, infoOf, normalName, readiness, rounded, torrent, type Pick, type Source } from './match'

// Ported from the Android TV's PartyMatchTest, case for case; and the HMAC against RFC 4231.

const enc = (s: string) => new TextEncoder().encode(s)
const fromHex = (h: string) => new Uint8Array(h.match(/../g)!.map(b => parseInt(b, 16)))

describe('SHA-256 and HMAC', () => {
  it('SHA-256 of known texts', () => {
    expect(hex(sha256(enc('')))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(hex(sha256(enc('abc')))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(hex(sha256(enc('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')))).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1')
    expect(hex(sha256(enc('a'.repeat(1000))))).toBe('41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3')
  })
  it('RFC 4231 test cases 1, 2, 4, 6, 7', () => {
    expect(hex(hmacSha256(fromHex('0b'.repeat(20)), enc('Hi There')))).toBe('b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7')
    expect(hex(hmacSha256(enc('Jefe'), enc('what do ya want for nothing?')))).toBe('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843')
    expect(hex(hmacSha256(fromHex('0102030405060708090a0b0c0d0e0f10111213141516171819'), fromHex('cd'.repeat(50)))))
      .toBe('82558a389a443c0ea4cc819899f2083a85f0faa3e578f8077a2e3ff46729665b')
    expect(hex(hmacSha256(fromHex('aa'.repeat(131)), enc('Test Using Larger Than Block-Size Key - Hash Key First'))))
      .toBe('60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54')
    expect(hex(hmacSha256(fromHex('aa'.repeat(131)), enc('This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm.'))))
      .toBe('9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2')
  })
})

const code = '482917'
const hash = 'a'.repeat(40)
const src = (name: string, o: { size?: number; exact?: boolean; ih?: string | null; res?: string; cached?: boolean | null; plugin?: boolean; youtube?: string;
  service?: string | null; seconds?: number; languages?: string[] } = {}): Source =>
  ({ filename: name, size: o.size ?? 4_212_345_678, sizeExact: o.exact ?? true, infoHash: o.ih ?? null, resolution: o.res ?? '1080p',
    cached: o.cached === undefined ? true : o.cached, plugin: o.plugin ?? false, youtube: o.youtube ?? null, seconds: o.seconds ?? 0,
    service: o.service === undefined ? 'servicea' : o.service, languages: o.languages ?? [] })
/** A pick of [files] in order (the first the party's), its torrent and details from the first. */
const pick = (files: Source[], lengthMs = 0): Pick => ({ files: files.map(f => ids(code, f)), torrent: torrent(code, files[0]) ?? '',
  quality: files[0].resolution, size: rounded(files[0].size), lengthMs, language: '', original: '' })

describe('the party’s file among this device’s own (PartyMatchTest)', () => {
  it('names as every server writes them', () => {
    expect(normalName('Folder/Film.2010.1080p.mkv')).toBe('film 2010 1080p mkv')
    expect(normalName('Film_2010-1080p.mkv')).toBe(normalName('film.2010.1080P.MKV'))
  })
  it('ids are keyed to the party', () => {
    const s = src('Film.2010.1080p.mkv', { ih: hash })
    expect(ids(code, s)).toHaveLength(2)
    expect(ids(code, s).every(x => /^[0-9a-f]{12}$/.test(x))).toBe(true)
    expect(ids(code, s)).not.toEqual(ids('111111', s))
    // (A plugin's stream, or one with no file name, has none; a size that isn't exact: no size id.)
    expect(ids(code, src('Plugin', { plugin: true }))).toEqual([])
    expect(ids(code, src('', { ih: hash }))).toEqual([])
    expect(ids(code, src('Film.mkv', { exact: false, ih: hash }))).toHaveLength(1)
    expect(ids(code, src('Film.mkv'))).toHaveLength(1)
  })
  it('any shared id is the same file', () => {
    // The host saw it with its torrent id only; this device with its exact size too: the torrent+name id matches.
    const p = pick([src('Film.2010.1080p.mkv', { exact: false, ih: hash })])
    expect(choose(code, [src('Other.mkv'), src('film.2010.1080p.MKV', { ih: hash.toUpperCase() })], p)).toEqual([1, 'exact'])
  })
  it('the pick’s order beats this device’s own', () => {
    // This device lists its 4K first; the party's file is the 1080p, its backup the 4K: the 1080p.
    const k4 = src('Film.2160p.mkv', { size: 20_000_000_000, res: '4K' })
    const hd = src('Film.1080p.mkv')
    expect(choose(code, [k4, hd], pick([hd, k4]))).toEqual([1, 'exact'])
    // (The party's file not here: its backup, a close copy.)
    expect(choose(code, [k4], pick([hd, k4]))).toEqual([0, 'close'])
  })
  it('ready before not ready', () => {
    const p = pick([src('Film.mkv')])
    expect(choose(code, [src('Film.mkv', { cached: false }), src('Film.mkv', { cached: true })], p)).toEqual([1, 'exact'])
    expect(choose(code, [src('Film.mkv', { cached: false })], p)).toEqual([0, 'notReady'])
  })
  it('no shared id: the closest copy', () => {
    const p = pick([src('Film.A.mkv', { size: 4_200_000_000 })])
    const mine = [src('Film.B.mkv', { size: 4_300_000_000 }), src('Film.C.mkv', { size: 4_250_000_000 }), src('Film.D.mkv', { size: 4_100_000_000, res: '720p' })]
    expect(choose(code, mine, p)).toEqual([1, 'close'])
    expect(choose(code, [src('Film.E.mkv', { size: 6_000_000_000 })], p)).toBeNull()
  })
  it('the same torrent under another name, and the same YouTube video', () => {
    const p = pick([src('Film.2010.1080p.mkv', { ih: hash })])
    // (The torrent alone: maybe another file in it, so a close copy, checked by its length.)
    expect(choose(code, [src('Season.Pack.Name', { exact: false, ih: hash })], p)).toEqual([0, 'close'])
    const yt = pick([src('', { plugin: true, youtube: 'dQw4w9WgXcQ' })])
    expect(choose(code, [src('x', { plugin: true, youtube: 'dQw4w9WgXcQ' })], yt)).toEqual([0, 'exact'])
  })
  it('a length more than five seconds off is a different version', () => {
    expect(afterOpening('close', 7_230_000, 7_200_000)).toBe('different')
    expect(afterOpening('close', 7_204_000, 7_200_000)).toBe('close')
    expect(afterOpening('exact', 7_440_000, 7_200_000)).toBe('exact')
    expect(afterOpening('close', 0, 7_200_000)).toBe('close')
  })
  it('the named file beats another file of the same torrent', () => {
    const p = pick([src('Film.Theatrical.mkv', { ih: hash })])
    expect(choose(code, [src('Film.Extended.mkv', { ih: hash }), src('Film.Theatrical.mkv', { ih: hash })], p)).toEqual([1, 'exact'])
  })
  it('a ready close copy beats the same file not downloaded', () => {
    const p = pick([src('Film.A.mkv', { size: 4_000_000_000 })])
    expect(choose(code, [src('Film.A.mkv', { size: 4_000_000_000, cached: false }), src('Film.B.mkv', { size: 4_040_000_000 })], p)).toEqual([1, 'close'])
  })
  it('readiness, and how a file is said', () => {
    expect(readiness(src('a'))).toBe(2)
    expect(readiness(src('a', { service: null }))).toBe(1)
    expect(readiness(src('a', { cached: null }))).toBe(1)
    expect(readiness(src('a', { cached: false }))).toBe(0)
    const f = infoOf(code, src('Film.mkv', { ih: hash, seconds: 7_740, languages: ['EN', 'und', 'hi'] }))!
    expect(fileOf(fileText(f))).toEqual(f)
    expect(f.languages).toEqual(['en', 'hi'])
    expect(fileOf('zz|1080p|en|2|')).toBeNull()
    expect(fileOf(`${f.ids[0]}|1080p|en|5|`)).toBeNull()
    expect(fileOf(`${f.ids[0]}|1080p|en|2`)).toBeNull()
    expect(fileOf(`${f.ids[0]}|1080p||1|`)!.seconds).toBe(0)
  })
})

describe('ids of names that aren’t plain ASCII', () => {
  // (Each checked against an HMAC made apart, from the name's UTF-8 bytes, as the TV's toByteArray does.)
  const theirs = (key: string, text: string) => createHmac('sha256', Buffer.from(key, 'utf8')).update(Buffer.from(text, 'utf8')).digest('hex').slice(0, 12)
  it('hashes the UTF-8 bytes of the name', () => {
    for (const name of ['Amélie.2001.1080p.mkv', '千と千尋の神隠し.2001.mkv', 'Город.mkv', 'Film 🎬.mkv', 'İSTANBUL.mkv']) {
      const s = src(name, { ih: hash })
      const n = normalName(name)
      expect(ids(code, s), name).toEqual([theirs(code, `ih|${hash}|${n}`), theirs(code, `ns|${n}|4212345678`)])
      expect(torrent(code, s)).toBe(theirs(code, `ih|${hash}`))
    }
    expect(normalName('Amélie.2001.1080p.mkv')).toBe('amélie 2001 1080p mkv')
  })
})
