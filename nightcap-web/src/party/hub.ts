// The watch party in this browser, as the screens see it: the client (party/client.ts), which tab
// holds the party (party/tabs.ts), a party kept from before picked up again, and signing out. Built
// from what it's given (party/store.ts gives it the page's own), so its rules can be tested.

import { KEYS, PartyClient, type ClientEnv, type State } from './client'
import { PartyError, type Ticket } from './relayHttp'
import type { Settings } from './settings'
import { Tabs, type Channel } from './tabs'
import { lifeOf } from './words'

/** Where the party is for this tab: none; this tab holds it; another tab holds it. */
export type Where = 'none' | 'mine' | 'elsewhere'

/** What the screens read. [ready]: a party kept from before has been picked up (or there was none),
 * so the page knows whether to show the room or the code. [joining]: a join on its way, or joined and
 * not let in yet (the code screen says "Joining…" until the welcome). [behindMs]: further behind than
 * this is "behind". */
export type Snapshot = { state: State | null; where: Where; relayUrl: string | null; maxPeople: number; lifeMs: number; behindMs: number
  clock: boolean; ready: boolean; joining: boolean
  /** The title the host (this browser) has just picked, before the room has sent it back. */
  pending: Record<string, unknown> | null }

/** What a title page needs to know of this tab's party: hosting it, the title open in it (Start pressed),
 * and whether it's a live channel's. */
export type PartyNow = { inParty: boolean; host: boolean; open: string | null; live: boolean }

export type HubEnv = Omit<ClientEnv, 'mayConnect'> & {
  /** The tabs' channel (null: none at all; then only the holder record counts). */
  channel: Channel | null
  random: () => number
  /** This browser is in a household (it has its key). */
  joined: () => boolean
  /** ...with a profile watching. */
  signedIn: () => boolean
  visible: () => boolean
  settings: () => Settings | null
  /** A ticket from this browser's own server (PartyError when not). */
  ticket: (signal: AbortSignal) => Promise<Ticket>
  /** The menu's summary of the party. */
  setSummary: (s: { inParty: boolean; count: number; mine: boolean }) => void
  /** The server's party settings asked again (a start found them changed). */
  refreshParty: () => void
  /** What title pages show of this tab's party. */
  setNow?: (n: PartyNow) => void
  /** A party kept from before is picked up (a reload, another tab's handed over): its moment isn't news. */
  rejoined?: () => void
  /** An app with one page only (the Samsung/LG TV app): it always holds its party, with no tabs to ask (and
   * no wait for a holder record left by a page that's gone). */
  oneTab?: boolean
}

/** The tabs' election as an app with one page has it: this page always holds the party. */
type TabsLike = Pick<Tabs, 'holds' | 'claim' | 'release' | 'tell' | 'bye' | 'onLost' | 'onBye' | 'onNews'>
const ONE_TAB = (): TabsLike => ({ holds: () => true, claim: async () => true, release() {}, tell() {}, bye() {}, onLost() {}, onBye() {}, onNews() {} })

/** A tab saying "open in another tab" asks the holder this often while shown (a crashed holder sends no goodbye). */
export const ELSEWHERE_ASK_MS = 10_000
/** Signing out waits at most this long for the party to be left (or its End to go). */
export const SIGN_OUT_MS = 2500

