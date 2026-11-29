// Which file everyone plays in a watch party: a port of the Android TV's PartyMatch, rule for rule
// (nightcap-party/golden/party-tv.json holds the TV's own answers, and golden.test.ts checks every one), so a
// TV and a browser in one party agree on the party's file.
//
// Every home tells the room all the files it can play for the title (check.ts files), each by its ids, keyed
// with the party's code so they mean nothing outside it: one from its torrent id and file name, one from its
// file name and exact size. Two homes have the same file when ANY id is shared. The host picks the file the
// most homes have (ready from a reliable source first), among those it can play itself; the homes' own
// rankings break ties, the host's last. The pick carries that file and, as backups, the next files of the same
// cut. Every device, the host's too, plays the first of them it has, in the pick's order, so everyone fails
// over to the same backup. Only a device with none of them plays a close copy (same torrent, same length, or
// same quality and nearly the same size). Ids never carry a file name or link, only these hashes.

import { hmacHex } from './hmac'

export type Source = {
  filename: string
  size: number
  sizeExact: boolean
  infoHash: string | null
  resolution: string
  /** Ready to play at once, as the source says (on the service it goes through); null when it didn't say. */
  cached: boolean | null
  plugin: boolean
  youtube?: string | null
  /** How long it runs, as its server read it (0: not read). */
  seconds?: number
  /** Its audio languages (empty: not said). */
  languages?: string[]
  /** The service it goes through (null: a direct file, a plugin's), and the stream finder's type. */
  service?: string | null
  kind?: string | null
}

/** The party's file: [files] the ids of the file everyone plays, then of its backups (the same cut), in
 * order; [torrent] that file's torrent-only id ("" without one); its quality, size (rounded) and running
 * length (0: not known); its audio [language] ("": not known) and the title's own ([original]: what a file
 * that doesn't say its language is taken to be). */
export type Pick = { files: string[][]; torrent: string; quality: string; size: number; lengthMs: number; language: string; original: string }

/** Nothing to compare by (nobody's files could be told apart). */
export const emptyPick = (p: Pick) => p.files.length === 0 && p.torrent === '' && p.lengthMs <= 0 && p.size <= 0

/** How a copy stands against the party's file: its word on the wire (status.copy). [exact]: the party's very
 * file; [close]: one of its backups, or a copy of the same cut; [other]: none of them nor near, its own (kept
 * in time but maybe off); [language]: files, none in the party's language; [unsure]: nobody's could be compared. */
export type Copy = 'exact' | 'close' | 'different' | 'none' | 'notReady' | 'other' | 'language' | 'unsure'

const CLOSE_SIZE = 0.02
/** The most files a pick carries (the party's and its backups): about 400 bytes of the host's command. */
export const MAX_PICK_FILES = 12
/** A copy whose running length is more than this off the host's runs out of step: another version. */
const DIFFERENT_LENGTH_MS = 5_000

const INFO_HASH = /^[0-9a-f]{40}$/
const ID = /^[0-9a-f]{12}$/

/** Whitespace as Kotlin's trim() sees it (Java's isWhitespace, or a space character). */
// oxlint-disable-next-line no-control-regex -- (Java's whitespace includes these control characters)
const KT_SPACE = /^[\t\n\x0B\f\r\x1C-\x1F\p{Zs}\u2028\u2029]+|[\t\n\x0B\f\r\x1C-\x1F\p{Zs}\u2028\u2029]+$/gu

/** A file name as every server writes it: no folders, lower case, separators as one space. (Java's
 * regex \s is ASCII only: other spaces stay, and only Kotlin's trim takes them off the ends.) */
export function normalName(name: string): string {
  const base = name.slice(name.lastIndexOf('/') + 1)
  // oxlint-disable-next-line no-control-regex -- (Java's \s: these, ASCII only)
  return base.slice(base.lastIndexOf('\\') + 1).toLowerCase().replace(/[ \t\n\x0B\f\r._-]+/g, ' ').replace(KT_SPACE, '')
}

/** HMAC-SHA256 keyed with the party code, its first 12 hex digits (48 bits: plenty to tell a few thousand
 * files apart, and small in a message). */
const hmac = (partyCode: string, text: string) => hmacHex(partyCode, text, 6)

const hash = (s: Source) => { const h = s.infoHash?.toLowerCase(); return h && INFO_HASH.test(h) ? h : null }

/** The source's ids for the party with this [partyCode] (none for a plugin's stream or one without a file
 * name: it can't be told apart from others). */
