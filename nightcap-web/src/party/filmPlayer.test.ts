import { describe, expect, it } from 'vitest'
import type { State } from './client'
import { FilmPlayer, OPEN_LEAD_MS, SEEK_QUIET_MS, START_LEAD_MS, WAITING, type PartyLink, type PlayerPort } from './filmPlayer'
import type { Member, Snap } from './wire'

// The film player in a party (the Android TV's PartyPlayer), on a fake video and a fake room, with time
// faked: a video plays at its speed while it plays; a command the host sends comes back from the "relay"
// 40 ms later; the video's own events (pause, play) arrive a moment after the call, as a browser's do.

type Json = Record<string, unknown>
const TITLE = { kind: 'vod', id: 'tt0111161', type: 'movie', name: 'The Shawshank Redemption' }
const OFFSET = 5_000_000
const LEN = 7_200_000

function rig(o: { host: boolean; snap?: Partial<Snap> | null; grid?: number; hidden?: boolean; others?: Member[]; frac?: number; behind?: number; noRate?: boolean }) {
  let now = 0
  const timers: { at: number; f: () => void; id: number }[] = []
  let ids = 0
  const events: (() => void)[] = []
  const env = {
    setTimeout: (f: () => void, ms: number) => { const id = ++ids; timers.push({ at: now + Math.max(0, ms), f, id }); return id },
    clearTimeout: (id: unknown) => { const i = timers.findIndex(t => t.id === id); if (i >= 0) timers.splice(i, 1) },
    mono: () => now,
    hidden: () => hidden,
  }
  let hidden = o.hidden ?? false
  const refuse: ('pauseFirst' | 'pauseLate' | 'never' | 'viewerPause')[] = []
  /** A play()'s answer, given at once when it comes (the rig's time runs without microtasks). */
  const settler = () => {
    let state: boolean | null = null
    let error: unknown = null
    const waiting: [(() => void) | undefined, ((e: unknown) => void) | undefined][] = []
    return {
      then(ok?: () => void, no?: (e: unknown) => void) { if (state === null) waiting.push([ok, no]); else state ? ok?.() : no?.(error); return undefined as unknown as PromiseLike<never> },
      settle(ok: boolean, name = 'NotAllowedError') { state = ok; error = { name }; waiting.forEach(([a, b]) => (ok ? a?.() : b?.(error))) },
    } as PromiseLike<void> & { settle(ok: boolean, name?: string): void }
  }
  const video = { t: 0, playing: false, rate: 1, muted: false, buffering: false, seeks: [] as number[], plays: 0, pauses: 0, rateAsked: 0 }
  const notes: string[] = []
  let fp: FilmPlayer
  const port: PlayerPort = {
    timeMs: () => Math.round(video.t),
    lengthMs: () => LEN,
    isPlaying: () => video.playing,
    buffering: () => video.buffering,
    play: () => {
      const answer = settler()
      if (video.playing) { answer.settle(true); return answer }
      video.plays++
      const how = refuse.shift()
      // (A browser refusing it with sound, as WebKit may say it: "play", "pause", then the page's muted try
      // plays it; the play() answered once that's played. Or "pause" said only after the answer. Or refused
      // even muted: no play at all, the answer a refusal.)
      if (how === 'pauseFirst') {
        video.playing = true
        events.push(() => { fp.played(); video.playing = false; fp.paused(false); video.playing = true; video.muted = true; fp.played(); fp.playing(); answer.settle(true) })
      } else if (how === 'pauseLate') {
        video.playing = true
        events.push(() => { fp.played(); video.muted = true; fp.playing(); answer.settle(true); fp.paused(false) })
      } else if (how === 'viewerPause') {
        // (The viewer's device pauses it before the play is answered: the browser cuts the play short.)
        video.playing = true
        events.push(() => { fp.played(); video.playing = false; fp.paused(false); answer.settle(false, 'AbortError') })
      } else if (how === 'never') {
        events.push(() => { fp.blocked(); answer.settle(false) })
      } else {
        video.playing = true
        events.push(() => { fp.played(); fp.playing(); answer.settle(true) })
      }
      return answer
    },
    pause: () => { if (video.playing) { video.playing = false; video.pauses++; events.push(() => fp.paused(false)) } },
    seekTo: ms => { video.t = o.grid ? Math.ceil(ms / o.grid) * o.grid : ms; video.seeks.push(ms) },
    setRate: r => { if (!o.noRate) video.rate = r; else video.rateAsked++ },
    ...(o.noRate ? { canRate: () => false } : {}),
    setMuted: m => { video.muted = m },
    note: t => { notes.push(t) },
    title: () => TITLE,
    otherTitle: () => { notes.push('<closed>') },
  }
  const me: Member = { id: 'me', name: o.host ? 'Host' : 'Guest', host: o.host, here: true, status: null, avatar: null, copies: null }
  const hostM: Member = { id: 'h', name: 'Sam', host: true, here: true, status: null, avatar: null, copies: null }
  let n = 1
  const snapOf = (s: Partial<Snap>): Snap => ({ n: ++n, title: TITLE, pick: null, playing: false, pos: 0, at: 0, open: true, started: false, stall: false,
    jumpWait: 6000, countdown: 3000, seq: null, ...s })
  const st: { v: State } = { v: { code: '123456', host: o.host, link: 'connected', me: 'me', members: o.host ? [me, ...(o.others ?? [])] : [hostM, me, ...(o.others ?? [])],
    snap: o.snap === null ? null : snapOf(o.snap ?? {}), hostHere: true, ended: null } }
  const listeners = new Set<() => void>()
  const tell = () => listeners.forEach(l => l())
  const sent: Json[] = []
  const statuses: Json[] = []
  let started: string | null = o.snap?.started ? TITLE.id : null
  const link: PartyLink = {
    state: () => st.v,
    relayNow: () => now + OFFSET + (o.frac ?? 0),
    command: c => {
      sent.push(c)
      if (!c.open) started = null
      const snap = snapOf({ title: c.title, pick: c.pick, playing: c.playing, pos: Math.max(0, Math.round(c.pos)), at: Math.round(c.at), open: c.open,
        stall: !!c.stall, started: c.open && started === c.title.id })
      env.setTimeout(() => { st.v = { ...st.v, snap }; tell() }, 40)
      return true
    },
    status: s => { if (JSON.stringify(s) !== JSON.stringify(statuses[statuses.length - 1])) statuses.push(s) },
    startedTitle: () => started,
    setStarted: id => { started = id },
    droppedCmds: () => 0,
    timings: () => ({ jumpWaitMs: 6000, countdownMs: 3000, stallWaitMs: 20000, behindMs: o.behind ?? 3000 }),
    subscribe: l => { listeners.add(l); return () => listeners.delete(l) },
    log: t => { logs.push(t) },
  }
  const logs: string[] = []
  fp = new FilmPlayer(port, link, env)
  /** Time goes on (in 10 ms steps): the video plays, timers fire, events arrive. */
  function run(ms: number) {
    const end = now + ms
    while (now < end) {
      while (events.length) events.shift()!()
      timers.sort((a, b) => a.at - b.at || a.id - b.id)
      const due = timers.find(t => t.at <= now)
      if (due) { timers.splice(timers.indexOf(due), 1); due.f(); continue }
      const step = Math.min(10, end - now)
      now += step
      if (video.playing && !video.buffering) video.t = Math.min(LEN, video.t + step * video.rate)
    }
    while (events.length) events.shift()!()
  }
  /** The room's command, as if the host sent it (a guest's view). */
  function hostSends(s: Partial<Snap>) { st.v = { ...st.v, snap: snapOf(s) }; tell() }
  /** A file opened at the party's spot and its first picture up. */
  function open() {
    fp.begin()
    fp.opening()
    const at = fp.openAt()
    if (at !== null) video.t = at
    fp.firstPicture()
  }
  /** The film's distance from where the party is now (ms; positive: ahead). */
  const gap = () => { const s = st.v.snap!; return Math.round(video.t) - (s.playing ? s.pos + (now + OFFSET - s.at) : s.pos) }
  /** The page frozen [ms]: no timers, the video standing still, the clocks going on. */
  const freeze = (ms: number) => { now += ms }
  return { fp, video, notes, sent, statuses, logs, run, hostSends, open, gap, freeze, refuseNextPlay: (how: 'pauseFirst' | 'pauseLate' | 'never' | 'viewerPause' = 'pauseFirst') => { refuse.push(how) }, relay: () => now + OFFSET, st, setHidden: (h: boolean) => { hidden = h },
    started: () => started, setLink: (l: State['link']) => { st.v = { ...st.v, link: l } } }
}

