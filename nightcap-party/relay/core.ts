// One party room's rules, shared by the home relay (Node) and the Cloudflare relay (a Durable Object).
// No input or output here: each call takes the room's state and what happened, changes the state,
// and returns what the relay must do (send, close, end the room, wake at a time). The state is plain
// JSON, so a Durable Object can keep it in storage between messages. See ../PROTOCOL.md.

export const PROTO = 1;
export const MAX_MESSAGE_BYTES = 4096;
export const HELLO_MS = 10 * 1000;
// A connection that sends nothing (TVs ping every 30 s) for this long is taken as gone.
export const QUIET_MS = 90 * 1000;
export const MAX_CONNS = 30;
// Connections from one address that haven't said hello yet (so nobody can fill the room's places).
export const MAX_SILENT_PER_IP = 3;
const MAX_NAME = 40;
const MAX_STATUS_BYTES = 512;
// A member's copies of the picked title (an object: the title and its list): what the host's TV picks
// the party's version from.
const MAX_COPIES_BYTES = 3584;
// Letters, digits and "-": never a name JavaScript objects already have, like "__proto__". (Others,
// like "toString", are harmless: every lookup is by own property.)
const SESSION = /^[A-Za-z0-9-]{8,64}$/;
/** A profile picture's name ("fox", "polar_bear"): a word the TVs draw, never a link or a picture. */
const AVATAR = /^[a-z_]{1,24}$/;

/** A room's limits, from the relay's settings (settings.ts), kept with the room it was made with. The
 *  welcome tells each TV the first three. */
export type Limits = {
  // People in the room (connected or away), the host's place included.
  maxPeople: number;
  // The room's longest life (a live channel's party: liveLifeMs, for a match day), and how long a member
  // may be away before being dropped.
  lifeMs: number;
  liveLifeMs: number;
  awayMs: number;
  // A room with nobody connected ends after this; one nobody has said hello in (its maker gave up, or
  // never heard back), after this.
  emptyMs: number;
  unusedMs: number;
  // The host's commands per room, and each member's status (and copies) messages: past these the extra
  // are refused.
  maxCommands: number;
  maxStatuses: number;
};

export type Member = {
  id: string;
  name: string;
  avatar: string | null;
  host: boolean;
  here: boolean;
  status: unknown;
  // The member's copies of the picked title (null until sent), and how many times they were sent.
  copies: unknown;
  awaySince: number | null;
  statuses: number;
  copiesSent: number;
};

// A connection: its session (null before hello), its address, when it opened, when it last sent anything.
export type Conn = { s: string | null; ip: string; at: number; last: number };

export type Room = {
  id: string;
  hostToken: string;
  // Its 6-digit code (the relay's own), freed when it ends.
  code: string;
  createdAt: number;
  // Since when no connection that said hello is open (null while any is).
  emptySince: number | null;
  // The room-wide snapshot number and the latest snapshot.
  n: number;
  snap: unknown;
  members: Record<string, Member>;
  conns: Record<string, Conn>;
  seq: number;
  commands: number;
  ended: string | null;
  // Its place in each hour's count it was made under (the account's, the server key's, the address's):
  // given back if nobody ever came ("unused").
  madeBy: { key: string; stamp: number }[];
  limits: Limits;
};

export type Effect =
  | { kind: "send"; conn: string; msg: object }
  | { kind: "close"; conn: string; reason: string }
  | { kind: "end"; reason: string };

export function newRoom(id: string, hostToken: string, code: string, now: number, limits: Limits,
                        madeBy: { key: string; stamp: number }[] = []): Room {
  return { id, hostToken, code, createdAt: now, emptySince: now, n: 0, snap: null, members: {}, conns: {},
           seq: 0, commands: 0, ended: null, madeBy, limits: { ...limits } };
}

const has = (o: object, k: string) => Object.hasOwn(o, k);

/** An address as the limits count it (an "address range"): IPv4 as is; IPv6 by its /48 (a home or a
 *  small provider gets a /48 or a /56, so counting /64s would let one home look like thousands), written
 *  out in full first so shortened forms ("2001:db8::5") can't dodge it. Anything else: "?".
 *  [home]: a caller on the home network's own port, where every device in the house shares one /64:
 *  IPv6 by its whole address instead (each device its own, as with IPv4 at home). */