export function ids(partyCode: string, s: Source): string[] {
  // (The same YouTube video, by its id.)
  if (s.youtube != null) return [hmac(partyCode, `yt|${s.youtube}`)]
  if (s.plugin) return []
  const name = normalName(s.filename)
  if (!name) return []
  const out: string[] = []
  const h = hash(s)
  if (h) out.push(hmac(partyCode, `ih|${h}|${name}`))
  if (s.sizeExact && s.size > 0) out.push(hmac(partyCode, `ns|${name}|${s.size}`))
  return out
}

/** The source's torrent-only id (null without a torrent id): the same download, maybe another file of it. */
export function torrent(partyCode: string, s: Source): string | null {
  if (s.youtube != null || s.plugin) return null
  const h = hash(s)
  return h ? hmac(partyCode, `ih|${h}`) : null
}

/** How surely a file plays at once: 2 the source says it's ready, 1 a direct file or not said
 * (a free site may refuse it), 0 not downloaded yet. */
export function readiness(s: Source): number {
  if (s.cached === false) return 0
  if (s.cached === true && s.service != null) return 2
  return 1
}

/** A size said to 0.5% (enough for a close copy, not a byte count that names a release). Whole numbers,
 * as the TV's Long arithmetic. */
export function rounded(size: number): number {
  if (!(size > 0)) return 0
  if (!Number.isSafeInteger(size)) return Number(roundedBig(BigInt(Math.trunc(size))))
  const step = Math.max(1, Math.floor(size / 200))
  return Math.floor(size / step) * step
}
export function roundedBig(size: bigint): bigint {
  if (size <= 0n) return 0n
  const step = size / 200n > 1n ? size / 200n : 1n
  return (size / step) * step
}

// ---------- What each home says ----------

/** One file a home has, as its device says it to the room (never a name or link): its ids, quality, audio
 * languages, readiness (see [readiness]) and running seconds (0: not read). */
export type FileInfo = { ids: string[]; quality: string; languages: string[]; ready: number; seconds: number }

/** As sent: "id.id|quality|lang,lang|ready|seconds". */
export const fileText = (f: FileInfo) => `${f.ids.join('.')}|${f.quality}|${f.languages.join(',')}|${f.ready}|${f.seconds > 0 ? f.seconds : ''}`

/** Kotlin's toIntOrNull / toLongOrNull: a whole number in plain digits (a sign allowed), else null. */
const wholeOrNull = (t: string) => (/^[+-]?\d+$/.test(t) ? Number(t) : null)

/** A file as a device said it; null when it makes no sense. */
export function fileOf(text: string): FileInfo | null {
  const p = text.split('|')
  if (p.length !== 5) return null
  const ids = p[0].split('.').filter(x => x !== '')
  if (ids.length === 0 || ids.length > 3 || ids.some(x => !ID.test(x))) return null
  const ready = wholeOrNull(p[3])
  if (ready === null || ready < 0 || ready > 2) return null
  let seconds = 0
  if (p[4] !== '') {
    const n = wholeOrNull(p[4])
    if (n === null || n < 1 || n > 1_000_000) return null
    seconds = n
  }
  return { ids, quality: p[1].slice(0, 12), languages: languagesOf(p[2].split(',')), ready, seconds }
}

/** A source as this device says it; null for one that can't be told apart. */
export function infoOf(partyCode: string, s: Source): FileInfo | null {
  const all = ids(partyCode, s)
  if (all.length === 0) return null
  return { ids: all, quality: s.resolution, languages: languagesOf(s.languages ?? []), ready: readiness(s), seconds: Math.max(0, s.seconds ?? 0) }
}

/** One home's files, in its own server's order (its quality and language first). */
export type Home = { id: string; host: boolean; files: FileInfo[] }

/** What the host knows of its own files that it doesn't say: by id, their torrent-only id and size. */
export type Local = { torrent: string | null; size: number }

/** The party's file: its pick, how many homes have it; and each language's count of homes. */
export type Version = { pick: Pick; homes: number; languages: Map<string, number> }

/** Kotlin's String compareTo: UTF-16 units, as JavaScript's < (never localeCompare). */
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const BIG = 2_147_483_647

const QUALITY_STEP: Record<string, number> = { '480p': 1, '720p': 2, '1080p': 3, '4K': 4 }

/**
 * The host's pick from every home's files ([homes]; [local]: the host's own files' details, by id). The
 * party's language first: [language] if any home has it, else the one most homes have ready (ties: the first
 * of [wanted], the host's own wish, then [original], then one the host has). A file that doesn't say its
 * language is taken as [original]. Then, among the files the host can play (ready, if it has any ready), the
 * one the most homes have ready from a reliable source, then ready at all, then at all; then the homes' own
 * rankings (the sum of its places in their lists), then the host's. [hostsOwn]: the host's own first file.
 * Nobody sharing any file: the cut (files within 5 s of each other's length) the most homes have, the host's
 * file in it if it has one. Null when nobody has anything.
 */
