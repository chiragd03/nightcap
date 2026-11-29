// Run: npm test (from nightcap-party/)
import { test } from "node:test";
import assert from "node:assert/strict";
import { HELLO_MS, QUIET_MS, close, message, newRoom, nextWake, open, tick, type Effect, type Limits, type Room } from "./core.ts";
import { relaySettings } from "./settings.ts";

const T0 = 1_000_000;
const snap = { title: { kind: "vod", id: "tt0111161" }, playing: true, pos: 0, at: T0 };
// The default limits (no settings given).
const LIMITS = relaySettings({}).limits;
const { maxPeople: MAX_MEMBERS, lifeMs: LIFE_MS, awayMs: AWAY_MS, emptyMs: IDLE_MS, unusedMs: UNUSED_MS,
        maxCommands: MAX_COMMANDS, maxStatuses: MAX_STATUSES } = LIMITS;

function room(limits: Limits = LIMITS): Room {
  return newRoom("r1", "secret-token", "482917", T0, limits);
}

function join(r: Room, conn: string, session: string, name: string, hostToken?: string, now = T0): Effect[] {
  open(r, conn, "1.1.1.1", now);
  return message(r, conn, JSON.stringify({ t: "hello", proto: 1, client: "test", session, name, hostToken }), now);
}

const sent = (fx: Effect[], conn: string) => fx.filter(e => e.kind === "send" && e.conn === conn).map(e => (e as any).msg);
const closed = (fx: Effect[]) => fx.filter(e => e.kind === "close").map(e => (e as any).conn);

test("the host joins with the token; a member without", () => {
  const r = room();
  const a = join(r, "c1", "session-1", "Alex", "secret-token");
  assert.equal(sent(a, "c1")[0].t, "welcome");
  assert.equal(sent(a, "c1")[0].host, true);
  const b = join(r, "c2", "session-2", "Sam", "wrong-token");
  assert.equal(sent(b, "c2")[0].host, false);
  assert.deepEqual(sent(b, "c1").map(m => m.t), ["joined"]);
  assert.equal(sent(b, "c2")[0].members.length, 2);
});

test("only the host's commands count, and each gets a higher number", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex", "secret-token");
  join(r, "c2", "session-2", "Sam");
  assert.equal(sent(message(r, "c2", JSON.stringify({ t: "cmd", snap }), T0), "c2")[0].code, "not_host");
  const fx = message(r, "c1", JSON.stringify({ t: "cmd", snap }), T0);
  assert.deepEqual(sent(fx, "c2")[0], { t: "snap", n: 1, snap });
  assert.deepEqual(sent(fx, "c1")[0], { t: "snap", n: 1, snap });
  assert.equal(sent(message(r, "c1", JSON.stringify({ t: "cmd", snap }), T0), "c2")[0].n, 2);
  assert.equal(sent(message(r, "c1", JSON.stringify({ t: "cmd", snap: { title: "x" } }), T0), "c1")[0].code, "bad");
});

test("a late joiner gets the latest snapshot and everyone's status", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex", "secret-token");
  message(r, "c1", JSON.stringify({ t: "cmd", snap }), T0);
  message(r, "c1", JSON.stringify({ t: "status", status: { state: "exact" } }), T0);
  const w = sent(join(r, "c2", "session-2", "Sam"), "c2")[0];
  assert.equal(w.n, 1);
  assert.deepEqual(w.snap, snap);
  assert.deepEqual(w.members[0].status, { state: "exact" });
});

test("a reconnect is the same member, and its old connection gives way", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex", "secret-token");
  join(r, "c2", "session-2", "Sam");
  const fx = join(r, "c3", "session-2", "Sam");
  assert.deepEqual(closed(fx), ["c2"]);
  assert.equal(sent(fx, "c3")[0].you, "m2");
  assert.equal(Object.keys(r.members).length, 2);
});

test("a disconnect is away, then back; the host's is announced", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex", "secret-token");
  join(r, "c2", "session-2", "Sam");
  assert.deepEqual(sent(close(r, "c1", T0), "c2").map(m => m.t), ["away", "host"]);
  assert.equal(r.members["session-1"].here, false);
  const back = join(r, "c4", "session-1", "Alex", "secret-token");
  assert.equal(sent(back, "c4")[0].host, true);
  assert.deepEqual(sent(back, "c2").map(m => m.t), ["joined", "host"]);
});

