// The Cloudflare relay: a Worker in front, one Durable Object per party room, one ("codes") for every
// room's code, and small ones counting rooms made (see ../PROTOCOL.md). Rooms are kept asleep between
// messages (WebSocket Hibernation): the room's state is saved in the object's storage after every event
// and read back after a sleep; there are no timers, only one alarm set to the room's next wake. Pings
// are answered by Cloudflare without waking the room.
//
// Settings: PARTY_HOST_KEYS, the servers' keys for tickets (a secret: `wrangler secret put
// PARTY_HOST_KEYS`, set by the setup; without it no room is made); PARTY_RELAY_ID, PARTY_NAME and the
// limits, Worker vars (wrangler.relay.toml, see settings.ts): a bad one answers every request 503
// {error: "settings"} until it's put right (which one is in the Worker's log).
//
// The free plan has no rate limiting in front of a workers.dev address: a flood of requests can use up
// the day's 100,000 (new parties then can't start until 00:00 UTC; running ones go on). Wrong codes from
// one address are answered from this Worker's own memory before they reach the codes object.

import { CORS, STATES_PER_MINUTE, json, settingsProblem } from "./web.ts";
import { PROTO, addressKey, close, message, newRoom, nextWake, open, tick, type Effect, type Room } from "./core.ts";
import { relaySettings } from "./settings.ts";
import { Recent, WRONG_PER_MINUTE, WrongCodes, pickCode, REST_MS, type GuardState } from "./codes.ts";
import { empty, give, settle, take, type Places } from "./limits.ts";
import { CLOCK_LEEWAY_MS, checkTicket, hostKeys, hostSecrets, type HostKeys } from "./tickets.ts";

type Env = {
  ROOMS: DurableObjectNamespace; LIMITS: DurableObjectNamespace; CODES: DurableObjectNamespace;
  PARTY_HOST_KEYS?: string; PARTY_RELAY_ID?: string; PARTY_NAME?: string;
};
type Settings = ReturnType<typeof relaySettings>;
type Made = { key: string; stamp: number };

const ROOM_PATH = /^\/v1\/rooms\/([0-9a-f]{32})$/;
const CODE_PATH = /^\/v1\/codes\/(\d{6})$/;
const STATE_PATH = /^\/v1\/rooms\/([0-9a-f]{32})\/state$/;
// A connection sending more than this in 10 seconds is closed (TVs send a few a minute).
const BURST = 40;
// Connections one address may open to one room in a minute (each one is a storage write).
const OPENS_PER_MINUTE = 12;
const DAY_MS = 24 * 60 * 60 * 1000;

// Wrong codes per address range seen by this Worker (each Cloudflare machine has its own): a range
// past the limit here is answered without waking the codes object, which still counts for everyone.
const nearby = new Recent(WRONG_PER_MINUTE);
// Rooms' states asked per address range, as seen by this Worker (each Cloudflare machine has its own).
const asking = new Recent(STATES_PER_MINUTE);
// The servers' keys made ready, kept while the setting stays the same.
let keysFor: { text: string; keys: Promise<HostKeys> } | null = null;

function hex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map(b => b.toString(16).padStart(2, "0")).join("");
}

/** The caller's address range as the limits count it (Cloudflare sets the header). */
function clientIp(req: Request): string {
  return addressKey(req.headers.get("cf-connecting-ip") || "?");
}

function keysOf(env: Env): Promise<HostKeys> {
  const text = env.PARTY_HOST_KEYS ?? "";
  if (keysFor?.text !== text) keysFor = { text, keys: hostKeys(hostSecrets(text)) };
  return keysFor.keys;
}

