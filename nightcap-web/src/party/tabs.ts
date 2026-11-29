// One tab holds the party. The browser has one seat in a room (one session id for the whole browser,
// as a TV has one for good), so two tabs connected at once would push each other out for ever. The
// tab holding it is named in localStorage (read at once by every tab, even one that was frozen and has
// just woken), and a BroadcastChannel carries the news. Other tabs say "Your watch party is open in
// another tab." and nothing else; when the holding tab closes, the next Nightcap tab used picks the
// party up (a tab that asks and gets no answer from the holder takes it: the holder was closed,
// crashed or frozen).

export type Storage = { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }
export type Channel = { postMessage(m: unknown): void; onmessage: ((e: { data: unknown }) => void) | null; close(): void }

export type TabsEnv = {
  storage: Storage
  /** The tabs' channel (null: no BroadcastChannel; then only the record counts). */
  channel: Channel | null
  setTimeout: (f: () => void, ms: number) => unknown
  random: () => number
}

const KEY = 'nightcap.party.holder'
/** How long the holder has to answer "are you there?", and how many asks in a row it must miss
 * before it's taken as gone (a holder busy for a moment keeps the party: there's no taking it over). */
export const ANSWER_MS = 700
export const MISSES = 2
/** How long a claim waits for a competing one before it counts. */
export const CLAIM_MS = 150

type Holder = { tab: string; epoch: number }
type Message = { t: 'ping'; to: string; from: string } | { t: 'pong'; from: string } | { t: 'claim' | 'mine' | 'bye'; tab: string; epoch: number }
  | { t: 'news'; [k: string]: unknown }

const newTabId = (random: () => number) => Array.from({ length: 4 }, () => Math.floor(random() * 0x10000).toString(16).padStart(4, '0')).join('')

export class Tabs {
  readonly id: string
  private env: TabsEnv
  private epoch = 0
  private claiming: { epoch: number; lost: boolean } | null = null
  private waiting = new Map<string, () => void>()
  /** Another tab now holds the party (a newer claim than this tab's). */
  onLost: () => void = () => {}
  /** The holder tab closed: a tab in use may pick the party up. */
  onBye: () => void = () => {}
  /** Another tab's news (the holder's summary of its party; a profile switched there). */
  onNews: (m: Record<string, unknown>) => void = () => {}

  constructor(env: TabsEnv) {
    this.env = env
    this.id = newTabId(env.random)
    if (env.channel) env.channel.onmessage = e => this.heard(e.data as Message)
  }

  private read(): Holder | null {
    try {
      const o = JSON.parse(this.env.storage.getItem(KEY) ?? 'null')
      return o && typeof o.tab === 'string' && Number.isInteger(o.epoch) ? o : null
    } catch { return null }
  }
  private write(h: Holder) { try { this.env.storage.setItem(KEY, JSON.stringify(h)) } catch { /* storage blocked */ } }
  private post(m: Message) { try { this.env.channel?.postMessage(m) } catch { /* closed */ } }
  private wait(ms: number) { return new Promise<void>(done => this.env.setTimeout(done, ms)) }

  /** Whether this tab holds the party now: the record names this tab, with the epoch it won. */
  holds(): boolean {
    const h = this.read()
    return this.epoch > 0 && !!h && h.tab === this.id && h.epoch === this.epoch
  }

  /** Whether another tab holds it and is alive (it answers one of [MISSES] asks, each within [ANSWER_MS]). */
  async otherAlive(): Promise<boolean> {
    for (let i = 0; i < MISSES; i++) {
      const h = this.read()
      if (!h || h.tab === this.id || !this.env.channel) return false
      if (await this.ask(h.tab)) return true
    }
    return false
  }

  private ask(tab: string) {
    return new Promise<boolean>(done => {
      this.waiting.set(tab, () => done(true))
      this.post({ t: 'ping', to: tab, from: this.id })
      this.env.setTimeout(() => { if (this.waiting.delete(tab)) done(false) }, ANSWER_MS)
    })
  }

  /** Takes the party for this tab unless another live tab holds it. Whether this tab holds it now. */
  async claim(): Promise<boolean> {
    if (this.holds()) return true
    if (this.claiming) return false
    const seen = this.read()
    if (await this.otherAlive()) return false
    // (Another tab took it while this one was asking: that one holds it now.)
    const now = this.read()
    if (now && now.tab !== this.id && (now.tab !== seen?.tab || now.epoch !== seen?.epoch)) return false
    const epoch = (now?.epoch ?? 0) + 1
    const mine = { epoch, lost: false }
    this.claiming = mine
    this.write({ tab: this.id, epoch })
    this.post({ t: 'claim', tab: this.id, epoch })
    await this.wait(CLAIM_MS)
    this.claiming = null
    // (Two tabs claiming at once: a competing claim ranked higher, heard meanwhile, wins. One ranked
    // lower may have written the record last: it's written again, for the winner. Without a channel,
    // the record's last writer wins.)
    if (mine.lost) return false
    const h = this.read()
    if (!h || h.tab !== this.id || h.epoch !== epoch) {
      if (!this.env.channel || (h && h.epoch > epoch)) return false
      this.write({ tab: this.id, epoch })
    }
    this.epoch = epoch
    this.post({ t: 'mine', tab: this.id, epoch })
    return true
  }

  /** This tab is closing (not just hidden): the record is cleared so the next tab takes the party at once. */
  bye() {
    if (!this.holds()) return
    try { this.env.storage.removeItem(KEY) } catch { /* storage blocked */ }
    this.post({ t: 'bye', tab: this.id, epoch: this.epoch })
    this.epoch = 0
  }

  /** This tab lets go of the party (it ended here, or another tab holds it now). */
  release() {
    if (this.holds()) try { this.env.storage.removeItem(KEY) } catch { /* storage blocked */ }
    this.epoch = 0
  }

  /** Tells the other tabs [news] (the holder's summary of its party, a profile switched here). */
  tell(news: Record<string, unknown>) { this.post({ ...news, t: 'news' }) }

  private heard(m: Message) {
    if (!m || typeof m !== 'object') return
    if (m.t === 'ping') {
      // (Answered while this tab holds the party, or is claiming it: the asker then leaves it be.)
      if (m.to === this.id && (this.holds() || this.claiming)) this.post({ t: 'pong', from: this.id })
    } else if (m.t === 'pong') {
      this.waiting.get(m.from)?.()
      this.waiting.delete(m.from)
    } else if (m.t === 'claim' || m.t === 'mine') {
      if (m.tab === this.id) return
      // (A competing claim: the higher epoch wins, then the lower tab id.)
      if (this.claiming && (m.epoch > this.claiming.epoch || (m.epoch === this.claiming.epoch && m.tab < this.id))) this.claiming.lost = true
      // (A newer holder: this tab was frozen, or its claim lost. It lets go, without leaving the room.)
      if (m.t === 'mine' && this.epoch > 0 && m.epoch >= this.epoch) { this.epoch = 0; this.onLost() }
    } else if (m.t === 'bye') {
      if (m.tab !== this.id) this.onBye()
    } else if (m.t === 'news') {
      this.onNews(m)
    }
  }
}
