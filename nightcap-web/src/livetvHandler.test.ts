import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXTENSION_RETRY_MS, EXTENSION_TIMEOUT_MS, EXTENSION_URL, extensionHandler, forgetExtension, opened, retryAfterHeader } from './livetvHandler'

// The Live TV extension, loaded from the server as the app runs (never built in), with a ticket in its address:
// used when it's there; none when it isn't or won't load (the items that need it are skipped, as ever). A
// definite answer is kept for the page; a failed ticket, a 503 or the file not reached is asked again later, at
// most once a minute (or when the server says). The whole load gets 10 s; one load at a time.

const ctx = { link: '/s/tok/1', recipe: {}, target: async () => 'https://example.test/a.m3u8' }
const ticket = async () => ({ ticket: '1700000000.abc+/=' })
const status404 = async () => ({ status: 404 })
beforeEach(() => forgetExtension())
afterEach(() => vi.useRealTimers())

describe('the Live TV extension', () => {
  it('asked for at its full path, with the ticket in its address', async () => {
    const load = vi.fn(async () => ({ handler: async () => 'https://x.test/a.m3u8' }))
    await extensionHandler({ ticket, load, status: status404 })
    expect(EXTENSION_URL).toBe('/app/extensions/livetv.js')
    expect(load).toHaveBeenCalledWith('/app/extensions/livetv.js?t=1700000000.abc%2B%2F%3D')
  })

  it('there: its handler opens the streams, kept for the page', async () => {
    const h = vi.fn(async () => ({ url: 'https://example.test/play.m3u8' }))
    const load = vi.fn(async () => ({ handler: h }))
    const got = await extensionHandler({ ticket, load, status: status404 })
    expect(opened(await got!(ctx))).toEqual({ url: 'https://example.test/play.m3u8' })
    await extensionHandler({ ticket, load, status: status404 }, () => Date.now() + 10 * EXTENSION_RETRY_MS)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('the file answering 404 with a ticket in hand (no extension here): none, kept for the page', async () => {
    let now = 1_000_000
    const load = vi.fn(() => Promise.reject(new TypeError('Failed to fetch dynamically imported module')))
    expect(await extensionHandler({ ticket, load, status: status404 }, () => now)).toBeNull()
    now += 10 * EXTENSION_RETRY_MS
    await extensionHandler({ ticket, load, status: status404 }, () => now)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('a file that answered but won’t run, or has no handler: none, kept', async () => {
    expect(await extensionHandler({ ticket, load: () => Promise.reject(new SyntaxError('x')), status: async () => ({ status: 200 }) })).toBeNull()
    forgetExtension()
    expect(await extensionHandler({ ticket, load: async () => ({}), status: status404 })).toBeNull()
    forgetExtension()
    expect(await extensionHandler({ ticket, load: async () => ({ handler: null }), status: status404 })).toBeNull()
  })

  it('no ticket (a failure, a 503, no network) or the file not reached: none now, asked again after a minute', async () => {
    let now = 1_000_000
    const load = vi.fn(async () => ({ handler: async () => 'https://x.test/a.m3u8' }))
    const failing = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')))
    expect(await extensionHandler({ ticket: failing, load, status: status404 }, () => now)).toBeNull()
    now += EXTENSION_RETRY_MS - 1
    expect(await extensionHandler({ ticket: failing, load, status: status404 }, () => now)).toBeNull()
    expect(failing).toHaveBeenCalledTimes(1)
    now += 1
    expect(await extensionHandler({ ticket, load, status: status404 }, () => now)).not.toBeNull()
    // (The file not reached: asked again later too.)
    forgetExtension()
    const unreached = () => Promise.reject(new TypeError('Failed to fetch'))
    const load2 = vi.fn(() => Promise.reject(new TypeError('import failed')))
    expect(await extensionHandler({ ticket, load: load2, status: unreached }, () => now)).toBeNull()
    now += EXTENSION_RETRY_MS
    await extensionHandler({ ticket, load: load2, status: unreached }, () => now)
    expect(load2).toHaveBeenCalledTimes(2)
  })

  it('a 503 saying to ask again later than a minute: not before', async () => {
    let now = 1_000_000
    const busy = vi.fn(() => Promise.reject(Object.assign(new Error('503'), { retryAfterMs: 5 * 60_000 })))
    await extensionHandler({ ticket: busy, load: vi.fn(), status: status404 }, () => now)
    now += 2 * EXTENSION_RETRY_MS
    await extensionHandler({ ticket: busy, load: vi.fn(), status: status404 }, () => now)
    expect(busy).toHaveBeenCalledTimes(1)
    now += 3 * EXTENSION_RETRY_MS
    await extensionHandler({ ticket: busy, load: vi.fn(), status: status404 }, () => now)
    expect(busy).toHaveBeenCalledTimes(2)
  })

  it('asked by two streams at once: one load', async () => {
    const load = vi.fn(async () => ({ handler: async () => 'https://x.test/a.m3u8' }))
    await Promise.all([extensionHandler({ ticket, load, status: status404 }), extensionHandler({ ticket, load, status: status404 })])
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('the file answering 503, 502 or 429 (the server still loading its extensions): asked again, when Retry-After says', async () => {
    for (const status of [503, 502, 429, 500]) {
      forgetExtension()
      let now = 1_000_000
      const load = vi.fn(() => Promise.reject(new TypeError('Failed to fetch dynamically imported module')))
      const answer = vi.fn(async () => ({ status, retryAfterMs: 2 * EXTENSION_RETRY_MS }))
      expect(await extensionHandler({ ticket, load, status: answer }, () => now)).toBeNull()
      now += EXTENSION_RETRY_MS
      await extensionHandler({ ticket, load, status: answer }, () => now)
      expect(load).toHaveBeenCalledTimes(1)
      now += EXTENSION_RETRY_MS
      await extensionHandler({ ticket, load, status: answer }, () => now)
      expect(load).toHaveBeenCalledTimes(2)
    }
    expect(retryAfterHeader('60')).toBe(60_000)
    expect(retryAfterHeader(null)).toBeUndefined()
    expect(retryAfterHeader('Wed, 21 Oct 2026 07:28:00 GMT')).toBeUndefined()
  })

  it('a load taking over 10 s (ticket and import together): none then, asked again later; a late module still kept', async () => {
    vi.useFakeTimers()
    let now = 1_000_000
    // (A ticket that never comes.)
    const stalled = vi.fn(() => new Promise<{ ticket: string }>(() => {}))
    const got = extensionHandler({ ticket: stalled, load: vi.fn(), status: status404 }, () => now)
    await vi.advanceTimersByTimeAsync(EXTENSION_TIMEOUT_MS)
    expect(await got).toBeNull()
    now += EXTENSION_TIMEOUT_MS + EXTENSION_RETRY_MS
    // (An import that comes after the time: none for the stream that waited, kept for the next.)
    let arrive!: (m: unknown) => void
    const load = vi.fn(() => new Promise(yes => { arrive = yes }))
    const second = extensionHandler({ ticket, load, status: status404 }, () => now)
    await vi.advanceTimersByTimeAsync(EXTENSION_TIMEOUT_MS)
    expect(await second).toBeNull()
    arrive({ handler: async () => 'https://x.test/a.m3u8' })
    await vi.advanceTimersByTimeAsync(0)
    expect(await extensionHandler({ ticket, load, status: status404 }, () => now)).not.toBeNull()
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('one load at a time: a load still running after a minute is waited for, the module never imported twice', async () => {
    vi.useFakeTimers()
    let now = 1_000_000
    let arrive!: (m: unknown) => void
    const load = vi.fn(() => new Promise(yes => { arrive = yes }))
    const tickets = vi.fn(ticket)
    void extensionHandler({ ticket: tickets, load, status: status404 }, () => now)
    await vi.advanceTimersByTimeAsync(EXTENSION_TIMEOUT_MS)
    now += 2 * EXTENSION_RETRY_MS
    // (A second load: the first one's import is waited for, no second ticket or import.)
    const second = extensionHandler({ ticket: tickets, load, status: status404 }, () => now)
    arrive({ handler: async () => 'https://x.test/a.m3u8' })
    expect(await second).not.toBeNull()
    expect(load).toHaveBeenCalledTimes(1)
    expect(tickets).toHaveBeenCalledTimes(1)
    // (The older load's answer says nothing: the newest's stands, for the page.)
    now += 10 * EXTENSION_RETRY_MS
    expect(await extensionHandler({ ticket: tickets, load, status: status404 }, () => now)).not.toBeNull()
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('an older load ending after a newer one started never says what stands', async () => {
    vi.useFakeTimers()
    let now = 1_000_000
    // (The first load's ticket comes only after it ran out of time and a second load started.)
    let late!: (t: { ticket: string }) => void
    const first = vi.fn(() => new Promise<{ ticket: string }>(yes => { late = yes }))
    const load = vi.fn(async () => ({ handler: async () => 'x' }))
    void extensionHandler({ ticket: first, load, status: status404 }, () => now)
    await vi.advanceTimersByTimeAsync(EXTENSION_TIMEOUT_MS)
    now += 2 * EXTENSION_RETRY_MS
    const failing = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')))
    expect(await extensionHandler({ ticket: failing, load, status: status404 }, () => now)).toBeNull()
    late({ ticket: 't' })
    await vi.advanceTimersByTimeAsync(0)
    // (The older one stopped there: nothing imported, and the newest's "ask again in a minute" stands.)
    expect(load).not.toHaveBeenCalled()
    now += EXTENSION_RETRY_MS - 1
    expect(await extensionHandler({ ticket, load, status: status404 }, () => now)).toBeNull()
    now += 1
    expect(await extensionHandler({ ticket, load, status: status404 }, () => now)).not.toBeNull()
    expect(load).toHaveBeenCalledTimes(1)
  })
})
