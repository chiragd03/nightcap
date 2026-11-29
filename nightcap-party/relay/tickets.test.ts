// Run: npm test (from nightcap-party/)
import { test } from "node:test";
import assert from "node:assert/strict";
import { CLOCK_LEEWAY_MS, TICKET_LIFE_MS, checkTicket, hostKeys, hostSecrets, makeTicket, toBase64url } from "./tickets.ts";

const SECRET = new Uint8Array(32).fill(7);
const OTHER = new Uint8Array(32).fill(9);
const KEYS_TEXT = `home:${toBase64url(SECRET)},friend:${toBase64url(OTHER)}`;
const NOW = 1_700_000_000_000;
const ACCOUNT = "a".repeat(32), NONCE = "0123456789abcdef".repeat(2);

const keys = () => hostKeys(hostSecrets(KEYS_TEXT));
const ticket = (o: { keyId?: string; secret?: Uint8Array; relayId?: string; expiry?: number; account?: string; nonce?: string } = {}) =>
  makeTicket(o.keyId ?? "home", o.secret ?? SECRET, o.relayId ?? "relay-1", o.expiry ?? NOW + TICKET_LIFE_MS, o.account ?? ACCOUNT, o.nonce ?? NONCE);
const check = async (header: string | null, now = NOW) => checkTicket(header, await keys(), "relay-1", now);

test("a good ticket names its key, account and nonce; either server's key works", async () => {
  assert.deepEqual(await check(`Bearer ${await ticket()}`),
                   { keyId: "home", relayId: "relay-1", expiry: NOW + TICKET_LIFE_MS, accountHash: ACCOUNT, nonce: NONCE });
  assert.equal((await check(`bearer ${await ticket({ keyId: "friend", secret: OTHER })}`) as any).keyId, "friend");
});

test("a ticket's time: at most 5 minutes ahead, a minute's leeway either way, else ticket_time", async () => {
  const at = async (expiry: number) => check(`Bearer ${await ticket({ expiry })}`);
  assert.equal((await at(NOW + TICKET_LIFE_MS + CLOCK_LEEWAY_MS) as any).nonce, NONCE);
  assert.equal((await at(NOW - CLOCK_LEEWAY_MS) as any).nonce, NONCE);
  assert.deepEqual(await at(NOW + TICKET_LIFE_MS + CLOCK_LEEWAY_MS + 1), { error: "ticket_time" });
  assert.deepEqual(await at(NOW - CLOCK_LEEWAY_MS - 1), { error: "ticket_time" });
  // (A ticket long expired: the server's clock, or the relay's, is off.)
  assert.deepEqual(await at(NOW - 3600_000), { error: "ticket_time" });
});

test("a forged, foreign or broken ticket is refused as ticket", async () => {
  const good = await ticket();
  const sig = good.slice(good.lastIndexOf(".") + 1);
  const bad = [
    null, "", good, `Basic ${good}`, `Bearer ${good}x`,
    `Bearer ${await ticket({ secret: OTHER })}`,                    // signed with another key
    `Bearer ${await ticket({ keyId: "gone" })}`,                    // a key this relay doesn't have
    `Bearer ${await ticket({ relayId: "relay-2" })}`,               // for another relay
    `Bearer ${await ticket({ account: "A".repeat(32) })}`,          // not lowercase hex
    `Bearer ${await ticket({ nonce: "abc" })}`,
    `Bearer ${good.replace("v1.", "v2.")}`,
    `Bearer ${good.replace(ACCOUNT, "b".repeat(32))}`,              // changed after signing
    `Bearer ${good.slice(0, good.lastIndexOf("."))}`,               // no signature
    `Bearer ${good.slice(0, good.lastIndexOf(".") + 1)}${sig.slice(1)}`,
    `Bearer ${good}.${sig}`,
  ];
  for (const header of bad) assert.deepEqual(await check(header), { error: "ticket" }, String(header));
  // (A forged ticket is refused as ticket, never ticket_time, whatever its time.)
  assert.deepEqual(await check(`Bearer ${await ticket({ secret: OTHER, expiry: NOW - 3600_000 })}`), { error: "ticket" });
});

test("the keys setting: empty is none; a bad one stops the relay without showing a secret", () => {
  assert.equal(hostSecrets("").size, 0);
  assert.equal(hostSecrets(undefined).size, 0);
  assert.deepEqual([...hostSecrets(` ${KEYS_TEXT} `).keys()], ["home", "friend"]);
  // (Padding is forgiven.)
  assert.equal(hostSecrets(`k:${btoa(String.fromCharCode(...SECRET))}`.replace(/\+/g, "-").replace(/\//g, "_")).get("k")!.length, 32);
  const short = toBase64url(new Uint8Array(31).fill(1));
  for (const [value, said] of [
    [`home:${short}`, /entry 1 \("home"\): the secret must be base64url, at least 32 bytes/],
    [`home`, /entry 1 must be keyId:secret/],
    [`${KEYS_TEXT},home:${toBase64url(OTHER)}`, /entry 3: the key id "home" is there twice/],
    [`bad.id:${toBase64url(SECRET)}`, /entry 1 must be keyId:secret/],
    [`home:${toBase64url(SECRET)}+/`, /the secret must be base64url/],
    [`home:${toBase64url(SECRET)},`, /entry 2 must be keyId:secret/],
  ] as [string, RegExp][]) {
    assert.throws(() => hostSecrets(value), (e: Error) => said.test(e.message) && !e.message.includes(toBase64url(SECRET)) && !e.message.includes(short), value);
  }
});
