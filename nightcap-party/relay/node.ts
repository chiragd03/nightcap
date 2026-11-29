// The home relay: party rooms and their codes in memory, over WebSockets, for Docker or k3s (see
// ../PROTOCOL.md). A restart forgets every room and code (the parties on it end).
//
// Two listeners, so who's calling is never taken on someone's word:
// - PORT (8080), published on the home network: each caller is counted by the connection's own address
//   (IPv6 by its whole address here, as the whole house shares one /64); a CF-Connecting-IP header is never
//   believed here.
// - TUNNEL_PORT (none if unset), never published, on TUNNEL_HOST (127.0.0.1): only the Cloudflare
//   tunnel reaches it (compose runs it in the relay's own network, k3s as a sidecar), so each caller is
//   counted by the CF-Connecting-IP header the tunnel adds.
//
// Settings (environment), read as it starts (a bad one stops it, saying which): the ports above;
// PARTY_HOST_KEYS, or PARTY_HOST_KEYS_FILE naming a file that holds it (the servers' keys for tickets:
// without them it makes no rooms); PARTY_RELAY_ID and PARTY_NAME; and the limits (settings.ts, with
// their defaults in ../PROTOCOL.md).

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { CORS, STATES_PER_MINUTE } from "./web.ts";
import { MAX_MESSAGE_BYTES, PROTO, addressKey, close, message, newRoom, nextWake, open, tick, type Effect, type Room } from "./core.ts";
import { relaySettings } from "./settings.ts";
import { CodeBook, Recent, WrongCodes } from "./codes.ts";
import { CLOCK_LEEWAY_MS, checkTicket, hostKeys, hostSecrets } from "./tickets.ts";
import { empty, give, settle, take, type Places } from "./limits.ts";

function stop(why: string): never {
  console.error(`Party relay not started: ${why}`);
  process.exit(1);
}

/** The servers' keys setting: from the environment, or from the file it names. */
function keysText(): string {
  const file = process.env.PARTY_HOST_KEYS_FILE || "";
  if (!file) return process.env.PARTY_HOST_KEYS || "";
  if (process.env.PARTY_HOST_KEYS) throw new Error("set PARTY_HOST_KEYS or PARTY_HOST_KEYS_FILE, not both");
  try {
    return readFileSync(file, "utf8");
  } catch (e: any) {
    throw new Error(`PARTY_HOST_KEYS_FILE: couldn't read ${file} (${e.code || e.message})`);
  }
}

/** A port setting: a whole number up to 65535 (0: any free one), or null when not set. */
function port(name: string, def: number | null): number | null {
  const text = (process.env[name] || "").trim();
  if (!text) return def;
  const value = /^\d{1,5}$/.test(text) ? Number(text) : NaN;
  if (!(value <= 65535)) throw new Error(`${name} must be a port number, not "${text}"`);
  return value;
}

const { SETTINGS, SECRETS, PORT, TUNNEL_PORT } = (() => {
  try {
    const ports = { PORT: port("PORT", 8080)!, TUNNEL_PORT: port("TUNNEL_PORT", null) };
    if (ports.TUNNEL_PORT && ports.TUNNEL_PORT === ports.PORT) throw new Error("TUNNEL_PORT must differ from PORT");
    return { SETTINGS: relaySettings(process.env), SECRETS: hostSecrets(keysText()), ...ports };
  } catch (e: any) {
    stop(e.message);
  }
})();
const TUNNEL_HOST = process.env.TUNNEL_HOST || "127.0.0.1";
const KEYS = await hostKeys(SECRETS);

type Live = { room: Room; sockets: Map<string, WebSocket>; timer: NodeJS.Timeout | null };
const rooms = new Map<string, Live>();
const codes = new CodeBook();
const wrong = new WrongCodes(SETTINGS.wrongPerHour);
// Rooms made in the last hour per account (with its tickets' nonces used), server key and address.
const places = new Map<string, Places>();
let connSeq = 0;
let stopping = false;

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const ROOM_PATH = /^\/v1\/rooms\/([0-9a-f]{32})$/;
const CODE_PATH = /^\/v1\/codes\/(\d{6})$/;
const STATE_PATH = /^\/v1\/rooms\/([0-9a-f]{32})\/state$/;
// Rooms' states asked per caller.
const asking = new Recent(STATES_PER_MINUTE);

/** Where a request came from: on the tunnel's listener the header the tunnel adds, by its address
 *  range; else the connection's own address, as a home address (core.ts addressKey). */
function clientIp(req: IncomingMessage, tunnel: boolean): string {
  const cf = req.headers["cf-connecting-ip"];
  if (tunnel) return addressKey((typeof cf === "string" && cf) || req.socket.remoteAddress || "?");
  return addressKey(req.socket.remoteAddress || "?", true);
}

function reply(res: ServerResponse, status: number, body: object | null) {
  if (body === null) {
    res.writeHead(status, CORS);
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...CORS });
  res.end(JSON.stringify(body));
}

