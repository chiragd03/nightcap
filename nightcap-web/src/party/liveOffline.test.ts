import { describe, expect, it } from 'vitest'
import { OfflineCheck } from './liveOffline'

// Offline in a live party: the browser says so, or three stream fetches failed while the party's relay
// doesn't answer either (a Wi-Fi without internet); online again once both answer.

function rig() {
  const r = { online: true, relay: true, asked: 0 }
  const c = new OfflineCheck({ online: () => r.online, reachable: async () => { r.asked++; return r.relay } })
  return { r, c }
}

describe('OfflineCheck', () => {
  it('the browser offline: at once', async () => {
    const { r, c } = rig()
    r.online = false
    expect(await c.failed()).toBe(true)
  })
  it('three failed fetches and no relay: offline; fewer, or the relay answering: the link', async () => {
    const { r, c } = rig()
    r.relay = false
    expect(await c.failed()).toBe(false)
    expect(await c.failed()).toBe(false)
    expect(r.asked).toBe(0)
    expect(await c.failed()).toBe(true)
    const b = rig()
    for (let i = 0; i < 4; i++) expect(await b.c.failed()).toBe(false)
    expect(b.r.asked).toBe(2)
  })
  it('a stream playing starts the count again', async () => {
    const { r, c } = rig()
    r.relay = false
    await c.failed(); await c.failed()
    c.played()
    expect(await c.failed()).toBe(false)
  })
  it('back online only when the browser and the relay both answer; then the count starts again', async () => {
    const { r, c } = rig()
    r.relay = false
    for (let i = 0; i < 3; i++) await c.failed()
    expect(await c.back()).toBe(false)
    r.relay = true; r.online = false
    expect(await c.back()).toBe(false)
    r.online = true
    expect(await c.back()).toBe(true)
    r.relay = false
    expect(await c.failed()).toBe(false)
  })
})
