import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { NEXT_UP_AT_MS, NEXT_UP_COUNT, NextUp, SKIPS_TIMEOUT_MS, SkipTimes, enterIsThePlayers, heldKey, nextUpAt, skipWindow, type SkipAnswer, type Skips } from './skips'

// Skip intro and Next Up at the credits, as the Android TV's (f8d8126).

const LEN = 1_300_000
const answer = (more: Partial<SkipAnswer> = {}): SkipAnswer => ({
  lengthMs: LEN, toleranceMs: 2000, hideBeforeEndMs: 1000, intro: { startMs: 60_000, endMs: 90_000 }, credits: { startMs: 1_240_000 }, ...more })
const settle = () => vi.advanceTimersByTimeAsync(0)

describe('skip times: asked once per source, once the length is steady', () => {
  let now = 0
  let asked: { episode: string; len: number; signal: AbortSignal }[] = []
  let reply: (n: number) => Promise<SkipAnswer> = async () => answer()
  // (No arguments: the usual 3 s; an explicit undefined stays undefined.)
  const make = (...a: [steadyMs?: number | null, episode?: string]) => {
    const steadyMs = a.length ? a[0] : 3000, episode = a[1] ?? 'tt1234567:1:2'
    const changed = vi.fn()
    const t = new SkipTimes({ steadyMs, episode, now: () => now, changed, ask: (e, len, signal) => { asked.push({ episode: e, len, signal }); return reply(asked.length) } })
    return { t, changed }
  }
  beforeEach(() => { vi.useFakeTimers(); now = 0; asked = []; reply = async () => answer() })
  afterEach(() => vi.useRealTimers())

  test('only once the length has stayed the same for skipsSteadyMs; then once for that source', async () => {
    const { t, changed } = make()
    t.tick(0, 1000, 0)
    t.tick(0, 2000, LEN - 500)
    now = 2000; t.tick(0, 3000, LEN)          // (the length changed: counted afresh)
    now = 4999; t.tick(0, 4000, LEN)
    expect(asked).toEqual([])
    now = 5000; t.tick(0, 5000, LEN)
    expect(asked.map(a => [a.episode, a.len])).toEqual([['tt1234567:1:2', LEN]])
    await settle()
    expect(changed).toHaveBeenCalled()
    expect(t.for(LEN)?.intro).toEqual({ startMs: 60_000, endMs: 90_000 })
    now = 99_000; t.tick(0, 99_000, LEN)
    expect(asked).toHaveLength(1)
  })

  test('never when skipsSteadyMs is null or missing, nor for a film', () => {
    for (const { t } of [make(null), make(undefined), make(0), make(3000, 'tt1234567')]) {
      t.tick(0, 0, LEN); now += 10_000; t.tick(0, 10_000, LEN)
    }
    expect(asked).toEqual([])
  })

  test('used only while the file playing is within toleranceMs of its length', async () => {
    const { t } = make()
    t.tick(0, 0, LEN); now = 3000; t.tick(0, 3000, LEN)
    await settle()
    expect(t.for(LEN + 2000)).not.toBeNull()
    expect(t.for(LEN - 2000)).not.toBeNull()
    expect(t.for(LEN + 2001)).toBeNull()
    expect(t.for(0)).toBeNull()
    // (An answer worked out for another length than the one asked: not used at all.)
    const other = make()
    reply = async () => answer({ lengthMs: LEN + 60_000 })
    other.t.tick(0, 0, LEN); now = 6000; other.t.tick(0, 3000, LEN)
    await settle()
    expect(other.t.for(LEN)).toBeNull()
  })

  test('a new source: the times go, an ask on its way is called off and its answer never used; asked again', async () => {
    let resolve!: (a: SkipAnswer) => void
    reply = () => new Promise(r => { resolve = r })
    const { t } = make()
    t.tick(0, 0, LEN); now = 3000; t.tick(0, 3000, LEN)
    expect(asked).toHaveLength(1)
    t.newSource(1)
    expect(asked[0].signal.aborted).toBe(true)
    resolve(answer())
    await settle()
    expect(t.for(LEN)).toBeNull()
    // (The new source's own, once its length is steady.)
    reply = async () => answer()
    now = 4000; t.tick(1, 0, LEN); now = 7000; t.tick(1, 3000, LEN)
    expect(asked).toHaveLength(2)
    await settle()
    expect(t.for(LEN)).not.toBeNull()
    t.newSource(2)
    expect(t.for(LEN)).toBeNull()
  })

  test('a failure (or no answer in 8 s) is nothing: no times, and not asked again for that source', async () => {
    reply = async () => { throw new Error('500') }
    const { t } = make()
    t.tick(0, 0, LEN); now = 3000; t.tick(0, 3000, LEN)
    await settle()
    expect(t.for(LEN)).toBeNull()
    now = 9000; t.tick(0, 9000, LEN)
    expect(asked).toHaveLength(1)
    // (Never answered: given up on after 8 s.)
    reply = (n) => new Promise((_, no) => asked[n - 1].signal.addEventListener('abort', () => no(new Error('aborted'))))
    const slow = make()
    slow.t.tick(0, 0, LEN); now = 12_000; slow.t.tick(0, 3000, LEN)
    await vi.advanceTimersByTimeAsync(SKIPS_TIMEOUT_MS)
    expect(asked[1].signal.aborted).toBe(true)
    expect(slow.t.for(LEN)).toBeNull()
  })

  test('the player closing calls off an ask on its way, and nothing more is asked', () => {
    reply = () => new Promise(() => {})
    const { t } = make()
    t.tick(0, 0, LEN); now = 3000; t.tick(0, 3000, LEN)
    t.close()
    expect(asked[0].signal.aborted).toBe(true)
    t.tick(1, 0, LEN); now = 9000; t.tick(1, 3000, LEN)
    expect(asked).toHaveLength(1)
  })

  test('the credits count for Next Up only when the answer came before them', async () => {
    const early = make()
    early.t.tick(0, 0, LEN); now = 3000; early.t.tick(0, 1_000_000, LEN)
    await settle()
    expect(early.t.for(LEN)?.creditsUsable).toBe(true)
    const late = make()
    late.t.tick(0, 0, LEN); now = 6000; late.t.tick(0, 1_250_000, LEN)
    await settle()
    expect(late.t.for(LEN)?.creditsUsable).toBe(false)
  })
})

