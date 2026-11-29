import { describe, expect, it } from 'vitest'
import { Tabs, type Channel } from './tabs'
import { FakeTime, memoryStorage } from './testkit'

// One tab holds the party (D9): the record in shared storage is the authority, the channel carries news.

/** Tabs of one browser: one storage, one channel (a tab's messages reach every other tab, not itself). */
function browser() {
  const time = new FakeTime()
  const storage = memoryStorage()
  const ports: (Channel & { tab?: Tabs; frozen?: boolean; gone?: boolean })[] = []
  let ids = 0
  const open = () => {
    const port: Channel & { frozen?: boolean; gone?: boolean } = {
      onmessage: null,
      postMessage: m => { for (const p of ports) if (p !== port && !p.frozen && !p.gone) time.setTimeout(() => { if (!p.frozen && !p.gone) p.onmessage?.({ data: m }) }, 1) },
      close: () => {},
    }
    ports.push(port)
    const n = ++ids
    const tab = new Tabs({ storage, channel: port, setTimeout: time.setTimeout, random: () => (n * 0.1) % 1 })
    return { tab, port }
  }
  return { time, storage, open }
}

describe('one tab holds the party', () => {
  it('the first tab takes it; a second, with the first alive, does not', async () => {
    const b = browser()
    const a = b.open(), c = b.open()
    const p = a.tab.claim()
    await b.time.advance(2000)
    expect(await p).toBe(true)
    const q = c.tab.claim()
    await b.time.advance(2000)
    expect(await q).toBe(false)
    expect(a.tab.holds()).toBe(true)
    expect(c.tab.holds()).toBe(false)
  })
  it('two tabs claiming at the same moment: exactly one holds it', async () => {
    const b = browser()
    const a = b.open(), c = b.open()
    const [p, q] = [a.tab.claim(), c.tab.claim()]
    await b.time.advance(2000)
    const won = [await p, await q]
    expect(won.filter(Boolean).length).toBe(1)
    expect([a.tab.holds(), c.tab.holds()].filter(Boolean).length).toBe(1)
  })
  it('the holder closes: another tab holds it within a second', async () => {
    const b = browser()
    const a = b.open(), c = b.open()
    let byeHeard = false
    c.tab.onBye = () => { byeHeard = true }
    const p = a.tab.claim()
    await b.time.advance(2000)
    await p
    a.tab.bye()
    a.port.gone = true
    await b.time.advance(10)
    expect(byeHeard).toBe(true)
    const q = c.tab.claim()
    await b.time.advance(2000)
    expect(await q).toBe(true)
  })
  it('a crashed holder (no goodbye): a tab that asks gets no answer and takes it', async () => {
    const b = browser()
    const a = b.open(), c = b.open()
    const p = a.tab.claim()
    await b.time.advance(2000)
    await p
    a.port.gone = true
    const q = c.tab.claim()
    await b.time.advance(2000)
    expect(await q).toBe(true)
    expect(a.tab.holds()).toBe(false)
  })
  it('a frozen holder taken over, then thawed (its socket died quietly): it sees at once it no longer holds it', async () => {
    const b = browser()
    const a = b.open(), c = b.open()
    let lost = 0
    a.tab.onLost = () => lost++
    const p = a.tab.claim()
    await b.time.advance(2000)
    await p
    a.port.frozen = true
    const q = c.tab.claim()
    await b.time.advance(2000)
    expect(await q).toBe(true)
    a.port.frozen = false
    // (Before any message reaches it: the record, read at once, says so.)
    expect(a.tab.holds()).toBe(false)
    expect(c.tab.holds()).toBe(true)
  })
  it('two thawed tabs at once: neither takes it from the live holder', async () => {
    const b = browser()
    const a = b.open(), c = b.open(), d = b.open()
    const p = d.tab.claim()
    await b.time.advance(2000)
    await p
    const [x, y] = [a.tab.claim(), c.tab.claim()]
    await b.time.advance(2000)
    expect([await x, await y]).toEqual([false, false])
    expect(d.tab.holds()).toBe(true)
  })
  it('a tab that doesn’t hold it can’t take it while the holder is alive (no takeover), however often it asks', async () => {
    const b = browser()
    const a = b.open(), c = b.open()
    const p = a.tab.claim()
    await b.time.advance(2000)
    await p
    for (let i = 0; i < 3; i++) {
      const q = c.tab.claim()
      await b.time.advance(2000)
      expect(await q).toBe(false)
    }
    expect(a.tab.holds()).toBe(true)
  })
  it('the party over here: the place is let go, and the next tab takes it at once', async () => {
    const b = browser()
    const a = b.open(), c = b.open()
    const p = a.tab.claim()
    await b.time.advance(2000)
    await p
    a.tab.release()
    const q = c.tab.claim()
    await b.time.advance(2000)
    expect(await q).toBe(true)
  })
})

describe('a busy holder keeps the party', () => {
  it('one missed answer is not enough: a holder answering the second ask keeps it', async () => {
    const b = browser()
    const a = b.open(), c = b.open()
    const p = a.tab.claim()
    await b.time.advance(2000)
    await p
    // (Busy through the first ask: it never answers that one.)
    a.port.frozen = true
    const q = c.tab.claim()
    await b.time.advance(500)
    a.port.frozen = false
    await b.time.advance(2000)
    expect(await q).toBe(false)
    expect(a.tab.holds()).toBe(true)
  })
})
