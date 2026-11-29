// Rooms made in the last hour under one key (an account, a server key, an address range), and, for an
// account, its tickets' nonces used and until when. Shared by the home relay (one per key, in memory)
// and the Cloudflare relay's Limits objects (one per key, in storage). No input or output here: the
// state is plain JSON.

export type Places = { made: number[]; nonces: Record<string, number> };

const HOUR = 60 * 60 * 1000;

/** [p] as it stands at [now]: the last hour's rooms; nonces until their time is over (a nonce is kept
 *  through its last millisecond, as the ticket's time check still takes it then). */
export function settle(p: Places | null | undefined, now: number): Places {
  return {
    made: (p?.made ?? []).filter(t => now - t < HOUR),
    nonces: Object.fromEntries(Object.entries(p?.nonces ?? {}).filter(([, until]) => until >= now)),
  };
}

/** Takes a place for a room: its stamp (unique within this key, so giving it back takes away this one
 *  and no other), or null and why ("used": the nonce was used already; "too_many": the hour is full).
 *  Changes [p] only when it gives a place. */
export function take(p: Places, now: number, most: number, nonce?: string, until?: number): { stamp: number | null; why?: "used" | "too_many" } {
  if (nonce && Object.hasOwn(p.nonces, nonce)) return { stamp: null, why: "used" };
  if (p.made.length >= most) return { stamp: null, why: "too_many" };
  const stamp = Math.max(now, ...p.made.map(t => t + 1));
  p.made.push(stamp);
  if (nonce) p.nonces[nonce] = until ?? now;
  return { stamp };
}

/** Gives back a place (and the nonce with it, when no room came of it). */
export function give(p: Places, stamp?: number, nonce?: string) {
  p.made = p.made.filter(t => t !== stamp);
  if (nonce) delete p.nonces[nonce];
}

export const empty = (p: Places) => !p.made.length && !Object.keys(p.nonces).length;
