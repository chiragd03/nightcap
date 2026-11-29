// The party's words about this device, one set per app: a browser's (owner decisions D2, D6, D19: "browser",
// "Nightcap", "copy") and a Samsung/LG TV's, which are the Android TV's exactly (and Q1: a TV that can't play
// any of its copies says so). The shared logic (room.ts, filmPlayer.ts, liveLinks.ts) reads them; each app
// sets its own once, at start (the web's are the default).

export type DeviceWords = {
  /** The room's first step while this device looks for the title. */
  finding: string
  /** This device has copies, but none it can play: the verdict, the host's line, and the dimmed button. */
  noneHere: string
  noneHereShort: string
  /** The host's "Match ... instead" (its copy differs from most homes'), and its button. */
  matchInstead: string
  matchMine: string
  /** The host fell behind the party: everyone held, or catching up alone. */
  fellBehindHeld: string
  fellBehindCatching: string
  /** A live channel that won't play here: "{channel} won't play ...", and a guest's "If {host} changes...". */
  wontPlay: (channel: string) => string
  triesToo: (host: string) => string
}

export const BROWSER: DeviceWords = {
  finding: 'Finding it on your Nightcap…',
  noneHere: "Your copies don't play in this browser.",
  noneHereShort: "Doesn't play in this browser",
  matchInstead: 'Match your copy instead',
  matchMine: 'Match my copy',
  fellBehindHeld: 'Your browser fell behind. Paused everyone for a moment.',
  fellBehindCatching: 'Your browser fell behind. Catching up…',
  wontPlay: channel => `${channel} won't play in this browser.`,
  triesToo: host => ` If ${host} changes the source, your browser tries it too.`,
}

/** The Android TV's words (PartyActivity, PartyPlayer, LiveViews), for the Samsung/LG app. */
export const TV: DeviceWords = {
  finding: 'Finding it on your TV…',
  noneHere: "Your copies don't play on this TV.",
  noneHereShort: "Doesn't play on this TV",
  matchInstead: 'Match your TV instead',
  matchMine: 'Match my TV',
  fellBehindHeld: 'Your TV fell behind. Paused everyone for a moment.',
  fellBehindCatching: 'Your TV fell behind. Catching up…',
  wontPlay: channel => `${channel} won't play on this TV.`,
  triesToo: host => ` If ${host} changes the source, your TV tries it too.`,
}

let current = BROWSER
/** This app's words (set once, at start). */
export const deviceWords = () => current
export function setDeviceWords(w: DeviceWords) { current = w }
