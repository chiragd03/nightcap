import { afterEach, describe, expect, it } from 'vitest'
import { BROWSER, deviceWords, setDeviceWords, TV } from './deviceWords'
import { cantPlayLine } from './liveLinks'

// Each app's words about itself: the browser's unchanged (D2, D6, D19), the Samsung/LG TV's the Android TV's
// exactly (req-4: PartyActivity, PartyPlayer; req-5: LiveViews), and Q1's line for copies a TV can't play.

afterEach(() => setDeviceWords(BROWSER))

describe('device words', () => {
  it('the web’s, unchanged and the default', () => {
    expect(deviceWords()).toBe(BROWSER)
    expect(BROWSER).toMatchObject({ finding: 'Finding it on your Nightcap…', noneHere: "Your copies don't play in this browser.", noneHereShort: "Doesn't play in this browser",
      matchInstead: 'Match your copy instead', matchMine: 'Match my copy', fellBehindHeld: 'Your browser fell behind. Paused everyone for a moment.',
      fellBehindCatching: 'Your browser fell behind. Catching up…' })
    expect(cantPlayLine('Nova', 'Ana', true)).toBe("Nova won't play in this browser.\nYou're still in the party. If Ana changes the source, your browser tries it too.")
  })
  it('the TV’s, the Android TV’s words', () => {
    setDeviceWords(TV)
    expect(TV).toMatchObject({ finding: 'Finding it on your TV…', noneHere: "Your copies don't play on this TV.", matchInstead: 'Match your TV instead', matchMine: 'Match my TV',
      fellBehindHeld: 'Your TV fell behind. Paused everyone for a moment.', fellBehindCatching: 'Your TV fell behind. Catching up…' })
    expect(cantPlayLine('Nova', 'Ana', true)).toBe("Nova won't play on this TV.\nYou're still in the party. If Ana changes the source, your TV tries it too.")
    expect(cantPlayLine('Nova', 'Ana', false)).toBe("Nova won't play on this TV.\nYou're still in the party.")
  })
})
