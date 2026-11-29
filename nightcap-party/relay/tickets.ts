// Tickets: a household's Nightcap server saying "this account may make one party room on this relay,
// for the next few minutes". The server and the relay share a secret (the setup writes it into both);
// a TV never holds one, it only passes on the ticket its server gave it. Web-standard crypto only, so
// the home relay and the Cloudflare relay share it. See ../PROTOCOL.md.
//
//   v1.<keyId>.<relayId>.<expiryMs>.<accountHash>.<nonce>.<sig>
//   sig = base64url (no padding) of HMAC-SHA256(the secret of keyId, everything before the last ".")

export type HostKeys = Map<string, CryptoKey>;
export type Ticket = { keyId: string; relayId: string; expiry: number; accountHash: string; nonce: string };

// A ticket lives at most 5 minutes; clocks may be a minute apart either way.
export const TICKET_LIFE_MS = 5 * 60 * 1000;
export const CLOCK_LEEWAY_MS = 60 * 1000;
const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;
const RELAY_ID = /^[A-Za-z0-9_-]{1,64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const EXPIRY = /^[1-9]\d{0,15}$/;
const SIG = /^[A-Za-z0-9_-]{43}$/;
const MIN_SECRET_BYTES = 32;

/** The servers' keys setting, "keyId:secret[,keyId:secret]" (each secret base64url, at least 32 bytes),
 *  as secrets by key id; empty: none (the relay then makes no rooms). Throws, saying what's wrong but
 *  never showing a secret, when it isn't right. */
export function hostSecrets(value: unknown): Map<string, Uint8Array> {
  const text = typeof value === "string" ? value.trim() : "";
  const out = new Map<string, Uint8Array>();
  if (!text) return out;
  text.split(",").forEach((entry, i) => {
    const at = entry.indexOf(":");
    const keyId = entry.slice(0, at).trim(), secret = fromBase64url(entry.slice(at + 1).trim().replace(/=+$/, ""));
    const which = `PARTY_HOST_KEYS entry ${i + 1}`;
    if (at < 0 || !KEY_ID.test(keyId)) throw new Error(`${which} must be keyId:secret, the key id 1 to 32 of A-Z a-z 0-9 _ -`);
    if (out.has(keyId)) throw new Error(`${which}: the key id "${keyId}" is there twice`);
    if (!secret || secret.length < MIN_SECRET_BYTES) throw new Error(`${which} ("${keyId}"): the secret must be base64url, at least ${MIN_SECRET_BYTES} bytes`);
    out.set(keyId, secret);
  });
  return out;
}

/** The secrets made ready for checking signatures. */
export async function hostKeys(secrets: Map<string, Uint8Array>): Promise<HostKeys> {
  const out: HostKeys = new Map();
  for (const [keyId, secret] of secrets) {
    out.set(keyId, await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]));
  }
  return out;
}

/** The ticket in an Authorization header, checked: its form, that it names this relay and a known key,
 *  its signature, then its time. "ticket": not a good ticket; "ticket_time": a good one, but its time
 *  is too far from the relay's clock (one of the two clocks is off, or it was kept too long). Whether
 *  its nonce was used already is the caller's to check. */
export async function checkTicket(header: string | null | undefined, keys: HostKeys, relayId: string, now: number):
    Promise<Ticket | { error: "ticket" | "ticket_time" }> {
  const text = /^Bearer ([!-~]{1,400})$/i.exec(header || "")?.[1] ?? "";
  const parts = text.split(".");
  if (parts.length !== 7) return { error: "ticket" };
  const [v, keyId, rid, expiry, accountHash, nonce, sig] = parts;
  if (v !== "v1" || !KEY_ID.test(keyId) || !RELAY_ID.test(rid) || !EXPIRY.test(expiry) || !HEX32.test(accountHash)
      || !HEX32.test(nonce) || !SIG.test(sig)) return { error: "ticket" };
  const key = keys.get(keyId);
  if (rid !== relayId || !key) return { error: "ticket" };
  const signed = new TextEncoder().encode(text.slice(0, text.lastIndexOf(".")));
  if (!(await crypto.subtle.verify("HMAC", key, fromBase64url(sig)!, signed))) return { error: "ticket" };
  const at = Number(expiry);
  if (at > now + TICKET_LIFE_MS + CLOCK_LEEWAY_MS || at < now - CLOCK_LEEWAY_MS) return { error: "ticket_time" };
  return { keyId, relayId: rid, expiry: at, accountHash, nonce };
}

/** A ticket as the server makes one (here for the tests, and as the reference for the server's own). */
export async function makeTicket(keyId: string, secret: Uint8Array, relayId: string, expiry: number, accountHash: string, nonce: string): Promise<string> {
  const body = `v1.${keyId}.${relayId}.${expiry}.${accountHash}.${nonce}`;
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `${body}.${toBase64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body))))}`;
}

export function toBase64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}