test("ten members at most; a leave frees a place", () => {
  const r = room();
  for (let i = 0; i < MAX_MEMBERS; i++) join(r, `c${i}`, `session-${i}`, `P${i}`);
  const full = join(r, "cx", "session-x", "Late");
  assert.equal(sent(full, "cx")[0].code, "full");
  message(r, "c0", JSON.stringify({ t: "leave" }), T0);
  assert.equal(sent(join(r, "cy", "session-y", "Late"), "cy")[0].t, "welcome");
});

test("nothing before hello; bad, oversized and unknown messages", () => {
  const r = room();
  open(r, "c1", "1.1.1.1", T0);
  assert.equal(sent(message(r, "c1", JSON.stringify({ t: "status", status: 1 }), T0), "c1")[0].code, "no_hello");
  join(r, "c2", "session-2", "Sam");
  assert.equal(sent(message(r, "c2", "not json", T0), "c2")[0].code, "bad");
  assert.equal(sent(message(r, "c2", "x".repeat(5000), T0), "c2")[0].code, "too_big");
  assert.deepEqual(message(r, "c2", JSON.stringify({ t: "later-feature" }), T0), []);
  assert.deepEqual(sent(message(r, "c2", JSON.stringify({ t: "ping" }), T0), "c2")[0], { t: "pong" });
  assert.equal(sent(join(r, "c3", "", "NoSession"), "c3")[0].code, "bad");
});

test("the host ends the party; a member can't", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex", "secret-token");
  join(r, "c2", "session-2", "Sam");
  assert.equal(sent(message(r, "c2", JSON.stringify({ t: "end" }), T0), "c2")[0].code, "not_host");
  const fx = message(r, "c1", JSON.stringify({ t: "end" }), T0);
  assert.deepEqual(sent(fx, "c2")[0], { t: "ended", reason: "host" });
  assert.ok(fx.some(e => e.kind === "end"));
  assert.equal(sent(open(r, "c9", "1.1.1.1", T0), "c9")[0].t, "ended");
});

test("a room nobody says hello in ends after 2 minutes, as unused; one somebody joined doesn't", () => {
  const r = room();
  assert.equal(nextWake(r), T0 + UNUSED_MS);
  assert.deepEqual(tick(r, T0 + UNUSED_MS - 1).filter(e => e.kind === "end"), []);
  assert.deepEqual(tick(r, T0 + UNUSED_MS).filter(e => e.kind === "end"), [{ kind: "end", reason: "unused" }]);
  const r2 = room();
  join(r2, "c1", "session-1", "Alex", "secret-token");
  close(r2, "c1", T0 + 1000);
  assert.deepEqual(tick(r2, T0 + UNUSED_MS).filter(e => e.kind === "end"), []);
  assert.equal(nextWake(r2), T0 + 1000 + AWAY_MS);
});

test("the room ends 30 minutes empty, or after 6 hours; away members drop after 30 minutes", () => {
  const r = room();
  assert.equal(nextWake(r), T0 + UNUSED_MS);
  join(r, "c1", "session-1", "Alex", "secret-token");
  join(r, "c2", "session-2", "Sam");
  assert.equal(nextWake(r), T0 + QUIET_MS);
  close(r, "c2", T0 + 1000);
  // (c1 keeps pinging, as TVs do, so only the away member is due.)
  message(r, "c1", JSON.stringify({ t: "ping" }), T0 + 1000 + AWAY_MS - 1);
  assert.equal(nextWake(r), T0 + 1000 + AWAY_MS);
  assert.deepEqual(sent(tick(r, T0 + 1000 + AWAY_MS), "c1"), [{ t: "left", id: "m2" }]);
  close(r, "c1", T0 + 2000);
  assert.deepEqual(tick(r, T0 + 2000 + IDLE_MS - 1).filter(e => e.kind === "end"), []);
  assert.deepEqual(tick(r, T0 + 2000 + IDLE_MS).filter(e => e.kind === "end"), [{ kind: "end", reason: "idle" }]);
  const r2 = room();
  join(r2, "c1", "session-1", "Alex");
  assert.ok(tick(r2, T0 + LIFE_MS).some(e => e.kind === "end"));
  assert.equal(nextWake(r2), null);
});

