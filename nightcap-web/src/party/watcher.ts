// What the rest of the app is told of the party (the TV's NightcapApp.partyChanged): its end, said once
// (not to the device that ended or left it itself), and a start by the host, for a guest who isn't on the
// party's page or in its player (the app takes them to the room, or tells them: components/AppNotice).

import type { State } from './client'

export const START_TAIL = 'started the watch party. Open Party in the menu to join in.'

/** Where the title last seen started is kept, for its room (a reload, another tab, picks it up). */
export type Kept = { get(): string | null; set(v: string | null): void }

export class PartyWatcher {
  private kept: Kept | null
  constructor(kept: Kept | null = null) { this.kept = kept }

  /** The title last seen started (open) in the party, and the end last told. */
  private openSeen: string | null = null
  private written: string | null | undefined = undefined
  private endTold: string | null = null
  /** A party picked up again (a reload, a tab handed it): its first moment is compared with what was
   * seen before it (kept for its room), not told as news. */
  private quietNext = false

  /** The party is being picked up again: its title started already isn't told again. */
  quiet() { this.quietNext = true }

  /** What to tell now, or null. [onPartyScreen]: the party's own page is open (it says these itself). */
  changed(st: State | null, onPartyScreen: boolean, roomId: string | null = null): string | null {
    if (!st) return null
    if (st.ended !== null) {
      this.openSeen = null
      this.write(null)
      const key = `${st.code}|${st.ended}`
      // (Not told on the device that ended or left it itself.)
      if (this.endTold === key || st.ended === 'left' || (st.ended === 'host' && st.host)) return null
      this.endTold = key
      if (onPartyScreen) return null
      return st.ended === 'host' ? 'The host ended the watch party.'
        : st.ended === 'unreachable' ? "Couldn't reach the watch party." : 'The watch party has ended.'
    }
    const started = st.snap?.open && typeof st.snap.title.id === 'string' ? st.snap.title.id : null
    // (Back in it after a reload or a handover: what it's on now was told before (or seen), not news.)
    if (this.quietNext) {
      if (!st.snap) return null
      this.quietNext = false
      // (What was seen before (the TV's own memory across a restart): a Start since then is told; with
      // nothing kept for this room, what it's on now counts as seen.)
      const before = this.read(roomId)
      this.openSeen = before === undefined ? started : before
    }
    if (started === null) { this.openSeen = null; this.write(roomId === null ? undefined : JSON.stringify({ room: roomId, open: null })); return null }
    if (this.openSeen === started) { this.write(roomId === null ? undefined : JSON.stringify({ room: roomId, open: started })); return null }
    this.openSeen = started
    if (roomId !== null) this.write(JSON.stringify({ room: roomId, open: started }))
    if (st.host || onPartyScreen) return null
    return `${st.members.find(m => m.host)?.name || 'The host'} ${START_TAIL}`
  }

  /** The title kept as seen started in room [roomId] (null: none started); undefined: nothing kept for it. */
  private read(roomId: string | null): string | null | undefined {
    if (roomId === null) return undefined
    try {
      const k = JSON.parse(this.kept?.get() ?? 'null')
      return k && k.room === roomId ? (typeof k.open === 'string' ? k.open : null) : undefined
    } catch { return undefined }
  }
  /** Keeps [v] (null: forgets; undefined: nothing to keep), only when it changed. */
  private write(v: string | null | undefined) {
    if (v === undefined || v === this.written) return
    this.written = v
    try { this.kept?.set(v) } catch { /* storage blocked */ }
  }
}
