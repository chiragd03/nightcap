// The Cloudflare relay end to end, run locally by wrangler (no account): tickets made as the server
// makes them, codes from the codes object, TVs. Two relays: one with the default settings, one with
// tight limits. Each test calls from addresses of its own (the local Cloudflare takes the
// CF-Connecting-IP header as given) and its own accounts and keys, so they don't depend on each other.
// Run: npm run test:worker (slower: wrangler starts a local Cloudflare; about a minute and a half).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { WebSocket } from "ws";
import { makeTicket, toBase64url } from "./tickets.ts";

const SECRET = new Uint8Array(32).fill(7);
const RELAY_ID = "relay-test-1";
const KEY_IDS = ["home", "acct", "addr", "keyt", "unused"];
const procs: ChildProcess[] = [];
let base = "", tight = "";
// The tight relay's room nobody says hello in (made at the start, checked by the last test).
let unused: { account: string; madeAt: number; statuses: number[] };

let nextPort = 19000 + Math.floor(Math.random() * 450) * 2;

/** Starts a local Cloudflare relay with [vars] (its own port and inspector port; its output kept in a
 *  file, shown if it doesn't start). */
async function wrangler(vars: Record<string, string>): Promise<string> {
  const port = nextPort++;
  const dir = mkdtempSync(join(tmpdir(), "np-wrangler-"));
  const args = ["wrangler", "dev", "--config", "wrangler.relay.toml", "--ip", "127.0.0.1", "--port", String(port),
    "--inspector-port", String(port + 1000), "--persist-to", join(dir, "state")];
  for (const [k, v] of Object.entries(vars)) args.push("--var", `${k}:${v}`);
  const log = join(dir, "wrangler.log"), out = openSync(log, "w");
  procs.push(spawn("npx", args, { stdio: ["ignore", out, out], detached: true }));
  for (let i = 0; i < 240; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/v1/time`)).ok) return `127.0.0.1:${port}`;
    } catch {}
    await new Promise(ok => setTimeout(ok, 500));
  }
  throw new Error(`wrangler dev didn't start on ${port}:\n${readFileSync(log, "utf8").slice(-3000)}`);
}

before(async () => {
  const keys = KEY_IDS.map(k => `${k}:${toBase64url(SECRET)}`).join(",");
  const common = { PARTY_HOST_KEYS: keys, PARTY_RELAY_ID: RELAY_ID, PARTY_NAME: "Test\u202E relay" };
  // (One after the other: two starting at once may fight over wrangler's own files.)
  base = await wrangler(common);
  tight = await wrangler({ ...common, PARTIES_PER_HOUR: "2", PARTIES_PER_HOUR_PER_KEY: "3", PARTY_WRONG_CODES_PER_HOUR: "5", PARTY_UNUSED_END_MINUTES: "1" });
  const account = hex(16);
  const madeAt = Date.now();
  const statuses: number[] = [];
  for (let i = 0; i < 3; i++) statuses.push((await makeRoom({ at: tight, ip: "10.9.9.9", t: await ticket({ keyId: "unused", account }) })).status);
  unused = { account, madeAt, statuses };
});

after(() => {
  for (const p of procs) try { process.kill(-p.pid!); } catch {}
});

const hex = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map(b => b.toString(16).padStart(2, "0")).join("");

function ticket(o: { expiry?: number; keyId?: string; relayId?: string; account?: string } = {}) {
  return makeTicket(o.keyId ?? "home", SECRET, o.relayId ?? RELAY_ID, o.expiry ?? Date.now() + 5 * 60_000, o.account ?? hex(16), hex(16));
}

async function makeRoom(o: { at?: string; ip: string; t?: string }) {
  return fetch(`http://${o.at ?? base}/v1/rooms`, {
    method: "POST", headers: { authorization: `Bearer ${o.t ?? await ticket()}`, "cf-connecting-ip": o.ip },
  });
}

const ask = (at: string, ip: string, code: string) => fetch(`http://${at}/v1/codes/${code}`, { headers: { "cf-connecting-ip": ip } });

async function tv(roomId: string) {
  const ws = new WebSocket(`ws://${base}/v1/rooms/${roomId}`);
  const got: any[] = [];
  const waiting: [string, (m: any) => void][] = [];
  ws.on("message", d => {
    const m = JSON.parse(d.toString());
    const i = waiting.findIndex(([t]) => t === m.t);
    if (i >= 0) waiting.splice(i, 1)[0][1](m);
    else got.push(m);
  });
  await once(ws, "open");
  const next = (t: string) => new Promise<any>(ok => {
    const i = got.findIndex(m => m.t === t);
    if (i >= 0) ok(got.splice(i, 1)[0]);
    else waiting.push([t, ok]);
  });
  return { ws, next, send: (m: object) => ws.send(JSON.stringify(m)) };
}

test("a party on the Cloudflare relay: room, code, host, member, play, ping, reconnect, end", async () => {
  const made = await makeRoom({ ip: "10.1.0.1" });
  assert.equal(made.status, 201);
  const { roomId, hostToken, code } = await made.json() as any;
  assert.match(code, /^[1-9]\d{5}$/);
  assert.deepEqual(await (await ask(base, "10.1.0.2", code)).json(), { roomId });

  const host = await tv(roomId);
  host.send({ t: "hello", proto: 1, client: "test", session: "session-host", name: "Alex", hostToken });
  assert.equal((await host.next("welcome")).host, true);
  const member = await tv(roomId);
  member.send({ t: "hello", proto: 1, client: "test", session: "session-sam", name: "Sam" });
  assert.deepEqual((await member.next("welcome")).members.map((m: any) => m.name), ["Alex", "Sam"]);

  const snap = { title: { kind: "vod", id: "tt0111161" }, playing: true, pos: 0, at: Date.now() + 2000 };
  host.send({ t: "cmd", snap });
  assert.deepEqual(await member.next("snap"), { t: "snap", n: 1, snap });

  // (Answered by Cloudflare itself, without waking the room.)
  member.send({ t: "ping" });
  assert.deepEqual(await member.next("pong"), { t: "pong" });

  // The member reconnects: same member, the latest snapshot comes with the welcome.
  member.ws.close();
  assert.equal((await host.next("away")).id, "m2");
  const again = await tv(roomId);
  again.send({ t: "hello", proto: 1, client: "test", session: "session-sam", name: "Sam" });
  const w = await again.next("welcome");
  assert.equal(w.you, "m2");
  assert.equal(w.n, 1);

  host.send({ t: "end" });
  assert.equal((await again.next("ended")).reason, "host");
  await new Promise(ok => setTimeout(ok, 500));
  // (The room is gone, and its code with it: a reconnect is refused.)
  assert.equal((await ask(base, "10.1.0.2", code)).status, 404);
  const late = new WebSocket(`ws://${base}/v1/rooms/${roomId}`);
  const [err] = await once(late, "error");
  assert.match(String(err.message), /404/);
});

test("the time, the relay's info, CORS and a preflight", async () => {
  const t = await (await fetch(`http://${base}/v1/time`)).json() as any;
  assert.ok(Math.abs(t.now - Date.now()) < 2000);
  const info = await fetch(`http://${base}/v1/info`);
  assert.deepEqual(await info.json(), { proto: 1, name: "Test relay", relayId: RELAY_ID });
  assert.equal(info.headers.get("access-control-allow-origin"), "*");
  for (const path of ["/v1/rooms", "/v1/codes/123456", "/v1/info", "/v1/time"]) {
    const pre = await fetch(`http://${base}${path}`, { method: "OPTIONS", headers: { origin: "https://web.example", "access-control-request-method": "POST" } });
    assert.equal(pre.status, 204, path);
    assert.equal(pre.headers.get("access-control-allow-origin"), "*");
    assert.match(pre.headers.get("access-control-allow-headers")!, /Authorization/);
  }
  assert.equal((await ask(base, "10.2.0.1", "12345")).status, 404);
});

test("tickets: refused when bad, from another relay, with an unknown key or a clock off; one ticket, one room", async () => {
  const status = async (t: string) => {
    const r = await makeRoom({ ip: "10.3.0.1", t });
    return [r.status, (await r.json() as any).error, r.headers.get("access-control-allow-origin")];
  };
  assert.deepEqual(await status("x"), [401, "ticket", "*"]);
  assert.deepEqual(await status(await ticket({ relayId: "relay-other" })), [401, "ticket", "*"]);
  assert.deepEqual(await status(await ticket({ keyId: "gone" })), [401, "ticket", "*"]);
  assert.deepEqual(await status(await ticket({ expiry: Date.now() - 2 * 60_000 })), [401, "ticket_time", "*"]);
  const t = await ticket();
  assert.equal((await makeRoom({ ip: "10.3.0.1", t })).status, 201);
  assert.deepEqual(await status(t), [401, "ticket", "*"]);
});

test("the room's alarm lets go of a connection that never says hello, after 10 seconds", async () => {
  const { roomId } = await (await makeRoom({ ip: "10.4.0.1" })).json() as any;
  const ws = new WebSocket(`ws://${base}/v1/rooms/${roomId}`);
  await once(ws, "open");
  const started = Date.now();
  const [data] = await once(ws, "message");
  const waited = Date.now() - started;
  assert.deepEqual(JSON.parse(data.toString()), { t: "error", code: "no_hello" });
  assert.ok(waited >= 9000 && waited < 13000, `after ${waited} ms`);
  // (The local Cloudflare takes a few more seconds to finish the close itself.)
  const [code] = await once(ws, "close");
  assert.equal(code, 1000);
});

test("a TV's own close finishes at once, and a flooding connection is closed", async () => {
  const { roomId } = await (await makeRoom({ ip: "10.5.0.1" })).json() as any;
  const a = await tv(roomId);
  a.send({ t: "hello", proto: 1, client: "test", session: "session-close", name: "Ann" });
  await a.next("welcome");
  const started = Date.now();
  a.ws.close(1000);
  const [code] = await once(a.ws, "close");
  assert.equal(code, 1000);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);

  const b = await tv(roomId);
  b.send({ t: "hello", proto: 1, client: "test", session: "session-flood", name: "Bo" });
  await b.next("welcome");
  for (let i = 0; i < 60; i++) b.send({ t: "x" });
  const [floodCode] = await once(b.ws, "close");
  assert.equal(floodCode, 1008);
});