export function addressKey(ip: string, home = false): string {
  const v4 = ip.replace(/^::ffff:/i, "");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v4)) return v4;
  if (!/^[0-9a-f:]+(%.*)?$/i.test(ip) || !ip.includes(":")) return "?";
  const [head, tail = ""] = ip.split("%")[0].split("::");
  const a = head ? head.split(":") : [], b = tail ? tail.split(":") : [];
  const groups = (ip.includes("::") ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b] : a)
    .map(g => (parseInt(g, 16) || 0).toString(16));
  return home ? groups.join(":") : groups.slice(0, 3).join(":") + "::/48";
}

/** When the relay must next call tick(): the room's end of life, its time empty running out, an away
 *  member to drop, a connection that hasn't said hello in time or has gone quiet. Null once it has ended. */
export function nextWake(room: Room): number | null {
  if (room.ended) return null;
  const { unusedMs, emptyMs, awayMs } = room.limits;
  const times = [room.createdAt + life(room)];
  if (room.seq === 0) times.push(room.createdAt + unusedMs);
  if (room.emptySince !== null) times.push(room.emptySince + emptyMs);
  for (const m of Object.values(room.members)) if (m.awaySince !== null && !kept(room, m)) times.push(m.awaySince + awayMs);
  for (const c of Object.values(room.conns)) times.push(c.s === null ? c.at + HELLO_MS : c.last + QUIET_MS);
  return Math.min(...times);
}

export function open(room: Room, conn: string, ip: string, now: number): Effect[] {
  if (room.ended) return [{ kind: "send", conn, msg: { t: "ended", reason: room.ended } }, { kind: "close", conn, reason: "ended" }];
  const silent = Object.values(room.conns).filter(c => c.s === null && c.ip === ip).length;
  if (Object.keys(room.conns).length >= MAX_CONNS || silent >= MAX_SILENT_PER_IP) {
    return [error(conn, "full"), { kind: "close", conn, reason: "full" }];
  }
  room.conns[conn] = { s: null, ip, at: now, last: now };
  return [];
}

export function message(room: Room, conn: string, raw: string, now: number): Effect[] {
  if (room.ended || !has(room.conns, conn)) return [];
  room.conns[conn].last = now;
  if (new TextEncoder().encode(raw).length > MAX_MESSAGE_BYTES) return [error(conn, "too_big")];
  let msg: any;
  try {
    msg = JSON.parse(raw);
  } catch {
    return [error(conn, "bad")];
  }
  if (!msg || typeof msg !== "object" || typeof msg.t !== "string") return [error(conn, "bad")];
  if (msg.t === "ping") return [{ kind: "send", conn, msg: { t: "pong" } }];
  if (msg.t === "hello") return hello(room, conn, msg, now);
  // (A type this relay doesn't know is ignored, as the protocol says: never a reason to disconnect.)
  if (!["cmd", "status", "copies", "leave", "end"].includes(msg.t)) return [];
  const session = room.conns[conn].s;
  if (session === null || !has(room.members, session)) return [error(conn, "no_hello"), ...gone(room, conn, now, "no_hello")];
  const me = room.members[session];
  switch (msg.t) {
    case "cmd":
      if (!me.host) return [error(conn, "not_host")];
      if (!validSnap(msg.snap)) return [error(conn, "bad")];
      if (++room.commands > room.limits.maxCommands) return end(room, "budget");
      room.n += 1;
      room.snap = msg.snap;
      return everyone(room, { t: "snap", n: room.n, snap: room.snap });
    case "status": {
      const status = msg.status ?? null;
      if (status !== null && (typeof status !== "object" || Array.isArray(status))) return [error(conn, "bad")];
      if (new TextEncoder().encode(JSON.stringify(status)).length > MAX_STATUS_BYTES) return [error(conn, "too_big")];
      // (One member's flood is refused for that member only; it never ends everyone's party.)
      if (me.statuses >= room.limits.maxStatuses) return [error(conn, "too_many")];
      me.statuses += 1;
      me.status = status;
      return everyone(room, { t: "status", id: me.id, status }, conn);
    }
    case "copies": {
      const copies = msg.copies ?? null;
      if (copies !== null && (typeof copies !== "object" || Array.isArray(copies))) return [error(conn, "bad")];
      if (new TextEncoder().encode(JSON.stringify(copies)).length > MAX_COPIES_BYTES) return [error(conn, "too_big")];
      // (Its own count: a member checking many titles never runs out of statuses, or the other way.)
      if (me.copiesSent >= room.limits.maxStatuses) return [error(conn, "too_many")];
      me.copiesSent += 1;
      me.copies = copies;
      return everyone(room, { t: "copies", id: me.id, copies }, conn);
    }
    case "leave": {
      delete room.members[session];
      const out = gone(room, conn, now, "left");
      return [...out, ...everyone(room, { t: "left", id: me.id }), ...(me.host ? everyone(room, { t: "host", here: false }) : [])];
    }
    case "end":
      if (!me.host) return [error(conn, "not_host")];
      return end(room, "host");
    default:
      return [];
  }
}

