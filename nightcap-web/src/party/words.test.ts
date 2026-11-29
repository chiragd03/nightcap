import { describe, expect, it } from 'vitest'
import { codeAfter, confirmButton, confirmLine, endedWords, joinProblemWords, lifeOf } from './words'

// The join screen's code entry (PartyActivity press/tryJoin), and words that differ from the TV's.
describe('codeAfter', () => {
  it('digits typed, one by one: the sixth joins', () => {
    let code = ''
    for (const d of '12345') {
      const n = codeAfter(code, false, { value: code + d })
      expect(n.join).toBe(false)
      code = n.code
    }
    expect(codeAfter(code, false, { value: code + '6' })).toEqual({ code: '123456', join: true })
  })
  it('pasted (with spaces or a dash, over whatever was there): its first six digits, and it joins', () => {
    expect(codeAfter('', false, { paste: '123 456' })).toEqual({ code: '123456', join: true })
    expect(codeAfter('98', false, { paste: 'code: 123-456 thanks' })).toEqual({ code: '123456', join: true })
    expect(codeAfter('123456', true, { paste: '123456' })).toEqual({ code: '123456', join: true })
    expect(codeAfter('', false, { paste: '12 34' })).toEqual({ code: '1234', join: false })
  })
  it('a paste with no digits changes nothing; an autofill (six digits at once) is a paste', () => {
    expect(codeAfter('12', false, { paste: 'hello' })).toEqual({ code: '12', join: false })
    expect(codeAfter('12', false, { value: '12654321' })).toEqual({ code: '654321', join: true })
    expect(codeAfter('', false, { value: '654321' })).toEqual({ code: '654321', join: true })
  })
  it('a code standing alone wins over the first six digits of a longer number', () => {
    expect(codeAfter('', false, { paste: 'Party on 2026-11-25 at 8, code 123456' })).toEqual({ code: '123456', join: true })
    expect(codeAfter('', false, { paste: 'Ring 07700900123, code 123 456' })).toEqual({ code: '123456', join: true })
    expect(codeAfter('', false, { paste: '1234567890' })).toEqual({ code: '123456', join: true })
  })
  it('keypad keys: a key on a full code does nothing', () => {
    expect(codeAfter('12', false, { key: '3' })).toEqual({ code: '123', join: false })
    expect(codeAfter('123456', false, { key: '7' })).toEqual({ code: '123456', join: false })
  })
  it('after a code that didn’t work: a digit starts a new code; Delete keeps the rest for fixing', () => {
    expect(codeAfter('123456', true, { key: '7' })).toEqual({ code: '7', join: false })
    expect(codeAfter('123456', true, { value: '1234567' })).toEqual({ code: '7', join: false })
    // (Typed with the caret elsewhere: still a new code, never the old one joined again.)
    expect(codeAfter('123456', true, { value: '7123456' })).toEqual({ code: '7', join: false })
    expect(codeAfter('123456', true, { value: '1293456' })).toEqual({ code: '9', join: false })
    expect(codeAfter('123456', true, { value: '12345' })).toEqual({ code: '12345', join: false })
    expect(codeAfter('12345', false, { value: '123459' })).toEqual({ code: '123459', join: true })
  })
})

describe('words', () => {
  it('a second press is asked for by what made the first', () => {
    expect(confirmButton('mouse', true)).toBe('Click again to end it')
    expect(confirmButton('touch', false)).toBe('Tap again to leave')
    expect(confirmButton('key', false)).toBe('Press again to leave')
    expect(confirmLine('mouse', true)).toBe('Click again to end the party for everyone')
    expect(confirmLine('touch', false)).toBe('Tap again to leave the party')
  })
  it('the TV’s words otherwise', () => {
    expect(joinProblemWords('NOT_FOUND')).toBe("No party with that code. Check the six digits with the host, or add the host's party relay in Nightcap on the web.")
    expect(joinProblemWords('UNREACHABLE')).toBe("Can't reach the party relay. Make sure it's running, then try again.")
    expect(endedWords('host', false, 'Sam', 10, 6 * 3600_000)).toBe('Sam ended the party.')
    expect(endedWords('full', false, 'Sam', 10, 1)).toBe('The party is full (10 TVs).')
    expect(endedWords('expired', false, 'Sam', 10, 3600_000)).toBe('Parties last 1 hour, so this one ended.')
    expect(endedWords('gone', false, 'Sam', 10, 1)).toBe('The party has ended.')
  })
})

describe('a party\'s life', () => {
  it('a live channel\'s lasts its relay\'s live life, in the ended words too', () => {
    const limits = { lifeMs: 6 * 3_600_000, liveLifeMs: 12 * 3_600_000 }
    expect(lifeOf(limits, { kind: 'live', id: 'c1' })).toBe(12 * 3_600_000)
    expect(lifeOf(limits, { kind: 'vod', id: 'tt1' })).toBe(6 * 3_600_000)
    expect(lifeOf(limits, null)).toBe(6 * 3_600_000)
    expect(endedWords('expired', false, 'Test', 10, lifeOf(limits, { kind: 'live' }))).toBe('Parties last 12 hours, so this one ended.')
  })
})
