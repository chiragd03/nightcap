// Party codes, each relay its own: the 6-digit code it gives a room it makes, and how hard it is to
// guess one. Shared by the home relay (all in memory) and the Cloudflare relay's one codes object.
// No input or output here: the guard's state is plain JSON, so the codes object can keep it in storage.
// See ../PROTOCOL.md.
//
// A code belongs to its room until the room ends (or, if nobody says so, until the room's longest
// life is over); then it rests an hour before it's given out again, so a late TV never lands in a
// stranger's party.
//
// Guessing: an address range (core.ts addressKey) gets 10 wrong codes a minute. Past the relay-wide cap
// (PARTY_WRONG_CODES_PER_HOUR, everyone's wrong codes in the last hour) the relay is "strict": only
// wrong codes made since then count, each range is put in one of 1024 buckets (by a hash with a
// random salt drawn anew each time strict mode turns on, so which ranges share a bucket can't be known
// beforehand; someone flooding could still work it out during one strict spell, with effort, to aim at
// one range), and each bucket may have 3 wrong
// codes an hour; then every range in it is told the relay is busy, until everyone's wrong codes in the
// last hour are back under the cap. So a flood from a few hundred addresses blocks only those it
// shares buckets with (300 ranges fill at most 300 of 1024; a newcomer gets in about 3 times in 4),
// but one from thousands of ranges can still block most newcomers. A code that's found never counts;
// it clears its range's minute (a TV asks every relay it knows at once, so a normal join is a wrong
// code on each of the others), at most 3 times an hour per range, and never a bucket.

export const CODE = /^\d{6}$/;
export const REST_MS = 60 * 60 * 1000;
export const WRONG_PER_MINUTE = 10;
export const STRICT_PER_HOUR = 3;
// Buckets while strict, and their counts kept per 10 minutes (the last 6 make the hour): one digit per
// bucket per slot, so the saved state stays a few KB whatever the flood.
export const BUCKETS = 1024;
const SLOT_MS = 10 * 60 * 1000, SLOTS = 6;
// Times an hour a found code may clear its range's minute.
const CLEARS_PER_HOUR = 3;
// Keys kept for a count before the quiet ones are let go.
const MINUTE_RANGES = 5000;
const HOUR = 60 * 60 * 1000, MINUTE = 60 * 1000;

/** A random code, 100000 to 999999. */
export function randomCode(): string {
  return String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
}

/** A code that isn't [taken], or null after 30 tries (almost every code in use: rare enough to only
 *  say the relay is busy). */
export function pickCode(taken: (code: string) => boolean): string | null {
  for (let i = 0; i < 30; i++) {
    const code = randomCode();
    if (!taken(code)) return code;
  }
  return null;
}

type Entry = { roomId: string; until: number; freed: boolean; reuseAt: number };

/** The home relay's codes, in memory (a restart forgets them, as it forgets the rooms). */
export class CodeBook {
  private codes = new Map<string, Entry>();

  /** A new code for the room, held until [until] at the latest; null when none is free. */
  make(roomId: string, until: number, now: number): string | null {
    const code = pickCode(c => (this.codes.get(c)?.reuseAt ?? 0) > now);
    if (code) this.codes.set(code, { roomId, until, freed: false, reuseAt: until + REST_MS });
    return code;
  }

  /** The room ended: its code rests from now. */
  free(code: string, roomId: string, now: number) {
    const e = this.codes.get(code);
    if (e && e.roomId === roomId && !e.freed) Object.assign(e, { freed: true, reuseAt: now + REST_MS });
  }

  /** The room a code is, while its room is on. */
  find(code: string, now: number): string | null {
    const e = this.codes.get(code);
    return e && !e.freed && now < e.until ? e.roomId : null;
  }

  /** Forgets codes that may be given out again. */
  tidy(now: number) {
    for (const [code, e] of this.codes) if (e.reuseAt <= now) this.codes.delete(code);
  }
}

/** Times per key in the last [windowMs] (in memory only). */
export class Recent {
  private seen = new Map<string, number[]>();
  private most: number;
  private windowMs: number;

  constructor(most: number, windowMs = MINUTE) {
    this.most = most;
    this.windowMs = windowMs;
  }

  full(key: string, now: number): boolean {
    return this.recent(key, now).length >= this.most;
  }

  add(key: string, now: number) {
    this.seen.set(key, [...this.recent(key, now), now]);
    // (Kept small: keys with nothing in the last minute go.)
    if (this.seen.size > MINUTE_RANGES) for (const k of [...this.seen.keys()]) this.recent(k, now);
  }

  forget(key: string) {
    this.seen.delete(key);
  }

