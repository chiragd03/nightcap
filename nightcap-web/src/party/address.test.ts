import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { relayHome } from './address'

// The TV's safety check (PartyAddressTest.kt), on the cases the server tests with too. (Read when the tests
// run, never by the build's type check: the server's tests aren't in the web app's build, as in its Docker
// image. Without them, those cases are skipped.)
type Case = { url: string; home: boolean; text: string; safety?: boolean }
const CASES = fileURLToPath(new URL('../../../nightcap-server/tests/party_addresses.json', import.meta.url))
const cases = existsSync(CASES) ? JSON.parse(readFileSync(CASES, 'utf8')) as { accept: Case[]; normalise: Case[]; refuse: Case[] } : null
if (!cases) console.warn('address.test: the server\'s party_addresses.json isn\'t here: its cases are skipped')

describe('relayHome', () => {
  it.skipIf(!cases)('takes the server’s one form as it is, with home', () => {
    if (!cases) return
    for (const c of [...cases.accept, ...cases.normalise]) expect(relayHome(c.url), c.url).toBe(c.home)
  })
  it.skipIf(!cases)('refuses every safety case', () => {
    if (!cases) return
    const safety = cases.refuse.filter(c => c.safety)
    expect(safety.length).toBeGreaterThan(40)
    for (const c of safety) expect(relayHome(c.text), c.text).toBeNull()
  })
  it('ports and schemes', () => {
    expect(relayHome('https://party.example.com:65535')).toBe(false)
    expect(relayHome('https://party.example.com:1')).toBe(false)
    expect(relayHome('https://party.example.com/')).toBeNull()
    expect(relayHome('HTTPS://party.example.com')).toBeNull()
    expect(relayHome('http://[fd00::1:2:3:4:5:6:7:8]')).toBeNull()
    expect(relayHome('http://[fd::1]')).toBeNull()
    expect(relayHome('http://[fd12:3456:789a:1:2:3:4:5]:8787')).toBe(true)
    expect(relayHome('http://127.0.0.1:8080')).toBeNull()
    expect(relayHome('https://party.example.com:65536')).toBeNull()
  })
})