/** The rooms made under [key] in the last hour, kept up to date (forgotten once nothing is left). */
function placesOf(key: string, now: number): Places {
  const p = settle(places.get(key), now);
  if (empty(p)) places.delete(key);
  else places.set(key, p);
  return p;
}

/** Carries out what the room's rules asked for. */
function apply(live: Live, effects: Effect[]) {
  for (const e of effects) {
    if (e.kind === "send") {
      const ws = live.sockets.get(e.conn);
      if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(e.msg));
    } else if (e.kind === "close") {
      const ws = live.sockets.get(e.conn);
      live.sockets.delete(e.conn);
      // (Its own close event then finds the connection already gone from the room.)
      ws?.close(1000, e.reason);
    } else if (e.kind === "end") {
      finish(live);
    }
  }
  if (!live.room.ended) schedule(live);
}

function schedule(live: Live) {
  if (live.timer) clearTimeout(live.timer);
  const at = nextWake(live.room);
  live.timer = at === null ? null : setTimeout(() => apply(live, tick(live.room, Date.now())), Math.max(0, at - Date.now()) + 50);
}

function finish(live: Live) {
  if (live.timer) clearTimeout(live.timer);
  live.timer = null;
  for (const ws of live.sockets.values()) ws.close(1000, "ended");
  live.sockets.clear();
  rooms.delete(live.room.id);
  codes.free(live.room.code, live.room.id, Date.now());
  // (Nobody ever came: it doesn't count against its maker's hours.)
  if (live.room.ended === "unused") {
    for (const by of live.room.madeBy) {
      give(placesOf(by.key, Date.now()), by.stamp);
      placesOf(by.key, Date.now());
    }
  }
}

/** POST /v1/rooms: the ticket first, then the limits, then the room and its code. */
async function createRoom(req: IncomingMessage, res: ServerResponse, ip: string) {
  if (!KEYS.size || !SETTINGS.relayId) return reply(res, 503, { error: "not_setup" });
  const ticket = await checkTicket(req.headers.authorization, KEYS, SETTINGS.relayId, Date.now());
  if ("error" in ticket) return reply(res, 401, { error: ticket.error });
  // (From here on nothing waits, so two requests can't both get past a limit or use one nonce.)
  const now = Date.now();
  const counts: [string, number][] = [
    [`account:${ticket.accountHash}`, SETTINGS.perHour], [`key:${ticket.keyId}`, SETTINGS.perKeyHour], [`address:${ip}`, SETTINGS.perHour],
  ];
  const held = counts.map(([key]) => placesOf(key, now));
  if (Object.hasOwn(held[0].nonces, ticket.nonce)) return reply(res, 401, { error: "ticket" });
  if (stopping || rooms.size >= SETTINGS.openMax) return reply(res, 503, { error: "busy" });
  if (counts.some(([, most], i) => held[i].made.length >= most)) return reply(res, 429, { error: "too_many" });
  const roomId = hex(16), hostToken = hex(16);
  const { lifeMs, liveLifeMs } = SETTINGS.limits;
  const code = codes.make(roomId, now + Math.max(lifeMs, liveLifeMs), now);
  if (!code) return reply(res, 503, { error: "busy" });
  // (The ticket is used up only now, a room made, with the account's place: kept until it couldn't
  // pass the time check anyway.)
  const madeBy = counts.map(([key, most], i) => {
    const { stamp } = i === 0 ? take(held[i], now, most, ticket.nonce, ticket.expiry + CLOCK_LEEWAY_MS) : take(held[i], now, most);
    places.set(key, held[i]);
    return { key, stamp: stamp! };
  });
  const live: Live = { room: newRoom(roomId, hostToken, code, now, SETTINGS.limits, madeBy), sockets: new Map(), timer: null };
  rooms.set(roomId, live);
  schedule(live);
  reply(res, 201, { roomId, hostToken, code });
}

/** GET /v1/codes/{code}: the room, or 404; guessing is held back (codes.ts). */
function findCode(res: ServerResponse, code: string, ip: string) {
  const now = Date.now();
  const refused = wrong.refusal(ip, now);
  if (refused) return reply(res, 429, { error: refused });
  const roomId = codes.find(code, now);
  if (roomId) {
    wrong.found(ip, now);
    return reply(res, 200, { roomId });
  }
  wrong.wrong(ip, now);
  reply(res, 404, { error: "not_found" });
}

/** GET /v1/rooms/{roomId}/state: 200 {open: true} while the room is open, else 404. */
function roomState(res: ServerResponse, roomId: string, ip: string) {
  const now = Date.now();
  if (asking.full(ip, now)) return reply(res, 429, { error: "too_many" });
  asking.add(ip, now);
  const live = rooms.get(roomId);
  if (live && !live.room.ended) return reply(res, 200, { open: true });
  reply(res, 404, { error: "not_found" });
}

/** GET /v1/check: whether the ticket in Authorization would be taken (its relay, key, signature and
 *  time), so a server can check a relay's key when it's set up; nothing used up and no room made. */
