// The home relay end to end: the relay as its own process (both its listeners), tickets made as the
// server makes them, TVs over WebSockets.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { makeTicket, toBase64url } from "./tickets.ts";

const SECRET = new Uint8Array(32).fill(7);
const KEYS = `home:${toBase64url(SECRET)}`;
const RELAY_ID = "relay-test-1";
const BASE_ENV = { PORT: "0", TUNNEL_PORT: "0", PARTY_HOST_KEYS: KEYS, PARTY_RELAY_ID: RELAY_ID, PARTY_NAME: "Test‮ relay" };

type Relay = { proc: ChildProcess; lan: string; tunnel: string };
const started: ChildProcess[] = [];
let relay: Relay;
// A relay whose rooms end unused after a minute, one room an hour per account, key and address: made
// at the start, checked by the last test (so the minute's wait runs alongside the others).
let unused: { relay: Relay; account: string; madeAt: number; first: number; again: number };

/** Starts a relay with [env] (any free ports), and waits for its ports. */
async function start(env: Record<string, string>): Promise<Relay> {
  const proc = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "relay/node.ts"], {
    env: { ...process.env, ...BASE_ENV, ...env }, stdio: ["ignore", "pipe", "inherit"],
  });
  started.push(proc);
  const [line] = await once(proc.stdout!, "data");
  const ports = [...String(line).matchAll(/:(\d+) \(/g)].map(m => m[1]);
  return { proc, lan: `127.0.0.1:${ports[0]}`, tunnel: `127.0.0.1:${ports[1]}` };
}

