import type { ReactNode } from 'react'
import { loadParty } from './lite'

// The party's screen (its room when in a party, else Join), its code loaded first: one screen, brought back
// (closing the screens over it) rather than opened again (PartyActivity.room's CLEAR_TOP | SINGLE_TOP).
// From the side menu's party entry (Nav.kt:72-74), the host's start, Watch together.
// [room]: opened for the room (the host's start, Watch together), not the side menu's Join party, which
// opens the room only in a party not ended.
export function openParty(nav: { bring(tag: string, node: ReactNode): void }, room = false) {
  Promise.all([loadParty(), import('../screens/Party')]).then(([m, s]) => {
    const st = m.peek().state
    nav.bring('party', <s.default mode={room || (st && st.ended === null) ? 'room' : 'join'} opened={++opened} />)
  }, () => {})
}
let opened = 0
