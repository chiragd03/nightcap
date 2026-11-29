import { describe, expect, test } from 'vitest'
import { liveTitle, streamsOf } from './liveParty'
import type { LiveCard } from '../livetv'

// T6 challenge V1: a host back in its live party's player plays the links it shared; the channel it shares
// again (the minute's refresh, a new link) keeps their recipes, so friends can still open them.
describe('the host\'s shared links', () => {
  const card: LiveCard = { id: 'ev1', name: 'Match', logo: null, mono: 'MA', hue: 20, kind: 'sports', kindName: 'Sports', countries: [], languages: [], favourite: false,
    state: 'live', about: 'Final', channels: [{ id: 'a', name: 'Feed A' }, { id: 'b', name: 'Feed B' }] }
  const links = [
    { url: 'https://home.example/s/abcdefghijklmnop/0', hls: true, recipe: { kind: 'test', key: 1 } },
    { url: 'https://cdn.example/b.m3u8', hls: true, recipe: null },
  ]

  test('kept with their recipes, played again, and shared again with them', () => {
    const kept = streamsOf(links)
    expect(kept[0].recipe).toEqual({ kind: 'test', key: 1 })
    expect('recipe' in kept[1]).toBe(false)
    const t = liveTitle(card, 'b', kept, 0, 'Final  ·  Feed B')!
    expect(t.links).toEqual([
      { url: links[0].url, hls: true, recipe: { kind: 'test', key: 1 } },
      { url: links[1].url, hls: true, recipe: null },
    ])
    expect(t).toMatchObject({ id: 'ev1', src: 'b', link: 0, meta: 'Final  ·  Feed B' })
  })

  test('nothing to share before a stream plays', () => {
    expect(liveTitle(card, 'a', streamsOf(links), null, '')).toBeNull()
    expect(liveTitle(card, 'a', [], 0, '')).toBeNull()
  })
})