export function version(homes: Home[], local: Map<string, Local>, language: string | null, wanted: string[], original: string | null,
  hostsOwn = false, quality: string | null = null): Version | null {
  if (homes.every(h => h.files.length === 0)) return null
  const orig = languagesOf(original != null ? [original] : [])[0] ?? ''
  // (A file that doesn't say, the title's own language unknown too: in any language, counted in none.)
  const langs = (f: FileInfo) => (f.languages.length ? f.languages : orig ? [orig] : [])
  // (Languages: how many homes have each, counting the files a home has ready when it has any.)
  const counts = new Map<string, number>()
  for (const h of homes) {
    const ready = h.files.filter(f => f.ready > 0)
    const counted = ready.length ? ready : h.files
    for (const l of new Set(counted.flatMap(langs))) counts.set(l, (counts.get(l) ?? 0) + 1)
  }
  const host = homes.findIndex(h => h.host)
  const order = [...wanted.map(w => w.toLowerCase()), ...(orig ? [orig] : [])]
  const rankOf = (l: string) => { const i = order.indexOf(l); return i < 0 ? BIG : i }
  const hostHas = (l: string) => (host >= 0 && homes[host].files.some(f => langs(f).includes(l)) ? 0 : 1)
  const asked = language?.toLowerCase()
  const lang = asked !== undefined && (counts.get(asked) ?? 0) > 0 ? asked
    : [...counts.keys()].sort((a, b) => (counts.get(b)! - counts.get(a)!) || (rankOf(a) - rankOf(b)) || (hostHas(a) - hostHas(b)) || byText(a, b))[0] ?? ''
  const lists = homes.map(h => h.files.filter(f => !lang || langs(f).length === 0 || langs(f).includes(lang)))
  // (The same file in several homes: one group, joined by any shared id.)
  type F = { home: number; at: number; f: FileInfo }
  const all: F[] = lists.flatMap((l, h) => l.map((f, at) => ({ home: h, at, f })))
  if (all.length === 0) return null
  const parent = all.map((_, i) => i)
  const root = (i: number) => { let x = i; while (parent[x] !== x) x = parent[x]; return x }
  const byId = new Map<string, number>()
  all.forEach((x, i) => x.f.ids.forEach(id => { const j = byId.get(id); if (j !== undefined) parent[root(i)] = root(j); else byId.set(id, i) }))
  // (Kotlin's groupBy: groups in the order their first member comes.)
  const byRoot = new Map<number, F[]>()
  all.forEach((x, i) => { const r = root(i); const g = byRoot.get(r); if (g) g.push(x); else byRoot.set(r, [x]) })
  const groups = [...byRoot.values()]
  const hostReady = host >= 0 && lists[host].some(f => f.ready > 0)
  const homesWhere = (g: F[], min: number) => new Set(g.filter(x => x.f.ready >= min).map(x => x.home)).size
  // (A home's place for a group: its best file in it, else after all its files.)
  const places = (g: F[]) => lists.reduce((sum, l, h) => { const at = g.filter(x => x.home === h).map(x => x.at); return sum + (at.length ? Math.min(...at) : l.length) }, 0)
  const hostAt = (g: F[]) => { const at = g.filter(x => x.home === host).map(x => x.at); return at.length ? Math.min(...at) : BIG }
  // (The host's wish for quality, after how many homes have it: its own quality ("1080p") first, or for
  // "best" the sharpest; none given: not looked at.)
  const qualityRank = (g: F[]) => {
    const q = g[0].f.quality
    if (!quality) return 0
    if (quality === 'best') return QUALITY_STEP[q] ?? 0
    return q.toLowerCase() === quality.toLowerCase() ? 10 : 0
  }
  const rank = (a: F[], b: F[]) => (homesWhere(b, 2) - homesWhere(a, 2)) || (homesWhere(b, 1) - homesWhere(a, 1))
    || (homesWhere(b, 0) - homesWhere(a, 0)) || (qualityRank(b) - qualityRank(a)) || (places(a) - places(b)) || (hostAt(a) - hostAt(b))
  // (The host keeps the party's time: a file it can play, and has ready when it has any ready.)
  const playable = groups.filter(g => host < 0 || lists[host].length === 0 || g.some(x => x.home === host && (x.f.ready > 0 || !hostReady)))
  const ranked = [...playable].sort(rank)
  let winner: F[] | undefined
  if (hostsOwn && host >= 0 && lists[host].length) {
    const r = lists[host].findIndex(f => f.ready > 0)
    const first = r >= 0 ? r : 0
    winner = ranked.find(g => g.some(x => x.home === host && x.at === first))
  } else winner = ranked[0]
  if (!winner) return null
  const seconds = new Map<F[], number>()
  const secondsOf = (g: F[]) => {
    let s = seconds.get(g)
    if (s === undefined) { const t = g.map(x => x.f.seconds).filter(x => x > 0).sort((a, b) => a - b); s = t.length ? t[Math.floor(t.length / 2)] : 0; seconds.set(g, s) }
    return s
  }
  const localOf = (g: F[]): Local | null => {
    const mine = g.filter(x => x.home === host)
    if (!mine.length) return null
    const best = mine.reduce((m, x) => (x.at < m.at ? x : m))
    for (const id of best.f.ids) { const l = local.get(id); if (l) return l }
    return null
  }
  // (Backups of a file: the host's other files of the same cut, by the same ranking: the same torrent, or
  // known to run as long.)
  const withBackups = (w: F[]): F[][] => {
    const t = localOf(w)?.torrent ?? null
    const s = secondsOf(w)
    return [w, ...ranked.filter(g => g !== w && g.some(x => x.home === host)
      && ((t !== null && localOf(g)?.torrent === t) || (s > 0 && sameLength(secondsOf(g) * 1000, s * 1000))))]
  }
  let chosen = withBackups(winner)
  if (homesWhere(winner, 0) <= 1 && homes.length > 1 && !hostsOwn) {
    // (Nobody shares a file the host can play: the cut most homes have, by running length, among those with a
    // file the host can play (the host keeps the party's time); its ready file in it first.)
    const timed = groups.filter(g => secondsOf(g) > 0)
    const hosts = timed.filter(g => playable.includes(g) && (host < 0 || lists[host].length === 0 || g.some(x => x.home === host)))
    const cuts = hosts.map(g => timed.filter(x => sameLength(secondsOf(x) * 1000, secondsOf(g) * 1000)))
    const homesIn = (c: F[][]) => new Set(c.flat().map(x => x.home)).size
    const minHost = (c: F[][]) => Math.min(...c.map(hostAt))
    // (Kotlin's maxWithOrNull: the first of the greatest; more homes, then the host's earliest.)
    let cut: F[][] | null = null
    for (const c of cuts) if (cut === null || homesIn(c) > homesIn(cut) || (homesIn(c) === homesIn(cut) && minHost(c) < minHost(cut))) cut = c
    if (cut !== null && homesIn(cut) > 1) {
      const readyHere = (g: F[]) => (g.some(x => x.home === host && x.f.ready > 0) ? 0 : 1)
      chosen = [...cut].sort((a, b) => (readyHere(a) - readyHere(b)) || (hostAt(a) - hostAt(b)) || rank(a, b))
    }
  }
  const first = chosen[0]
  const mine = localOf(first)
  const pick: Pick = {
    files: chosen.slice(0, MAX_PICK_FILES).map(g => [...new Set(g.flatMap(x => x.f.ids))]),
    torrent: mine?.torrent ?? '',
    quality: (first.find(x => x.home === host) ?? first[0]).f.quality,
    size: rounded(mine?.size ?? 0),
    lengthMs: secondsOf(first) * 1000, language: lang, original: orig,
  }
  return { pick, homes: homesWhere(first, 0), languages: counts }
}