const codesObject = (env: Env) => env.CODES.get(env.CODES.idFromName("codes"));
const post = (body: object) => ({ method: "POST", body: JSON.stringify(body) });

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    // (Checked on every request: a bad setting stops the relay, saying which, rather than run half right.)
    const bad = settingsProblem(() => [relaySettings(env), hostSecrets(env.PARTY_HOST_KEYS)]);
    if (bad) return bad;
    const s = relaySettings(env);
    const path = new URL(req.url).pathname;
    if (req.method === "GET" && path === "/v1/time") return json(200, { now: Date.now() });
    if (req.method === "GET" && path === "/v1/info") return json(200, { proto: PROTO, name: s.name, relayId: s.relayId });
    if (req.method === "POST" && path === "/v1/rooms") {
      // (Carried on to the end even if the TV hangs up, so a half-made room never keeps an hour's
      // places, a nonce or a code.)
      const making = createRoom(req, env, s);
      ctx.waitUntil(making);
      return making;
    }
    if (req.method === "GET" && path === "/v1/check") return checkOnly(req, env, s);
    const c = CODE_PATH.exec(path);
    if (req.method === "GET" && c) return findCode(req, env, c[1]);
    const st = STATE_PATH.exec(path);
    if (req.method === "GET" && st) return roomState(req, env, st[1]);
    const m = ROOM_PATH.exec(path);
    if (m && req.headers.get("upgrade") === "websocket") return env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch(req);
    return json(404, { error: "not_found" });
  },
};

/** POST /v1/rooms: the ticket first, then the limits (the account's, which also uses up the ticket's
 *  nonce, the server key's, the address's), then the code and the room. */
async function createRoom(req: Request, env: Env, s: Settings): Promise<Response> {
  const keys = await keysOf(env);
  if (!keys.size || !s.relayId) return json(503, { error: "not_setup" });
  const ticket = await checkTicket(req.headers.get("authorization"), keys, s.relayId, Date.now());
  if ("error" in ticket) return json(401, { error: ticket.error });
  const counts = [
    { key: `account:${ticket.accountHash}`, most: s.perHour, nonce: ticket.nonce, until: ticket.expiry + CLOCK_LEEWAY_MS },
    { key: `key:${ticket.keyId}`, most: s.perKeyHour },
    { key: `address:${clientIp(req)}`, most: s.perHour },
  ];
  const taken: Made[] = [];
  // (No room: each hour's count goes back, and the nonce with the account's, so the ticket can be used again.)
  const giveBack = () => Promise.all(taken.map((t, i) => limit(env, t.key, "give", { stamp: t.stamp, nonce: i === 0 ? ticket.nonce : undefined })));
  const roomId = hex(16), hostToken = hex(16);
  let code: string | null = null;
  try {
    for (const c of counts) {
      const got = await limit(env, c.key, "take", c);
      if (got.stamp === null) {
        await giveBack();
        return got.why === "used" ? json(401, { error: "ticket" }) : json(429, { error: "too_many" });
      }
      taken.push({ key: c.key, stamp: got.stamp });
    }
    const now = Date.now();
    const made = await codesObject(env).fetch("https://codes/make", post({ roomId, until: now + Math.max(s.limits.lifeMs, s.limits.liveLifeMs) }));
    if (!made.ok) {
      await giveBack();
      return json(503, { error: "busy" });
    }
    code = ((await made.json()) as { code: string }).code;
    const room = await env.ROOMS.get(env.ROOMS.idFromName(roomId)).fetch("https://room/init", post({ roomId, hostToken, code, createdAt: now, madeBy: taken }));
    if (!room.ok) throw new Error(`room answered ${room.status}`);
    return json(201, { roomId, hostToken, code });
  } catch (e: any) {
    console.warn("Couldn't make a room:", e?.message);
    if (code) await codesObject(env).fetch("https://codes/free", post({ code, roomId })).catch(() => {});
    await giveBack().catch(() => {});
    return json(503, { error: "busy" });
  }
}

/** Takes a place in (or gives one back to) the hour's count kept under [key]. */
async function limit(env: Env, key: string, what: "take" | "give", body: object): Promise<{ stamp: number | null; why?: string }> {
  const answer = await env.LIMITS.get(env.LIMITS.idFromName(key)).fetch(`https://limits/${what}`, post(body));
  if (!answer.ok) throw new Error(`limits answered ${answer.status}`);
  return answer.json();
}

