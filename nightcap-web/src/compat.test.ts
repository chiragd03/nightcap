import { beforeAll, describe, expect, test, vi } from 'vitest'
import type { Stream } from './types'

// (compat.ts asks a <video> what this browser plays as it loads: a browser that plays MP4 with H.264 and AAC.)
let C: typeof import('./compat')
beforeAll(async () => {
  vi.stubGlobal('document', { createElement: () => ({ canPlayType: (t: string) => (/mp4|avc1|mp4a|mpegurl/i.test(t) ? 'probably' : '') }) })
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/18.6 Safari/605.1.15', vendor: 'Apple Computer, Inc.' })
  C = await import('./compat')
})

const stream = (o: Partial<Stream>): Stream => ({ url: 'http://nightcap.test/s/token/0', filename: '', languages: [], hdr: [], ...o } as Stream)

describe('a source whose kind of file is unknown', () => {
  test('no name and a playback link with no ending: tried, not ruled out', () => {
    const s = stream({})
    expect(C.fit(s)).toBe('maybe')
    expect(C.whyNot(s)).toBeUndefined()
  })

  test('still ruled out when its sound is one the browser can\'t play', () => {
    expect(C.fit(stream({ audio: 'DTS' }))).toBe('no')
  })

  test('a known kind is told as before', () => {
    expect(C.fit(stream({ filename: 'Show.S01E01.1080p.WEB.x264.AAC.mp4' }))).not.toBe('no')
    expect(C.fit(stream({ filename: 'Show.S01E01.1080p.avi' }))).toBe('no')
  })
})
