import { describe, expect, it } from 'vitest'
import { scopedKey, scopedStorage, scopePrefix } from './scope'

// The web app's watch party per household: its keys under the household's id, so a tab on another household
// never reads, leaves or clears it (challenger M4).

const memory = () => { const m = new Map<string, string>(); return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v) }, removeItem: (k: string) => { m.delete(k) } } }

describe('party keys per household', () => {
  it('every party key under its household: the holder, saved, hosts, pendingEnd, choices, openSeen, stateRelays', () => {
    for (const k of ['holder', 'saved', 'hosts', 'pendingEnd', 'choices', 'openSeen', 'stateRelays', 'session', 'started', 'channel', 'message'])
      expect(scopedKey(`nightcap.party.${k}`, 'h1')).toBe(`nightcap.party.@h1.${k}`)
    // (The debug switch is the browser's; any other key as it is; one scoped already, not twice.)
    expect(scopedKey('nightcap.party.debug', 'h1')).toBe('nightcap.party.debug')
    expect(scopedKey('nightcap.signIns', 'h1')).toBe('nightcap.signIns')
    expect(scopedKey('nightcap.party.@h1.saved', 'h2')).toBe('nightcap.party.@h1.saved')
    expect(scopePrefix('h1')).toBe('nightcap.party.@h1.')
  })

  it('two households: neither sees the other one\'s party state', () => {
    const base = memory()
    const a = scopedStorage(base, 'A'), b = scopedStorage(base, 'B')
    a.setItem('nightcap.party.saved', '{"code":"111111"}')
    a.setItem('nightcap.party.hosts', '{"r":"tok"}')
    expect(b.getItem('nightcap.party.saved')).toBeNull()
    expect(b.getItem('nightcap.party.hosts')).toBeNull()
    b.removeItem('nightcap.party.saved')
    expect(a.getItem('nightcap.party.saved')).toBe('{"code":"111111"}')
  })
})