/** GET /v1/codes/{code}: asked of the codes object, unless this range is past its minute here. */
async function findCode(req: Request, env: Env, code: string): Promise<Response> {
  const range = clientIp(req), now = Date.now();
  if (nearby.full(range, now)) return json(429, { error: "too_many" });
  const answer = await codesObject(env).fetch(`https://codes/find?code=${code}&range=${encodeURIComponent(range)}`);
  // (Only codes not found count here: a busy answer stays busy. A found one clears the range, as there.)
  if (answer.status === 404) nearby.add(range, now);
  else if (answer.status === 200) nearby.forget(range);
  return json(answer.status, await answer.json());
}

/** GET /v1/rooms/{roomId}/state: 200 {open: true} while the room is open, else 404. */
async function roomState(req: Request, env: Env, roomId: string): Promise<Response> {
  const range = clientIp(req), now = Date.now();
  if (asking.full(range, now)) return json(429, { error: "too_many" });
  asking.add(range, now);
  const answer = await env.ROOMS.get(env.ROOMS.idFromName(roomId)).fetch("https://room/state");
  return answer.status === 200 ? json(200, { open: true }) : json(404, { error: "not_found" });
}

/** GET /v1/check: whether the ticket in Authorization would be taken (its relay, key, signature and
 *  time), so a server can check a relay's key when it's set up; nothing used up and no room made. */
async function checkOnly(req: Request, env: Env, s: Settings): Promise<Response> {
  const range = clientIp(req), now = Date.now();
  if (asking.full(range, now)) return json(429, { error: "too_many" });
  asking.add(range, now);
  const keys = await keysOf(env);
  if (!keys.size || !s.relayId) return json(503, { error: "not_setup" });
  const ticket = await checkTicket(req.headers.get("authorization"), keys, s.relayId, now);
  return "error" in ticket ? json(401, { error: ticket.error }) : json(200, { ok: true });
}

/** Rooms made in the last hour under one key (an account, a server key, an address), and, for an
 *  account, its tickets' nonces used (limits.ts): kept in storage, in one write per room made (an
 *  object's memory is lost whenever it sleeps). */
export class Limits {
  constructor(private ctx: DurableObjectState, env: Env) {}

  async fetch(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    const body = await req.json() as { most?: number; stamp?: number; nonce?: string; until?: number };
    const now = Date.now();
    const p = settle(await this.ctx.storage.get<Places>("state"), now);
    if (path === "/give") {
      give(p, body.stamp, body.nonce);
      await this.store(p);
      return json(200, { stamp: null });
    }
    const got = take(p, now, body.most ?? 0, body.nonce, body.until);
    if (got.stamp !== null) await this.store(p);
    return json(200, got);
  }

  private async store(p: Places) {
    if (empty(p)) await this.ctx.storage.deleteAll();
    else await this.ctx.storage.put("state", p);
  }
}

/** Every room's code (SQLite: one row per code), and the limits on wrong codes (codes.ts; its state
 *  saved whenever it changes). One object for the whole relay, so a code is unique among its rooms. */
export class Codes {
  private sql: SqlStorage;
  private wrong: WrongCodes | undefined;
  private perHour: number;

