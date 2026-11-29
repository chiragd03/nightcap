import { describe, expect, it } from 'vitest'
import { ACTIVE, ALL, EARLIER, LAST, signIns } from './signIns'

// This browser's sign-ins, one per household: kept in localStorage, one used per tab (sessionStorage).

const memory = () => { const m = new Map<string, string>(); return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v) }, removeItem: (k: string) => { m.delete(k) } } }

describe('sign-ins', () => {
  it('the single sign-in kept before becomes the first, once (its key and profile; the old keys go)', () => {
    const local = memory()
    local.setItem('nightcap.device', 'k0')
    local.setItem('nightcap.profile', 'p0')
    const s = signIns(local, memory())
    expect(s.all()).toEqual([expect.objectContaining({ id: EARLIER, name: null, key: 'k0', profile: 'p0' })])
    expect(s.active()?.key).toBe('k0')
    expect(local.getItem('nightcap.device')).toBeNull()
    signIns(local, memory())
    expect(signIns(local, memory()).all()).toHaveLength(1)
  })

  it('each tab keeps its own; a new tab opens the one used last', () => {
    const local = memory(), tab1 = memory(), tab2 = memory()
    const a = signIns(local, tab1)
    a.add({ id: 'h1', name: 'Home', key: 'k1' })
    const b = signIns(local, tab2)
    expect(b.activeId()).toBe('h1')
    b.add({ id: 'h2', name: 'Cabin', key: 'k2' })
    // (Tab 1 stays on its own; a third tab opens the last used.)
    expect(signIns(local, tab1).activeId()).toBe('h1')
    expect(signIns(local, memory()).activeId()).toBe('h2')
    signIns(local, tab1).use('h2')
    expect(local.getItem(LAST)).toBe('h2')
  })

  it('a household removed: the tab using it uses none (never another by itself); the others stay', () => {
    const local = memory(), tab = memory()
    const s = signIns(local, tab)
    s.add({ id: 'h1', name: 'Home', key: 'k1' })
    s.add({ id: 'h2', name: 'Cabin', key: 'k2' })
    s.remove('h2')
    expect(s.activeId()).toBeNull()
    expect(tab.getItem(ACTIVE)).toBe('')
    expect(s.all().map(x => x.id)).toEqual(['h1'])
    s.use('h1')
    expect(s.activeId()).toBe('h1')
    s.leave()
    expect(s.activeId()).toBeNull()
  })

  it('profiles are per household; joining again replaces that household\'s sign-in', () => {
    const s = signIns(memory(), memory())
    s.add({ id: 'h1', name: 'Home', key: 'k1' })
    s.setProfile('p1')
    s.add({ id: 'h2', name: 'Cabin', key: 'k2' })
    expect(s.active()?.profile).toBeNull()
    s.use('h1')
    expect(s.active()?.profile).toBe('p1')
    s.add({ id: 'h1', name: 'Home', key: 'k1b' })
    expect(s.all().filter(x => x.id === 'h1')).toEqual([expect.objectContaining({ key: 'k1b', profile: null })])
  })

  it('the old keys stay until the list holding them is saved (storage full)', () => {
    const local = memory()
    local.setItem('nightcap.device', 'k0')
    const full = { ...local, setItem: (k: string, v: string) => { if (k === ALL) throw new Error('full'); local.setItem(k, v) } }
    signIns(full, memory())
    expect(local.getItem('nightcap.device')).toBe('k0')
    signIns(local, memory())
    expect(local.getItem('nightcap.device')).toBeNull()
  })

  it('a tab signing out of A doesn\'t open B, though another tab used B last (challenger signout.test)', () => {
    const local = memory(), tabA = memory(), tabB = memory()
    signIns(local, tabA).add({ id: 'A', name: 'A', key: 'ka' })
    signIns(local, tabB).add({ id: 'B', name: 'B', key: 'kb' })
    const s = signIns(local, tabA)
    s.remove('A'); s.leave()
    expect(signIns(local, tabA).activeId()).toBeNull()
  })

  it('the server naming a sign-in\'s household (by its key): the one kept from before identified', () => {
    const local = memory(), tab = memory()
    local.setItem('nightcap.device', 'k0')
    const s = signIns(local, tab)
    expect(s.activeId()).toBe(EARLIER)
    expect(s.identify('k0', 'h1', 'Home')).toBe(true)
    expect(s.active()).toEqual(expect.objectContaining({ id: 'h1', name: 'Home', key: 'k0' }))
    expect(local.getItem(LAST)).toBe('h1')
    expect(s.identify('k0', 'h1', 'Home')).toBe(false)
    expect(s.identify('k0', 'h1', 'Our home')).toBe(true)
    expect(s.active()?.name).toBe('Our home')
  })

  it('one household kept twice: the sign-in whose key answered stays, the other goes', () => {
    const local = memory(), tab = memory()
    local.setItem('nightcap.device', 'old')
    const s = signIns(local, tab)
    s.add({ id: 'h1', name: 'Home', key: 'new' })
    s.use(EARLIER)
    expect(s.identify('old', 'h1', 'Home')).toBe(true)
    expect(s.all().map(x => [x.id, x.key])).toEqual([['h1', 'old']])
    expect(s.activeId()).toBe('h1')
  })

  it('what isn\'t a sign-in is left out (an odd entry, broken JSON)', () => {
    const local = memory()
    local.setItem(ALL, JSON.stringify([{ id: 'h1', name: 'Home', key: 'k1', profile: null, at: 1 }, { id: 'x' }, null]))
    expect(signIns(local, memory()).all().map(x => x.id)).toEqual(['h1'])
    local.setItem(ALL, '{not json')
    expect(signIns(local, memory()).all()).toEqual([])
  })
})