describe('the Skip intro button', () => {
  const s: Skips = { ...answer(), creditsUsable: true }
  test('from the intro\'s start until hideBeforeEndMs before its end', () => {
    expect(skipWindow(s, 59_999, false).show).toBe(false)
    expect(skipWindow(s, 60_000, false).show).toBe(true)
    expect(skipWindow(s, 88_999, false).show).toBe(true)
    expect(skipWindow(s, 89_000, false).show).toBe(false)
    expect(skipWindow({ ...s, intro: null }, 70_000, false).show).toBe(false)
    expect(skipWindow(null, 70_000, false).show).toBe(false)
  })

  test('after a skip: hidden until playback is past the intro, or back before it', () => {
    let skipped = true
    for (const t of [70_000, 80_000]) { const w = skipWindow(s, t, skipped); expect(w.show).toBe(false); skipped = w.skipped }
    // (Past it: the next time in the intro shows it again.)
    skipped = skipWindow(s, 90_000, skipped).skipped
    expect(skipped).toBe(false)
    expect(skipWindow(s, 70_000, skipped).show).toBe(true)
    // (Back before it.)
    expect(skipWindow(s, 30_000, true).skipped).toBe(false)
  })

  test('only with nothing else up; in a party, only its host sees it', () => {
    expect(skipWindow(s, 70_000, false, { clear: false }).show).toBe(false)
    expect(skipWindow(s, 70_000, false, { clear: true, inParty: true, host: false }).show).toBe(false)
    expect(skipWindow(s, 70_000, false, { clear: true, inParty: true, host: true }).show).toBe(true)
    expect(skipWindow(s, 70_000, false, { clear: true, inParty: false }).show).toBe(true)
  })
})