// ---------- Each device's file for the pick ----------

/** A language tag that says nothing ("und": undetermined; "mul", "zxx", "unk"). */
const NO_LANGUAGE = new Set(['', 'und', 'unk', 'mul', 'mis', 'zxx', 'null'])

/** [languages] lower case, without tags that say nothing. */
export function languagesOf(languages: readonly string[]): string[] {
  const out: string[] = []
  for (const l of languages) {
    const t = l.replace(KT_SPACE, '').toLowerCase()
    if (!NO_LANGUAGE.has(t) && !out.includes(t)) out.push(t)
  }
  return out
}

/** Whether [s] has the audio [language]: "" yes; a source that doesn't say is taken as [original] (and,
 * that unknown too, yes). */
export function speaks(s: { languages?: string[] }, language: string, original = ''): boolean {
  if (!language) return true
  let langs = languagesOf(s.languages ?? [])
  if (langs.length === 0) langs = languagesOf([original])
  return langs.length === 0 || langs.some(l => l === language.toLowerCase())
}

/** Two running lengths within 5 s of each other (both known): the same cut. A 25 fps copy of a 24 fps film
 * runs 4% shorter: another version. */
export const sameLength = (aMs: number, bMs: number) => aMs > 0 && bMs > 0 && Math.abs(aMs - bMs) <= DIFFERENT_LENGTH_MS

