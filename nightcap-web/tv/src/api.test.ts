import { afterEach, describe, expect, it, vi } from 'vitest'

// The Samsung/LG app's calls: a failure carries the server's Retry-After (Live TV still starting: 503), for
// the player and the extension's ticket to ask again when it says.

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })

describe('a failed call on the TV', () => {
  it('carries the server\'s Retry-After, in ms, and its reason; none when it didn\'t say one', async () => {
    const none = { get: () => null, set: () => {} }
    vi.doMock('./store', () => ({ deviceKey: none, currentProfile: none, askNext: none }))
    vi.doMock('./platform', () => ({ deviceName: () => 'TV', installId: () => 'i' }))
    let headers: Record<string, string> = { 'Retry-After': '120' }
    let body = '{"error":"starting","reason":"cannot_open"}'
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 503, headers })))
    const api = await import('./api')
    const e = await api.call('/livetv/play/c1.json').catch((x: InstanceType<typeof api.ServerError>) => x)
    expect(e).toBeInstanceOf(api.ServerError)
    expect((e as InstanceType<typeof api.ServerError>).status).toBe(503)
    expect((e as InstanceType<typeof api.ServerError>).retryAfterMs).toBe(120_000)
    expect((e as InstanceType<typeof api.ServerError>).reason).toBe('cannot_open')
    headers = {}
    body = '{"error":"starting"}'
    expect((await api.call('/livetv/play/c1.json').catch((x: InstanceType<typeof api.ServerError>) => x) as InstanceType<typeof api.ServerError>).reason).toBeUndefined()
    expect((await api.call('/livetv/play/c1.json').catch((x: InstanceType<typeof api.ServerError>) => x) as InstanceType<typeof api.ServerError>).retryAfterMs).toBeUndefined()
  })
})
