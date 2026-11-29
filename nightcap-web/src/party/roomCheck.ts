// This browser's check in the party room, and the host's choice of the party's version: a port of the
// Android TV's room logic (PartyActivity maybeCheck, runCheck, match, decide, startForEveryone). The
// check runs only while the room is on screen (owner decision D14), once per title (the host's again
// when it picks a title again); its files and status go to the room; the host picks the party's file from
// everyone's until Start, which locks it.

import type { State } from './client'
import { isLive } from './wire'
import { copies, copiesOf, files, member, nothingUsable, original, pickJson, pickOf, wanted, candidates, type Facts, type Found, type PlayAnswer } from './check'
import { version, type FileInfo, type Home, type Local, type Version } from './match'
import type { Mine } from './room'

type Json = Record<string, unknown>

/** A version the room hasn't sent back after this long is sent again. */
export const RESEND_MS = 10_000
/** The play lookup is waited for this long (a server waking, a slow add-on). */
export const LOOKUP_MS = 100_000
/** An ask again (held by the server until one more add-on has answered, 25 s at most) is waited for this long
 * (Android's play call's own timeout). */
export const AGAIN_MS = 90_000
/** A failed ask again is asked again after this, this many times in a row at most. */
export const AGAIN_AFTER_FAIL_MS = 5_000
export const AGAIN_TRIES = 3

/** What the room's check uses: the party (its client), the server's play answer, this browser's facts. */
export type RoomEnv = {
  status: (s: Json) => void
  copies: (title: string, list: string[]) => void
  /** The host's command (at: now on the relay's clock, or 0 without one). Whether it was taken. */
  command: (c: { title: Json; pick: Json | null; playing: boolean; pos: number; open: boolean }) => boolean
  /** The title the host has just picked, before the room has it. */
  pendingTitle: () => Json | null
  /** The party's state now. */
  state: () => State | null
  /** The room the party is in (its id: the same across a reload, unlike this page). */
  roomId: () => string | null
  /** Where the host's choices are kept across a reload or another tab taking the party over (null: nowhere). */
  kept: { get(): string | null; set(v: string | null): void } | null
  /** The server's play answer for a title (the one the player uses, every add-on's: all=1); [signal] calls it
   * off; [again]: asked again under its links' token while add-ons are still answering. */
  lookup: (type: string, id: string, signal: AbortSignal, again?: { token: string; pending: number }) => Promise<PlayAnswer>
  facts: () => Facts
  /** A steady clock (ms). */
  now: () => number
  /** Whether a result that lands with the room gone may still be said (no party player on screen). */
  mayReport: () => boolean
  onChange: () => void
}

/** This device's check of one title: what it was for (party code and title), the server's answer (null
 * while it's looking; [failed] when it couldn't be asked), the files told (and all of them, with what it keeps
 * to itself, for the host's pick), how many sources. */
type Check = { key: string; play: PlayAnswer | null; failed: boolean; copies: string[] | null; files: [FileInfo, Local][]; sources: number
  empty: boolean; unplayable: boolean; found: Found | null; foundFor: string | null; againFailed: number }

const text = (v: unknown) => (typeof v === 'string' && v ? v : null)
/** How many of this home's add-ons are still answering (their files come as they do: see gather). */
const pendingOf = (p: PlayAnswer | null) => (p && typeof p.pending === 'number' && p.pending > 0 ? Math.trunc(p.pending) : 0)
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)

/** [next] (an answer asked again) with [old]'s streams it no longer has added after its own (by the file's
 * key: an add-on's answer that was kept may have run out meanwhile, its files not gone). The same file from
 * another add-on is the same file: by its torrent and name, or its name and exact size. */
