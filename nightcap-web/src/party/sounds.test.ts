import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { pcm } from './sounds'

// The party's sounds are read as 16-bit PCM here (webOS's decoder can stop the page).
const fake = () => ({
  createBuffer: (channels: number, frames: number, rate: number) => {
    const data = Array.from({ length: channels }, () => new Float32Array(frames))
    return { numberOfChannels: channels, length: frames, sampleRate: rate, getChannelData: (i: number) => data[i] } as unknown as AudioBuffer
  },
})

describe('pcm', () => {
  for (const name of ['party_join', 'party_ready', 'party_tick']) {
    it(`reads ${name}.wav`, () => {
      const f = readFileSync(new URL(`./sounds/${name}.wav`, import.meta.url))
      const b = pcm(fake(), f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength))!
      expect(b.sampleRate).toBe(22050)
      expect(b.numberOfChannels).toBe(1)
      expect(b.length).toBeGreaterThan(1000)
      const d = b.getChannelData(0)
      expect(d.some(x => Math.abs(x) > 0.01)).toBe(true)
      expect(d.every(x => x >= -1 && x < 1)).toBe(true)
    })
  }
  it('leaves anything else to the decoder', () => {
    expect(pcm(fake(), new TextEncoder().encode('ID3 not a wav').buffer as ArrayBuffer)).toBeNull()
  })
})
