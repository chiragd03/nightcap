import { describe, expect, it } from 'vitest'
import { helloName, shortName } from './names'

// Names as shown (PartyNameTest.kt) and as said in hello.
describe('shortName', () => {
  it('short names stay as they are', () => {
    expect(shortName('Sam')).toBe('Sam')
    expect(shortName(' Fourteen chars ')).toBe('Fourteen chars')
  })
  it('long names are cut with an ellipsis', () => {
    expect(shortName('Christopher Alexander Fernandes')).toBe('Christopher A…')
    expect(shortName('Christopher  Alexander')).toBe('Christopher…')
    expect(shortName('😀'.repeat(20))).toBe('😀'.repeat(13) + '…')
  })
  it('takes out characters that could hide or reorder text', () => {
    expect(shortName('Sam‮evil​')).toBe('Samevil')
  })
})

describe('helloName', () => {
  it('the profile name, at most 40 letters, else Guest', () => {
    expect(helloName('Sam')).toBe('Sam')
    expect(helloName('  ')).toBe('Guest')
    expect(helloName(null)).toBe('Guest')
    expect(Array.from(helloName('😀'.repeat(50))).length).toBe(40)
  })
})