async function checkOnly(req: IncomingMessage, res: ServerResponse, ip: string) {
  const now = Date.now();
  if (asking.full(ip, now)) return reply(res, 429, { error: "too_many" });
  asking.add(ip, now);
  if (!KEYS.size || !SETTINGS.relayId) return reply(res, 503, { error: "not_setup" });
  const ticket = await checkTicket(req.headers.authorization, KEYS, SETTINGS.relayId, now);
  if ("error" in ticket) return reply(res, 401, { error: ticket.error });
  reply(res, 200, { ok: true });
}

/** One listener's HTTP answers ([tunnel]: the tunnel's, which believes CF-Connecting-IP). */
function answer(tunnel: boolean) {
  return (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url || "").split("?")[0];
    if (req.method === "OPTIONS") return reply(res, 204, null);
    if (req.method === "GET" && path === "/v1/time") return reply(res, 200, { now: Date.now() });
    if (req.method === "GET" && path === "/v1/info") return reply(res, 200, { proto: PROTO, name: SETTINGS.name, relayId: SETTINGS.relayId });
    if (req.method === "POST" && path === "/v1/rooms") {
      // (Never an unhandled failure: it would stop the relay, and every party on it.)
      createRoom(req, res, clientIp(req, tunnel)).catch(e => {
        console.warn("Room request failed:", e?.message);
        if (!res.headersSent) reply(res, 500, { error: "failed" });
      });
      return;
    }
    if (req.method === "GET" && path === "/v1/check") {
      checkOnly(req, res, clientIp(req, tunnel)).catch(() => { if (!res.headersSent) reply(res, 500, { error: "failed" }); });
      return;
    }
    const m = CODE_PATH.exec(path);
    if (req.method === "GET" && m) return findCode(res, m[1], clientIp(req, tunnel));
    const st = STATE_PATH.exec(path);
    if (req.method === "GET" && st) return roomState(res, st[1], clientIp(req, tunnel));
    if (req.method === "GET" && path === "/health") return reply(res, 200, { ok: true });
    reply(res, 404, { error: "not_found" });
  };
}

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES * 2 });

/** A room's WebSocket, on either listener. */
function upgrade(server: Server, tunnel: boolean) {
  server.on("upgrade", (req, socket, head) => {
    // (Node takes its own error listener off before this: without one, a reset connection would stop the relay.)
    socket.on("error", () => socket.destroy());
    const m = ROOM_PATH.exec((req.url || "").split("?")[0]);
    const live = m && rooms.get(m[1]);
    if (!live || stopping) {
      // (A room that ended, or never was: the TV shows "Party ended".)
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      const conn = `c${++connSeq}`;
      live.sockets.set(conn, ws);
      apply(live, open(live.room, conn, clientIp(req, tunnel), Date.now()));
      ws.on("message", (data, binary) => {
        if (binary) return;
        apply(live, message(live.room, conn, data.toString(), Date.now()));
      });
      ws.on("close", () => {
        live.sockets.delete(conn);
        apply(live, close(live.room, conn, Date.now()));
      });
      ws.on("error", () => ws.terminate());
    });
  });
}

function listen(tunnel: boolean, at: number, host?: string): Promise<Server> {
  const server = createServer(answer(tunnel));
  upgrade(server, tunnel);
  return new Promise((ok, fail) => {
    server.once("error", e => fail(e));
    server.listen(at, host, () => ok(server));
  });
}

const servers: Server[] = [];
try {
  servers.push(await listen(false, PORT));
  if (TUNNEL_PORT !== null) servers.push(await listen(true, TUNNEL_PORT, TUNNEL_HOST));
} catch (e: any) {
  stop(e.message);
}

// Stopped (docker compose down): the live rooms end, telling their TVs.
process.on("SIGTERM", () => {
  stopping = true;
  for (const s of servers) s.close();
  for (const live of [...rooms.values()]) {
    live.room.ended = "stopped";
    for (const ws of live.sockets.values()) if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: "ended", reason: "stopped" }));
    finish(live);
  }
  // (A moment for the last words to go out: compose waits 10 seconds before it kills.)
  setTimeout(() => process.exit(0), 500);
});

// A last guard: something unexpected is logged, never allowed to stop every party on the relay.
process.on("uncaughtException", e => console.error("Unexpected error:", e));

// (Hours, nonces and codes that no longer matter are forgotten, so nothing grows for good.)
setInterval(() => {
  const now = Date.now();
  for (const key of [...places.keys()]) placesOf(key, now);
  codes.tidy(now);
}, 600_000).unref();

const where = servers.map((s, i) => `:${(s.address() as any).port} (${i ? "tunnel only" : "home network"})`).join(", ");
console.log(`Party relay on ${where}${KEYS.size && SETTINGS.relayId ? "" : "; no PARTY_HOST_KEYS or PARTY_RELAY_ID: it makes no rooms"}`);
