import { describe, expect, it } from 'vitest'
import { ApiError } from './errors'
import { relayRefusal, relaysBody, SAVE_FAILED, TOO_SLOW } from './partyRelays'

const refused = (status: number, data: unknown, message = (data as { error?: string })?.error ?? '') =>
  new ApiError(message, status, 'json', new Headers(), data)

describe('relaysBody', () => {
  it('sends each address, and a name only when there is one', () => {
    expect(relaysBody([{ url: 'https://a.example.org' }, { url: 'http://192.168.1.5:8080', name: 'Home' }, { url: 'https://b.example.org', name: '' }]))
      .toEqual({ relays: [{ url: 'https://a.example.org' }, { url: 'http://192.168.1.5:8080', name: 'Home' }, { url: 'https://b.example.org' }] })
  })
  it('never sends anything else (no party_relays, warning or home)', () => {
    const body = relaysBody([{ url: 'https://a.example.org', name: 'A', warning: 'unreachable', home: false } as never])
    expect(Object.keys(body)).toEqual(['relays'])
    expect(Object.keys(body.relays[0])).toEqual(['url', 'name'])
  })
})

describe('relayRefusal', () => {
  it("the new relay's refusal: the server's words alone, even starting lowercase", () => {
    expect(relayRefusal(refused(400, { error: "https needs the relay's name, not a number address", index: 2 }), 2))
      .toEqual({ why: "https needs the relay's name, not a number address", index: 2 })
  })
  it('a kept relay at fault is numbered from 1', () => {
    expect(relayRefusal(refused(400, { error: 'That relay is in the list already (number 1)', index: 0 }), 2).why)
      .toBe('Relay 1: That relay is in the list already (number 1)')
  })
  it('the list itself (index null): the words alone', () => {
    expect(relayRefusal(refused(400, { error: 'At most 5 party relays', index: null }), 5)).toEqual({ why: 'At most 5 party relays', index: null })
  })
  it('too many saves: the server says so', () => {
    expect(relayRefusal(refused(429, { error: 'Too many changes. Wait a minute, then try again.' })).why).toBe('Too many changes. Wait a minute, then try again.')
  })
  it('too big, raw answers and a slow server: plain words', () => {
    expect(relayRefusal(refused(413, { error: 'too big', index: null })).why).toBe(SAVE_FAILED)
    expect(relayRefusal(refused(400, { error: 'bad request: not JSON', index: null })).why).toBe(SAVE_FAILED)
    expect(relayRefusal(new DOMException('timed out', 'TimeoutError')).why).toBe(TOO_SLOW)
  })
})