test("rooms an hour from one address: ten, then too_many", async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 11; i++) statuses.push((await makeRoom({ ip: "10.6.0.1" })).status);
  assert.deepEqual(statuses, [...Array(10).fill(201), 429]);
});

test("wrong codes: ten a minute from one address range, then too_many, even for a code that's there", async () => {
  const { code } = await (await makeRoom({ ip: "10.7.0.1" })).json() as any;
  const wrongCode = String(code === "999999" ? 999998 : 999999);
  const statuses: number[] = [];
  for (let i = 0; i < 11; i++) statuses.push((await ask(base, "2001:db8:77::1", wrongCode)).status);
  assert.deepEqual(statuses, [...Array(10).fill(404), 429]);
  const answer = await ask(base, "2001:db8:77:ffff::2", code);
  assert.deepEqual([answer.status, await answer.json()], [429, { error: "too_many" }]);
  // (Another range finds it, and its find clears its own wrong codes.)
  for (let i = 0; i < 9; i++) await ask(base, "10.7.0.2", wrongCode);
  assert.equal((await ask(base, "10.7.0.2", code)).status, 200);
  for (let i = 0; i < 9; i++) assert.equal((await ask(base, "10.7.0.2", wrongCode)).status, 404);
});

test("rooms an hour per account, whatever the address", async () => {
  const account = hex(16);
  const statuses: number[] = [];
  for (let i = 0; i < 3; i++) statuses.push((await makeRoom({ at: tight, ip: `10.8.0.${i}`, t: await ticket({ keyId: "acct", account }) })).status);
  assert.deepEqual(statuses, [201, 201, 429]);
});