export function createHub(env: HubEnv) {
  const tabs: TabsLike = env.oneTab ? ONE_TAB() : new Tabs({ storage: env.storage, channel: env.channel, setTimeout: env.setTimeout, random: env.random })
  const client = new PartyClient({ ...env, mayConnect: () => tabs.holds() })
  let where: Where = 'none'
  let claiming: Promise<boolean> | null = null
  let elsewhereTimer = false
  let ready = false
  let joining = false
  /** Bumped by each join and each Cancel: a join called off while its tab was still taking the party
   * doesn't go on. */
  let joinGen = 0
  let booting: Promise<void> = Promise.resolve()
  let snapshot: Snapshot = { state: null, where, relayUrl: null, maxPeople: 10, lifeMs: 6 * 3600_000, behindMs: 3000, clock: false, ready, joining, pending: null }
  const listeners = new Set<() => void>()
  const kept = (k: string) => env.storage.getItem(k) !== null

  function release() {
    tabs.release()
    where = 'none'
  }

  function setWhere(w: Where) {
    // (A tab just finding the party elsewhere asks how it stands, for its menu.)
    if (w === 'elsewhere' && where !== 'elsewhere') tabs.tell({ kind: 'ask' })
    where = w
    if (w === 'elsewhere') askElsewhereLater()
    changed()
  }

  function changed() {
    const s = client.state
    // (The client let go: another tab holds the party now.)
    if (where === 'mine' && !tabs.holds() && !claiming) {
      where = client.hasSaved() ? 'elsewhere' : 'none'
      if (where === 'elsewhere') askElsewhereLater()
    }
    if (where === 'mine') {
      const inParty = client.inParty, count = s?.members.length ?? 0
      env.setSummary({ inParty, count, mine: true })
      tabs.tell({ kind: 'summary', inParty, count })
      // (The party over here (its end still shown): the next party may be held by any tab.)
      if (s && s.ended !== null) release()
    } else if (where === 'none') env.setSummary({ inParty: false, count: 0, mine: false })
    if (joining && s && (s.ended !== null || (s.link === 'connected' && s.me))) joining = false
    snapshot = { state: s, where, relayUrl: client.relayUrl, maxPeople: client.limits.maxPeople, lifeMs: lifeOf(client.limits, s?.snap?.title),
      behindMs: client.timings?.behindMs ?? 3000, clock: client.relayNow() !== null, ready, joining, pending: client.pendingTitle }
    const mineNow = where === 'mine' && client.inParty && !!s
    env.setNow?.({ inParty: mineNow, host: mineNow && s!.host, open: mineNow && s!.snap?.open && typeof s!.snap.title.id === 'string' ? s!.snap.title.id : null,
      live: mineNow && s!.snap?.title.kind === 'live' })
    listeners.forEach(l => l())
  }
  client.onChange = changed

  /** While another tab holds the party and this one is shown, the holder is asked now and then: one
   * that doesn't answer (crashed, frozen) gives the party to this tab. */
  function askElsewhereLater() {
    if (elsewhereTimer) return
    elsewhereTimer = true
    env.setTimeout(() => {
      elsewhereTimer = false
      if (where !== 'elsewhere') return
      if (env.visible()) wake()
      else askElsewhereLater()
    }, ELSEWHERE_ASK_MS)
  }

  function claim(): Promise<boolean> {
    if (!claiming) claiming = tabs.claim().finally(() => { claiming = null })
    return claiming
  }

  /** The page is in use again (shown, back online, another profile), or the party's code just loaded:
   * an End still on its way goes on (from any tab, signed out or not: the host's friends mustn't wait);
   * the party kept in this browser is picked up (if no other live tab holds it), or the one held here
   * checked. This browser out of its household (signed out, or its key refused): its party is left. */
  async function wake() {
    if (kept(KEYS.pendingEnd)) client.resumeEnd()
    if (!env.joined()) {
      if (client.inParty) leaveForSignOut()
      // (Nothing of it left on the page for whoever signs in next: its title, code and people.)
      if (client.state) client.forget()
      if (where === 'mine') release()
      return changed()
    }
    // (No profile yet (one is being chosen): the party waits, as it is.)
    if (!env.signedIn()) return
    if (where === 'mine') {
      if (!tabs.holds()) { client.detach(); return setWhere('elsewhere') }
      client.wake()
      return
    }
    if (!client.hasSaved()) return setWhere('none')
    if (!(await claim())) return setWhere(client.hasSaved() ? 'elsewhere' : 'none')
    // (Started or joined here meanwhile: that party, not a pick-up.)
    if ((where as Where) === 'mine') return
    where = 'mine'
    env.rejoined?.()
    if (!client.rejoin()) release()
    changed()
  }

  /** This tab takes the party (for a start or a join), unless another live tab holds one. */
  async function hold() {
    if (where === 'mine' && tabs.holds()) return
    if (!(await claim())) {
      setWhere('elsewhere')
      throw new PartyError('CANCELLED')
    }
    setWhere('mine')
  }

  /** Waits (at most [SIGN_OUT_MS]) for the party kept in this browser to be left, and its End to go. */
  function settled(): Promise<void> {
    return new Promise(done => {
      let waited = 0
      const check = () => {
        if ((!kept(KEYS.saved) && !kept(KEYS.pendingEnd)) || waited >= SIGN_OUT_MS) return done()
        waited += 100
        env.setTimeout(check, 100)
      }
      env.setTimeout(check, 100)
    })
  }

  /** Leaves the party held here (ends it, for its host): signing out. */
  function leaveForSignOut() {
    if (!client.inParty) return
    if (client.state?.host) client.end()
    else client.leave()
  }

  tabs.onLost = () => {
    client.detach()
    setWhere('elsewhere')
  }
  tabs.onBye = () => { if (env.visible()) wake() }
  tabs.onNews = m => {
    if (m.kind === 'summary' && where !== 'mine') {
      env.setSummary({ inParty: m.inParty === true, count: Number(m.count) || 0, mine: false })
      if (where === 'elsewhere' && m.inParty !== true) setWhere('none')
    }
    if (m.kind === 'ask' && where === 'mine') tabs.tell({ kind: 'summary', inParty: client.inParty, count: client.state?.members.length ?? 0 })
    // (This browser signing out in another tab: the party held here is left first.)
    if (m.kind === 'signout' && where === 'mine') leaveForSignOut()
  }

  return {
    tabs, client,
    /** Picks up a party kept from before; the page knows what to show once it's done. */
    boot: () => (booting = wake().finally(() => { ready = true; changed() })),
    /** Once a party kept from before has been picked up (or there was none). */
    whenReady: () => booting,
    wake,
    /** This tab is closing (not just hidden): the next tab used takes the party at once. Nothing is said
     * to the relay: a reload rejoins. */
    pagehide: () => { if (where === 'mine') tabs.bye() },
    peek: () => snapshot,
    subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } },

    /** Joins the party with [code] (see PartyClient.join). */
    async join(code: string) {
      const gen = ++joinGen
      joining = true
      changed()
      try {
        await hold()
        if (gen !== joinGen) throw new PartyError('CANCELLED')
        await client.join(code, env.settings())
      } catch (e) {
        if (gen === joinGen) joining = false
        if (!client.inParty && where === 'mine') release()
        changed()
        throw e
      }
      // (The code of the party this tab is in already: nothing to wait for.)
      changed()
    },
    /** Starts a party as its host: its code. */
    async start(): Promise<string> {
      await hold()
      try {
        return await client.start(env.settings(), env.ticket)
      } catch (e) {
        if (!client.inParty) { release(); changed() }
        // (Not set up: the server's settings have changed; they're asked again, so the buttons follow.)
        if (e instanceof PartyError && e.problem === 'NO_PARTIES') env.refreshParty()
        throw e
      }
    },
    cancelJoin() {
      joinGen++
      client.cancelJoin()
      joining = false
      changed()
    },
    cancelStart: () => client.cancelStart(),
    leave: () => client.leave(),
    end: () => client.end(),
    /** The host's command (party/client.ts command). */
    command: (c: Parameters<PartyClient['command']>[0]) => client.command(c),
    /** This browser's status and copies for the room. */
    status: (st: Record<string, unknown>) => client.status(st),
    copies: (title: string, list: unknown[]) => client.copies(title, list),
    /** Forgets an ended party (after its screen has said so). */
    forget: () => client.forget(),

    /** Signing out: the party is left (ended, for its host) first, by whichever tab holds it; waited for
     * a moment. An End not through by then is kept (signing out keeps it) and goes on trying. */
    async signOut() {
      // (A tab whose party code has only just loaded picks up first: it may be the one to hold it.)
      await booting
      if (where !== 'mine' && kept(KEYS.saved)) {
        // (Held in another tab that answers: it leaves. Held by none that answers (closed, frozen):
        // taken here and left from here, a host's End straight from the room kept.)
        if (await claim()) {
          where = 'mine'
          client.rejoin()
        } else tabs.tell({ kind: 'signout' })
      }
      if (where === 'mine') leaveForSignOut()
      else if (!kept(KEYS.saved)) return
      await settled()
      // (The party left: nothing of it stays on the page for whoever signs in next.)
      if (client.state) { client.forget(); changed() }
    },
  }
}

export type Hub = ReturnType<typeof createHub>
