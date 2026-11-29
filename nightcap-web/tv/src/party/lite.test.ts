import { beforeEach, describe, expect, it, vi } from 'vitest'

// The side menu's party entry and Watch together (Nav.kt:46-49, Party.kt:254-257): shown with a relay known,
// or in a party; "Party · N" while in one.

const settings = (o: Record<string, unknown> | null) => JSON.stringify({ profiles: [], party: o && { countdownSeconds: 3, jumpWaitSeconds: 6, stallWaitSeconds: 20,
  behindSeconds: 3, joinGiveUpSeconds: 60, goodMatchSeconds: 60, join: [], ...o } })

let L: typeof import('./lite')
let S: typeof import('../store')
beforeEach(async () => {
  const mem = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v) }, removeItem: (k: string) => { mem.delete(k) } })
  vi.resetModules()
  S = await import('../store')
  L = await import('./lite')
})

describe('the party’s entry', () => {
  it('no relay known: neither Join party nor Watch together', () => {
    expect(L.canJoin()).toBe(false)
    expect(L.canHost()).toBe(false)
  })
  it('the server’s relay: both; a household’s join relay only: Join party only', () => {
    S.profileList.set(settings({ host: { url: 'https://relay.example.com', name: 'R', relayId: 'r1' } }))
    expect(L.canJoin()).toBe(true)
    expect(L.canHost()).toBe(true)
    S.profileList.set(settings({ host: null, join: [{ url: 'https://friends.example.com', name: 'F' }] }))
    expect(L.canJoin()).toBe(true)
    expect(L.canHost()).toBe(false)
  })
  it('in a party: "Party · N", shown whatever the relays; this TV hosting: Watch together', () => {
    L.setSummary({ inParty: true, count: 3 })
    expect(L.canJoin()).toBe(true)
    L.setPartyNow({ inParty: true, host: true, open: null, live: false })
    expect(L.canHost()).toBe(true)
  })
})