  private recent(key: string, now: number): number[] {
    const recent = (this.seen.get(key) || []).filter(t => now - t < this.windowMs);
    if (recent.length) this.seen.set(key, recent);
    else this.seen.delete(key);
    return recent;
  }
}

/** What the guard keeps: everyone's wrong codes per minute (the minute's number -> how many), the last
 *  hour's; since when the relay is strict (null: it isn't); the buckets' wrong codes since then, per
 *  10-minute slot (the slot's number -> one digit 0–3 per bucket); and the salt of the buckets' hash. */
export type GuardState = { minutes: Record<string, number>; strictSince: number | null; slots: Record<string, string>; salt: string };

/** The limits on wrong codes. [dirty] says the state changed (the codes object then saves it). */
export class WrongCodes {
  private perMinute = new Recent(WRONG_PER_MINUTE);
  private clears = new Recent(CLEARS_PER_HOUR, HOUR);
  private perHour: number;
  state: GuardState;
  dirty = false;

  constructor(perHour: number, state?: GuardState) {
    this.perHour = perHour;
    this.state = { minutes: {}, strictSince: null, slots: {}, salt: newSalt(), ...state };
  }

  /** Asked before looking a code up: null (look it up), "too_many" (this range had 10 wrong codes in
   *  the last minute) or "busy" (the relay is strict and this range's bucket has had its 3). */
  refusal(range: string, now: number): "too_many" | "busy" | null {
    if (this.perMinute.full(range, now)) return "too_many";
    this.settle(now);
    if (this.state.strictSince === null) return null;
    const b = this.bucket(range);
    let used = 0;
    for (const counts of Object.values(this.state.slots)) used += Number(counts[b]);
    return used >= STRICT_PER_HOUR ? "busy" : null;
  }

  /** A code was found: its range's minute is cleared (at most 3 times an hour); strict counts stay. */
  found(range: string, now: number) {
    if (this.clears.full(range, now)) return;
    this.clears.add(range, now);
    this.perMinute.forget(range);
  }

  /** A code wasn't found. */
  wrong(range: string, now: number) {
    this.perMinute.add(range, now);
    this.settle(now);
    const st = this.state, minute = String(Math.floor(now / MINUTE));
    st.minutes[minute] = (Object.hasOwn(st.minutes, minute) ? st.minutes[minute] : 0) + 1;
    if (st.strictSince !== null) {
      const slot = String(Math.floor(now / SLOT_MS)), b = this.bucket(range);
      const counts = Object.hasOwn(st.slots, slot) ? st.slots[slot] : "0".repeat(BUCKETS);
      st.slots[slot] = counts.slice(0, b) + String(Math.min(9, Number(counts[b]) + 1)) + counts.slice(b + 1);
    }
    this.dirty = true;
    // (The one that reaches the cap turns strict mode on; it isn't counted in it.)
    this.settle(now);
  }

  /** The range's bucket: two FNV-1a lanes over the salt and the range (64 bits of state, each lane also
   *  stirred by the other), their bits then mixed (MurmurHash3's last step), so ranges that look alike
   *  land far apart. */
  private bucket(range: string): number {
    let a = 0x811c9dc5, b = 0x050c5d1f;
    for (const c of this.state.salt + range) {
      const x = c.charCodeAt(0);
      a = Math.imul(a ^ x, 0x01000193);
      b = Math.imul(b ^ x ^ (a >>> 7), 0x01000193);
    }
    let h = a ^ Math.imul(b, 0x9e3779b1);
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return ((h ^ (h >>> 16)) >>> 0) % BUCKETS;
  }

  /** Keeps the state right for [now]: only the last hour's minutes; strict at the cap, not below it;
   *  the buckets' last 6 slots only. */
  private settle(now: number) {
    const st = this.state, minute = Math.floor(now / MINUTE), slot = Math.floor(now / SLOT_MS);
    let all = 0;
    for (const [m, n] of Object.entries(st.minutes)) {
      if (Number(m) > minute - 60) all += n;
      else {
        delete st.minutes[m];
        this.dirty = true;
      }
    }
    const strict = all >= this.perHour;
    if (strict !== (st.strictSince !== null)) {
      st.strictSince = strict ? now : null;
      st.slots = {};
      // (A new strict spell, new buckets: what anyone learned about the last ones is no use.)
      if (strict) st.salt = newSalt();
      this.dirty = true;
    }
    for (const s of Object.keys(st.slots)) {
      if (Number(s) > slot - SLOTS) continue;
      delete st.slots[s];
      this.dirty = true;
    }
  }
}

/** A random salt for the buckets' hash (128 bits). */
function newSalt(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, "0")).join("");
}
