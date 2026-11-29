import type { ReactNode } from 'react'

// The party's film, opened from its room (PartyActivity.openPlayer): the film player over the room, in the
// party; Back from it comes back to the room. (Its code loaded only now.)
export function openFilm(nav: { push(node: ReactNode): void }, title: Record<string, unknown>) {
  const text = (v: unknown) => (typeof v === 'string' && v && v !== 'null' ? v : undefined)
  const id = text(title.id)
  if (!id) return
  const type = text(title.type) === 'series' || id.indexOf(':') >= 0 ? 'series' : 'movie'
  import('../player/Player').then(m => nav.push(
    <m.default type={type} id={id} name={text(title.name) ?? ''} episode={text(title.episode)} art={text(title.art)} party />), () => {})
}