export function merged(old: PlayAnswer | null, next: PlayAnswer): PlayAnswer {
  if (!old || !Array.isArray(old.streams)) return next
  const now = (Array.isArray(next.streams) ? next.streams : []).filter(isObj)
  const have = new Set(now.map(o => text(o.key)).filter((k): k is string => k !== null))
  const same = (o: Json) => {
    const n = (text(o.filename) ?? '').toLowerCase()
    if (!n) return null
    const ih = (text(o.infoHash) ?? '').toLowerCase()
    if (ih) return `${ih}|${n}`
    return o.sizeExact === true ? `${n}|${typeof o.size === 'number' ? Math.trunc(o.size) : 0}` : null
  }
  const files = new Set(now.map(same).filter((k): k is string => k !== null))
  const kept = old.streams.filter(isObj).filter(o => { const k = text(o.key), f = same(o); return (k === null || !have.has(k)) && (f === null || !files.has(f)) })
  return { ...next, streams: [...(Array.isArray(next.streams) ? next.streams : []), ...kept] }
}
const tidOf = (st: State) => text(st.snap?.title.id)
/** Two picks the same: the same files in the same order (each file by its ids, whatever their order), and
 * the rest alike. */
export function samePick(a: Json | null | undefined, b: Json | null | undefined): boolean {
  const pa = pickOf(a), pb = pickOf(b)
  if (!pa || !pb) return !pa && !pb
  const norm = (p: typeof pa) => JSON.stringify(pickJson({ ...p, files: p.files.map(f => [...f].sort()) }))
  return norm(pa) === norm(pb)
}
/** What a check is for: the party and its title (file ids are keyed to the party). None for a live channel's
 * (its links are the host's: there's nothing of this browser's to check). */
const keyOf = (st: State) => { const t = tidOf(st); return t === null || isLive(st.snap?.title) ? null : `${st.code}|t|${t}` }

/** The host's choices for a title, kept across the room's visits (the TV keeps them in its companion):
 * the title was picked again (checked afresh), the party's language (null: the one most homes have),
 * and "Match my copy". */
export const choices = { freshPick: false, chosenFor: null as string | null, partyLanguage: null as string | null, hostsOwn: false }

export class RoomCheck {
  private env: RoomEnv
  private check: Check | null = null
  private gen = 0
  /** Whether the room is on screen. */
  shown = false
  /** (The host) the version last picked here, for its title, and whether "Match my copy" would change it. */
  version: Version | null = null
  versionFor: string | null = null
  ownDiffers = false
  /** (The host) the version last sent, for its party and title ("code|t|id"). */
  private decided: { key: string; pick: Json } | null = null
  /** (The host) the party's version as the room already had it when this page first saw its title (a
   * reload, another tab taking the party over): the choices that made it are worked out from it. */
  private seed: { key: string; text: string } | null = null
  /** The party the room's state is for (null: none, or it ended), and the lookup under way. */
  private party: string | null = null
  private lookupCtl: AbortController | null = null
  /** The ask again under way (one at a time), and the wait before one after a failure. */
  private gatherCtl: AbortController | null = null
  private gatherTimer: ReturnType<typeof setTimeout> | null = null
  private decidedAt = 0
  /** (The host) Start pressed for this title: its command may still be on its way; no new version. */
  private startingFor: string | null = null
  checkStartedAt = 0
  checkDoneAt = 0
  sharedAt = 0
  private pendingSeen: string | null = null

  constructor(env: RoomEnv) { this.env = env }

  /** The room is on screen again (back from elsewhere): a Start taken back must not stop the version. */
  show() { this.shown = true; this.startingFor = null }
  hide() { this.shown = false }

  /** This device's check, as the room shows it (null: none for the party's title, or a new pick on its way). */
  mine(st: State): Mine | null {
    const c = this.check
    if (!c || this.pending(st) || c.key !== keyOf(st)) return null
    // (Add-ons still answering: not empty yet, so the room never says "You don't have this" while they do.)
    return { failed: c.failed, told: c.play !== null, found: c.found, sources: c.sources, empty: c.empty && pendingOf(c.play) === 0, unplayable: c.unplayable }
  }

  /** The host's pick on its way to the room (a title other than the room's). */
  pending(st: State): Json | null {
    const p = this.env.pendingTitle()
    return p && text(p.id) !== tidOf(st) ? p : null
  }