/** What a relay says as it fails to start. */
async function refused(env: Record<string, string>): Promise<string> {
  const proc = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "relay/node.ts"], {
    env: { ...process.env, ...BASE_ENV, ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  let said = "";
  proc.stderr!.on("data", d => (said += d));
  const [code] = await once(proc, "exit");
  assert.equal(code, 1);
  return said;
}

const hex = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map(b => b.toString(16).padStart(2, "0")).join("");
let accountSeq = 0;
/** A fresh account's hash (each test its own, so the hour's counts don't meet). */
const account = () => (++accountSeq).toString(16).padStart(32, "0");

function ticket(o: { account?: string; expiry?: number; nonce?: string; keyId?: string; relayId?: string } = {}) {
  return makeTicket(o.keyId ?? "home", SECRET, o.relayId ?? RELAY_ID, o.expiry ?? Date.now() + 5 * 60_000, o.account ?? account(), o.nonce ?? hex(16));
}

async function makeRoom(at: string, t?: string, headers: Record<string, string> = {}) {
  return fetch(`http://${at}/v1/rooms`, { method: "POST", headers: { authorization: `Bearer ${t ?? await ticket()}`, ...headers } });
}

before(async () => {
  relay = await start({});
  const one = await start({ PARTY_UNUSED_END_MINUTES: "1", PARTIES_PER_HOUR: "1", PARTIES_PER_HOUR_PER_KEY: "1" });
  const who = account();
  const madeAt = Date.now();
  const first = (await makeRoom(one.tunnel, await ticket({ account: who }), { "cf-connecting-ip": "9.9.9.9" })).status;
  const again = (await makeRoom(one.tunnel, await ticket({ account: who }), { "cf-connecting-ip": "9.9.9.9" })).status;
  unused = { relay: one, account: who, madeAt, first, again };
});

after(() => {
  for (const p of started) p.kill();
});

/** A TV: its socket and the messages it has had, waited for by type. */
async function tv(at: string, roomId: string) {
  const ws = new WebSocket(`ws://${at}/v1/rooms/${roomId}`);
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

test("a party: the host makes a room with a ticket, a member finds it by its code, the host's play reaches both", async () => {
  const made = await makeRoom(relay.lan);
  assert.equal(made.status, 201);
  const { roomId, hostToken, code } = await made.json() as any;
  assert.match(code, /^[1-9]\d{5}$/);
  // (A member's TV knows only the code, and asks either listener.)
  assert.deepEqual(await (await fetch(`http://${relay.lan}/v1/codes/${code}`)).json(), { roomId });
  assert.deepEqual(await (await fetch(`http://${relay.tunnel}/v1/codes/${code}`)).json(), { roomId });

  const host = await tv(relay.lan, roomId);
  host.send({ t: "hello", proto: 1, client: "test", session: "session-host", name: "Alex", hostToken });
  assert.equal((await host.next("welcome")).host, true);
  const member = await tv(relay.tunnel, roomId);
  member.send({ t: "hello", proto: 1, client: "test", session: "session-sam", name: "Sam" });
  const w = await member.next("welcome");
  assert.equal(w.host, false);
  assert.deepEqual(w.members.map((m: any) => m.name), ["Alex", "Sam"]);
  assert.deepEqual(w.limits, { maxPeople: 10, lifeMs: 6 * 3600_000, liveLifeMs: 12 * 3600_000, awayMs: 30 * 60_000 });
  assert.equal((await host.next("joined")).member.name, "Sam");

  const snap = { title: { kind: "vod", id: "tt0111161" }, playing: true, pos: 0, at: Date.now() + 2000 };
  host.send({ t: "cmd", snap });
  assert.deepEqual(await member.next("snap"), { t: "snap", n: 1, snap });
  member.send({ t: "ping" });
  assert.deepEqual(await member.next("pong"), { t: "pong" });

  host.send({ t: "end" });
  assert.equal((await member.next("ended")).reason, "host");
  await once(member.ws, "close");
  // (The party ended: its code is gone.)
  assert.equal((await fetch(`http://${relay.lan}/v1/codes/${code}`)).status, 404);
});

test("the time, the relay's info, an unknown room, and odd codes", async () => {
  const t = await (await fetch(`http://${relay.lan}/v1/time`)).json() as any;
  assert.ok(Math.abs(t.now - Date.now()) < 1000);
  assert.deepEqual(await (await fetch(`http://${relay.lan}/v1/info`)).json(), { proto: 1, name: "Test relay", relayId: RELAY_ID });
  const ws = new WebSocket(`ws://${relay.lan}/v1/rooms/${"0".repeat(32)}`);
  const [err] = await once(ws, "error");
  assert.match(String(err.message), /404/);
  for (const odd of ["12345", "1234567", "abcdef", "12345a"]) {
    const answer = await fetch(`http://${relay.lan}/v1/codes/${odd}`);
    assert.equal(answer.status, 404, odd);
    assert.deepEqual(await answer.json(), { error: "not_found" });
  }
  assert.equal((await fetch(`http://${relay.lan}/health`)).status, 200);
  // (An upgrade to an unknown room, reset at once, doesn't stop the relay.)
  const { connect } = await import("node:net");
  const [host, port] = relay.lan.split(":");
  for (let i = 0; i < 20; i++) {
    const sock = connect(Number(port), host, () => {
      sock.write(`GET /v1/rooms/${"0".repeat(32)} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      sock.resetAndDestroy();
    });
    sock.on("error", () => {});
  }
  await new Promise(ok => setTimeout(ok, 300));
  assert.equal((await fetch(`http://${relay.lan}/health`)).status, 200);
});

test("CORS: every HTTP answer may be read by a web page; a preflight is answered 204", async () => {
  for (const path of ["/v1/rooms", "/v1/codes/123456", "/v1/info", "/v1/time"]) {
    const pre = await fetch(`http://${relay.lan}${path}`, {
      method: "OPTIONS", headers: { origin: "https://web.example", "access-control-request-method": "POST", "access-control-request-headers": "authorization" },
    });
    assert.equal(pre.status, 204, path);
    assert.equal(pre.headers.get("access-control-allow-origin"), "*");
    assert.match(pre.headers.get("access-control-allow-headers")!, /Authorization/);
    assert.match(pre.headers.get("access-control-allow-headers")!, /Content-Type/);
  }
  for (const answer of [await fetch(`http://${relay.lan}/v1/info`), await fetch(`http://${relay.lan}/v1/time`),
                        await fetch(`http://${relay.lan}/v1/codes/999999`, { headers: { "x-n": "1" } }), await makeRoom(relay.lan, "nope")]) {
    assert.equal(answer.headers.get("access-control-allow-origin"), "*", answer.url);
  }
});

test("tickets: refused when bad, from another relay, with an unknown key or a clock off; a nonce makes one room", async () => {
  const status = async (t: string) => {
    const r = await makeRoom(relay.lan, t);
    return [r.status, (await r.json() as any).error];
  };
  assert.deepEqual(await status("x"), [401, "ticket"]);
  assert.deepEqual(await status(await ticket({ relayId: "relay-other" })), [401, "ticket"]);
  assert.deepEqual(await status(await ticket({ keyId: "gone" })), [401, "ticket"]);
  assert.deepEqual(await status(await ticket({ expiry: Date.now() - 2 * 60_000 })), [401, "ticket_time"]);
  assert.deepEqual(await status(await ticket({ expiry: Date.now() + 7 * 60_000 })), [401, "ticket_time"]);
  const noHeader = await fetch(`http://${relay.lan}/v1/rooms`, { method: "POST" });
  assert.equal(noHeader.status, 401);
  // One ticket, one room.
  const t = await ticket();
  assert.equal((await makeRoom(relay.lan, t)).status, 201);
  assert.deepEqual(await status(t), [401, "ticket"]);
});

test("a ticket refused by a limit isn't used up; rooms an hour per account and per address", async () => {
  const other = await start({ PARTIES_PER_HOUR: "2" });
  const who = account();
  // (The tunnel's listener counts by the address the tunnel says.)
  const from = (ip: string, t: string) => makeRoom(other.tunnel, t, { "cf-connecting-ip": ip });
  assert.equal((await from("1.1.1.1", await ticket({ account: who }))).status, 201);
  assert.equal((await from("1.1.1.2", await ticket({ account: who }))).status, 201);
  const third = await ticket({ account: who });
  assert.deepEqual([(await from("1.1.1.3", third)).status], [429]);
  // Per address: two other accounts from one address.
  assert.equal((await from("2.2.2.2", await ticket())).status, 201);
  assert.equal((await from("2.2.2.2", await ticket())).status, 201);
  const kept = await ticket();
  const busy = await from("2.2.2.2", kept);
  assert.equal(busy.status, 429);
  assert.deepEqual(await busy.json(), { error: "too_many" });
  // (Refused, so not used up: the same ticket from elsewhere makes its room.)
  assert.equal((await from("3.3.3.3", kept)).status, 201);
});

test("rooms an hour per server key, for all its accounts together", async () => {
  const other = await start({ PARTIES_PER_HOUR_PER_KEY: "3" });
  const statuses: number[] = [];
  for (let i = 0; i < 4; i++) statuses.push((await makeRoom(other.tunnel, undefined, { "cf-connecting-ip": `4.4.4.${i}` })).status);
  assert.deepEqual(statuses, [201, 201, 201, 429]);
});

test("many room requests at once from one address get only ten rooms", async () => {
  const tickets = await Promise.all(Array.from({ length: 30 }, () => ticket()));
  const answers = await Promise.all(tickets.map(t => makeRoom(relay.tunnel, t, { "cf-connecting-ip": "7.7.7.7" })));
  assert.equal(answers.filter(a => a.status === 201).length, 10);
  assert.equal(answers.filter(a => a.status === 429).length, 20);
});

test("two listeners: home network never believes CF-Connecting-IP; the tunnel's does", async () => {
  const other = await start({ PARTIES_PER_HOUR: "1" });
  // On the home network's port each "address" is really this test's: one room, then 429.
  assert.equal((await makeRoom(other.lan, undefined, { "cf-connecting-ip": "5.5.5.1" })).status, 201);
  assert.equal((await makeRoom(other.lan, undefined, { "cf-connecting-ip": "5.5.5.2" })).status, 429);
  // On the tunnel's port the header is the address.
  assert.equal((await makeRoom(other.tunnel, undefined, { "cf-connecting-ip": "5.5.5.1" })).status, 201);
  assert.equal((await makeRoom(other.tunnel, undefined, { "cf-connecting-ip": "5.5.5.2" })).status, 201);
  // Wrong codes too: ten a minute from the home network, whatever the header.
  const codes = [];
  for (let i = 0; i < 11; i++) codes.push((await fetch(`http://${other.lan}/v1/codes/${100000 + i}`, { headers: { "cf-connecting-ip": `6.6.6.${i}` } })).status);
  assert.deepEqual(codes, [...Array(10).fill(404), 429]);
  assert.equal((await fetch(`http://${other.tunnel}/v1/codes/100000`, { headers: { "cf-connecting-ip": "6.6.6.6" } })).status, 404);
});

test("wrong codes: ten a minute per address range (an IPv6 /48 is one), then too_many; a found code is still found by others", async () => {
  const { code, roomId } = await (await makeRoom(relay.lan)).json() as any;
  const ask = (ip: string, c: string) => fetch(`http://${relay.tunnel}/v1/codes/${c}`, { headers: { "cf-connecting-ip": ip } });
  const wrongCode = String(code === "999999" ? 999998 : 999999);
  for (let i = 0; i < 10; i++) assert.equal((await ask(`2001:db8:5:${i}::1`, wrongCode)).status, 404);
  const over = await ask("2001:db8:5:ffff::9", wrongCode);
  assert.equal(over.status, 429);
  assert.deepEqual(await over.json(), { error: "too_many" });
  // (Held back before looking: even the right code, from that range, waits the minute.)
  assert.equal((await ask("2001:db8:5::1", code)).status, 429);
  assert.deepEqual(await (await ask("2001:db8:6::1", code)).json(), { roomId });
});

test("strict mode: past the relay-wide cap each range's bucket gets 3 wrong codes, then busy; found codes never count", async () => {
  const other = await start({ PARTY_WRONG_CODES_PER_HOUR: "5" });
  const { code, roomId } = await (await makeRoom(other.lan)).json() as any;
  const ask = (ip: string, c: string) => fetch(`http://${other.tunnel}/v1/codes/${c}`, { headers: { "cf-connecting-ip": ip } });
  const wrongCode = String(code === "999999" ? 999998 : 999999);
  // Five ranges, one wrong code each: the cap.
  for (let i = 0; i < 5; i++) assert.equal((await ask(`8.8.8.${i}`, wrongCode)).status, 404);
  // (Found codes, any number of them, cost nothing.)
  for (let i = 0; i < 12; i++) assert.equal((await ask("8.8.8.0", code)).status, 200);
  for (let i = 0; i < 3; i++) assert.equal((await ask("8.8.8.0", wrongCode)).status, 404);
  const busy = await ask("8.8.8.0", wrongCode);
  assert.equal(busy.status, 429);
  assert.deepEqual(await busy.json(), { error: "busy" });
  // (Held back before looking, so a range out of tries can't test codes; another range still can.)
  assert.equal((await ask("8.8.8.0", code)).status, 429);
  // (Each range has a bucket of 1024; one sharing 8.8.8.0's is 1 in 1024, so ask from a few.)
  const others = await Promise.all([1, 2, 3, 4].map(async i => (await ask(`8.8.8.${i}`, code)).json()));
  assert.ok(others.some((o: any) => o.roomId === roomId));
});

test("a relay without keys or a relay id makes no rooms, but still answers the rest", async () => {
  for (const env of [{ PARTY_HOST_KEYS: "" }, { PARTY_RELAY_ID: "" }]) {
    const bare = await start(env);
    const answer = await makeRoom(bare.lan);
    assert.equal(answer.status, 503);
    assert.deepEqual(await answer.json(), { error: "not_setup" });
    assert.equal((await fetch(`http://${bare.lan}/v1/codes/123456`)).status, 404);
    assert.equal((await fetch(`http://${bare.lan}/v1/time`)).status, 200);
  }
});

test("the keys from a file; bad keys or settings stop the relay as it starts, saying which", async () => {
  const dir = mkdtempSync(join(tmpdir(), "np-keys-"));
  writeFileSync(join(dir, "keys"), `${KEYS}\n`);
  const fromFile = await start({ PARTY_HOST_KEYS: "", PARTY_HOST_KEYS_FILE: join(dir, "keys") });
  assert.equal((await makeRoom(fromFile.lan)).status, 201);

  assert.match(await refused({ PARTY_HOST_KEYS_FILE: join(dir, "keys") }), /set PARTY_HOST_KEYS or PARTY_HOST_KEYS_FILE, not both/);
  assert.match(await refused({ PARTY_HOST_KEYS: "", PARTY_HOST_KEYS_FILE: join(dir, "none") }), /PARTY_HOST_KEYS_FILE: couldn't read .*none \(ENOENT\)/);
  const short = toBase64url(new Uint8Array(16).fill(3));
  const said = await refused({ PARTY_HOST_KEYS: `home:${short}` });
  assert.match(said, /PARTY_HOST_KEYS entry 1 \("home"\): the secret must be base64url, at least 32 bytes/);
  assert.ok(!said.includes(short));
  assert.match(await refused({ PARTY_MAX_PEOPLE: "many" }), /Party relay not started: PARTY_MAX_PEOPLE must be a whole number from 2 to 10 \(default 10\), not "many"/);
  assert.match(await refused({ PARTY_RELAY_ID: "a.b" }), /PARTY_RELAY_ID must be/);
  assert.match(await refused({ TUNNEL_PORT: "8080", PORT: "8080" }), /TUNNEL_PORT must differ from PORT/);
});

test("good settings are used: the room's limits come with the welcome", async () => {
  const good = await start({ PARTY_MAX_PEOPLE: "3", PARTY_MAX_HOURS: "2", PARTY_MAX_HOURS_LIVE: "24", PARTY_AWAY_DROP_MINUTES: "5" });
  const { roomId } = await (await makeRoom(good.lan)).json() as any;
  const ws = new WebSocket(`ws://${good.lan}/v1/rooms/${roomId}`);
  await once(ws, "open");
  ws.send(JSON.stringify({ t: "hello", proto: 1, client: "test", session: "session-sam", name: "Sam" }));
  const [data] = await once(ws, "message");
  assert.deepEqual(JSON.parse(data.toString()).limits, { maxPeople: 3, lifeMs: 2 * 3600_000, liveLifeMs: 24 * 3600_000, awayMs: 5 * 60_000 });
  ws.close();
});

test("the relay stopped: every room ends, saying stopped", async () => {
  const other = await start({});
  const { roomId, hostToken } = await (await makeRoom(other.lan)).json() as any;
  const host = await tv(other.lan, roomId);
  host.send({ t: "hello", proto: 1, client: "test", session: "session-host", name: "Alex", hostToken });
  await host.next("welcome");
  other.proc.kill("SIGTERM");
  assert.equal((await host.next("ended")).reason, "stopped");
  const [code] = await once(other.proc, "exit");
  assert.equal(code, 0);
});

test("a room nobody said hello in gives back its account's, key's and address's places", async () => {
  assert.deepEqual([unused.first, unused.again], [201, 429]);
  // (It ends a minute after it was made; the timer runs 50 ms late.)
  await new Promise(ok => setTimeout(ok, Math.max(0, unused.madeAt + 61_000 - Date.now())));
  const back = await makeRoom(unused.relay.tunnel, await ticket({ account: unused.account }), { "cf-connecting-ip": "9.9.9.9" });
  assert.equal(back.status, 201);
});

test("a room's state: open while it is, then 404 once ended; asked 30 a minute per caller at most", async () => {
  const { roomId, hostToken } = await (await makeRoom(relay.tunnel, undefined, { "cf-connecting-ip": "7.7.9.9" })).json() as any;
  const state = (id: string, ip: string) => fetch(`http://${relay.tunnel}/v1/rooms/${id}/state`, { headers: { "cf-connecting-ip": ip } });
  const open = await state(roomId, "7.7.0.1");
  assert.equal(open.status, 200);
  assert.equal(open.headers.get("access-control-allow-origin"), "*");
  assert.deepEqual(await open.json(), { open: true });
  assert.equal((await state("0".repeat(32), "7.7.0.1")).status, 404);
  const host = await tv(relay.lan, roomId);
  host.send({ t: "hello", proto: 1, client: "test", session: "session-host", name: "Alex", hostToken });
  await host.next("welcome");
  host.send({ t: "end" });
  await once(host.ws, "close");
  assert.equal((await state(roomId, "7.7.0.1")).status, 404);
  for (let i = 0; i < 27; i++) await state(roomId, "7.7.0.1");
  assert.equal((await state(roomId, "7.7.0.1")).status, 429);
  // (Its own count: codes from that caller are still asked.)
  assert.equal((await fetch(`http://${relay.tunnel}/v1/codes/100001`, { headers: { "cf-connecting-ip": "7.7.0.1" } })).status, 404);
});

test("a key's check: a good ticket is said so and not used up; another key's secret, or a clock off, is refused", async () => {
  const check = (t: string, ip = "7.8.0.1") => fetch(`http://${relay.tunnel}/v1/check`, { headers: { authorization: `Bearer ${t}`, "cf-connecting-ip": ip } });
  const good = await ticket();
  const ok = await check(good);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true });
  assert.equal((await check(good)).status, 200);
  // (Not used up: it still makes its room.)
  assert.equal((await makeRoom(relay.tunnel, good, { "cf-connecting-ip": "7.8.0.2" })).status, 201);
  const other = await makeTicket("home", new Uint8Array(32).fill(9), RELAY_ID, Date.now() + 5 * 60_000, account(), hex(16));
  const wrong = await check(other);
  assert.equal(wrong.status, 401);
  assert.deepEqual(await wrong.json(), { error: "ticket" });
  assert.deepEqual(await (await check(await ticket({ keyId: "nope" }))).json(), { error: "ticket" });
  assert.deepEqual(await (await check(await ticket({ expiry: Date.now() - 10 * 60_000 }))).json(), { error: "ticket_time" });
  assert.equal((await fetch(`http://${relay.tunnel}/v1/check`, { headers: { "cf-connecting-ip": "7.8.0.1" } })).status, 401);
});