test("the host away 30 minutes ends the party for everyone", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex", "secret-token");
  join(r, "c2", "session-2", "Sam");
  close(r, "c1", T0 + 1000);
  message(r, "c2", JSON.stringify({ t: "ping" }), T0 + 1000 + AWAY_MS - 1);
  assert.deepEqual(tick(r, T0 + 1000 + AWAY_MS - 1).filter(e => e.kind === "end"), []);
  const fx = tick(r, T0 + 1000 + AWAY_MS);
  assert.deepEqual(fx.filter(e => e.kind === "end"), [{ kind: "end", reason: "host_gone" }]);
  assert.deepEqual(sent(fx, "c2"), [{ t: "ended", reason: "host_gone" }]);
});

test("a room that runs through the host's command budget ends; pings and hellos don't count", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex", "secret-token");
  r.commands = MAX_COMMANDS;
  assert.ok(!message(r, "c1", JSON.stringify({ t: "ping" }), T0).some(e => e.kind === "end"));
  open(r, "c2", "9.9.9.9", T0);
  for (let i = 0; i < 10; i++) message(r, "c2", JSON.stringify({ t: "ping" }), T0);
  assert.equal(r.commands, MAX_COMMANDS);
  assert.ok(message(r, "c1", JSON.stringify({ t: "cmd", snap }), T0).some(e => e.kind === "end"));
});

test("a session must be a plain id: __proto__ and friends are refused, never host anywhere", () => {
  for (const session of ["__proto__", "short", "has space here"]) {
    const r = room();
    assert.equal(sent(join(r, "c1", session, "X", "secret-token"), "c1")[0].code, "bad", session);
  }
  // (Names objects already have are plain members, looked up safely.)
  for (const session of ["toString", "constructor", "hasOwnProperty"]) {
    const r = room();
    assert.equal(sent(join(r, "c1", session, "X"), "c1")[0].host, false, session);
    assert.equal(sent(message(r, "c1", JSON.stringify({ t: "status", status: { a: 1 } }), T0), "c1").length, 0, session);
  }
  assert.equal(sent(join(room(), "c1", "session-ok", "Y"), "c1")[0].host, false);
  assert.equal(({} as any).host, undefined);
});

test("a connection that never says hello is closed after 10 seconds and doesn't keep the room alive", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex");
  close(r, "c1", T0 + 1000);
  open(r, "c2", "9.9.9.9", T0 + 2000);
  assert.equal(r.emptySince, T0 + 1000);
  assert.equal(nextWake(r), T0 + 2000 + HELLO_MS);
  assert.deepEqual(closed(tick(r, T0 + 2000 + HELLO_MS)), ["c2"]);
  assert.ok(tick(r, T0 + 1000 + IDLE_MS).some(e => e.kind === "end"));
});

test("the host's app restarts in a full room: it gets in, as the one host", () => {
  const r = room();
  join(r, "c0", "session-host-a", "Alex", "secret-token");
  for (let i = 1; i < MAX_MEMBERS; i++) join(r, `c${i}`, `session-${i}`, `P${i}`);
  close(r, "c0", T0 + 1000);
  const w = sent(join(r, "cx", "session-host-b", "Alex", "secret-token", T0 + 2000), "cx")[0];
  assert.equal(w.t, "welcome");
  assert.equal(w.members.filter((m: any) => m.host).length, 1);
  assert.equal(Object.keys(r.members).length, MAX_MEMBERS);
  // (Host rights come from the token each time: the same session without it is a member.)
  close(r, "cx", T0 + 3000);
  assert.equal(sent(join(r, "cy", "session-host-b", "Alex", undefined, T0 + 4000), "cy")[0].host, false);
});

test("hello twice on one connection: just the welcome again", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex");
  join(r, "c2", "session-2", "Sam");
  const fx = message(r, "c2", JSON.stringify({ t: "hello", proto: 1, session: "session-2", name: "Sam" }), T0);
  assert.deepEqual(fx.map(e => (e as any).msg?.t), ["welcome"]);
  assert.equal(sent(message(r, "c2", JSON.stringify({ t: "hello", proto: 1, session: "session-9", name: "Z" }), T0), "c2")[0].code, "bad");
});