describe('Next Up', () => {
  const s = (more: Partial<Skips> = {}): Skips => ({ ...answer(), creditsUsable: true, ...more })
  const on = { started: true, mayShow: true }

  test('at the earlier of 25 s before the end and the credits; the credits only when they came in time', () => {
    expect(nextUpAt(LEN, null)).toBe(LEN - NEXT_UP_AT_MS)
    expect(nextUpAt(LEN, s())).toBe(1_240_000)
    // (Credits after the 25 s point: the 25 s point.)
    expect(nextUpAt(LEN, s({ credits: { startMs: LEN - 10_000 } }))).toBe(LEN - NEXT_UP_AT_MS)
    // (The answer came after the credits had started: not used.)
    expect(nextUpAt(LEN, s({ creditsUsable: false }))).toBe(LEN - NEXT_UP_AT_MS)
    // (Times for another length: not used.)
    expect(nextUpAt(LEN + 60_000, s())).toBe(LEN + 60_000 - NEXT_UP_AT_MS)
    const n = new NextUp()
    n.tick(1_239_999, LEN, s(), on)
    expect(n.view.shown).toBe(false)
    n.tick(1_240_000, LEN, s(), on)
    expect(n.view).toEqual({ shown: true, count: NEXT_UP_COUNT, choosing: false, onCancel: false })
    // (Not while a jump is under way or a panel is open.)
    const busy = new NextUp()
    busy.tick(1_250_000, LEN, s(), { started: true, mayShow: false })
    expect(busy.view.shown).toBe(false)
  })

  test('the countdown starts at once; with no key the next episode plays', () => {
    const n = new NextUp()
    n.tick(LEN - 20_000, LEN, null, on)
    let plays = false
    for (let i = 0; i < NEXT_UP_COUNT && !plays; i++) {
      expect(n.view.count).toBe(NEXT_UP_COUNT - i)
      plays = n.second()
    }
    expect(plays).toBe(true)
  })

  test('the first fresh arrow or OK stops it and offers Play now (picked) and Cancel; a held key doesn\'t', () => {
    const n = new NextUp()
    n.tick(LEN - 20_000, LEN, null, { ...on, nowMs: 1000 })
    expect(n.press('left', false, 1500)).toBe('none')
    // (A held Right skips on, as before.)
    expect(n.press('right', false, 1500)).toBe('scrub')
    // (A press that began before the card came.)
    expect(n.press('ok', true, 900)).toBe('none')
    expect(n.view.choosing).toBe(false)
    expect(n.press('down', true, 1500)).toBe('stop')
    expect(n.view).toMatchObject({ choosing: true, onCancel: false })
    // (Stopped: the countdown waits.)
    const count = n.view.count
    expect(n.second()).toBe(false)
    expect(n.view.count).toBe(count)
    expect(n.press('right', true)).toBe('pick')
    expect(n.view.onCancel).toBe(true)
    expect(n.press('left', true)).toBe('pick')
    expect(n.press('ok', true)).toBe('play')
  })

  test('Cancel (or Back): the card goes; it comes back only once playback goes back before where it showed', () => {
    const n = new NextUp()
    const at = LEN - NEXT_UP_AT_MS
    n.tick(at + 1000, LEN, null, on)
    n.press('ok', true)
    n.press('right', true)
    expect(n.press('ok', true)).toBe('cancel')
    expect(n.view.shown).toBe(false)
    // (Played on to the end: it stays away.)
    for (const t of [at + 2000, at + 10_000, LEN - 1000]) { n.tick(t, LEN, null, on); expect(n.view.shown).toBe(false) }
    // (Back to the card's point, not before it: still away.)
    n.tick(at, LEN, null, on)
    expect(n.view.shown).toBe(false)
    // (Back before it, then on again: it comes back, counting from the start.)
    n.tick(at - 5000, LEN, null, on)
    n.tick(at + 500, LEN, null, on)
    expect(n.view).toMatchObject({ shown: true, count: NEXT_UP_COUNT, choosing: false })
    // (Back, while counting.)
    n.cancel(at + 600)
    expect(n.view.shown).toBe(false)
  })

  test('going back before it while shown hides it; a time from a file not started yet doesn\'t', () => {
    const n = new NextUp()
    n.tick(LEN - 10_000, LEN, null, on)
    n.tick(1000, LEN, null, { started: false, mayShow: true })
    expect(n.view.shown).toBe(true)
    n.tick(LEN - 60_000, LEN, null, on)
    expect(n.view.shown).toBe(false)
  })

  test('once shown at the credits, it stays even if the times go (a source change mid-credits)', () => {
    const n = new NextUp()
    n.tick(1_250_000, LEN, s(), on)
    expect(n.view.shown).toBe(true)
    n.tick(1_251_000, LEN, null, on)
    expect(n.view.shown).toBe(true)
  })
})

