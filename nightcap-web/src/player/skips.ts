// Skip intro and Next Up at the credits, as the Android TV's WatchActivity (f8d8126): the server's intro and
// credits times for the file playing (GET /launcher/skips/{episode}.json?length=), asked once per source when
// its length has stayed the same a while; the Skip intro button's window; and Next Up's card (where it shows,
// its countdown, Play now and Cancel). Shared by the web player and the Samsung/LG one.

/** The server's answer for one file's length (see API.md, "Skip intro"). */
export type SkipAnswer = {
  lengthMs: number
  toleranceMs: number
  hideBeforeEndMs: number
  intro: { startMs: number; endMs: number } | null
  credits: { startMs: number } | null
}
/** An answer as kept: [creditsUsable] when the credits' start hadn't been reached when it came. */
export type Skips = SkipAnswer & { creditsUsable: boolean }

/** How each app asks its server (its device key and profile): throws on any failure. */
export type AskSkips = (episode: string, lengthMs: number, signal: AbortSignal) => Promise<SkipAnswer>

/** An ask for skip times is given up on after this. */
export const SKIPS_TIMEOUT_MS = 8_000

/** An episode's id: the only titles with skip times. */
export const EPISODE = /^tt\d{7,8}:\d{1,4}:\d{1,4}$/

/** Whether [s] was worked out for a file [lengthMs] long (within the server's tolerance). */
export const fits = (s: SkipAnswer | null | undefined, lengthMs: number): s is SkipAnswer =>
  !!s && lengthMs > 0 && Math.abs(lengthMs - s.lengthMs) <= s.toleranceMs

const time = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)
/** The server's answer read safely (null: not one). */
export function readAnswer(a: unknown): SkipAnswer | null {
  const o = a as Partial<Record<keyof SkipAnswer, unknown>> | null
  if (!o || typeof o !== 'object') return null
  const lengthMs = time(o.lengthMs), toleranceMs = time(o.toleranceMs)
  if (!lengthMs || toleranceMs == null) return null
  const i = o.intro as { startMs?: unknown; endMs?: unknown } | null, c = o.credits as { startMs?: unknown } | null
  const start = time(i?.startMs), end = time(i?.endMs), credits = time(c?.startMs)
  return {
    lengthMs, toleranceMs, hideBeforeEndMs: time(o.hideBeforeEndMs) ?? 0,
    intro: start != null && end != null && end > start ? { startMs: start, endMs: end } : null,
    credits: credits ? { startMs: credits } : null,
  }
}

/**
 * The skip times of the file playing: asked once per source, once its length has stayed the same for
 * [steadyMs] (null or 0: off on this server, never asked); dropped, and any ask called off, on a new source
 * or when the player closes. A failure is nothing: no button, and not asked again for that source.
 */
export class SkipTimes {
  private source = -1
  private asked = -1
  private len = 0
  private since = 0
  private got: Skips | null = null
  private ask: AbortController | null = null
  private closed = false
  /** Where the file playing was at its last tick (for whether the credits came in time). */
  private timeMs = 0

  private o: { steadyMs: number | null | undefined; episode: string; ask: AskSkips; now?: () => number; changed?: () => void }
  constructor(o: SkipTimes['o']) { this.o = o }

  private get on() { return !!this.o.steadyMs && this.o.steadyMs > 0 && EPISODE.test(this.o.episode) && !this.closed }
  private now() { return (this.o.now ?? Date.now)() }

  /** Another file opened ([source]: its index): the last one's times go, an ask for them is called off. */
  newSource(source: number) {
    if (source === this.source) return
    this.drop()
    this.source = source
  }

  private drop() {
    this.ask?.abort()
    this.ask = null
    const had = this.got
    this.got = null
    this.asked = -1
    this.len = 0
    this.since = 0
    if (had) this.o.changed?.()
  }