test("a status over 512 bytes and a multi-byte message over 4 KB are refused", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex");
  assert.equal(sent(message(r, "c1", JSON.stringify({ t: "status", status: { x: "y".repeat(600) } }), T0), "c1")[0].code, "too_big");
  assert.equal(sent(message(r, "c1", JSON.stringify({ t: "status", status: { x: "é".repeat(2100) } }), T0), "c1")[0].code, "too_big");
  assert.equal(sent(message(r, "c1", JSON.stringify({ t: "status", status: "text" }), T0), "c1")[0].code, "bad");
});

test("copies: passed on, kept for a late joiner, refused when too big, not a list, or too many", () => {
  const r = room({ ...LIMITS, maxStatuses: 2 });
  join(r, "c1", "session-1", "Alex", "secret-token");
  join(r, "c2", "session-2", "Sam");
  const copies = { title: "tt1", list: [{ k: ["ab12"], q: "1080p", a: ["en"], s: 7200 }] };
  const fx = message(r, "c2", JSON.stringify({ t: "copies", copies }), T0);
  assert.deepEqual(sent(fx, "c1")[0], { t: "copies", id: "m2", copies });
  assert.equal(sent(fx, "c2").length, 0);
  assert.deepEqual(sent(join(r, "c3", "session-3", "Kim"), "c3")[0].members[1].copies, copies);
  assert.equal(sent(message(r, "c2", JSON.stringify({ t: "copies", copies: [1] }), T0), "c2")[0].code, "bad");
  assert.equal(sent(message(r, "c2", JSON.stringify({ t: "copies", copies: { x: "y".repeat(3600) } }), T0), "c2")[0].code, "too_big");
  // (Its own count: statuses are untouched.)
  message(r, "c2", JSON.stringify({ t: "copies", copies: null }), T0);
  assert.equal(sent(message(r, "c2", JSON.stringify({ t: "copies", copies }), T0), "c2")[0].code, "too_many");
  assert.equal(r.members["session-2"].copies, null);
  assert.equal(sent(message(r, "c2", JSON.stringify({ t: "status", status: { a: 1 } }), T0), "c2").length, 0);
});

test("leave then close, and replace then close, change nothing more", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex");
  join(r, "c2", "session-2", "Sam");
  message(r, "c2", JSON.stringify({ t: "leave" }), T0);
  assert.deepEqual(close(r, "c2", T0), []);
  join(r, "c3", "session-1", "Alex");
  assert.deepEqual(close(r, "c1", T0), []);
  assert.equal(r.members["session-1"].here, true);
});

test("the state survives being stored as JSON", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex", "secret-token");
  join(r, "c2", "session-2", "Sam");
  close(r, "c2", T0 + 5);
  const back = JSON.parse(JSON.stringify(r)) as Room;
  assert.equal(sent(message(back, "c1", JSON.stringify({ t: "cmd", snap }), T0), "c1")[0].n, 1);
  assert.equal(tick(back, T0 + 5 + AWAY_MS).length, 1);
});

test("one member's status flood is refused for that member only; the party goes on", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex", "secret-token");
  join(r, "c2", "session-2", "Sam");
  r.members["session-2"].statuses = MAX_STATUSES;
  const fx = message(r, "c2", JSON.stringify({ t: "status", status: { a: 1 } }), T0);
  assert.equal(sent(fx, "c2")[0].code, "too_many");
  assert.ok(!fx.some(e => e.kind === "end"));
  assert.equal(sent(message(r, "c1", JSON.stringify({ t: "cmd", snap }), T0), "c2")[0].t, "snap");
});

test("the last TV leaving starts the 30 minutes, even if its socket closes late", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex");
  message(r, "c1", JSON.stringify({ t: "leave" }), T0 + 100);
  assert.equal(r.emptySince, T0 + 100);
  assert.deepEqual(close(r, "c1", T0 + 5000), []);
  assert.equal(nextWake(r), T0 + 100 + IDLE_MS);
});

test("a TV that goes quiet (power cut) is away after 90 seconds, and the room empties", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex", "secret-token");
  join(r, "c2", "session-2", "Sam");
  message(r, "c1", JSON.stringify({ t: "ping" }), T0 + 60_000);
  assert.equal(nextWake(r), T0 + QUIET_MS);
  const fx = tick(r, T0 + QUIET_MS);
  assert.deepEqual(closed(fx), ["c2"]);
  assert.deepEqual(sent(fx, "c1"), [{ t: "away", id: "m2" }]);
  assert.equal(r.members["session-2"].here, false);
  tick(r, T0 + 60_000 + QUIET_MS);
  assert.equal(r.emptySince, T0 + 60_000 + QUIET_MS);
});

