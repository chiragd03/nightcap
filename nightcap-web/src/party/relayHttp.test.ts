import { describe, expect, it } from 'vitest'
import { decide, lookupOf, roomOf, roomProblem, roomSocket, ticketOf, ticketProblem, type Lookup } from './relayHttp'

// The server's ticket, the relay's room and code answers, and a join over several relays (PartyAnswersTest.kt).
const room = '0123456789abcdef0123456789abcdef'
const L = (kind: Lookup['kind'], roomId?: string) => (kind === 'found' ? { kind, roomId: roomId! } : { kind }) as Lookup

describe('tickets', () => {
  it('a ticket is read', () => {
    const t = ticketOf({ ticket: 'v1.k.r.1.h.n.s', expiresAt: 1767225600000, relay: { url: 'https://nightcap-party.someone.workers.dev', name: 'Our relay', home: false, relayId: 'k3x9' } })!
    expect(t).toEqual({ ticket: 'v1.k.r.1.h.n.s', expiresAt: 1767225600000, relay: { url: 'https://nightcap-party.someone.workers.dev', name: 'Our relay', home: false, relayId: 'k3x9' } })
    expect(ticketOf({ ticket: 'x', expiresAt: 1, relay: { url: 'http://192.168.1.10:8787', name: 'Home' } })!.relay.home).toBe(true)
  })
  it('a bad ticket answer is none', () => {
    expect(ticketOf('not json')).toBeNull()
    expect(ticketOf({ ticket: '', relay: { url: 'https://party.example.com' } })).toBeNull()
    expect(ticketOf({ ticket: 'a b', relay: { url: 'https://party.example.com' } })).toBeNull()
    expect(ticketOf({ ticket: 'x' })).toBeNull()
    expect(ticketOf({ ticket: 'x', relay: { url: 'http://127.0.0.1:8787' } })).toBeNull()
  })
  it('why no ticket', () => {
    expect(ticketProblem(503, 'not_setup')).toBe('NO_PARTIES')
    expect(ticketProblem(503, null)).toBe('BUSY')
    expect(ticketProblem(429, 'Too many')).toBe('TOO_MANY')
    expect(ticketProblem(500, null)).toBe('SERVER')
    expect(ticketProblem(401, 'unknown device')).toBe('SERVER')
  })
})

describe('rooms', () => {
  it('a room is read', () => {
    expect(roomOf(JSON.stringify({ roomId: room, hostToken: 'tok', code: '123456' }))).toEqual({ roomId: room, code: '123456', hostToken: 'tok' })
    expect(roomOf(JSON.stringify({ roomId: 'ABC', hostToken: 'tok', code: '123456' }))).toBeNull()
    expect(roomOf(JSON.stringify({ roomId: room, hostToken: 'tok', code: '12345' }))).toBeNull()
    expect(roomOf(JSON.stringify({ roomId: room, code: '123456' }))).toBeNull()
    expect(roomOf('<html>')).toBeNull()
  })
  it('why no room', () => {
    expect(roomProblem(503, '{"error":"not_setup"}')).toBe('SERVER')
    expect(roomProblem(401, '{"error":"ticket"}')).toBe('SERVER')
    expect(roomProblem(401, '{"error":"ticket_time"}')).toBe('SERVER')
    expect(roomProblem(429, '{"error":"too_many"}')).toBe('TOO_MANY')
    expect(roomProblem(503, '{"error":"busy"}')).toBe('BUSY')
    expect(roomProblem(503, '{"error":"settings"}')).toBe('SERVER')
    expect(roomProblem(500, '{"error":"failed"}')).toBe('SERVER')
    expect(roomProblem(530, '<html>error 1033</html>')).toBe('UNREACHABLE')
    expect(roomProblem(502, 'Bad gateway')).toBe('UNREACHABLE')
  })
  it('the socket address follows the relay’s scheme', () => {
    expect(roomSocket('https://party.example.com', room)).toBe(`wss://party.example.com/v1/rooms/${room}`)
    expect(roomSocket('http://192.168.1.10:8787', room)).toBe(`ws://192.168.1.10:8787/v1/rooms/${room}`)
  })
})

describe('codes', () => {
  it('a code answer is read', () => {
    expect(lookupOf(200, JSON.stringify({ roomId: room }))).toEqual(L('found', room))
    expect(lookupOf(200, JSON.stringify({ roomId: room.toUpperCase() }))).toEqual(L('notFound'))
    expect(lookupOf(200, '{"roomId":"abc"}')).toEqual(L('notFound'))
    expect(lookupOf(200, '<html>')).toEqual(L('notFound'))
    expect(lookupOf(404, '{"error":"not_found"}')).toEqual(L('notFound'))
    expect(lookupOf(429, '{"error":"too_many"}')).toEqual(L('tooMany'))
    expect(lookupOf(429, '{"error":"busy"}')).toEqual(L('busy'))
    expect(lookupOf(503, '{"error":"settings"}')).toEqual(L('failed'))
    expect(lookupOf(502, 'Bad gateway')).toEqual(L('noAnswer'))
  })
  it('the first relay with the room is joined', () => {
    const other = 'fedcba9876543210fedcba9876543210'
    expect(decide([[1, L('notFound')], [2, L('found', room)]], 3)).toEqual({ kind: 'join', index: 2, roomId: room })
    expect(decide([[2, L('found', room)], [0, L('found', other)]], 3)).toEqual({ kind: 'join', index: 2, roomId: room })
    expect(decide([[0, lookupOf(200, '{"roomId":"nope"}')]], 2)).toEqual({ kind: 'wait' })
    expect(decide([[0, lookupOf(200, '{}')], [1, lookupOf(200, JSON.stringify({ roomId: room }))]], 2)).toEqual({ kind: 'join', index: 1, roomId: room })
  })
  it('nowhere says why', () => {
    expect(decide([[0, L('notFound')], [1, L('notFound')]], 2)).toEqual({ kind: 'fail', problem: 'NOT_FOUND' })
    expect(decide([[0, L('notFound')], [1, L('tooMany')]], 2)).toEqual({ kind: 'fail', problem: 'WRONG_CODES' })
    expect(decide([[0, L('busy')], [1, L('noAnswer')]], 2)).toEqual({ kind: 'fail', problem: 'BUSY' })
    expect(decide([[0, L('notFound')], [1, L('noAnswer')]], 2)).toEqual({ kind: 'fail', problem: 'NOT_FOUND' })
    expect(decide([[0, L('failed')], [1, L('noAnswer')]], 2)).toEqual({ kind: 'fail', problem: 'SERVER' })
    expect(decide([[0, L('notFound')], [1, L('failed')]], 2)).toEqual({ kind: 'fail', problem: 'SERVER' })
    expect(decide([[0, L('noAnswer')], [1, L('noAnswer')]], 2)).toEqual({ kind: 'fail', problem: null })
  })
})
