// This browser's sign-ins: one per household it has joined (its device key, and the profile watching), kept
// in localStorage, so joining another household doesn't leave this one. Each tab uses one of them, the
// active one (kept in sessionStorage, so another tab switching doesn't change this one); a new tab opens
// the one used last. The single sign-in kept before (nightcap.device, nightcap.profile) becomes the first.

/** A household this browser has joined: its id ([EARLIER] for the one joined before sign-ins were kept by
 * household, its id unknown), its name (null: not known), this browser's key there, the profile watching
 * (null: none chosen), and when it was last switched to. */
export type SignIn = { id: string; name: string | null; key: string; profile: string | null; at: number }

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export const ALL = 'nightcap.signIns'
export const LAST = 'nightcap.signIn.last'
export const ACTIVE = 'nightcap.signIn.active'
const OLD_DEVICE = 'nightcap.device'
const OLD_PROFILE = 'nightcap.profile'
export const EARLIER = 'earlier'

/** What a sign-out or switch keeps in localStorage: the sign-ins themselves and this browser's install id. */
export const KEPT_KEYS = [ALL, LAST, 'nightcap.install']

const tryGet = (s: Store, k: string) => { try { return s.getItem(k) } catch { return null } }
const trySet = (s: Store, k: string, v: string | null) => {
  try { if (v === null) s.removeItem(k); else s.setItem(k, v) } catch { /* storage full or blocked */ }
}

function valid(x: unknown): x is SignIn {
  const o = x as Record<string, unknown>
  return !!o && typeof o === 'object' && typeof o.id === 'string' && !!o.id && typeof o.key === 'string' && !!o.key &&
    (o.name === null || typeof o.name === 'string') && (o.profile === null || typeof o.profile === 'string') && typeof o.at === 'number'
}

export function signIns(local: Store, session: Store, now: () => number = Date.now) {
  const read = (): SignIn[] => {
    try {
      const list = JSON.parse(tryGet(local, ALL) ?? '[]')
      return Array.isArray(list) ? list.filter(valid) : []
    } catch { return [] }
  }
  const write = (list: SignIn[]) => trySet(local, ALL, JSON.stringify(list))

  /** The single sign-in kept before, as the first of the list (once). */
  function migrate() {
    const key = tryGet(local, OLD_DEVICE)
    if (key === null) return
    const list = read()
    if (!list.some(s => s.key === key)) {
      write([...list, { id: EARLIER, name: null, key, profile: tryGet(local, OLD_PROFILE), at: now() }])
      // (Not saved (storage full, blocked): the old keys stay, and it's tried again next time.)
      if (!read().some(s => s.key === key)) return
      if (!tryGet(local, LAST)) trySet(local, LAST, EARLIER)
    }
    trySet(local, OLD_DEVICE, null)
    trySet(local, OLD_PROFILE, null)
  }
  migrate()

  /** This tab's household: its own (kept for the tab), else the one used last here; pinned to the tab once read. */
  function activeId(): string | null {
    const list = read()
    const mine = tryGet(session, ACTIVE)
    // ("": this tab signed out of its household, and uses none until one is picked.)
    if (mine !== null) return list.some(s => s.id === mine) ? mine : null
    const last = tryGet(local, LAST)
    if (last === null || !list.some(s => s.id === last)) return null
    trySet(session, ACTIVE, last)
    return last
  }

  return {
    all: read,
    activeId,
    active: (): SignIn | null => { const id = activeId(); return id === null ? null : read().find(s => s.id === id) ?? null },
    /** This tab now uses [id] (and a new tab opens it). */
    use(id: string) {
      write(read().map(s => (s.id === id ? { ...s, at: now() } : s)))
      trySet(session, ACTIVE, id)
      trySet(local, LAST, id)
    },
    /** A household joined: its sign-in kept (in place of one for the same household), and used in this tab. */
    add(s: { id: string; name: string | null; key: string }) {
      write([...read().filter(x => x.id !== s.id), { ...s, profile: null, at: now() }])
      trySet(session, ACTIVE, s.id)
      trySet(local, LAST, s.id)
    },
    /** The active sign-in's profile (null: none chosen). */
    setProfile(profile: string | null) {
      const id = activeId()
      if (id !== null) write(read().map(s => (s.id === id ? { ...s, profile } : s)))
    },
    /** A household's name, once known. */
    rename(id: string, name: string) { write(read().map(s => (s.id === id ? { ...s, name } : s))) },
    /** The server said the sign-in with [key] is household [id], named [name] (profiles.json): kept as it. Another
     * sign-in kept for the same household is the same one twice: this one, whose key just answered, stays.
     * Whether anything changed. */
    identify(key: string, id: string, name: string | null): boolean {
      const list = read()
      const me = list.find(s => s.key === key)
      if (!me) return false
      const twin = list.find(s => s.id === id && s.key !== key)
      if (me.id === id && me.name === name && !twin) return false
      write(list.filter(s => s !== twin).map(s => (s === me ? { ...s, id, name } : s)))
      for (const [store, k] of [[session, ACTIVE], [local, LAST]] as const) {
        const was = tryGet(store, k)
        if (was === me.id || (twin && was === twin.id)) trySet(store, k, id)
      }
      return true
    },
    /** A sign-in gone (left, or its key no longer known). This tab, if it used it, uses none. */
    remove(id: string) {
      write(read().filter(s => s.id !== id))
      if (tryGet(session, ACTIVE) === id) trySet(session, ACTIVE, '')
      if (tryGet(local, LAST) === id) trySet(local, LAST, null)
    },
    /** This tab uses none (signed out of its household). */
    leave() { trySet(session, ACTIVE, '') },
  }
}

export type SignIns = ReturnType<typeof signIns>

/** The active sign-in as a change can be told by (another tab's sign-out, its key or profile changed). */
export const fingerprint = (s: SignIn | null) => (s ? `${s.id}|${s.key}|${s.profile ?? ''}` : '')

/** This page's household id, as kept in this tab ("": none), from the browser's own storage. */
export function activeHousehold(): string {
  try { return signIns(localStorage, sessionStorage).activeId() ?? '' } catch { return '' }
}

/** Where something kept for household [id] goes ("nightcap.h.{id}.{name}"): another household's never shows, and
 * leaving one takes all of its own (householdPrefix). */
export const householdKey = (name: string, id = activeHousehold()) => `nightcap.h.${id}.${name}`
export const householdPrefix = (id: string) => `nightcap.h.${id}.`