describe('the review\'s fixes', () => {
  test('web: Enter is the player\'s only with nothing focused (the page or the video), never a focused control\'s', () => {
    const body = { tagName: 'BODY' }
    expect(enterIsThePlayers(body, body)).toBe(true)
    expect(enterIsThePlayers(null, body)).toBe(true)
    expect(enterIsThePlayers({ tagName: 'VIDEO' }, body)).toBe(true)
    // (Subtitles, Episodes… focused: Enter presses them, as before.)
    expect(enterIsThePlayers({ tagName: 'BUTTON' }, body)).toBe(false)
    expect(enterIsThePlayers({ tagName: 'A' }, body)).toBe(false)
    expect(enterIsThePlayers({ tagName: 'DIV' }, body)).toBe(false)
  })

  test('TV: a held key is the browser\'s repeat or the same key again within the gap (a TV that doesn\'t set repeat)', () => {
    const last = { key: '', at: 0 }
    expect(heldKey(last, 'right', 1000, false, 150)).toBe(false)
    expect(heldKey(last, 'right', 1100, false, 150)).toBe(true)
    expect(heldKey(last, 'right', 1200, false, 150)).toBe(true)
    // (Let go, then pressed again: fresh.)
    expect(heldKey(last, 'right', 1500, false, 150)).toBe(false)
    // (Another key straight after: fresh.)
    expect(heldKey(last, 'down', 1550, false, 150)).toBe(false)
    expect(heldKey(last, 'down', 2000, true, 150)).toBe(true)
    // (On Up next: a held arrow on such a TV doesn't stop the countdown; a fresh one does.)
    const n = new NextUp()
    n.tick(LEN - 20_000, LEN, null, { started: true, mayShow: true, nowMs: 0 })
    const k = { key: 'down', at: 3000 }
    expect(n.press('down', !heldKey(k, 'down', 3100, false, 150), 3100)).toBe('none')
    expect(n.view.choosing).toBe(false)
    expect(n.press('down', !heldKey(k, 'down', 3600, false, 150), 3600)).toBe('stop')
  })

  test('a party starting with the card up puts it away: no card, no keys taken, not back by itself', () => {
    const n = new NextUp()
    const at = LEN - NEXT_UP_AT_MS
    n.tick(at + 1000, LEN, null, { started: true, mayShow: true })
    expect(n.view.shown).toBe(true)
    n.party(at + 1000)
    expect(n.view.shown).toBe(false)
    expect(n.press('ok', true)).toBe('none')
    expect(n.press('left', true)).toBe('none')
    n.tick(at + 2000, LEN, null, { started: true, mayShow: true })
    expect(n.view.shown).toBe(false)
    // (Not shown: nothing to put away.)
    const m = new NextUp()
    m.party(1000)
    m.tick(at + 10, LEN, null, { started: true, mayShow: true })
    expect(m.view.shown).toBe(true)
  })
})
