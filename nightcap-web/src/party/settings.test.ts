import { describe, expect, it } from 'vitest'
import { parseSettings, relaysOf } from './settings'

// The server's party settings as the profile list sends them (PartySettingsTest.kt).
const relay = (url: string, name: string | null = 'Our relay', home = false, relayId?: string) => ({ url, name, home, ...(relayId ? { relayId } : {}) })
const party = (extra: Record<string, unknown> = {}) => ({
  host: relay('https://nightcap-party.someone.workers.dev', 'Our relay', false, 'k3x9'),
  join: [relay('http://192.168.1.10:8787', 'Home relay', true)],
  countdownSeconds: 3, jumpWaitSeconds: 6, stallWaitSeconds: 20, behindSeconds: 3, joinGiveUpSeconds: 45, goodMatchSeconds: 60,
  ...extra,
})

describe('parseSettings', () => {
  it('reads the relays and timings', () => {
    expect(parseSettings(party())).toEqual({
      host: { url: 'https://nightcap-party.someone.workers.dev', name: 'Our relay', home: false, relayId: 'k3x9' },
      join: [{ url: 'http://192.168.1.10:8787', name: 'Home relay', home: true, relayId: null }],
      timings: { countdownMs: 3000, jumpWaitMs: 6000, stallWaitMs: 20_000, behindMs: 3000, joinGiveUpMs: 45_000, goodMatchMs: 60_000 },
    })
    expect(parseSettings(party({ behindSeconds: 8 }))!.timings.behindMs).toBe(8000)
  })
  it('no server relay is join only', () => {
    const s = parseSettings(party({ host: null }))!
    expect(s.host).toBeNull()
    expect(relaysOf(s).map(r => r.url)).toEqual(['http://192.168.1.10:8787'])
    expect(relaysOf(parseSettings(party({ host: null, join: [] }))!)).toEqual([])
  })
  it('leaves out an address failing the check', () => {
    expect(parseSettings(party({ host: relay('http://relay.example.com') }))!.host).toBeNull()
    const s = parseSettings(party({ join: [relay('http://127.0.0.1:8787'), relay('https://party.example.com'), relay('https://localhost'), 'not an object'] }))!
    expect(s.join.map(r => r.url)).toEqual(['https://party.example.com'])
  })
  it('home comes from the check, not the server', () => {
    const s = parseSettings(party({ host: relay('https://party.example.com', 'x', true), join: [relay('http://10.0.0.2:8787', 'y', false)] }))!
    expect(s.host!.home).toBe(false)
    expect(s.join[0].home).toBe(true)
  })
  it('a nameless relay is called by its address', () => {
    expect(parseSettings(party({ host: relay('https://party.example.com', null) }))!.host!.name).toBe('party.example.com')
    expect(parseSettings(party({ host: relay('http://192.168.1.10:8787', '') }))!.host!.name).toBe('192.168.1.10:8787')
  })
  it("the server's own or a repeat isn't joined twice", () => {
    const s = parseSettings(party({ join: [relay('https://nightcap-party.someone.workers.dev'), relay('https://party.example.com'), relay('https://party.example.com', 'Again')] }))!
    expect(s.join.map(r => r.url)).toEqual(['https://party.example.com'])
  })
  it('one missing or bad timing is no parties', () => {
    const p = party() as Record<string, unknown>
    delete p.stallWaitSeconds
    expect(parseSettings(p)).toBeNull()
    expect(parseSettings(party({ countdownSeconds: 0 }))).toBeNull()
    expect(parseSettings(party({ jumpWaitSeconds: 'soon' }))).toBeNull()
    expect(parseSettings(null)).toBeNull()
  })
})
