// The party's three short sounds, quiet (the TV's PartySounds, at 0.35): someone joined, everyone's
// set, a countdown tick. Web Audio, on the party's own sound (pressed.ts: made by a party press, closed
// when the party is over); each sound fetched and decoded once.

import joinUrl from './sounds/party_join.wav'
import readyUrl from './sounds/party_ready.wav'
import tickUrl from './sounds/party_tick.wav'
import { onPress, partyAudio, pressedOnce, sharedAudio } from '../pressed'

export type Sound = 'join' | 'ready' | 'tick'
const URLS: Record<Sound, string> = { join: joinUrl, ready: readyUrl, tick: tickUrl }
const VOLUME = 0.35

/** Each sound's volume control, for the context it was made on. */
const gains = new WeakMap<AudioContext, GainNode>()
const buffers = new Map<Sound, Promise<AudioBuffer | null>>()

function gainOf(c: AudioContext): GainNode | null {
  let g = gains.get(c)
  if (!g) {
    try { g = c.createGain(); g.gain.value = VOLUME; g.connect(c.destination) } catch { return null }
    gains.set(c, g)
  }
  return g
}

// (Inside every press while there's a party sound: WebKit (Safari, iPhone, iPad) wakes it only there. It's
// never made here: without a party there's none.)
onPress(() => {
  const c = sharedAudio()
  if (!c || c.state === 'running' || c.state === 'closed' || document.visibilityState !== 'visible') return
  c.resume().catch(() => {})
})

/** Whether the page may start sound (Chrome: once it has been used). */
const mayStart = () => pressedOnce() || (typeof navigator !== 'undefined' && navigator.userActivation?.hasBeenActive === true)

/** A 16-bit PCM WAV (the party's sounds) read here, not by the browser's decoder: decodeAudioData never
 * answers in LG's webOS simulator, and the page stops with it. Anything else: null (the decoder's). */
export function pcm(c: Pick<BaseAudioContext, 'createBuffer'>, a: ArrayBuffer): AudioBuffer | null {
  try {
    const v = new DataView(a)
    const tag = (at: number) => String.fromCharCode(v.getUint8(at), v.getUint8(at + 1), v.getUint8(at + 2), v.getUint8(at + 3))
    if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null
    let at = 12, channels = 0, rate = 0, bits = 0
    while (at + 8 <= v.byteLength) {
      const id = tag(at), size = v.getUint32(at + 4, true), body = at + 8
      if (id === 'fmt ') {
        if (v.getUint16(body, true) !== 1) return null
        channels = v.getUint16(body + 2, true); rate = v.getUint32(body + 4, true); bits = v.getUint16(body + 14, true)
      } else if (id === 'data') {
        if (bits !== 16 || channels < 1 || !rate) return null
        const frames = Math.floor(Math.min(size, v.byteLength - body) / (2 * channels))
        const buf = c.createBuffer(channels, frames, rate)
        for (let ch = 0; ch < channels; ch++) {
          const out = buf.getChannelData(ch)
          for (let i = 0; i < frames; i++) out[i] = v.getInt16(body + (i * channels + ch) * 2, true) / 32768
        }
        return buf
      }
      at = body + size + (size & 1)
    }
    return null
  } catch { return null }
}

function load(s: Sound, c: AudioContext): Promise<AudioBuffer | null> {
  let b = buffers.get(s)
  if (!b) {
    // (A load that failed is tried again next time, not kept as failed.)
    b = fetch(URLS[s]).then(r => { if (!r.ok) throw new Error(String(r.status)); return r.arrayBuffer() }).then(a => pcm(c, a) ?? c.decodeAudioData(a))
      .catch(() => { buffers.delete(s); return null })
    buffers.set(s, b)
  }
  return b
}

/** Plays a sound (only ever in a party), if the page may: never before a first press, never while the tab
 * is hidden (as the TV plays them only while its screen is in front). */
export function play(s: Sound) {
  if (document.visibilityState !== 'visible') return
  // (No party press here yet, as after a reload: made now if the page has been used, as Chrome allows.)
  const c = sharedAudio() ?? (mayStart() ? partyAudio() : null)
  const out = c && gainOf(c)
  if (!c || !out) return
  const go = () => load(s, c).then(buf => {
    if (!buf || c.state !== 'running') return
    const src = c.createBufferSource()
    src.buffer = buf
    src.connect(out)
    src.start()
  })
  if (c.state === 'running') void go()
  else c.resume().then(() => { if (c.state === 'running') void go() }, () => {})
}