/** The connection closed on its own (the relay calls this on every close; closing one the room has
 *  already let go of changes nothing). */
export function close(room: Room, conn: string, now: number): Effect[] {
  if (room.ended || !has(room.conns, conn)) return [];
  return gone(room, conn, now, null);
}

/** Called at nextWake(): ends the room at the end of its life or once empty too long; lets go of
 *  connections that didn't say hello within 10 seconds or went quiet for 90; drops members away too long. */
export function tick(room: Room, now: number): Effect[] {
  if (room.ended) return [];
  const { unusedMs, emptyMs, awayMs } = room.limits;
  if (now >= room.createdAt + life(room)) return end(room, "expired");
  // (Nobody ever said hello: a room its maker gave up on. Ended, so its code and count go back.)
  if (room.seq === 0 && now >= room.createdAt + unusedMs) return end(room, "unused");
  const out: Effect[] = [];
  for (const [conn, c] of Object.entries(room.conns)) {
    if (c.s === null && now >= c.at + HELLO_MS) out.push(error(conn, "no_hello"), ...gone(room, conn, now, "no_hello"));
    else if (c.s !== null && now >= c.last + QUIET_MS) out.push(...gone(room, conn, now, "quiet"));
  }
  if (room.emptySince !== null && now >= room.emptySince + emptyMs) return [...out, ...end(room, "idle")];
  for (const [session, m] of Object.entries(room.members)) {
    if (m.awaySince !== null && !kept(room, m) && now >= m.awaySince + awayMs) {
      // (The host gone for good: nobody can play, pause or pick any more; the party is over.)
      if (m.host) return [...out, ...end(room, "host_gone")];
      delete room.members[session];
      out.push(...everyone(room, { t: "left", id: m.id }));
    }
  }
  return out;
}

/** Lets go of a connection: closes it when [reason] is given (null: it closed itself); its member,
 *  if it has no other connection, is away. Keeps emptySince right. */
function gone(room: Room, conn: string, now: number, reason: string | null): Effect[] {
  const session = room.conns[conn].s;
  delete room.conns[conn];
  const out: Effect[] = reason ? [{ kind: "close", conn, reason }] : [];
  const anyone = Object.values(room.conns).some(c => c.s !== null);
  if (!anyone && room.emptySince === null) room.emptySince = now;
  if (session === null || !has(room.members, session)) return out;
  const me = room.members[session];
  if (Object.values(room.conns).some(c => c.s === session)) return out;
  me.here = false;
  me.awaySince = now;
  return [...out, ...everyone(room, { t: "away", id: me.id }), ...(me.host ? everyone(room, { t: "host", here: false }) : [])];
}

function hello(room: Room, conn: string, msg: any, now: number): Effect[] {
  const session = typeof msg.session === "string" && SESSION.test(msg.session) ? msg.session : "";
  const name = typeof msg.name === "string" ? Array.from(msg.name.trim()).slice(0, MAX_NAME).join("") : "";
  if (!session || !name || !Number.isInteger(msg.proto) || msg.proto < PROTO) return [error(conn, "bad"), ...gone(room, conn, now, "bad")];
  const avatar = typeof msg.avatar === "string" && AVATAR.test(msg.avatar) ? msg.avatar : null;
  const mine = room.conns[conn].s;
  // (Hello again on the same connection: only the welcome again. Another session on it: refused.)
  if (mine === session && has(room.members, session)) return [welcome(room, conn, room.members[session], now)];
  if (mine !== null) return [error(conn, "bad")];
  // Host rights come from the token, on every hello.
  const host = typeof msg.hostToken === "string" && sameText(msg.hostToken, room.hostToken);
  const out: Effect[] = [];
  if (host) {
    // One host: the host's earlier entry (an app restart makes a new session) gives way.
    for (const [s, m] of Object.entries(room.members)) {
      if (m.host && s !== session) out.push(...drop(room, s));
    }
  }
  let me = has(room.members, session) ? room.members[session] : undefined;
  if (!me) {
    const most = room.limits.maxPeople;
    if (Object.keys(room.members).length >= most && host) {
      // (The host always gets in: the member away longest makes room.)
      const away = Object.entries(room.members).filter(([, m]) => !m.here).sort(([, a], [, b]) => (a.awaySince ?? 0) - (b.awaySince ?? 0));
      if (away.length) out.push(...drop(room, away[0][0]));
    }
    // (One place is always the host's: other members fill at most the rest.)
    const others = Object.values(room.members).filter(m => !m.host).length;
    if (Object.keys(room.members).length >= most || (!host && others >= most - 1)) {
      return [...out, error(conn, "full"), ...gone(room, conn, now, "full")];
    }
    me = room.members[session] = { id: `m${++room.seq}`, name, avatar, host, here: true, status: null, copies: null, awaySince: null, statuses: 0, copiesSent: 0 };
  } else {
    // The same TV again (a reconnect): its older connection, if still open, gives way.
    for (const [other, c] of Object.entries(room.conns)) {
      if (c.s === session && other !== conn) {
        delete room.conns[other];
        out.push(error(other, "replaced"), { kind: "close", conn: other, reason: "replaced" });
      }
    }
    // (Saying hello without the token takes host rights away: the others hear the host is gone.)
    if (me.host && !host) out.push(...everyone(room, { t: "host", here: false }, conn));
    me.name = name;
    me.avatar = avatar;
    me.host = host;
    me.here = true;
    me.awaySince = null;
  }
  room.conns[conn].s = session;
  room.emptySince = null;
  out.push(welcome(room, conn, me, now));
  out.push(...everyone(room, { t: "joined", member: view(me) }, conn));
  if (me.host) out.push(...everyone(room, { t: "host", here: true }, conn));
  return out;
}

