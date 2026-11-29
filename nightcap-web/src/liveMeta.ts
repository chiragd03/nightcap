import type { LiveCard } from './api'
import type { Title } from './party/live'

// The line under a live channel's name, as the Android TV writes it (LivePlayerActivity.showInfo, Channel.meta),
// which a watch party shares with its channel: a household's own item, its own line and (an event) the source
// playing; a channel, its kind, two languages and two countries.

export function liveMeta(c: LiveCard, playing: string | null): string {
  if (c.state) {
    const source = c.channels && c.channels.length > 1 ? c.channels.find(x => x.id === playing)?.name ?? null : null
    return [c.about?.trim() ? c.about : null, source].filter((x): x is string => !!x).join('  ·  ')
  }
  return [c.kindName, ...c.languages.slice(0, 2).map(l => l.name), ...c.countries.slice(0, 2).map(x => x.name)].filter(x => x && x.trim()).join(' · ')
}

/** A friend's channel, from the party's title only (the TV's channelOf): no favourite, no sources. */
export const cardOf = (t: Title): LiveCard => ({
  id: t.id, name: t.name, logo: t.logo, mono: t.mono, hue: t.hue, kind: '', kindName: '', countries: [], languages: [],
  favourite: false, state: 'live', about: t.meta || undefined,
})

/** (A party's host) the channel to share: the one its player came with; opened again for its party without
 * it (a reload, another tab, a bare address), the party's own channel (the TV's hostChannel, else channelOf).
 * [info]: what this household's server said of the source playing. */
export function hostCard(event: LiveCard | undefined, hosted: Title | null, info: LiveCard | undefined): LiveCard | undefined {
  if (event && (!hosted || event.id === hosted.id)) return event
  return hosted ? cardOf(hosted) : info
}