  /** A tick of the file [source] playing (started) at [timeMs], its length [lengthMs] (0: not known yet). */
  tick(source: number, timeMs: number, lengthMs: number) {
    if (!this.on) return
    this.newSource(source)
    this.timeMs = timeMs
    if (this.asked === source || lengthMs <= 0) return
    const at = this.now()
    if (lengthMs !== this.len) { this.len = lengthMs; this.since = at; return }
    if (at - this.since < this.o.steadyMs!) return
    this.asked = source
    const ask = new AbortController()
    this.ask = ask
    const len = lengthMs
    // (A short wait, as the intro is short: the Android TV's 8 s.)
    const late = setTimeout(() => ask.abort(), SKIPS_TIMEOUT_MS)
    this.o.ask(this.o.episode, len, ask.signal).finally(() => clearTimeout(late)).then(raw => {
      if (ask.signal.aborted || this.closed || this.source !== source) return
      this.ask = null
      const a = readAnswer(raw)
      if (!a || !fits(a, len)) return
      this.got = { ...a, creditsUsable: !!a.credits && this.timeMs < a.credits.startMs }
      this.o.changed?.()
    }, () => { if (this.ask === ask) this.ask = null })
  }

  /** The times, for a file [lengthMs] long: only when they were worked out for it. */
  for(lengthMs: number): Skips | null { return fits(this.got, lengthMs) ? this.got : null }

  /** The player closes: an ask on its way is called off, and nothing more is asked. */
  close() { this.closed = true; this.drop() }
}

// ---------- Skip intro ----------

/**
 * The Skip intro button's window, from the intro's start until [hideBeforeEndMs] before its end; [skipped]
 * (pressed for this intro) keeps it away until playback is past the intro or back before it. [o]: shown only
 * when nothing else is up ([clear]: no controls (on the TV), menus or cards), and in a party only to its host.
 */
export function skipWindow(s: Skips | null, timeMs: number, skipped: boolean,
  o: { clear?: boolean; inParty?: boolean; host?: boolean } = {}): { show: boolean; skipped: boolean } {
  const i = s?.intro
  if (!i) return { show: false, skipped: false }
  if (skipped && (timeMs >= i.endMs || timeMs < i.startMs)) skipped = false
  const inWindow = !skipped && timeMs >= i.startMs && timeMs < i.endMs - s!.hideBeforeEndMs
  return { show: inWindow && o.clear !== false && (!o.inParty || !!o.host), skipped }
}

// ---------- Next Up ----------

/** Next Up shows this long before the end (or where the credits start, when that's sooner). */
export const NEXT_UP_AT_MS = 25_000
/** Its countdown, in seconds. */
export const NEXT_UP_COUNT = 10

/** Where Next Up shows in a file [lengthMs] long: NEXT_UP_AT_MS before its end, or where its credits start
 * when the server's times for this file say so and came before then. */
export function nextUpAt(lengthMs: number, s: Skips | null): number {
  const end = lengthMs - NEXT_UP_AT_MS
  return s?.credits && s.creditsUsable && fits(s, lengthMs) ? Math.min(end, s.credits.startMs) : end
}

export type NextUpView = { shown: boolean; count: number; choosing: boolean; onCancel: boolean }
/** What a press on the card does: [stop] the countdown stopped (Play now and Cancel offered); [pick] moved
 * between them; [play] the next episode now; [cancel] the card goes; [scrub] a held Right skips on as before;
 * [none] nothing. */
export type NextUpDoes = 'stop' | 'pick' | 'play' | 'cancel' | 'scrub' | 'none'

/**
 * Next Up's card: shows at its point (nextUpAt) with a countdown that starts at once; the first fresh press of
 * an arrow or OK stops it and offers Play now (picked) and Cancel, Left and Right picking, OK doing it. Cancel
 * or Back put it away; it comes back only once playback goes back before where it showed. Put away, the next
 * episode still plays at the end (the player's onEnded).
 */
export class NextUp {
  view: NextUpView = { shown: false, count: NEXT_UP_COUNT, choosing: false, onCancel: false }
  private dismissed = false
  private dismissedAt = 0
  /** Where it showed in this episode (Infinity: not yet): it stays for the episode (a source change mustn't
   * take it away mid-credits). */
  private from = Infinity
  private shownAt = 0

