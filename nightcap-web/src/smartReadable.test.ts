import { describe, expect, it, vi } from 'vitest'
import { onReadable, provenReadable, sawReadable } from './smartReadable'

describe('which files the page may read itself', () => {
  it('not known until one of its kind was read; then by service, else host', () => {
    vi.stubGlobal('location', { href: 'https://app.test/app/' })
    const a = { service: 'servicea', url: 'https://cdn1.test/f' }, b = { service: 'servicea', url: 'https://cdn2.test/g' }
    const direct = { service: null, url: 'https://files.test/x.mkv' }
    expect(provenReadable(a)).toBe(false)
    let told = 0
    const off = onReadable(() => told++)
    sawReadable(a, true)
    expect(provenReadable(b)).toBe(true)
    expect(provenReadable(direct)).toBe(false)
    sawReadable(direct, false)
    expect(provenReadable(direct)).toBe(false)
    sawReadable(b, false)
    expect(provenReadable(a)).toBe(false)
    expect(told).toBe(3)
    off()
    vi.unstubAllGlobals()
  })
})