test("one address can't hold the room's places with connections that never say hello", () => {
  const r = room();
  for (let i = 0; i < 3; i++) assert.deepEqual(open(r, `x${i}`, "6.6.6.6", T0), []);
  assert.equal(sent(open(r, "x3", "6.6.6.6", T0), "x3")[0].code, "full");
  assert.equal(sent(join(r, "c1", "session-host-a", "Alex", "secret-token"), "c1")[0].host, true);
});

test("one place is always the host's: nine members can't lock the host out", () => {
  const r = room();
  for (let i = 0; i < MAX_MEMBERS - 1; i++) join(r, `c${i}`, `session-${i}`, `P${i}`);
  assert.equal(sent(join(r, "cx", "session-x", "Late"), "cx")[0].code, "full");
  assert.equal(sent(join(r, "ch", "session-host", "Alex", "secret-token"), "ch")[0].host, true);
});

test("the host saying hello without the token loses host rights, and the others hear it", () => {
  const r = room();
  join(r, "c1", "session-host", "Alex", "secret-token");
  join(r, "c2", "session-2", "Sam");
  close(r, "c1", T0);
  const fx = join(r, "c3", "session-host", "Alex");
  assert.ok(sent(fx, "c2").some(m => m.t === "host" && m.here === false));
});

test("a type the relay doesn't know is ignored, even before hello", () => {
  const r = room();
  open(r, "c1", "1.1.1.1", T0);
  assert.deepEqual(message(r, "c1", JSON.stringify({ t: "later-feature" }), T0), []);
  assert.equal(sent(join(r, "c2", "session-2", "Sam"), "c2")[0].t, "welcome");
});

test("addresses: IPv6 counted by its /48 however it's written; IPv4 as is; anything else as one", async () => {
  const { addressKey } = await import("./core.ts");
  assert.equal(addressKey("2001:db8::5"), addressKey("2001:0db8:0000:0000:1:2:3:4"));
  assert.equal(addressKey("2001:db8:7:1:ffff::1"), "2001:db8:7::/48");
  assert.equal(addressKey("2001:db8:7:ffff::1"), addressKey("2001:db8:7:1::9"));
  assert.equal(addressKey("fe80::1%eth0"), "fe80:0:0::/48");
  assert.equal(addressKey("::ffff:1.2.3.4"), "1.2.3.4");
  assert.equal(addressKey("1.2.3.4"), "1.2.3.4");
  for (const odd of ["", "__proto__", "1.2.3", "host.example", "::g"]) assert.equal(addressKey(odd), "?", odd);
  // On the home network's port: each device by its whole address.
  assert.equal(addressKey("2001:db8:7:1::9", true), "2001:db8:7:1:0:0:0:9");
  assert.notEqual(addressKey("2001:db8:7:1::9", true), addressKey("2001:db8:7:1::a", true));
  assert.equal(addressKey("2001:db8:7:1:0:0:0:9", true), addressKey("2001:db8:7:1::9", true));
  assert.equal(addressKey("fe80::1%en0", true), "fe80:0:0:0:0:0:0:1");
  assert.equal(addressKey("192.168.1.20", true), "192.168.1.20");
});

test("statuses past a member's limit change nothing (so they cost no storage write)", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex");
  r.members["session-1"].statuses = MAX_STATUSES;
  const before = JSON.stringify(r);
  message(r, "c1", JSON.stringify({ t: "status", status: { a: 1 } }), T0);
  assert.equal(JSON.stringify({ ...r, conns: {} }), JSON.stringify({ ...JSON.parse(before), conns: {} }));
});

test("a member's avatar is a picture's name, or nothing", () => {
  const r = room();
  open(r, "c1", "1.1.1.1", T0);
  const a = message(r, "c1", JSON.stringify({ t: "hello", proto: 1, client: "test", session: "session-1", name: "Alex", avatar: "polar_bear", hostToken: "secret-token" }), T0);
  assert.equal(sent(a, "c1")[0].members[0].avatar, "polar_bear");
  open(r, "c2", "1.1.1.1", T0);
  const b = message(r, "c2", JSON.stringify({ t: "hello", proto: 1, client: "test", session: "session-2", name: "Sam", avatar: "https://x.example/a.png" }), T0);
  assert.equal(sent(b, "c2")[0].members[1].avatar, null);
});