  private changed: () => void
  constructor(changed: () => void = () => {}) { this.changed = changed }

  private set(v: Partial<NextUpView>) { this.view = { ...this.view, ...v }; this.changed() }

  /** A tick at [timeMs] of a file [lengthMs] long; [started]: a time from a file that has started (a new
   * source's first tick can land a little early); [mayShow]: no jump under way, no panel open. */
  tick(timeMs: number, lengthMs: number, s: Skips | null, o: { started: boolean; mayShow: boolean; nowMs?: number }) {
    if (lengthMs <= 0) return
    const at = Math.min(nextUpAt(lengthMs, s), this.from)
    const inEnd = timeMs >= at
    if (inEnd && !this.view.shown && !this.dismissed && o.mayShow) {
      this.from = at
      this.shownAt = o.nowMs ?? performanceNow()
      this.set({ shown: true, count: NEXT_UP_COUNT, choosing: false, onCancel: false })
    } else if (!inEnd && this.view.shown && o.started) this.hide()
    else if (this.dismissed && timeMs < this.dismissedAt && o.started) this.dismissed = false
    // (Gone back before where it showed: worked out afresh.)
    if (!inEnd && o.started) this.from = Infinity
  }

  /** A second of the countdown (only while it plays): true when it reached 0 (the next episode plays). */
  second(): boolean {
    if (!this.view.shown || this.view.choosing) return false
    if (this.view.count <= 1) { this.set({ count: 0 }); return true }
    this.set({ count: this.view.count - 1 })
    return false
  }

  /** An arrow or OK on the card ([fresh]: not a held key, and pressed after the card came). */
  press(key: 'up' | 'down' | 'left' | 'right' | 'ok', fresh: boolean, atMs?: number): NextUpDoes {
    if (!this.view.shown) return 'none'
    if (!this.view.choosing) {
      if (!fresh || (atMs != null && atMs < this.shownAt)) return key === 'right' ? 'scrub' : 'none'
      this.set({ choosing: true, onCancel: false })
      return 'stop'
    }
    if (key === 'left' || key === 'right') { this.set({ onCancel: key === 'right' }); return 'pick' }
    if (key === 'ok') return this.view.onCancel ? this.cancel() : 'play'
    return 'none'
  }

  /** Cancel (or Back): the card goes, and stays away unless playback goes back before where it showed. */
  cancel(timeMs?: number): 'cancel' {
    this.dismissed = true
    this.dismissedAt = this.from !== Infinity ? this.from : timeMs ?? 0
    this.hide()
    return 'cancel'
  }

  /** A party started (or this player is in one): no card in a party, as the Android TV's; put away as Cancel
   * does, so it takes no more keys. */
  party(timeMs?: number) { if (this.view.shown) this.cancel(timeMs) }

  hide() {
    if (!this.view.shown && !this.view.choosing) return
    this.set({ shown: false, choosing: false, onCancel: false, count: NEXT_UP_COUNT })
  }
}

/** Whether a key press is a held one (the scrub's test): the browser says it repeats, or the same key came
 * again within [gapMs] (a TV that doesn't set repeat). [last]: the previous press, updated here. */
export function heldKey(last: { key: string; at: number }, key: string, at: number, repeat: boolean, gapMs: number): boolean {
  const held = repeat || (last.key === key && at - last.at < gapMs)
  last.key = key
  last.at = at
  return held
}

/** Whether the web player takes Enter for Skip intro or Up next: only when the focus is on nothing a press would
 * go to (the page or the video). On the pill or the card's own buttons the browser presses them; on any other
 * control (Subtitles, Episodes…) Enter presses that, as before. */
export function enterIsThePlayers(target: { tagName?: string } | null | undefined, body: unknown): boolean {
  return !target || target === body || target.tagName === 'VIDEO' || target.tagName === 'BODY' || target.tagName === 'HTML'
}

const performanceNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())
