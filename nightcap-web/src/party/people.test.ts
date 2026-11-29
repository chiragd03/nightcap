import { describe, expect, it } from 'vitest'
import { personWords } from './people'
import type { Member } from './wire'

const m = (o: Partial<Member>): Member => ({ id: 'a', name: 'Ana', here: true, host: false, ...o } as Member)
const said = (o: Record<string, unknown>) => ({ status: { title: 'tt1', ready: true, copy: 'exact', ...o } } as Partial<Member>)

describe('the player’s people list (WatchActivity partyPerson)', () => {
  it('someone who left the film, still in the party, is Away; the host is Host · Away', () => {
    expect(personWords(m(said({ watching: false, ready: false })), false, 'tt1')[0]).toBe('Away')
    expect(personWords(m({ host: true, ...said({ watching: false, ready: false }) }), false, 'tt1')[0]).toBe('Host · Away')
    expect(personWords(m({ host: true, ...said({}) }), false, 'tt1')[0]).toBe('Host')
    expect(personWords(m({ host: true }), false, 'tt1')[0]).toBe('Host')
    expect(personWords(m({ here: false, host: true }), false, 'tt1')[0]).toBe('Away')
  })
})