describe('the film in step', () => {
  it('a guest opening into a playing party: from 6 s ahead, held on its first picture, then plays in step', () => {
    const r = rig({ host: false, snap: { playing: true, pos: 600_000, at: OFFSET - 10_000, started: true } })
    r.open()
    expect(r.video.t).toBe(600_000 + 10_000 + OPEN_LEAD_MS)
    expect(r.video.playing).toBe(false)
    expect(r.fp.countdown()).toBeNull() // (a late join: no 3-2-1)
    r.run(10_000)
    expect(r.video.playing).toBe(true)
    expect(Math.abs(r.gap())).toBeLessThan(50)
    expect(r.notes).toEqual([])
    expect(r.video.seeks).toEqual([]) // (waited in place, never a jump)
  })

  it('a held start of 60 s: nothing moves, the card waits, the status says ready', () => {
    const r = rig({ host: false, snap: { playing: false, pos: 0, at: OFFSET } })
    r.open()
    r.run(60_000)
    expect(r.video.playing).toBe(false)
    expect(r.video.plays).toBe(0)
    expect(r.video.seeks).toEqual([])
    expect(r.fp.countdown()).toBe(WAITING)
    expect(r.statuses[r.statuses.length - 1]).toEqual({ ready: true, title: TITLE.id })
    // (The host starts: 3-2-1, then everyone plays.)
    r.hostSends({ playing: true, pos: 0, at: r.relay() + 3000 })
    r.run(500)
    expect(r.fp.countdown()).toBeGreaterThan(2000)
    r.run(3000)
    expect(r.video.playing).toBe(true)
    expect(r.fp.countdown()).toBeNull()
    expect(r.started()).toBe(TITLE.id)
  })

  it('the host’s first start: waits for everyone ready (at most 10 s), then 3-2-1 with started set', () => {
    const guest: Member = { id: 'g', name: 'Leo', host: false, here: true, status: { ready: false, title: TITLE.id, copy: 'exact' }, avatar: null, copies: null }
    const r = rig({ host: true, snap: { open: true }, others: [guest] })
    r.open()
    r.run(5_000)
    expect(r.sent).toEqual([])
    r.run(5_100)
    expect(r.sent.length).toBe(1)
    const c = r.sent[0]
    expect(c.playing).toBe(true)
    expect(r.started()).toBe(TITLE.id)
    r.run(3_100)
    expect(r.video.playing).toBe(true)
  })

  it('the host keeps to its own commands: start, pause and play, a jump (each check logs where it should be and is)', () => {
    const r = rig({ host: true, snap: { open: true } })
    r.open()
    r.run(10_200)
    const gaps = () => r.logs.slice(-3).map(l => Number(/gap (-?\d+)/.exec(l)![1]))
    // (Started at its command's "at", from its spot: never ahead of it.)
    r.run(20_000)
    expect(r.logs.at(-1)).toMatch(/^host want \d+ here \d+ gap -?\d+ playing rate 1$/)
    for (const g of gaps()) expect(Math.abs(g)).toBeLessThanOrEqual(20)
    r.fp.intent({ kind: 'toggle' })
    r.run(5_000)
    r.fp.intent({ kind: 'toggle' })
    // (Held at the paused spot until the play's "at", 1.5 s on, then on from there.)
    r.run(1_000)
    expect(r.video.playing).toBe(false)
    r.run(15_000)
    for (const g of gaps()) expect(Math.abs(g)).toBeLessThanOrEqual(20)
    r.fp.seek(r.video.t + 10_000)
    r.video.t += 10_000
    r.run(20_000)
    for (const g of gaps()) expect(Math.abs(g)).toBeLessThanOrEqual(20)
    expect(r.sent.map(c => c.playing)).toEqual([true, false, true, true])
  })

  it('a landed seek on a 4 s grid settles in one line-up', () => {
    const r = rig({ host: false, grid: 4_000, snap: { playing: true, pos: 100_000, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    expect(Math.abs(r.gap())).toBeLessThan(50)
    // (The host jumps while playing: everyone lands 6 s ahead and starts together.)
    r.hostSends({ playing: true, pos: 1_000_123, at: r.relay() + 6_000, started: true })
    r.run(20_000)
    expect(r.video.seeks.length).toBe(1)
    expect(r.video.playing).toBe(true)
    expect(Math.abs(r.gap())).toBeLessThan(60)
  })

  it('a member’s video paused by the device (headphones out, Safari picture-in-picture): kept paused, said on its seat; play lines up', () => {
    const r = rig({ host: false, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(8_000)
    r.video.playing = false
    r.fp.paused(false)
    r.run(20_000)
    expect(r.video.playing).toBe(false)
    expect(r.fp.pausedByMe).toBe(true)
    expect(r.notes.some(n => /just for you/.test(n))).toBe(false)
    expect(r.statuses[r.statuses.length - 1]).toMatchObject({ paused: true })
    // (Its next play (a press, or picture-in-picture's Play) is back with the party, not at an own pace.)
    r.video.playing = true
    r.fp.played()
    r.run(10_000)
    expect(r.video.playing).toBe(true)
    expect(r.fp.ownPaceMs).toBe(null)
    expect(Math.abs(r.gap())).toBeLessThan(50)
    expect(r.sent).toEqual([])
  })

  it('the host’s video paused by the device while shown: the host paused the party (no stall, no resume by itself)', () => {
    const r = rig({ host: true, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    r.video.playing = false
    r.fp.paused(false)
    r.run(100)
    expect(r.sent.length).toBe(1)
    expect(r.sent[0]).toMatchObject({ playing: false, open: true, stall: false })
    expect(Math.abs((r.sent[0].pos as number) - r.video.t)).toBeLessThan(50)
    r.run(60_000)
    expect(r.video.playing).toBe(false)
    expect(r.sent.length).toBe(1)
    // (Its press plays everyone on.)
    r.fp.intent({ kind: 'play' })
    expect(r.sent[1]).toMatchObject({ playing: true })
    r.run(3_000)
    expect(r.video.playing).toBe(true)
    // (Again and again: never a stall, whatever the count.)
    for (let i = 0; i < 3; i++) { r.video.playing = false; r.fp.paused(false); r.run(5_000); r.fp.intent({ kind: 'play' }); r.run(5_000) }
    expect(r.sent.some(c => c.stall === true)).toBe(false)
  })

  it('the host’s video paused by itself while hidden: nothing sent, the party plays on; lines up when shown', () => {
    const r = rig({ host: true, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    r.setHidden(true)
    r.video.playing = false
    r.fp.paused(false)
    r.run(120_000)
    expect(r.sent).toEqual([])
    expect(r.video.playing).toBe(false)
    r.setHidden(false)
    r.fp.wake()
    r.run(10_000)
    expect(r.video.playing).toBe(true)
    expect(Math.abs(r.gap())).toBeLessThan(50)
    expect(r.sent).toEqual([])
  })

  it('the host’s device falls behind (its stream runs dry): everyone held, then on together once it caught up', () => {
    // (A browser's clock reads in fractions of a ms: the stall's own command is still recognised.)
    const r = rig({ host: true, frac: 0.4, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    r.video.buffering = true
    r.run(8_000)
    const stall = r.sent.find(c => c.stall === true)
    expect(stall).toMatchObject({ playing: false, open: true })
    expect(r.notes).toContain('Your browser fell behind. Paused everyone for a moment.')
    r.video.buffering = false
    r.run(12_000)
    const on = r.sent[r.sent.length - 1]
    expect(on).toMatchObject({ playing: true })
    expect(r.sent.indexOf(on)).toBeGreaterThan(r.sent.indexOf(stall!))
    r.run(5_000)
    expect(r.video.playing).toBe(true)
    expect(Math.abs(r.gap())).toBeLessThan(60)
  })

  it('the end of the file is the end: no stall, nothing followed', () => {
    const r = rig({ host: true, snap: { playing: true, pos: LEN - 3_000, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    r.fp.paused(true)
    r.run(30_000)
    expect(r.sent).toEqual([])
  })

  it('a stray play, speed or jump is put back, and nothing is sent', () => {
    const r = rig({ host: true, snap: { playing: false, pos: 50_000, at: OFFSET, started: true } })
    r.open()
    r.run(3_000)
    // (Played by something else while the party is paused.)
    r.video.playing = true
    r.fp.played()
    expect(r.video.playing).toBe(false)
    // (Its speed changed by itself.)
    r.video.rate = 2
    r.fp.rateChanged(2)
    expect(r.video.rate).toBe(1)
    // (A jump of a minute by itself: moved back at the next check.)
    r.run(2_000)
    r.video.t = 110_000
    r.fp.sought(50_000, 110_000)
    r.run(2_500)
    expect(r.video.t).toBe(50_000)
    expect(r.sent).toEqual([])
  })

  it('a playing party: a stray jump lines up again', () => {
    const r = rig({ host: false, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    r.video.t += 60_000
    r.fp.sought(r.video.t - 60_000, r.video.t)
    r.run(10_000)
    expect(Math.abs(r.gap())).toBeLessThan(50)
    expect(r.sent).toEqual([])
  })

  it('the host’s scrub is sent once, when it goes quiet', () => {
    const r = rig({ host: true, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(5_000)
    for (let i = 0; i < 6; i++) { r.fp.intent({ kind: 'seekBy', ms: 10_000 }); r.run(200) }
    expect(r.sent).toEqual([])
    r.run(SEEK_QUIET_MS)
    expect(r.sent.length).toBe(1)
    expect(r.sent[0]).toMatchObject({ playing: true })
    expect(Math.abs((r.sent[0].pos as number) - (5_000 + 60_000))).toBeLessThan(1_500)
    r.run(8_000)
    expect(r.video.playing).toBe(true)
    expect(Math.abs(r.gap())).toBeLessThan(50)
  })

  it('a member may only go back: ahead is refused, behind is their own pace', () => {
    const r = rig({ host: false, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    expect(r.fp.seek(r.video.t + 30_000)).toBe(false)
    expect(r.notes).toContain('The host controls playback')
    expect(r.fp.seek(r.video.t - 20_000)).toBe(true)
    expect(r.fp.ownPaceMs).toBeGreaterThan(19_000)
  })

  it('a member’s own pause: just for them; play is their own pace; Catch up back in step', () => {
    const r = rig({ host: false, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    r.fp.intent({ kind: 'pause' })
    expect(r.fp.pausedByMe).toBe(true)
    expect(r.notes).toContain('Paused just for you. The party plays on: Catch up from the party.')
    r.run(8_000)
    expect(r.statuses[r.statuses.length - 1]).toMatchObject({ paused: true })
    r.fp.intent({ kind: 'play' })
    expect(r.fp.ownPaceMs).toBeGreaterThan(7_000)
    r.run(6_000)
    expect(r.gap()).toBeLessThan(-7_000)
    r.fp.intent({ kind: 'catchUp' })
    r.run(10_000)
    expect(Math.abs(r.gap())).toBeLessThan(50)
    expect(r.sent).toEqual([])
  })

  it('a slow member falls behind: caught up by itself (a couple of times), then asked', () => {
    const r = rig({ host: false, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(8_000)
    r.video.buffering = true
    r.run(10_000)
    r.video.buffering = false
    r.run(12_000)
    expect(r.notes).toContain('Catching up with the party…')
    expect(Math.abs(r.gap())).toBeLessThan(50)
  })

  it('the host’s player closing during its 3-2-1 takes the start back', () => {
    const r = rig({ host: true, snap: { open: true } })
    r.open()
    r.run(1_000)
    expect(r.sent.length).toBe(1)
    r.fp.end(true)
    expect(r.sent[1]).toMatchObject({ open: false, playing: false })
  })

  it('the player closing, still in the party: the room is told it isn’t watching (Away)', () => {
    const r = rig({ host: false, snap: { open: true } })
    r.open()
    r.run(2_000)
    expect(r.statuses[r.statuses.length - 1].watching).toBeUndefined()
    r.fp.end(true)
    expect(r.statuses[r.statuses.length - 1]).toMatchObject({ ready: false, watching: false })
  })

  it('a member: the host takes its start back → the player closes', () => {
    const r = rig({ host: false, snap: { open: true } })
    r.open()
    r.run(2_000)
    r.hostSends({ open: false })
    r.run(100)
    expect(r.notes).toContain('<closed>')
  })

  it('the browser wouldn’t play even muted: not ready; the viewer’s click lines it up', () => {
    const r = rig({ host: false, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.fp.blocked()
    expect(r.statuses[r.statuses.length - 1]).toMatchObject({ ready: false })
    r.video.playing = true // (the click's own play)
    r.fp.unblocked()
    expect(r.statuses[r.statuses.length - 1]).toMatchObject({ ready: true })
    r.run(8_000)
    expect(r.video.playing).toBe(true)
    expect(Math.abs(r.gap())).toBeLessThan(50)
  })

  it('the party ends: the film plays on alone, with the ended words', () => {
    const r = rig({ host: false, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    r.st.v = { ...r.st.v, ended: 'host' }
    r.hostSends({ playing: true, pos: 0, at: OFFSET, started: true })
    expect(r.notes).toContain('Sam ended the party. You keep watching on your own.')
    expect(r.video.playing).toBe(true)
  })

  it('no clock yet: a press says so', () => {
    const r = rig({ host: true, snap: { open: true } })
    ;(r as unknown as { fp: { party: PartyLink } }).fp.party.relayNow = () => null
    r.fp.intent({ kind: 'toggle' })
    expect(r.notes).toContain('Connecting to the party…')
  })

  it('a nudge: small by speed, big by a line-up', () => {
    const r = rig({ host: false, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    r.fp.intent({ kind: 'nudge', ms: 1_000 })
    r.run(30_000)
    expect(Math.abs(r.gap() - 1_000)).toBeLessThan(200)
    r.fp.intent({ kind: 'nudge', ms: 5_000 })
    r.run(10_000)
    expect(Math.abs(r.gap() - 6_000)).toBeLessThan(60)
    expect(r.fp.nudgeMs).toBe(6_000)
  })

  it('the host’s laptop slept 10 min while playing: it lines up with the party, never holds everyone back', () => {
    const r = rig({ host: true, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(700_000)
    r.video.t -= 600_000 // (its video stood still while the party played on)
    r.run(40_000)
    expect(r.sent.some(c => c.stall === true)).toBe(false)
    expect(r.sent).toEqual([])
    expect(r.video.playing).toBe(true)
    expect(Math.abs(r.gap())).toBeLessThan(60)
  })

  it('after a sleep (the clock measured again) or the page shown again: the clock first, then a line-up', () => {
    const r = rig({ host: true, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    const link = (r.fp as unknown as { party: PartyLink }).party
    const real = link.relayNow
    link.relayNow = () => null
    r.video.t -= 8_000 // (8 s behind: within the "a slow moment" range, still not a stall after a sleep)
    r.run(4_000)
    link.relayNow = real
    r.fp.wake()
    r.run(10_000)
    expect(r.sent.some(c => c.stall === true)).toBe(false)
    expect(Math.abs(r.gap())).toBeLessThan(60)
  })

  it('a frozen tab (its checks far apart): lined up on the next check', () => {
    const r = rig({ host: false, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    r.freeze(40_000)
    expect(r.gap()).toBeLessThan(-39_000)
    r.run(12_000)
    expect(Math.abs(r.gap())).toBeLessThan(60)
  })

  it('the party over: presses and media keys do nothing of the party’s; openAt is the player’s own', () => {
    for (const host of [false, true]) {
      const r = rig({ host, snap: { playing: false, pos: 100_000, at: OFFSET, started: true } })
      r.open()
      r.run(5_000)
      r.st.v = { ...r.st.v, ended: 'host' }
      r.hostSends({ playing: false, pos: 100_000, at: OFFSET, started: true })
      const sent = r.sent.length, notes = r.notes.length
      r.fp.intent({ kind: 'play' })
      r.fp.intent({ kind: 'seekBy', ms: 10_000 })
      r.run(3_000)
      expect(r.sent.length).toBe(sent)
      expect(r.notes.length).toBe(notes)
      expect(r.fp.openAt()).toBe(null)
    }
  })

  it('a hidden tab’s video paused by the browser: a press (or picture-in-picture’s Play) lines it up at once', () => {
    const r = rig({ host: false, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    r.setHidden(true)
    r.video.playing = false
    r.fp.paused(false)
    r.run(5_000)
    r.fp.intent({ kind: 'play' })
    r.run(10_000)
    expect(r.video.playing).toBe(true)
    expect(Math.abs(r.gap())).toBeLessThan(60)
    expect(r.notes.some(n => /Starting with the party/.test(n))).toBe(false)
  })

  it('a pause the party made near the end is counted before the end check; a late "playing" doesn’t forget it', () => {
    const r = rig({ host: false, snap: { playing: true, pos: LEN - 20_000, at: OFFSET, started: true } })
    r.open()
    r.run(8_000)
    // (The party pauses it; its "playing" event, queued before, comes after the pause.)
    r.hostSends({ playing: false, pos: LEN - 5_000, at: r.relay(), started: true })
    r.run(5)
    r.fp.playing()
    r.run(2_000)
    expect(r.video.playing).toBe(false)
    // (Then the device pauses it by itself: still the viewer's.)
    r.hostSends({ playing: true, pos: LEN - 60_000, at: r.relay(), started: true })
    r.run(10_000)
    r.video.playing = false
    r.fp.paused(false)
    expect(r.fp.pausedByMe).toBe(true)
  })

  it('connected again (a reconnect, another tab giving the party back): its seat said afresh', () => {
    const r = rig({ host: false, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    const n = r.statuses.length
    r.setLink('reconnecting')
    r.hostSends({ playing: true, pos: 0, at: OFFSET, started: true })
    r.statuses.length = 0
    r.setLink('connected')
    r.hostSends({ playing: true, pos: 0, at: OFFSET, started: true })
    expect(n).toBeGreaterThan(0)
    expect(r.statuses.length).toBe(1)
    expect(r.statuses[0]).toMatchObject({ ready: true })
  })

  it('the browser refusing the party’s play (WebKit’s "pause"): never the host pausing the party', () => {
    const r = rig({ host: true, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.refuseNextPlay()
    r.open()
    r.run(10_000)
    expect(r.sent).toEqual([])
    expect(r.video.playing).toBe(true)
    expect(Math.abs(r.gap())).toBeLessThan(60)
  })

  it('back to the tab during a small correction by speed: no pause; after a long time away: a re-sync', () => {
    const r = rig({ host: false, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(30_000)
    r.video.t += 900
    r.run(4_100)
    const pauses = r.video.pauses
    r.fp.hid()
    r.run(2_000)
    r.fp.wake()
    r.run(100)
    expect(r.video.pauses).toBe(pauses)
    expect(r.video.playing).toBe(true)
    // (Away 30 s with the film 5 s off: lined up on return.)
    r.fp.hid()
    r.video.t -= 5_000
    r.freeze(30_000)
    r.fp.wake()
    r.run(10_000)
    expect(Math.abs(r.gap())).toBeLessThan(60)
  })

  it('the host’s device pause during a stall: a plain pause at everyone’s spot, nothing resumes by itself', () => {
    const r = rig({ host: true, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    r.video.buffering = true
    r.run(8_000)
    const stall = r.sent.find(c => c.stall === true)!
    r.video.buffering = false
    r.video.playing = false
    r.fp.paused(false)
    r.run(30_000)
    const last = r.sent[r.sent.length - 1]
    expect(last).toMatchObject({ playing: false, stall: false, pos: stall.pos })
    expect(r.video.playing).toBe(false)
  })

  it('the host’s device pause, then picture-in-picture’s Play (a play not from the page): the host plays the party on', () => {
    const r = rig({ host: true, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    r.video.playing = false
    r.fp.paused(false)
    r.run(3_000)
    r.video.playing = true
    r.fp.played()
    r.run(5_000)
    expect(r.sent[r.sent.length - 1]).toMatchObject({ playing: true })
    expect(r.video.playing).toBe(true)
    expect(Math.abs(r.gap())).toBeLessThan(60)
  })

  it('a member’s device pause, then a jump back: kept as their own pace on play (as on a TV)', () => {
    const r = rig({ host: false, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(60_000)
    r.video.playing = false
    r.fp.paused(false)
    expect(r.fp.pausedByDevice).toBe(true)
    r.run(1_000)
    r.fp.intent({ kind: 'seekBy', ms: -20_000 })
    r.run(1_000)
    expect(r.fp.pausedByDevice).toBe(false)
    r.fp.intent({ kind: 'play' })
    r.run(10_000)
    expect(r.fp.ownPaceMs).toBeGreaterThan(19_000)
    expect(r.gap()).toBeLessThan(-19_000)
  })

  it('the host’s device pause while the clock is measured again (a wake): sent once it’s back, not undone', () => {
    const r = rig({ host: true, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    const link = (r.fp as unknown as { party: PartyLink }).party
    const real = link.relayNow
    link.relayNow = () => null
    r.video.playing = false
    r.fp.paused(false)
    r.run(3_000)
    link.relayNow = real
    r.run(5_000)
    expect(r.sent[r.sent.length - 1]).toMatchObject({ playing: false })
    expect(r.video.playing).toBe(false)
  })

  it('the browser refusing the party’s play, said after its answer: still not a pause', () => {
    const r = rig({ host: true, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.refuseNextPlay('pauseLate')
    r.open()
    r.run(10_000)
    expect(r.sent).toEqual([])
    expect(r.video.playing).toBe(true)
  })

  it('refused even muted: it waits for a click, nothing sent', () => {
    const r = rig({ host: true, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.refuseNextPlay('never')
    r.open()
    r.run(10_000)
    expect(r.sent).toEqual([])
    expect(r.fp.isBlocked).toBe(true)
    expect(r.statuses[r.statuses.length - 1]).toMatchObject({ ready: false })
  })

  it('a real device pause half a second after a start is a real pause (the seat says so; the host’s Play works)', () => {
    for (const host of [false, true]) {
      const r = rig({ host, snap: { playing: false, pos: 0, at: OFFSET, started: true } })
      r.open()
      r.run(5_000)
      if (host) r.fp.intent({ kind: 'play' }); else r.hostSends({ playing: true, pos: 0, at: r.relay() + 1_500, started: true })
      let t = 0
      while (!r.video.playing && t < 5_000) { r.run(10); t += 10 }
      r.run(500)
      r.video.playing = false
      r.fp.paused(false)
      r.run(60_000)
      expect(r.video.playing).toBe(false)
      if (host) expect(r.sent[r.sent.length - 1]).toMatchObject({ playing: false })
      else expect(r.statuses[r.statuses.length - 1]).toMatchObject({ paused: true })
      r.fp.intent({ kind: 'play' })
      r.run(10_000)
      expect(r.video.playing).toBe(true)
      expect(Math.abs(r.gap())).toBeLessThan(60)
    }
  })

  it('a device pause while the party’s play is still unanswered, then played: the viewer’s pause after all', () => {
    const r = rig({ host: false, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    // (The play answered only once its events are in: a pause between counts once the answer says it played.)
    r.refuseNextPlay('pauseFirst')
    r.open()
    r.run(10_000)
    expect(r.video.playing).toBe(true)
    expect(r.fp.pausedByMe).toBe(false)
  })

  it('the host’s held-back device pause after a sleep is sent at the party’s spot, never its own stale one', () => {
    const r = rig({ host: true, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(700_000)
    const link = (r.fp as unknown as { party: PartyLink }).party
    const real = link.relayNow
    link.relayNow = () => null
    r.video.t -= 600_000
    r.video.playing = false
    r.fp.paused(false)
    r.run(3_000)
    link.relayNow = real
    r.run(5_000)
    const p = r.sent[r.sent.length - 1]
    expect(p).toMatchObject({ playing: false })
    expect(Math.abs((p.pos as number) - 703_000)).toBeLessThan(2_000)
    expect(Math.abs(r.video.t - (p.pos as number))).toBeLessThan(600)
  })

  it('the host a little behind with a "behind" setting under 3 s: caught up by speed, nobody held', () => {
    const r = rig({ host: true, behind: 1_000, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(30_000)
    r.video.t -= 2_000
    r.run(60_000)
    expect(r.sent.some(c => c.stall === true)).toBe(false)
    expect(Math.abs(r.gap())).toBeLessThan(600)
  })

  it('a device pause before the party’s play is answered (the play cut short: AbortError) is the viewer’s', () => {
    for (const host of [false, true]) {
      const r = rig({ host, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
      r.refuseNextPlay('viewerPause')
      r.open()
      r.run(10_000)
      expect(r.video.playing).toBe(false)
      if (host) expect(r.sent[r.sent.length - 1]).toMatchObject({ playing: false })
      else expect(r.fp.pausedByMe).toBe(true)
      r.fp.intent({ kind: 'play' })
      r.run(10_000)
      expect(r.video.playing).toBe(true)
      expect(Math.abs(r.gap())).toBeLessThan(60)
    }
  })

  it('a pause while buffering is still a pause (buffering itself never says "pause")', () => {
    const r = rig({ host: false, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    r.video.buffering = true
    r.video.playing = false
    r.fp.paused(false)
    r.run(5_000)
    expect(r.fp.pausedByMe).toBe(true)
  })

  it('the film paused with no word of it while the party plays (an event lost): planned afresh, never stuck', () => {
    const r = rig({ host: false, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    r.video.playing = false
    r.run(12_000)
    expect(r.video.playing).toBe(true)
    expect(Math.abs(r.gap())).toBeLessThan(60)
  })

  it('the smart way (jumps land on the next keyframe, 4 s apart): every host jump settles in one line-up, no loop', () => {
    for (const host of [true, false]) {
      const r = rig({ host, grid: 4_000, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
      r.open()
      r.run(10_000)
      for (let i = 0; i < 4; i++) {
        const seeks = r.video.seeks.length
        if (host) { r.fp.intent({ kind: 'seekBy', ms: 37_300 }); r.run(SEEK_QUIET_MS) }
        else r.hostSends({ playing: true, pos: r.relay() - OFFSET + 37_300 + 1_234 * i, at: r.relay() + 6_000, started: true })
        r.run(20_000)
        expect(r.video.seeks.length - seeks).toBe(1)
        expect(r.video.playing).toBe(true)
        expect(Math.abs(r.gap())).toBeLessThan(60)
      }
    }
  })

  it('a file opening a little ahead of a playing party is in place (it waits there); far off, or a paused party elsewhere, isn’t', () => {
    const r = rig({ host: false, snap: { playing: true, pos: 100_000, at: OFFSET, started: true } })
    r.open()
    const now = r.relay() - OFFSET + 100_000
    expect(r.fp.opensNear(now + 3_700)).toBe(true)
    expect(r.fp.opensNear(now - 300)).toBe(true)
    expect(r.fp.opensNear(now + 13_000)).toBe(false)
    expect(r.fp.opensNear(now - 2_000)).toBe(false)
    r.hostSends({ playing: false, pos: 50_000, at: r.relay(), started: true })
    expect(r.fp.opensNear(50_200)).toBe(true)
    expect(r.fp.opensNear(53_000)).toBe(false)
  })

  it('a paused party between keyframes: moved once, the landing a little after it accepted (no re-seek every 10 s)', () => {
    for (const startPaused of [true, false]) {
      const r = rig({ host: false, grid: 4_000, snap: startPaused ? { playing: false, pos: 61_000, at: OFFSET, started: true } : { playing: false, pos: 0, at: OFFSET, started: true } })
      r.open()
      r.run(5_000)
      if (!startPaused) r.hostSends({ playing: false, pos: 61_000, at: r.relay(), started: true })
      r.run(60_000)
      expect(r.video.seeks.length).toBeLessThanOrEqual(1)
      r.hostSends({ playing: true, pos: 61_000, at: r.relay() + 1_500, started: true })
      r.run(20_000)
      expect(r.video.playing).toBe(true)
      expect(Math.abs(r.gap())).toBeLessThan(60)
    }
  })

  it('YouTube (no speed change): small gaps left be, a gap past a second lined up once, no speed ever asked', () => {
    const r = rig({ host: false, noRate: true, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(20_000)
    const seeks = r.video.seeks.length
    r.video.t += 700
    r.run(20_000)
    expect(r.video.seeks.length).toBe(seeks)
    // (Ahead: it waits in place, no jump; behind: one jump.)
    r.video.t += 1_200
    r.run(20_000)
    expect(r.video.seeks.length).toBe(seeks)
    expect(Math.abs(r.gap())).toBeLessThan(500)
    r.video.t -= 2_500
    r.run(20_000)
    expect(r.video.seeks.length).toBe(seeks + 1)
    expect(Math.abs(r.gap())).toBeLessThan(500)
    expect(r.video.rateAsked).toBe(0)
  })

  it('YouTube: a nudge of a second is a line-up', () => {
    const r = rig({ host: false, noRate: true, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(20_000)
    r.fp.intent({ kind: 'nudge', ms: 1_000 })
    r.run(12_000)
    expect(Math.abs(r.gap() - 1_000)).toBeLessThan(60)
    expect(r.video.rateAsked).toBe(0)
  })

  it('YouTube: the host’s ad (playing, its time standing still) holds everyone as a stall, never a pause; on after', () => {
    const r = rig({ host: true, noRate: true, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    r.video.buffering = true
    r.run(15_000)
    expect(r.sent.some(c => c.stall === true)).toBe(true)
    expect(r.sent.some(c => c.playing === false && !c.stall)).toBe(false)
    r.video.buffering = false
    r.run(30_000)
    expect(r.sent[r.sent.length - 1]).toMatchObject({ playing: true })
    expect(r.video.playing).toBe(true)
    expect(Math.abs(r.gap())).toBeLessThan(1_000)
  })

  it('taken for refused but playing after all (a slow start): no longer waiting for a click; its pauses count again', () => {
    const r = rig({ host: false, snap: { playing: true, pos: 0, at: OFFSET, started: true } })
    r.open()
    r.run(10_000)
    r.fp.blocked()
    expect(r.statuses[r.statuses.length - 1]).toMatchObject({ ready: false })
    r.fp.playing()
    expect(r.fp.isBlocked).toBe(false)
    expect(r.statuses[r.statuses.length - 1]).toMatchObject({ ready: true })
    r.video.playing = false
    r.fp.paused(false)
    expect(r.fp.pausedByMe).toBe(true)
  })

  it('START_LEAD is 1.5 s', () => expect(START_LEAD_MS).toBe(1_500))
})
