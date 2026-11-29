import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { copies, copiesOf, files, member, pickJson, pickOf } from './check'
import { afterOpening, copyFor, fileOf, ids, infoOf, fileText, normalName, readiness, rounded, roundedBig, torrent, version, type Home, type Local, type Source } from './match'
import { decide, type Lookup } from './relayHttp'

// The Android TV's own answers for the party's shared rules (nightcap-party/golden/party-tv.json, written
// by its PartyGoldenTest): this browser must give exactly the same, case for case.

type Json = Record<string, unknown>
type Case = { in: Json; out: unknown }
const path = fileURLToPath(new URL('../../../nightcap-party/golden/party-tv.json', import.meta.url))
const text = readFileSync(path, 'utf8')
// (Whole numbers past 2^53 kept exactly, as the TV's Longs.)
const golden = JSON.parse(text, (_, v, ctx?: { source?: string }) =>
  typeof v === 'number' && !Number.isSafeInteger(v) && ctx?.source && /^-?\d+$/.test(ctx.source) ? BigInt(ctx.source) : v) as Record<string, Case[]>

/** A source as the golden file writes one (its JSON read back the way the TV's test reads it). */
const source = (o: Json): Source => ({
  filename: String(o.filename ?? ''), size: Number(o.size ?? 0), sizeExact: o.sizeExact === true,
  infoHash: typeof o.infoHash === 'string' ? o.infoHash : null, resolution: String(o.resolution ?? ''),
  cached: o.cached === null || o.cached === undefined ? null : o.cached === true, plugin: o.plugin === true,
  youtube: typeof o.youtube === 'string' ? o.youtube : null, seconds: Number(o.seconds ?? 0), languages: (o.languages as string[]) ?? [],
  service: typeof o.service === 'string' ? o.service : null, kind: typeof o.kind === 'string' ? o.kind : null,
})

describe('the TV’s own answers (party-tv.json)', () => {
  it('has every set of cases', () => {
    for (const k of ['normalName', 'ids', 'rounded', 'copies', 'fileOf', 'version', 'member', 'copyFor', 'decide']) expect(golden[k]?.length, k).toBeGreaterThan(0)
  })

  it('normalName', () => {
    for (const c of golden.normalName) expect(normalName(c.in.name as string), JSON.stringify(c.in)).toBe(c.out)
  })

  it('ids, torrent, readiness, and the file as said', () => {
    for (const c of golden.ids) {
      const code = c.in.partyCode as string, s = source(c.in.source as Json)
      const info = infoOf(code, s)
      expect({ ids: ids(code, s), torrent: torrent(code, s), readiness: readiness(s), text: info && fileText(info) }, JSON.stringify(c.in)).toEqual(c.out)
    }
  })

  it('rounded', () => {
    for (const c of golden.rounded) {
      const n = c.in.size as number | bigint
      if (typeof n === 'bigint') expect(roundedBig(n)).toBe(c.out)
      else expect(rounded(n), String(n)).toBe(c.out)
    }
  })

  it('copies (every file this device can play, as said to the room)', () => {
    for (const c of golden.copies) expect(copies(c.in.partyCode as string, c.in.answer as Json), JSON.stringify(c.in).slice(0, 300)).toEqual(c.out)
  })

  it('fileOf (a file as another home said it, read)', () => {
    for (const c of golden.fileOf) expect(fileOf(c.in.text as string), JSON.stringify(c.in)).toEqual(c.out)
  })

  it('version (the party’s file and its backups, from every home’s files)', () => {
    for (const c of golden.version) {
      const code = c.in.partyCode as string
      // (Home 0 is the host: its own files in full, with their details; the others as they said them.)
      const own = files(code, c.in.hostAnswer as Json)
      const local = new Map<string, Local>(own.flatMap(([f, l]) => f.ids.map(id => [id, l] as [string, Local])))
      const homes: Home[] = (c.in.homes as unknown[]).map((said, i) => ({ id: `h${i}`, host: i === 0, files: i === 0 ? own.map(([f]) => f) : copiesOf(said) }))
      const v = version(homes, local, (c.in.language as string | null) ?? null, c.in.wanted as string[], (c.in.original as string | null) ?? null, c.in.hostsOwn === true)
      const got = v && { pick: pickJson(v.pick), homes: v.homes, languages: Object.fromEntries(v.languages) }
      expect(got, JSON.stringify(c.in).slice(0, 400)).toEqual(c.out)
    }
  })

  it('member (each home’s own file for the pick: the party’s, a backup, a close copy, its own)', () => {
    for (const c of golden.member) {
      const f = member(c.in.partyCode as string, c.in.answer as Json, pickOf(c.in.pick)!)
      expect({ link: f.link, copy: f.copy, sources: f.sources, quality: f.quality, size: f.size }, JSON.stringify(c.in)).toEqual(c.out)
    }
  })

  it('copyFor (the word for the file being played, checked again with its own length once it opens)', () => {
    expect(golden.copyFor.length).toBe(72)
    for (const c of golden.copyFor) {
      const pick = pickOf(c.in.pick)!
      const word = afterOpening(copyFor(c.in.partyCode as string, source(c.in.source as Json), pick), c.in.openedLengthMs as number, pick.lengthMs)
      expect(word, JSON.stringify(c.in)).toBe(c.out)
    }
  })

  it('decide (which relay’s answer a code joins)', () => {
    for (const c of golden.decide) {
      const arrived = (c.in.arrived as { index: number; answer: Lookup }[]).map(a => [a.index, a.answer] as [number, Lookup])
      const d = decide(arrived, c.in.total as number)
      expect(d, JSON.stringify(c.in)).toEqual(c.out)
    }
  })
})