test("rooms an hour per address; a ticket refused by a limit can still be used", async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 2; i++) statuses.push((await makeRoom({ at: tight, ip: "10.8.1.1", t: await ticket({ keyId: "addr" }) })).status);
  const kept = await ticket({ keyId: "addr" });
  const refused = await makeRoom({ at: tight, ip: "10.8.1.1", t: kept });
  assert.deepEqual([...statuses, refused.status, await refused.json()], [201, 201, 429, { error: "too_many" }]);
  assert.equal((await makeRoom({ at: tight, ip: "10.8.1.2", t: kept })).status, 201);
});

test("rooms an hour per server key, for all its accounts together", async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 4; i++) statuses.push((await makeRoom({ at: tight, ip: `10.8.2.${i}`, t: await ticket({ keyId: "keyt" }) })).status);
  assert.deepEqual(statuses, [201, 201, 201, 429]);
});

test("strict mode: past the relay-wide cap each range gets 3 wrong codes, then busy (and stays busy); found codes never count", async () => {
  const { code, roomId } = await (await makeRoom({ at: tight, ip: "10.8.3.1", t: await ticket({ keyId: "home" }) })).json() as any;
  const wrongCode = String(code === "999999" ? 999998 : 999999);
  for (let i = 0; i < 5; i++) assert.equal((await ask(tight, `10.8.4.${i}`, wrongCode)).status, 404);
  for (let i = 0; i < 12; i++) assert.equal((await ask(tight, "10.8.4.0", code)).status, 200);
  for (let i = 0; i < 3; i++) assert.equal((await ask(tight, "10.8.4.0", wrongCode)).status, 404);
  for (let i = 0; i < 12; i++) {
    const busy = await ask(tight, "10.8.4.0", wrongCode);
    assert.deepEqual([busy.status, await busy.json()], [429, { error: "busy" }]);
  }
  // (Each range has a bucket of 1024; one sharing 10.8.4.0's is 1 in 1024, so ask from a few.)
  const others = await Promise.all([1, 2, 3, 4].map(async i => (await ask(tight, `10.8.4.${i}`, code)).json()));
  assert.ok(others.some((o: any) => o.roomId === roomId));
});