  /** A party started, joined or ended: nothing of the last one's (its check, its lookup, its version, the
   * host's choices) carries over. Called on every change of the party's state. */
  follow(st: State | null) {
    const p = st && st.ended === null ? st.code : null
    if (p === this.party) return
    this.party = p
    this.gen++
    this.lookupCtl?.abort()
    this.lookupCtl = null
    this.stopGathering()
    this.check = null
    this.version = null
    this.versionFor = null
    this.ownDiffers = false
    this.decided = null
    this.seed = null
    this.startingFor = null
    this.sharedAt = 0
    this.checkStartedAt = 0
    this.checkDoneAt = 0
    choices.freshPick = false
    choices.chosenFor = null
    choices.partyLanguage = null
    choices.hostsOwn = false
    // (Its end: the choices kept for it go. Not when this tab just lets the party go to another tab
    // (no state here any more): that tab keeps using them.)
    if (st?.ended != null) this.keep(null)
  }

  /** The host's choices as kept for the room's title: [roomId|tid, language, hostsOwn]. */
  private keptFor(tid: string): { language: string | null; hostsOwn: boolean } | null {
    const room = this.env.roomId()
    try {
      const k = JSON.parse(this.env.kept?.get() ?? 'null')
      return room && k && k.key === `${room}|${tid}` ? { language: typeof k.language === 'string' ? k.language : null, hostsOwn: k.hostsOwn === true } : null
    } catch { return null }
  }
  private keep(tid: string | null) {
    const room = this.env.roomId()
    const v = tid && room ? JSON.stringify({ key: `${room}|${tid}`, language: choices.partyLanguage, hostsOwn: choices.hostsOwn }) : null
    try { this.env.kept?.set(v) } catch { /* storage blocked */ }
  }

  /** The host's choices are for this title: picked afresh for another; for a title the room already has a
   * version for (this page has just come to it), worked out from that version, so it isn't flipped. */
  private adopt(st: State, tid: string) {
    if (choices.chosenFor === tid) return
    choices.chosenFor = tid
    choices.partyLanguage = null
    choices.hostsOwn = false
    this.seed = null
    // (Kept from before a reload, or by the tab that held the party: those.)
    const kept = st.host ? this.keptFor(tid) : null
    if (kept) { choices.partyLanguage = kept.language; choices.hostsOwn = kept.hostsOwn; return }
    // (Another title: nothing kept for it.)
    this.keep(null)
    const pick = st.host && tidOf(st) === tid ? pickOf(st.snap?.pick) : null
    this.seed = pick ? { key: `${st.code}|t|${tid}`, text: JSON.stringify(pickJson(pick)) } : null
  }

  /** Every time the room is drawn: the check once per title, then this device's match to the party's
   * version and (the host) the version itself. */
  update(st: State) {
    this.follow(st)
    const now = this.env.now()
    const pendingId = text(this.pending(st)?.id)
    if (pendingId !== null && pendingId !== this.pendingSeen) this.checkStartedAt = now
    this.pendingSeen = pendingId
    if (st.snap?.pick && this.sharedAt === 0 && st.host) this.sharedAt = now
    // (Only while the room's on screen, connected.)
    if (!this.shown || st.ended !== null || st.link !== 'connected') return
    const key = keyOf(st)
    if (key === null) return
    const snap = st.snap!
    const tid = tidOf(st)!
    // (The Start reached the room: nothing more to hold off.)
    if (snap.open && this.startingFor === tid) this.startingFor = null
    // (The host, started: its player has the timeline; nothing to check.)
    if (st.host && snap.open) return
    const c = this.check
    // (Once the new pick is in: the command with no version yet.)
    if (st.host && choices.freshPick && snap.pick === null) {
      choices.freshPick = false
      return this.run(st)
    }
    if (c?.key !== key) return this.run(st)
    // (Its copies, if they weren't said when the check finished (the room was hidden): said now.)
    if (c.play && c.copies) this.env.copies(tid, c.copies)
    if (st.host) this.decide(st, c)
    this.match(st, c)
  }

