import { describe, expect, it } from 'vitest'
import { canHost, setPartyNow, setPartySettings } from './lite'

// "Watch together" shows where the server has a relay to start parties on, or while this browser hosts
// a party of any kind (Party.kt canHost).

describe('canHost', () => {
  it('a host relay, or hosting a party now', () => {
    setPartySettings(null)
    expect(canHost()).toBe(false)
    setPartyNow({ inParty: true, host: true, open: null, live: false })
    expect(canHost()).toBe(true)
    setPartyNow({ inParty: true, host: false, open: null, live: false })
    expect(canHost()).toBe(false)
    setPartyNow({ inParty: false, host: false, open: null, live: false })
    setPartySettings({ host: { url: 'https://party.example.com', name: 'P' }, join: [], countdownSeconds: 3, jumpWaitSeconds: 6, stallWaitSeconds: 20,
      behindSeconds: 3, joinGiveUpSeconds: 45, goodMatchSeconds: 60 })
    expect(canHost()).toBe(true)
  })
})
