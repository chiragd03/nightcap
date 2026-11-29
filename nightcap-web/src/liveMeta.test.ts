import { describe, expect, it } from 'vitest'
import type { LiveCard } from './api'
import { cardOf, hostCard, liveMeta } from './liveMeta'
import type { Title } from './party/live'

const card = (o: Partial<LiveCard>): LiveCard => ({ id: 'c', name: 'C', logo: null, mono: 'C', hue: 0, kind: 'news', kindName: 'News',
  countries: [], languages: [], favourite: false, ...o })

describe('liveMeta (as the TV shares it)', () => {
  it('a channel: its kind, two languages, two countries', () => {
    expect(liveMeta(card({ languages: [{ id: 'en', name: 'English' }, { id: 'de', name: 'German' }, { id: 'fr', name: 'French' }],
      countries: [{ id: 'de', name: 'Germany' }] }), null)).toBe('News · English · German · Germany')
    expect(liveMeta(card({ kindName: '' }), null)).toBe('')
  })
  it('a household\'s own item: its line, and an event\'s source playing', () => {
    const ev = card({ state: 'live', about: 'EuroLeague', channels: [{ id: 'a', name: 'Nova Sports' }, { id: 'b', name: 'Cosmote' }] })
    expect(liveMeta(ev, 'b')).toBe('EuroLeague  ·  Cosmote')
    expect(liveMeta(card({ state: '24/7', about: 'Demo League' }), 'x')).toBe('Demo League')
    expect(liveMeta(card({ state: 'live', about: ' ' , channels: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] }), 'a')).toBe('A')
  })
})

describe('hostCard', () => {
  const hosted: Title = { id: 'ev1', name: 'Derby', meta: 'EuroLeague  ·  Nova', logo: null, mono: 'DB', hue: 3, src: 'nova', links: [], link: 0 }
  it('reopened without its card: the party\'s own channel, with its shared line', () => {
    const c = hostCard(undefined, hosted, card({ id: 'nova', name: 'Nova Sports' }))!
    expect(c.id).toBe('ev1')
    expect(c.name).toBe('Derby')
    expect(liveMeta(c, 'nova')).toBe('EuroLeague  ·  Nova')
  })
  it('its own event card when it is the party\'s; else what it came with', () => {
    const ev = card({ id: 'ev1', state: 'live', about: 'EuroLeague', channels: [{ id: 'nova', name: 'Nova' }, { id: 'x', name: 'X' }] })
    expect(hostCard(ev, hosted, undefined)).toBe(ev)
    expect(hostCard(ev, null, undefined)).toBe(ev)
    const info = card({ id: 'nova' })
    expect(hostCard(undefined, null, info)).toBe(info)
    expect(cardOf(hosted).favourite).toBe(false)
  })
})