/** The best of [sources] for the party's [pick]: in its language, the first of the pick's files this device has
 * (in the pick's order; ready before not downloaded); else the close copy: the same torrent (not another cut),
 * the same length, or the same quality and nearly the same size; null when nothing comes near. [index, copy]. */
export function choose(partyCode: string, sources: Source[], pick: Pick): [number, Copy] | null {
  // (Another language is never the party's file: everyone hears the same.)
  const ok = sources.map((_, i) => i).filter(i => speaks(sources[i], pick.language, pick.original))
  const r = chooseIn(partyCode, ok.map(i => sources[i]), pick)
  return r && [ok[r[0]], r[1]]
}

/** How one source stands against the party's [pick] (the player's own file). */
export function copyFor(partyCode: string, s: Source, pick: Pick): Copy {
  if (emptyPick(pick)) return 'unsure'
  if (!speaks(s, pick.language, pick.original)) return 'language'
  return choose(partyCode, [s], pick)?.[1] ?? 'other'
}

const secs = (s: Source) => s.seconds ?? 0

function chooseIn(partyCode: string, sources: Source[], pick: Pick): [number, Copy] | null {
  let notReady: number | null = null
  const idsOf = sources.map(s => ids(partyCode, s))
  const idx = sources.map((_, i) => i)
  // The party's file, then its backups, in the pick's order (everyone tries them the same way).
  for (let k = 0; k < pick.files.length; k++) {
    const want = pick.files[k]
    const hits = idx.filter(i => idsOf[i].some(x => want.includes(x)))
    const ready = hits.find(i => sources[i].cached !== false)
    if (ready !== undefined) return [ready, k === 0 ? 'exact' : 'close']
    if (notReady === null) notReady = hits[0] ?? null
  }
  // (The party file's torrent under another name: the same download, maybe another file of it, so only when
  // its length isn't another cut's.)
  if (pick.torrent) {
    const same = idx.filter(i => torrent(partyCode, sources[i]) === pick.torrent
      && (secs(sources[i]) <= 0 || pick.lengthMs <= 0 || sameLength(secs(sources[i]) * 1000, pick.lengthMs)))
    const ready = same.find(i => sources[i].cached !== false)
    if (ready !== undefined) return [ready, 'close']
    if (notReady === null) notReady = same[0] ?? null
  }
  // (A copy whose server read it runs as long is the same cut.)
  if (pick.lengthMs > 0) {
    const long = idx.filter(i => !sources[i].plugin && sameLength(secs(sources[i]) * 1000, pick.lengthMs))
    const ready = long.find(i => sources[i].cached !== false)
    if (ready !== undefined) return [ready, 'close']
    if (notReady === null) notReady = long[0] ?? null
  }
  // (The party's file there but not downloaded yet: a close copy that's ready plays in step now.)
  if (pick.size > 0 && pick.quality) {
    const close = idx.filter(i => {
      const s = sources[i]
      // (A copy whose server read it runs another length is another cut, however close its size.)
      return !s.plugin && s.size > 0 && s.resolution.toLowerCase() === pick.quality.toLowerCase()
        && (secs(s) <= 0 || pick.lengthMs <= 0 || sameLength(secs(s) * 1000, pick.lengthMs))
        && Math.abs(s.size - pick.size) / pick.size <= CLOSE_SIZE
    })
    // (Closest size first; a stable sort, as Kotlin's.)
    close.sort((a, b) => Math.abs(sources[a].size - pick.size) - Math.abs(sources[b].size - pick.size))
    const ready = close.find(i => sources[i].cached !== false)
    if (ready !== undefined) return [ready, 'close']
    if (notReady === null) notReady = close[0] ?? null
  }
  return notReady === null ? null : [notReady, 'notReady']
}

/** Once this copy has opened: a different version when its length is more than 5 s off the host's (an
 * extended cut), else [copy] as it was. */
export function afterOpening(copy: Copy, myLengthMs: number, hostLengthMs: number): Copy {
  // (The host's very file: its length is the host's, whatever an early reading says.)
  if (copy === 'exact' || myLengthMs <= 0 || hostLengthMs <= 0) return copy
  return Math.abs(myLengthMs - hostLengthMs) > DIFFERENT_LENGTH_MS ? 'different' : copy
}