test("the welcome tells each TV the room's limits", () => {
  const w = sent(join(room(), "c1", "session-1", "Alex", "secret-token"), "c1")[0];
  assert.deepEqual(w.limits, { maxPeople: 10, lifeMs: 6 * 3600_000, liveLifeMs: 12 * 3600_000, awayMs: 30 * 60_000 });
  const w2 = sent(join(room({ ...LIMITS, maxPeople: 4, lifeMs: 3600_000, awayMs: 60_000 }), "c1", "session-1", "Alex"), "c1")[0];
  assert.deepEqual(w2.limits, { maxPeople: 4, lifeMs: 3600_000, liveLifeMs: 12 * 3600_000, awayMs: 60_000 });
});

test("a room with fewer places refuses the extra person, keeping the host's place", () => {
  const r = room({ ...LIMITS, maxPeople: 3 });
  join(r, "c0", "session-host", "Alex", "secret-token");
  join(r, "c1", "session-1", "Sam");
  join(r, "c2", "session-2", "Leo");
  assert.equal(sent(join(r, "c3", "session-3", "Mia"), "c3")[0].code, "full");
  assert.equal(Object.keys(r.members).length, 3);
  const r2 = room({ ...LIMITS, maxPeople: 3 });
  join(r2, "c1", "session-1", "Sam");
  join(r2, "c2", "session-2", "Leo");
  assert.equal(sent(join(r2, "c3", "session-3", "Mia"), "c3")[0].code, "full");
  assert.equal(sent(join(r2, "ch", "session-host", "Alex", "secret-token"), "ch")[0].host, true);
});

test("a room's own times: its life, empty end, away drop and unused end", () => {
  const limits = { ...LIMITS, lifeMs: 50_000_000, emptyMs: 5 * 60_000, awayMs: 4 * 60_000, unusedMs: 60_000 };
  const r = room(limits);
  assert.equal(nextWake(r), T0 + 60_000);
  assert.deepEqual(tick(r, T0 + 60_000).filter(e => e.kind === "end"), [{ kind: "end", reason: "unused" }]);
  const r2 = room(limits);
  join(r2, "c1", "session-1", "Alex", "secret-token");
  join(r2, "c2", "session-2", "Sam");
  close(r2, "c2", T0 + 1000);
  message(r2, "c1", JSON.stringify({ t: "ping" }), T0 + 1000 + 4 * 60_000 - 1);
  assert.equal(nextWake(r2), T0 + 1000 + 4 * 60_000);
  assert.deepEqual(sent(tick(r2, T0 + 1000 + 4 * 60_000), "c1"), [{ t: "left", id: "m2" }]);
  close(r2, "c1", T0 + 2000);
  assert.deepEqual(tick(r2, T0 + 2000 + 5 * 60_000).filter(e => e.kind === "end"), [{ kind: "end", reason: "idle" }]);
  const r3 = room({ ...limits, emptyMs: 24 * 3600_000 });
  join(r3, "c1", "session-1", "Alex");
  close(r3, "c1", T0);
  assert.deepEqual(tick(r3, T0 + 50_000_000).filter(e => e.kind === "end"), [{ kind: "end", reason: "expired" }]);
});

test("a room's command and status limits", () => {
  const r = room({ ...LIMITS, maxCommands: 2, maxStatuses: 1 });
  join(r, "c1", "session-1", "Alex", "secret-token");
  assert.ok(!message(r, "c1", JSON.stringify({ t: "status", status: { a: 1 } }), T0).some(e => e.kind === "send" && (e.msg as any).t === "error"));
  assert.equal(sent(message(r, "c1", JSON.stringify({ t: "status", status: { a: 2 } }), T0), "c1")[0].code, "too_many");
  message(r, "c1", JSON.stringify({ t: "cmd", snap }), T0);
  message(r, "c1", JSON.stringify({ t: "cmd", snap }), T0);
  assert.ok(message(r, "c1", JSON.stringify({ t: "cmd", snap }), T0).some(e => e.kind === "end"));
});

