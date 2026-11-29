import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { device, identifyAll, onIdentityChange, profile, profiles } from './api'
import { keep, profilesKey, readKept } from './kept'
import { setPartyMe, setPartySettings } from './party/lite'
import type { Profile } from './types'

// Who's using the app: whether this browser has joined a household, and the profile watching.
// Screens read it with useSession(); App decides from it whether to join or ask who's watching.

type Session = {
  joined: boolean
  profileId: string | null
  me?: Profile
  /** The household's profiles: the last ones known (kept in this browser) until the server answers. */
  all: Profile[]
  /** Whether the profiles are in from the server, on their way, or couldn't be had. */
  profiles: 'loading' | 'ready' | 'failed'
  reload: () => void
}

const SessionContext = createContext<Session>({ joined: false, profileId: null, all: [], profiles: 'loading', reload: () => {} })

export function SessionProvider({ children }: { children: ReactNode }) {
  const read = () => ({ key: device.get(), profileId: profile.get() })
  const [ids, setIds] = useState(read)
  // (The device key the profiles are for: another household's key, its own profiles.)
  const keyFor = useRef(ids.key)
  const [all, setAll] = useState<Profile[]>(() => readKept<Profile[]>(profilesKey()) ?? [])
  const [status, setStatus] = useState<Session['profiles']>('loading')
  const [tick, setTick] = useState(0)

  // (A sign-in kept from before households were told apart: which household it is, where that can be told.)
  useEffect(() => { void identifyAll() }, [])
  useEffect(() => onIdentityChange(() => {
    const now = read()
    setIds(now)
    // Another household (joined, or this browser's key gone): its profiles aren't the last ones.
    if (now.key !== keyFor.current) {
      keyFor.current = now.key
      setAll([]); setStatus('loading')
    }
  }), [])

  const joined = ids.key != null
  useEffect(() => {
    if (!joined) return
    let gone = false
    profiles().then(r => {
      if (gone) return
      setAll(r.profiles); setStatus('ready'); keep(profilesKey(), r.profiles)
      // (With them, where this server's watch parties are: the menu's Join party follows them.)
      setPartySettings(r.party)
    }, () => { if (!gone) setStatus('failed') })
    return () => { gone = true }
  }, [ids.key, ids.profileId, tick])

  const me = all.find(p => p.id === ids.profileId)
  // (This browser's name and picture in a watch party's room.)
  setPartyMe(me)
  const reload = useCallback(() => { setStatus('loading'); setTick(t => t + 1) }, [])
  return (
    <SessionContext.Provider value={{ joined, profileId: ids.profileId, me, all, profiles: status, reload }}>
      {children}
    </SessionContext.Provider>
  )
}

export const useSession = () => useContext(SessionContext)