  /** Checks this browser's sources for the party's title ([Check again] too). */
  run(st: State) {
    const key = keyOf(st)
    const snap = st.snap
    if (key === null || !snap) return
    const title = snap.title
    const tid = tidOf(st)!
    const type = text(title.type) ?? (tid.includes(':') ? 'series' : 'movie')
    const code = st.code
    this.follow(st)
    const gen = ++this.gen
    // (Another title: its language and copy are picked afresh; kept while the same title's room is left
    // and opened again.)
    this.startingFor = null
    this.adopt(st, tid)
    this.check = { key, play: null, failed: false, copies: null, files: [], sources: 0, empty: false, unplayable: false, found: null, foundFor: null, againFailed: 0 }
    this.stopGathering()
    this.checkStartedAt = this.env.now()
    this.sharedAt = 0
    this.env.status({ ready: false, title: tid, copy: 'checking' })
    this.env.onChange()
    // (One lookup at a time: one for an older check, or a party that has ended, is called off.)
    this.lookupCtl?.abort()
    const ctl = new AbortController()
    this.lookupCtl = ctl
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, fail) => { timer = setTimeout(() => { ctl.abort(); fail(new Error('timeout')) }, LOOKUP_MS) })
    Promise.race([this.env.lookup(type, tid, ctl.signal), timeout]).then(p => p, () => null).then(answer => {
      clearTimeout(timer)
      if (this.lookupCtl === ctl) this.lookupCtl = null
      if (gen !== this.gen) return
      const ok = !!answer && typeof answer === 'object' && !('error' in answer)
      const facts = this.env.facts()
      let list: string[] | null = null, mine: [FileInfo, Local][] = []
      try { list = ok ? copies(code, answer!, facts) : null; mine = ok ? files(code, answer!, facts) : [] } catch { list = ok ? [] : null }
      const all = ok ? candidates(answer!, facts) : []
      const c: Check = { key, play: ok ? answer : null, failed: !ok, copies: list, files: mine, sources: all.length,
        empty: ok && nothingUsable(answer!, facts), unplayable: ok && !all.some(x => x.usable) && all.some(x => x.tvUsable), found: null, foundFor: null, againFailed: 0 }
      this.check = c
      this.checkDoneAt = this.env.now()
      // (Said even if the room was left meanwhile; never over a party player's own status; and only while
      // the party still has this title.)
      const st2 = this.env.state()
      if (st2 && keyOf(st2) === key && st2.ended === null && (this.shown || this.env.mayReport())) {
        if (!ok) this.env.status({ ready: false, title: tid, copy: 'unknown' })
        else {
          this.env.copies(tid, list!)
          if (st2.host) this.decide(st2, c)
          this.match(st2, c)
        }
      }
      this.env.onChange()
      if (ok) this.gather(c, gen, type, tid, code)
    })
  }

  private stopGathering() {
    this.gatherCtl?.abort()
    this.gatherCtl = null
    if (this.gatherTimer !== null) clearTimeout(this.gatherTimer)
    this.gatherTimer = null
  }

  /** While this home's add-ons are still answering: asked again (held until one more has), and what came is
   * told to the room (when its files changed), picked from again (the host, until Start) and matched again
   * (a device that had nothing gets the party's file when it comes). One ask at a time; three failures in a
   * row, none left answering, another check or the party's end stop it. */
  private gather(c: Check, gen: number, type: string, tid: string, code: string) {
    const token = text(c.play?.linksToken)
    const pending = pendingOf(c.play)
    if (!token || pending <= 0 || gen !== this.gen || this.check !== c) return
    this.stopGathering()
    const ctl = new AbortController()
    this.gatherCtl = ctl
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, fail) => { timer = setTimeout(() => { ctl.abort(); fail(new Error('timeout')) }, AGAIN_MS) })
    Promise.race([this.env.lookup(type, tid, ctl.signal, { token, pending }), timeout]).then(p => p, () => null).then(next => {
      clearTimeout(timer)
      if (this.gatherCtl !== ctl || gen !== this.gen || this.check !== c) return
      this.gatherCtl = null
      if (!next || typeof next !== 'object' || 'error' in next || !Array.isArray(next.streams)) {
        // (Not the end, a few times in a row: asked again in a moment; then it stops.)
        if (++c.againFailed < AGAIN_TRIES) {
          this.gatherTimer = setTimeout(() => { this.gatherTimer = null; this.gather(c, gen, type, tid, code) }, AGAIN_AFTER_FAIL_MS)
        }
        return
      }
      c.againFailed = 0
      c.play = merged(c.play, next)
      const facts = this.env.facts()
      const all = candidates(c.play, facts)
      c.empty = nothingUsable(c.play, facts)
      c.unplayable = !all.some(x => x.usable) && all.some(x => x.tvUsable)
      const st = this.env.state()
      // (A party already started with this device's player open: the player gathers for itself; the room
      // keeps up quietly, so it's right when the player closes.)
      if (st?.snap?.open && !this.env.mayReport()) return this.gather(c, gen, type, tid, code)
      try { c.copies = copies(code, next, facts) } catch { /* the last ones stand */ }
      try { c.files = files(code, next, facts) } catch { /* the last ones stand */ }
      c.sources = candidates(next, facts).length
      // (Never over a player's own status: only while the room is shown, or nothing plays.)
      if (st && keyOf(st) === c.key && st.ended === null && (this.shown || this.env.mayReport())) {
        if (c.copies) this.env.copies(tid, c.copies)
        if (st.host) this.decide(st, c)
        // (Matched again against the same version: the new files may hold it.)
        c.found = null
        this.match(st, c)
      }
      this.env.onChange()
      this.gather(c, gen, type, tid, code)
    })
  }

  /** This browser's file in the party's version (worked out here, nothing fetched), said to the room when
   * it changes; nothing usable at all is "none" at once, whatever the version. */
  private match(st: State, c: Check) {
    const snap = st.snap
    if (!c.play || !snap) return
    const tid = tidOf(st)!
    const p = snap.pick ? JSON.stringify(snap.pick) : null
    if (c.found && c.foundFor === p) return
    const pick = pickOf(snap.pick)
    const pending = pendingOf(c.play)
    // (Nothing yet, add-ons still answering: still checking, not "none".)
    c.found = c.empty && pending > 0 ? null
      : c.empty ? { link: null, copy: 'none', sources: c.sources, quality: '', size: 0, unplayable: c.unplayable }
      : pick ? member(st.code, c.play, pick, this.env.facts()) : null
    c.foundFor = p
    if (c.found) this.checkDoneAt = this.env.now()
    // ("waiting": its copies told, the party's version not picked yet. "more": add-ons still answering.)
    const status: Json = { ready: false, title: tid, copy: c.found?.copy ?? (c.empty ? 'checking' : 'waiting') }
    if (c.found?.quality) status.q = c.found.quality
    if (pending > 0) status.more = pending
    this.env.status(status)
  }

  /** The host: the party's version, from everyone's copies (this browser's from its own check), until
   * Start; sent to the room when it changes. Never when this browser has nothing to play: the room says so. */
  private decide(st: State, c: Check) {
    const snap = st.snap
    if (!snap || !c.play || !st.host || snap.open || snap.started || c.empty) return
    const tid = tidOf(st)!
    // (A new title or a Start on its way to the relay: a version for the old one would undo it.)
    const pend = this.env.pendingTitle()
    if (this.startingFor === tid || (pend && text(pend.id) !== tid)) return
    this.adopt(st, tid)
    // (This browser's own files, all of them (not only those that fit in its message), with what it keeps to
    // itself; the others' as they said them.)
    const local = new Map<string, Local>(c.files.flatMap(([f, l]) => f.ids.map(id => [id, l] as [string, Local])))
    const homes: Home[] = [{ id: st.me ?? '', host: true, files: c.files.map(([f]) => f) },
      ...st.members.filter(m => m.here && m.id !== st.me).flatMap(m => {
        const cp = m.copies && m.copies.title === tid ? m.copies : null
        return cp ? [{ id: m.id, host: false, files: copiesOf(cp.list) }] : []
      })]
    const want = wanted(c.play), orig = original(c.play)
    // (The host's quality: its own first after how many homes have it; "best": the sharpest.)
    const quality = text(c.play.quality)
    const key = `${st.code}|t|${tid}`
    // (The room's version from before this page saw it: the choices that give it, so it stays as it is.)
    if (this.seed?.key === key) {
      const seed = this.seed
      this.seed = null
      const said = text(pickOf(JSON.parse(seed.text))?.language)
      const tries: [string | null, boolean][] = [[null, false], [said, false], [null, true], [said, true]]
      const hit = tries.find(([l, own]) => { const v = version(homes, local, l, want, orig, own, quality); return !!v && samePick(pickJson(v.pick), JSON.parse(seed.text)) })
      ;[choices.partyLanguage, choices.hostsOwn] = hit ?? [said, false]
    }
    const v = version(homes, local, choices.partyLanguage, want, orig, choices.hostsOwn, quality)
    this.version = v
    this.versionFor = tid
    const mine = version(homes, local, choices.partyLanguage, want, orig, true, quality), most = version(homes, local, choices.partyLanguage, want, orig, false, quality)
    this.ownDiffers = JSON.stringify(mine && pickJson(mine.pick)) !== JSON.stringify(most && pickJson(most.pick))
    // (Nobody's files can be told apart (plugin streams, say): no party file; each plays its own.)
    const pick = pickJson(v?.pick ?? { files: [], torrent: '', quality: '', size: 0, lengthMs: 0, language: '', original: orig ?? '' })
    const t = JSON.stringify(pick)
    // (The room's pick already (each file's ids in another order is no change): nothing to send.)
    if (t === (snap.pick ? JSON.stringify(snap.pick) : null) || (snap.pick && samePick(pick, snap.pick))) return
    // (Sent again if the room still hasn't got it a while later: a command dropped on a dead link.)
    const now = this.env.now()
    if (this.decided?.key === key && JSON.stringify(this.decided.pick) === t && now - this.decidedAt < RESEND_MS) return
    if (st.link !== 'connected') return
    this.decided = { key, pick }
    this.decidedAt = now
    this.env.command({ title: snap.title, pick, playing: false, pos: snap.pos, open: false })
  }

  /** The host picks the party's language. */
  setLanguage(code: string) {
    choices.partyLanguage = code
    this.keep(choices.chosenFor)
    this.again()
  }
  /** "Match my copy" / "Match most TVs". */
  toggleOwn() {
    choices.hostsOwn = !choices.hostsOwn
    this.keep(choices.chosenFor)
    this.again()
  }
  private again() {
    const st = this.env.state(), c = this.check
    if (st && c && c.key === keyOf(st)) this.decide(st, c)
    this.env.onChange()
  }

  /** The host's Start: everyone's player opens the title (the party's version locked from now). */
  start(st: State): boolean {
    const snap = st.snap
    if (!snap || !st.host) return false
    this.follow(st)
    const tid = tidOf(st)!
    // (The version this browser just picked: its own command may not have come back from the relay yet.)
    const pick = this.decided?.key === `${st.code}|t|${tid}` ? this.decided.pick : snap.pick
    this.startingFor = tid
    return this.env.command({ title: snap.title, pick, playing: false, pos: snap.pos, open: true })
  }

  /** This browser's copies worked out again with its facts as they are now (a kind of file found readable
   * here, or not): said to the room when they changed, and its own match with them. */
  refreshCopies(st: State) {
    const c = this.check
    if (!c || !c.play || c.key !== keyOf(st) || st.ended !== null) return
    const facts = this.env.facts()
    let list: string[], mine: [FileInfo, Local][]
    try { list = copies(st.code, c.play, facts); mine = files(st.code, c.play, facts) } catch { return }
    if (JSON.stringify(list) === JSON.stringify(c.copies) && JSON.stringify(mine) === JSON.stringify(c.files)) return
    c.copies = list
    c.files = mine
    c.found = null
    const tid = tidOf(st)!
    this.env.copies(tid, list)
    if (this.shown || this.env.mayReport()) this.match(st, c)
    this.env.onChange()
  }

  /** This browser's check of [tid] in the party now: the server's answer and the file it found (for the
   * party's player, which opens that file first from that same answer). */
  answerFor(st: State, tid: string): { play: PlayAnswer; link: string | null } | null {
    const c = this.check
    if (!c || !c.play || c.key !== `${st.code}|t|${tid}`) return null
    return { play: c.play, link: c.found?.link ?? null }
  }

  /** The quality this profile wants, as its check's answer says it ("1080p", "best"; "": not said). */
  wantQuality(): string { return text(this.check?.play?.quality) ?? '' }

  /** The languages the homes have (for the Language button), for the room's title. */
  languagesFor(st: State): Map<string, number> | null {
    return this.version && this.versionFor === tidOf(st) ? this.version.languages : null
  }
}
