// The relay's settings (environment variables at home, Worker vars on Cloudflare), read and checked
// once as it starts: one that's missing (or empty) takes its default; one that isn't right (a number
// out of its range, a relay id that isn't one) stops the relay with a message saying which. No input or
// output here: each caller passes what it reads its settings from. See ../PROTOCOL.md for what each
// one does. (The servers' keys, PARTY_HOST_KEYS, are read by tickets.ts.)

import type { Limits } from "./core.ts";

type Setting = { def: number; min: number; max: number };

const HOUR = 60 * 60 * 1000, MINUTE = 60 * 1000;

export const RELAY_SETTINGS = {
  // (At most 10: the TVs' party room has 10 seats.)
  PARTY_MAX_PEOPLE: { def: 10, min: 2, max: 10 },
  PARTY_MAX_HOURS: { def: 6, min: 1, max: 24 },
  // (A live channel's party: a match day.)
  PARTY_MAX_HOURS_LIVE: { def: 12, min: 1, max: 24 },
  PARTY_EMPTY_END_MINUTES: { def: 30, min: 1, max: 24 * 60 },
  PARTY_AWAY_DROP_MINUTES: { def: 30, min: 1, max: 24 * 60 },
  PARTY_UNUSED_END_MINUTES: { def: 2, min: 1, max: 60 },
  // (Rooms an hour per account, and per address.)
  PARTIES_PER_HOUR: { def: 10, min: 1, max: 10_000 },
  // (Rooms an hour per server key: every household on one Nightcap server together.)
  PARTIES_PER_HOUR_PER_KEY: { def: 200, min: 1, max: 100_000 },
  // (The home relay only: on Cloudflare each room is its own object.)
  PARTIES_OPEN_MAX: { def: 200, min: 1, max: 100_000 },
  PARTY_MAX_COMMANDS: { def: 6000, min: 1, max: 1_000_000 },
  PARTY_MAX_STATUSES: { def: 1000, min: 1, max: 1_000_000 },
  // (Wrong codes from everyone together an hour: past it, the relay is strict, see codes.ts. High, as
  // every join is a wrong code on each other relay the TV asks at the same time.)
  PARTY_WRONG_CODES_PER_HOUR: { def: 1000, min: 1, max: 1_000_000 },
} satisfies Record<string, Setting>;

const MAX_NAME = 30;
const RELAY_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Each setting in [spec] from [from]: its default when missing or empty; a whole number in its range
 *  otherwise, or an error naming it. */
export function readSettings<K extends string>(spec: Record<K, Setting>, from: Record<string, unknown>): Record<K, number> {
  const out = {} as Record<K, number>;
  for (const [name, s] of Object.entries(spec) as [K, Setting][]) {
    const raw = Object.hasOwn(from, name) ? from[name] : undefined;
    const text = raw === undefined || raw === null ? "" : String(raw).trim();
    if (text === "") {
      out[name] = s.def;
      continue;
    }
    const value = /^\d+$/.test(text) ? Number(text) : NaN;
    if (!(value >= s.min && value <= s.max)) {
      throw new Error(`${name} must be a whole number from ${s.min} to ${s.max} (default ${s.def}), not "${text}"`);
    }
    out[name] = value;
  }
  return out;
}

/** The relay's settings: each room's limits, how many rooms it makes, how many wrong codes it takes,
 *  and what it says it is (its name and id, for /v1/info; the id is also what tickets must name). */
export function relaySettings(from: Record<string, unknown>) {
  const s = readSettings(RELAY_SETTINGS, from);
  const limits: Limits = {
    maxPeople: s.PARTY_MAX_PEOPLE, lifeMs: s.PARTY_MAX_HOURS * HOUR, liveLifeMs: s.PARTY_MAX_HOURS_LIVE * HOUR, awayMs: s.PARTY_AWAY_DROP_MINUTES * MINUTE,
    emptyMs: s.PARTY_EMPTY_END_MINUTES * MINUTE, unusedMs: s.PARTY_UNUSED_END_MINUTES * MINUTE,
    maxCommands: s.PARTY_MAX_COMMANDS, maxStatuses: s.PARTY_MAX_STATUSES,
  };
  const id = text(from, "PARTY_RELAY_ID");
  if (id && !RELAY_ID.test(id)) throw new Error(`PARTY_RELAY_ID must be 1 to 64 of A-Z a-z 0-9 _ - (the setup writes it), not "${id}"`);
  return {
    limits, perHour: s.PARTIES_PER_HOUR, perKeyHour: s.PARTIES_PER_HOUR_PER_KEY, openMax: s.PARTIES_OPEN_MAX,
    wrongPerHour: s.PARTY_WRONG_CODES_PER_HOUR, name: relayName(text(from, "PARTY_NAME")), relayId: id || null,
  };
}

/** The relay's name as /v1/info shows it: no control, invisible or direction-changing characters (so
 *  it can't hide or reorder text on someone's screen), at most 30 characters. */
export function relayName(value: string): string {
  return Array.from(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim()).slice(0, MAX_NAME).join("").trim();
}

/** A text setting, trimmed ("" when missing). */
function text(from: Record<string, unknown>, name: string): string {
  const raw = Object.hasOwn(from, name) ? from[name] : undefined;
  return raw === undefined || raw === null ? "" : String(raw).trim();
}