test("a room nobody said hello in gives back its account's, key's and address's places", async () => {
  assert.deepEqual(unused.statuses, [201, 201, 429]);
  // (Both end a minute after they were made, on their alarms.)
  await new Promise(ok => setTimeout(ok, Math.max(0, unused.madeAt + 63_000 - Date.now())));
  const back = await makeRoom({ at: tight, ip: "10.9.9.9", t: await ticket({ keyId: "unused", account: unused.account }) });
  assert.equal(back.status, 201);
});

test("a room's state: open while it is, then 404; asked 30 a minute per range at most, apart from wrong codes", async () => {
  const { roomId, hostToken } = await (await makeRoom({ ip: "10.7.0.1" })).json() as any;
  const state = (id: string, ip: string) => fetch(`http://${base}/v1/rooms/${id}/state`, { headers: { "cf-connecting-ip": ip } });
  const open = await state(roomId, "10.7.0.2");
  assert.equal(open.status, 200);
  assert.equal(open.headers.get("access-control-allow-origin"), "*");
  assert.deepEqual(await open.json(), { open: true });
  assert.equal((await state(hex(16), "10.7.0.2")).status, 404);
  const host = await tv(roomId);
  host.send({ t: "hello", proto: 1, client: "test", session: "session-host", name: "Alex", hostToken });
  await host.next("welcome");
  host.send({ t: "end" });
  await host.next("ended");
  await new Promise(ok => setTimeout(ok, 500));
  assert.equal((await state(roomId, "10.7.0.2")).status, 404);
  for (let i = 0; i < 27; i++) await state(roomId, "10.7.0.2");
  assert.equal((await state(roomId, "10.7.0.2")).status, 429);
  // (Its own count: codes from that range are still asked.)
  assert.equal((await ask(base, "10.7.0.2", "100001")).status, 404);
});

test("a key's check: a good ticket is said so and not used up; another key's secret, or a clock off, is refused", async () => {
  const check = (t: string, ip = "10.8.0.1") => fetch(`http://${base}/v1/check`, { headers: { authorization: `Bearer ${t}`, "cf-connecting-ip": ip } });
  const good = await ticket();
  const ok = await check(good);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true });
  assert.equal((await check(good)).status, 200);
  assert.equal((await makeRoom({ ip: "10.8.0.2", t: good })).status, 201);
  const other = await makeTicket("home", new Uint8Array(32).fill(9), RELAY_ID, Date.now() + 5 * 60_000, hex(16), hex(16));
  const wrong = await check(other);
  assert.equal(wrong.status, 401);
  assert.deepEqual(await wrong.json(), { error: "ticket" });
  assert.deepEqual(await (await check(await ticket({ expiry: Date.now() - 10 * 60_000 }))).json(), { error: "ticket_time" });
});
