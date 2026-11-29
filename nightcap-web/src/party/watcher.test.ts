import { describe, expect, it } from 'vitest'
import type { State } from './client'
import { PartyWatcher } from './watcher'
import type { Snap } from './wire'

// What the rest of the app is told (the TV's NightcapApp.partyChanged).

const snap = (open: boolean, id = 'tt1'): Snap => ({ n: 1, title: { kind: 'vod', id }, pick: null, playing: false, pos: 0, at: 0, open, started: false,
  stall: false, jumpWait: 6000, countdown: 3000, seq: null })
const st = (o: Partial<State> = {}): State => ({ code: '123456', host: false, link: 'connected', me: 'g', hostHere: true, ended: null, snap: snap(false),
  members: [{ id: 'h', name: 'Ana', host: true, here: true, status: null, avatar: null, copies: null }], ...o })

describe('the party watcher', () => {
  it('a guest elsewhere is told when the host starts, once per title; not on the party page, nor the host', () => {
    const w = new PartyWatcher()
    expect(w.changed(st(), false)).toBeNull()
    expect(w.changed(st({ snap: snap(true) }), false)).toBe('Ana started the watch party. Open Party in the menu to join in.')
    expect(w.changed(st({ snap: snap(true) }), false)).toBeNull()
    expect(w.changed(st({ snap: snap(true, 'tt2') }), false)).toBe('Ana started the watch party. Open Party in the menu to join in.')
    // (Taken back, then started again: told again.)
    w.changed(st(), false)
    expect(w.changed(st({ snap: snap(true, 'tt2') }), false)).not.toBeNull()
    expect(new PartyWatcher().changed(st({ snap: snap(true) }), true)).toBeNull()
    expect(new PartyWatcher().changed(st({ snap: snap(true), host: true }), false)).toBeNull()
    expect(new PartyWatcher().changed(st({ snap: snap(true), members: [] }), false)).toBe('The host started the watch party. Open Party in the menu to join in.')
  })
  it('the end, in the TV’s words, once; not for one’s own End or Leave, nor on the party page', () => {
    const end = (ended: string, o: Partial<State> = {}, onParty = false) => new PartyWatcher().changed(st({ ended, ...o }), onParty)
    expect(end('host')).toBe('The host ended the watch party.')
    expect(end('unreachable')).toBe("Couldn't reach the watch party.")
    expect(end('gone')).toBe('The watch party has ended.')
    expect(end('host_gone')).toBe('The watch party has ended.')
    expect(end('left')).toBeNull()
    expect(end('host', { host: true })).toBeNull()
    expect(end('expired', { host: true })).toBe('The watch party has ended.')
    expect(end('host', {}, true)).toBeNull()
    const w = new PartyWatcher()
    expect(w.changed(st({ ended: 'host' }), false)).not.toBeNull()
    expect(w.changed(st({ ended: 'host' }), false)).toBeNull()
  })
  it('a party picked up again (a reload, a handover): the title it’s on already isn’t news; the next one is', () => {
    const w = new PartyWatcher()
    w.quiet()
    expect(w.changed(st({ snap: null }), false)).toBeNull()
    expect(w.changed(st({ snap: snap(true) }), false)).toBeNull()
    expect(w.changed(st({ snap: snap(true, 'tt2') }), false)).toBe('Ana started the watch party. Open Party in the menu to join in.')
    // (Picked up while not started: its start, later, is news.)
    const v = new PartyWatcher()
    v.quiet()
    expect(v.changed(st(), false)).toBeNull()
    expect(v.changed(st({ snap: snap(true) }), false)).not.toBeNull()
  })

  it('a Start missed while away (a reload, the tab closed) is told on rejoining; one already seen isn’t; the end forgets it', () => {
    let shelf: string | null = null
    const kept = { get: () => shelf, set: (v: string | null) => { shelf = v } }
    // (This page saw the party, not started; then it was closed.)
    const before = new PartyWatcher(kept)
    expect(before.changed(st(), false, 'room1')).toBeNull()
    expect(JSON.parse(shelf!)).toEqual({ room: 'room1', open: null })
    // (Picked up again: started meanwhile. Told.)
    const after = new PartyWatcher(kept)
    after.quiet()
    expect(after.changed(st({ snap: null }), false, 'room1')).toBeNull()
    expect(after.changed(st({ snap: snap(true) }), false, 'room1')).toBe('Ana started the watch party. Open Party in the menu to join in.')
    expect(JSON.parse(shelf!)).toEqual({ room: 'room1', open: 'tt1' })
    // (Picked up again with the same Start: not told twice.)
    const again = new PartyWatcher(kept)
    again.quiet()
    expect(again.changed(st({ snap: snap(true) }), false, 'room1')).toBeNull()
    // (Kept for another room: as seen.)
    const other = new PartyWatcher(kept)
    other.quiet()
    expect(other.changed(st({ snap: snap(true, 'tt9') }), false, 'room2')).toBeNull()
    // (The party ends: forgotten.)
    again.changed(st({ ended: 'host' }), false, null)
    expect(shelf).toBeNull()
    // (Storage that throws: no harm.)
    const broken = new PartyWatcher({ get: () => { throw new Error('x') }, set: () => { throw new Error('x') } })
    broken.quiet()
    expect(broken.changed(st({ snap: snap(true) }), false, 'room1')).toBeNull()
  })
})