test("the host's timings in a command reach everyone unchanged", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex", "secret-token");
  join(r, "c2", "session-2", "Sam");
  const timed = { ...snap, jumpWait: 9000, countdown: 5000 };
  assert.deepEqual(sent(message(r, "c1", JSON.stringify({ t: "cmd", snap: timed }), T0), "c2")[0], { t: "snap", n: 1, snap: timed });
  assert.deepEqual(sent(join(r, "c3", "session-3", "Leo"), "c3")[0].snap, timed);
});

const liveSnap = { title: { kind: "live", id: "c1a2b3", name: "DW News" }, playing: true, pos: 1_700_000_000_000, at: T0 };

test("a live channel's party lives its own longest life; a film's its own", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex", "secret-token");
  message(r, "c1", JSON.stringify({ t: "cmd", snap: liveSnap }), T0);
  assert.equal(nextWake(r), T0 + QUIET_MS);
  message(r, "c1", JSON.stringify({ t: "ping" }), T0 + LIFE_MS - 1000);
  assert.deepEqual(tick(r, T0 + LIFE_MS).filter(e => e.kind === "end"), []);
  assert.equal(r.ended, null);
  assert.equal(sent(tick(r, T0 + LIMITS.liveLifeMs), "c1")[0].reason, "expired");
  // (Back on a film after the film's life: it ends at its next wake.)
  const f = room();
  join(f, "c1", "session-1", "Alex", "secret-token");
  message(f, "c1", JSON.stringify({ t: "cmd", snap: liveSnap }), T0);
  message(f, "c1", JSON.stringify({ t: "cmd", snap }), T0 + 1000);
  assert.equal(sent(tick(f, T0 + LIFE_MS), "c1")[0].reason, "expired");
});

test("the host away doesn't end a live channel's party while someone watches; it does once nobody's here", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex", "secret-token");
  join(r, "c2", "session-2", "Sam");
  message(r, "c1", JSON.stringify({ t: "cmd", snap: liveSnap }), T0);
  close(r, "c1", T0);
  // (Sam keeps pinging; the host's away time isn't a wake any more.)
  for (let t = T0 + 60_000; t <= T0 + AWAY_MS + 120_000; t += 60_000) message(r, "c2", JSON.stringify({ t: "ping" }), t);
  assert.notEqual(nextWake(r), T0 + AWAY_MS);
  assert.deepEqual(tick(r, T0 + AWAY_MS + 120_000).filter(e => e.kind === "end"), []);
  assert.equal(r.members["session-1"].host, true);
  // The host comes back: still the host.
  assert.equal(sent(join(r, "c3", "session-1", "Alex", "secret-token", T0 + AWAY_MS + 130_000), "c3")[0].host, true);
  // A film's party: the host away still ends it.
  const f = room();
  join(f, "c1", "session-1", "Alex", "secret-token");
  join(f, "c2", "session-2", "Sam");
  message(f, "c1", JSON.stringify({ t: "cmd", snap }), T0);
  close(f, "c1", T0);
  message(f, "c2", JSON.stringify({ t: "ping" }), T0 + AWAY_MS - 1000);
  assert.equal(sent(tick(f, T0 + AWAY_MS), "c2").at(-1).reason, "host_gone");
});

test("a friend's TV blipping off after the host's been away long doesn't end a live party; empty, it ends idle", () => {
  const r = room();
  join(r, "c1", "session-1", "Alex", "secret-token");
  join(r, "c2", "session-2", "Sam");
  message(r, "c1", JSON.stringify({ t: "cmd", snap: liveSnap }), T0);
  close(r, "c1", T0);
  const late = T0 + AWAY_MS + 60_000;
  message(r, "c2", JSON.stringify({ t: "ping" }), late);
  close(r, "c2", late);
  assert.equal(nextWake(r), late + IDLE_MS);
  assert.deepEqual(tick(r, late + 2000).filter(e => e.kind === "end"), []);
  // (Back within the empty time: still going.)
  join(r, "c3", "session-2", "Sam", undefined, late + 3000);
  assert.equal(r.ended, null);
  close(r, "c3", late + 4000);
  assert.ok(tick(r, late + 4000 + IDLE_MS).some(e => e.kind === "end"));
  assert.equal(r.ended, "idle");
});