  constructor(private ctx: DurableObjectState, env: Env) {
    this.perHour = relaySettings(env).wrongPerHour;
    this.sql = ctx.storage.sql;
    // (reuse_at: when the code may be given out again; freed_at: when its room said it ended.)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS codes (
      code TEXT PRIMARY KEY, room_id TEXT NOT NULL, until INTEGER NOT NULL, freed_at INTEGER, reuse_at INTEGER NOT NULL)`);
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const now = Date.now();
    if (url.pathname === "/make") {
      const { roomId, until } = await req.json() as { roomId: string; until: number };
      const code = pickCode(c => this.sql.exec("SELECT 1 FROM codes WHERE code = ? AND reuse_at > ?", c, now).toArray().length > 0);
      if (!code) return json(503, { error: "busy" });
      this.sql.exec(`INSERT INTO codes (code, room_id, until, freed_at, reuse_at) VALUES (?, ?, ?, NULL, ?)
        ON CONFLICT (code) DO UPDATE SET room_id = excluded.room_id, until = excluded.until, freed_at = NULL, reuse_at = excluded.reuse_at`,
        code, roomId, until, until + REST_MS);
      // (Codes that may be given out again are forgotten once a day.)
      if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + DAY_MS);
      return json(201, { code });
    }
    if (url.pathname === "/free") {
      const { code, roomId } = await req.json() as { code: string; roomId: string };
      this.sql.exec("UPDATE codes SET freed_at = ?, reuse_at = ? WHERE code = ? AND room_id = ? AND freed_at IS NULL", now, now + REST_MS, code, roomId);
      return json(204, null);
    }
    if (url.pathname === "/find") return this.find(url.searchParams.get("code") || "", url.searchParams.get("range") || "?", now);
    return json(404, { error: "not_found" });
  }

  private async find(code: string, range: string, now: number): Promise<Response> {
    this.wrong ??= new WrongCodes(this.perHour, (await this.ctx.storage.get<GuardState>("guard")) ?? undefined);
    const refused = this.wrong.refusal(range, now);
    let answer: Response;
    if (refused) answer = json(429, { error: refused });
    else {
      const row = this.sql.exec("SELECT room_id FROM codes WHERE code = ? AND freed_at IS NULL AND until > ?", code, now).toArray()[0];
      if (row) {
        this.wrong.found(range, now);
        answer = json(200, { roomId: row.room_id });
      }
      else {
        this.wrong.wrong(range, now);
        answer = json(404, { error: "not_found" });
      }
    }
    if (this.wrong.dirty) {
      this.wrong.dirty = false;
      await this.ctx.storage.put("guard", this.wrong.state);
    }
    return answer;
  }

  async alarm() {
    const now = Date.now();
    this.sql.exec("DELETE FROM codes WHERE reuse_at <= ?", now);
    if (this.sql.exec("SELECT COUNT(*) AS n FROM codes").one().n) await this.ctx.storage.setAlarm(now + DAY_MS);
  }
}

/** One party room. To stay within the free plan's daily writes, the room is saved only when what it
 *  holds changed (not for a connection's "last heard" time) and its alarm is set again only when it
 *  must come earlier. */
export class PartyRoom {
  private room: Room | null | undefined;
  private saved = "";
  private alarmAt: number | null | undefined;
  private bursts = new Map<string, { from: number; count: number }>();
  private opens = new Map<string, number[]>();

  constructor(private ctx: DurableObjectState, private env: Env) {
    // Pings answered by Cloudflare itself: the room sleeps on.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
  }

  private async load(): Promise<Room | null> {
    if (this.room === undefined) {
      this.room = (await this.ctx.storage.get<Room>("room")) ?? null;
      // (As saved: the first event after a sleep doesn't write it again for nothing.)
      if (this.room) this.saved = this.holds(this.room);
    }
    if (this.room) this.heardPings(this.room);
    return this.room;
  }

  /** Pings Cloudflare answered never reached the room: their times count as the TV being heard. */
  private heardPings(room: Room) {
    for (const ws of this.ctx.getWebSockets()) {
      const conn = this.connOf(ws);
      const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime();
      if (pinged && Object.hasOwn(room.conns, conn)) room.conns[conn].last = Math.max(room.conns[conn].last, pinged);
    }
  }

  /** What the room holds, leaving out when each connection was last heard (it changes with every
   *  message; after a sleep, the times Cloudflare answered pings stand in for it). */
  private holds(room: Room): string {
    return JSON.stringify({ ...room, conns: Object.fromEntries(Object.entries(room.conns).map(([k, c]) => [k, { ...c, last: 0 }])) });
  }

  async fetch(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (path === "/init") {
      const { roomId, hostToken, code, createdAt, madeBy } = await req.json() as any;
      this.room = newRoom(roomId, hostToken, code, createdAt, relaySettings(this.env).limits, madeBy);
      await this.save();
      return json(201, { ok: true });
    }
    const room = await this.load();
    if (path === "/state") return room && !room.ended ? json(200, { open: true }) : json(404, { error: "not_found" });
    // (A room that ended, or never was: the TV shows "Party ended".)
    if (!room) return new Response("Not found", { status: 404 });
    const ip = clientIp(req), now = Date.now();
    const recent = (this.opens.get(ip) || []).filter(t => now - t < 60_000);
    if (recent.length >= OPENS_PER_MINUTE) return new Response("Too many", { status: 429 });
    this.opens.set(ip, [...recent, now]);
    const [client, server] = Object.values(new WebSocketPair());
    const conn = hex(8);
    this.ctx.acceptWebSocket(server, [conn]);
    server.serializeAttachment({ conn });
    await this.apply(room, open(room, conn, ip, now));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    const room = await this.load();
    if (!room || typeof data !== "string") return;
    const conn = this.connOf(ws);
    const now = Date.now();
    const b = this.bursts.get(conn);
    if (!b || now - b.from > 10_000) this.bursts.set(conn, { from: now, count: 1 });
    else if (++b.count > BURST) {
      // (Far more than a TV sends: closed, which the room treats as the TV leaving for now.)
      try { ws.close(1008, "too_many"); } catch {}
      await this.apply(room, close(room, conn, now));
      return;
    }
    await this.apply(room, message(room, conn, data, now));
  }

  async webSocketClose(ws: WebSocket) {
    // (Answering the TV's own close, so it finishes at once rather than after a timeout.)
    try { ws.close(1000, "bye"); } catch {}
    const conn = this.connOf(ws);
    this.bursts.delete(conn);
    const room = await this.load();
    if (room) await this.apply(room, close(room, conn, Date.now()));
  }

  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws);
  }

  async alarm() {
    // (The alarm that was set has fired.)
    this.alarmAt = null;
    const room = await this.load();
    if (!room) return;
    await this.apply(room, tick(room, Date.now()));
  }

  private connOf(ws: WebSocket): string {
    return (ws.deserializeAttachment() as { conn: string } | null)?.conn ?? "";
  }

  private socket(conn: string): WebSocket | undefined {
    return this.ctx.getWebSockets(conn)[0];
  }

  /** Carries out what the room's rules asked for, then saves the room (or deletes it, once ended). */
  private async apply(room: Room, effects: Effect[]) {
    for (const e of effects) {
      try {
        if (e.kind === "send") this.socket(e.conn)?.send(JSON.stringify(e.msg));
        else if (e.kind === "close") this.socket(e.conn)?.close(1000, e.reason);
      } catch {
        // (A socket already closing: nothing to do.)
      }
    }
    await this.save();
  }

  private async save() {
    const room = this.room;
    if (!room) return;
    if (room.ended) {
      // (Ended: everything goes, and its code rests. Also when an earlier try failed.)
      for (const ws of this.ctx.getWebSockets()) try { ws.close(1000, "ended"); } catch {}
      // (Storage first: if that fails, the alarm is still there to try again.)
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.deleteAlarm();
      this.room = null;
      this.saved = "";
      // (Not freed, it still dies at its room's longest life.)
      await codesObject(this.env).fetch("https://codes/free", post({ code: room.code, roomId: room.id }))
        .catch(e => console.warn("Couldn't free code:", e?.message));
      // (Nobody ever came: it doesn't count against its maker's hours.)
      if (room.ended === "unused") {
        for (const by of room.madeBy) await limit(this.env, by.key, "give", { stamp: by.stamp }).catch(() => {});
      }
      return;
    }
    const holds = this.holds(room);
    if (holds !== this.saved) {
      await this.ctx.storage.put("room", room);
      this.saved = holds;
    }
    const at = nextWake(room);
    if (this.alarmAt === undefined) this.alarmAt = await this.ctx.storage.getAlarm();
    // (Set again only when it must come earlier: one that fires early finds nothing due and sets the next.)
    if (at !== null && (this.alarmAt === null || at < this.alarmAt || this.alarmAt <= Date.now())) {
      await this.ctx.storage.setAlarm(at);
      this.alarmAt = at;
    }
  }
}