function welcome(room: Room, conn: string, me: Member, now: number): Effect {
  return { kind: "send", conn, msg: {
    t: "welcome", you: me.id, host: me.host, n: room.n, snap: room.snap, now,
    members: Object.values(room.members).map(view),
    limits: { maxPeople: room.limits.maxPeople, lifeMs: room.limits.lifeMs, liveLifeMs: room.limits.liveLifeMs, awayMs: room.limits.awayMs },
  } };
}

/** Takes a member out of the room, closing its connection if it has one, and tells the others. */
function drop(room: Room, session: string): Effect[] {
  const m = room.members[session];
  delete room.members[session];
  const out: Effect[] = [];
  for (const [other, c] of Object.entries(room.conns)) {
    if (c.s === session) {
      delete room.conns[other];
      out.push(error(other, "replaced"), { kind: "close", conn: other, reason: "replaced" });
    }
  }
  return [...out, ...everyone(room, { t: "left", id: m.id })];
}

function end(room: Room, reason: string): Effect[] {
  room.ended = reason;
  const out: Effect[] = [];
  for (const conn of Object.keys(room.conns)) {
    out.push({ kind: "send", conn, msg: { t: "ended", reason } }, { kind: "close", conn, reason: "ended" });
  }
  room.conns = {};
  out.push({ kind: "end", reason });
  return out;
}

/** The message to every connection that has said hello (but [except]). */
function everyone(room: Room, msg: object, except?: string): Effect[] {
  return Object.entries(room.conns)
    .filter(([conn, c]) => c.s !== null && conn !== except)
    .map(([conn]) => ({ kind: "send", conn, msg }) as Effect);
}

function view(m: Member) {
  return { id: m.id, name: m.name, avatar: m.avatar, host: m.host, here: m.here, status: m.status, copies: m.copies };
}

function error(conn: string, code: string): Effect {
  return { kind: "send", conn, msg: { t: "error", code } };
}

/** Whether the room is on a live channel (its snapshot's title is one). */
function isLive(room: Room): boolean {
  const s = room.snap as any;
  return !!s && typeof s === "object" && !!s.title && s.title.kind === "live";
}

/** The room's longest life: a live channel's party gets its own (a match runs all day). */
function life(room: Room): number {
  return isLive(room) ? room.limits.liveLifeMs : room.limits.lifeMs;
}

/** An away member who isn't dropped for it: the host of a live channel's party (the channel goes on
 *  without the host; the room still ends 30 minutes after it's empty, "idle", so a friend's TV that
 *  blips off for a moment doesn't end it). */
function kept(room: Room, m: Member): boolean {
  return m.host && isLive(room);
}

function validSnap(s: any): boolean {
  return !!s && typeof s === "object" && !!s.title && typeof s.title === "object" && typeof s.title.kind === "string"
    && s.title.kind.length <= 16 && typeof s.title.id === "string" && typeof s.playing === "boolean" && Number.isFinite(s.pos) && s.pos >= 0
    && Number.isFinite(s.at);
}

/** Compares two secrets without stopping at the first difference. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
