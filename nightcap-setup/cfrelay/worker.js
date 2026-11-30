var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// relay/web.ts
var CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "Authorization, Content-Type",
  "access-control-max-age": "600"
};
var STATES_PER_MINUTE = 30;
var json = /* @__PURE__ */ __name((status, body) => body === null ? new Response(null, { status, headers: CORS }) : new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS } }), "json");
function settingsProblem(read) {
  try {
    read();
    return null;
  } catch (e) {
    console.error(`Bad setting: ${e?.message}`);
    return json(503, { error: "settings" });
  }
}
__name(settingsProblem, "settingsProblem");

// relay/core.ts
var PROTO = 1;
var MAX_MESSAGE_BYTES = 4096;
var HELLO_MS = 10 * 1e3;
var QUIET_MS = 90 * 1e3;
var MAX_CONNS = 30;
var MAX_SILENT_PER_IP = 3;
var MAX_NAME = 40;
var MAX_STATUS_BYTES = 512;
var MAX_COPIES_BYTES = 3584;
var SESSION = /^[A-Za-z0-9-]{8,64}$/;
var AVATAR = /^[a-z_]{1,24}$/;
function newRoom(id, hostToken, code, now, limits, madeBy = []) {
  return {
    id,
    hostToken,
    code,
    createdAt: now,
    emptySince: now,
    n: 0,
    snap: null,
    members: {},
    conns: {},
    seq: 0,
    commands: 0,
    ended: null,
    madeBy,
    limits: { ...limits }
  };
}
__name(newRoom, "newRoom");
var has = /* @__PURE__ */ __name((o, k) => Object.hasOwn(o, k), "has");
function addressKey(ip, home = false) {
  const v4 = ip.replace(/^::ffff:/i, "");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v4)) return v4;
  if (!/^[0-9a-f:]+(%.*)?$/i.test(ip) || !ip.includes(":")) return "?";
  const [head, tail = ""] = ip.split("%")[0].split("::");
  const a = head ? head.split(":") : [], b = tail ? tail.split(":") : [];
  const groups = (ip.includes("::") ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b] : a).map((g) => (parseInt(g, 16) || 0).toString(16));
  return home ? groups.join(":") : groups.slice(0, 3).join(":") + "::/48";
}
__name(addressKey, "addressKey");
function nextWake(room) {
  if (room.ended) return null;
  const { unusedMs, emptyMs, awayMs } = room.limits;
  const times = [room.createdAt + life(room)];
  if (room.seq === 0) times.push(room.createdAt + unusedMs);
  if (room.emptySince !== null) times.push(room.emptySince + emptyMs);
  for (const m of Object.values(room.members)) if (m.awaySince !== null && !kept(room, m)) times.push(m.awaySince + awayMs);
  for (const c of Object.values(room.conns)) times.push(c.s === null ? c.at + HELLO_MS : c.last + QUIET_MS);
  return Math.min(...times);
}
__name(nextWake, "nextWake");
function open(room, conn, ip, now) {
  if (room.ended) return [{ kind: "send", conn, msg: { t: "ended", reason: room.ended } }, { kind: "close", conn, reason: "ended" }];
  const silent = Object.values(room.conns).filter((c) => c.s === null && c.ip === ip).length;
  if (Object.keys(room.conns).length >= MAX_CONNS || silent >= MAX_SILENT_PER_IP) {
    return [error(conn, "full"), { kind: "close", conn, reason: "full" }];
  }
  room.conns[conn] = { s: null, ip, at: now, last: now };
  return [];
}
__name(open, "open");
function message(room, conn, raw, now) {
  if (room.ended || !has(room.conns, conn)) return [];
  room.conns[conn].last = now;
  if (new TextEncoder().encode(raw).length > MAX_MESSAGE_BYTES) return [error(conn, "too_big")];
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return [error(conn, "bad")];
  }
  if (!msg || typeof msg !== "object" || typeof msg.t !== "string") return [error(conn, "bad")];
  if (msg.t === "ping") return [{ kind: "send", conn, msg: { t: "pong" } }];
  if (msg.t === "hello") return hello(room, conn, msg, now);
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
      if (me.statuses >= room.limits.maxStatuses) return [error(conn, "too_many")];
      me.statuses += 1;
      me.status = status;
      return everyone(room, { t: "status", id: me.id, status }, conn);
    }
    case "copies": {
      const copies = msg.copies ?? null;
      if (copies !== null && (typeof copies !== "object" || Array.isArray(copies))) return [error(conn, "bad")];
      if (new TextEncoder().encode(JSON.stringify(copies)).length > MAX_COPIES_BYTES) return [error(conn, "too_big")];
      if (me.copiesSent >= room.limits.maxStatuses) return [error(conn, "too_many")];
      me.copiesSent += 1;
      me.copies = copies;
      return everyone(room, { t: "copies", id: me.id, copies }, conn);
    }
    case "leave": {
      delete room.members[session];
      const out = gone(room, conn, now, "left");
      return [...out, ...everyone(room, { t: "left", id: me.id }), ...me.host ? everyone(room, { t: "host", here: false }) : []];
    }
    case "end":
      if (!me.host) return [error(conn, "not_host")];
      return end(room, "host");
    default:
      return [];
  }
}
__name(message, "message");
function close(room, conn, now) {
  if (room.ended || !has(room.conns, conn)) return [];
  return gone(room, conn, now, null);
}
__name(close, "close");
function tick(room, now) {
  if (room.ended) return [];
  const { unusedMs, emptyMs, awayMs } = room.limits;
  if (now >= room.createdAt + life(room)) return end(room, "expired");
  if (room.seq === 0 && now >= room.createdAt + unusedMs) return end(room, "unused");
  const out = [];
  for (const [conn, c] of Object.entries(room.conns)) {
    if (c.s === null && now >= c.at + HELLO_MS) out.push(error(conn, "no_hello"), ...gone(room, conn, now, "no_hello"));
    else if (c.s !== null && now >= c.last + QUIET_MS) out.push(...gone(room, conn, now, "quiet"));
  }
  if (room.emptySince !== null && now >= room.emptySince + emptyMs) return [...out, ...end(room, "idle")];
  for (const [session, m] of Object.entries(room.members)) {
    if (m.awaySince !== null && !kept(room, m) && now >= m.awaySince + awayMs) {
      if (m.host) return [...out, ...end(room, "host_gone")];
      delete room.members[session];
      out.push(...everyone(room, { t: "left", id: m.id }));
    }
  }
  return out;
}
__name(tick, "tick");
function gone(room, conn, now, reason) {
  const session = room.conns[conn].s;
  delete room.conns[conn];
  const out = reason ? [{ kind: "close", conn, reason }] : [];
  const anyone = Object.values(room.conns).some((c) => c.s !== null);
  if (!anyone && room.emptySince === null) room.emptySince = now;
  if (session === null || !has(room.members, session)) return out;
  const me = room.members[session];
  if (Object.values(room.conns).some((c) => c.s === session)) return out;
  me.here = false;
  me.awaySince = now;
  return [...out, ...everyone(room, { t: "away", id: me.id }), ...me.host ? everyone(room, { t: "host", here: false }) : []];
}
__name(gone, "gone");
function hello(room, conn, msg, now) {
  const session = typeof msg.session === "string" && SESSION.test(msg.session) ? msg.session : "";
  const name = typeof msg.name === "string" ? Array.from(msg.name.trim()).slice(0, MAX_NAME).join("") : "";
  if (!session || !name || !Number.isInteger(msg.proto) || msg.proto < PROTO) return [error(conn, "bad"), ...gone(room, conn, now, "bad")];
  const avatar = typeof msg.avatar === "string" && AVATAR.test(msg.avatar) ? msg.avatar : null;
  const mine = room.conns[conn].s;
  if (mine === session && has(room.members, session)) return [welcome(room, conn, room.members[session], now)];
  if (mine !== null) return [error(conn, "bad")];
  const host = typeof msg.hostToken === "string" && sameText(msg.hostToken, room.hostToken);
  const out = [];
  if (host) {
    for (const [s, m] of Object.entries(room.members)) {
      if (m.host && s !== session) out.push(...drop(room, s));
    }
  }
  let me = has(room.members, session) ? room.members[session] : void 0;
  if (!me) {
    const most = room.limits.maxPeople;
    if (Object.keys(room.members).length >= most && host) {
      const away = Object.entries(room.members).filter(([, m]) => !m.here).sort(([, a], [, b]) => (a.awaySince ?? 0) - (b.awaySince ?? 0));
      if (away.length) out.push(...drop(room, away[0][0]));
    }
    const others = Object.values(room.members).filter((m) => !m.host).length;
    if (Object.keys(room.members).length >= most || !host && others >= most - 1) {
      return [...out, error(conn, "full"), ...gone(room, conn, now, "full")];
    }
    me = room.members[session] = { id: `m${++room.seq}`, name, avatar, host, here: true, status: null, copies: null, awaySince: null, statuses: 0, copiesSent: 0 };
  } else {
    for (const [other, c] of Object.entries(room.conns)) {
      if (c.s === session && other !== conn) {
        delete room.conns[other];
        out.push(error(other, "replaced"), { kind: "close", conn: other, reason: "replaced" });
      }
    }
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
__name(hello, "hello");
function welcome(room, conn, me, now) {
  return { kind: "send", conn, msg: {
    t: "welcome",
    you: me.id,
    host: me.host,
    n: room.n,
    snap: room.snap,
    now,
    members: Object.values(room.members).map(view),
    limits: { maxPeople: room.limits.maxPeople, lifeMs: room.limits.lifeMs, liveLifeMs: room.limits.liveLifeMs, awayMs: room.limits.awayMs }
  } };
}
__name(welcome, "welcome");
function drop(room, session) {
  const m = room.members[session];
  delete room.members[session];
  const out = [];
  for (const [other, c] of Object.entries(room.conns)) {
    if (c.s === session) {
      delete room.conns[other];
      out.push(error(other, "replaced"), { kind: "close", conn: other, reason: "replaced" });
    }
  }
  return [...out, ...everyone(room, { t: "left", id: m.id })];
}
__name(drop, "drop");
function end(room, reason) {
  room.ended = reason;
  const out = [];
  for (const conn of Object.keys(room.conns)) {
    out.push({ kind: "send", conn, msg: { t: "ended", reason } }, { kind: "close", conn, reason: "ended" });
  }
  room.conns = {};
  out.push({ kind: "end", reason });
  return out;
}
__name(end, "end");
function everyone(room, msg, except) {
  return Object.entries(room.conns).filter(([conn, c]) => c.s !== null && conn !== except).map(([conn]) => ({ kind: "send", conn, msg }));
}
__name(everyone, "everyone");
function view(m) {
  return { id: m.id, name: m.name, avatar: m.avatar, host: m.host, here: m.here, status: m.status, copies: m.copies };
}
__name(view, "view");
function error(conn, code) {
  return { kind: "send", conn, msg: { t: "error", code } };
}
__name(error, "error");
function isLive(room) {
  const s = room.snap;
  return !!s && typeof s === "object" && !!s.title && s.title.kind === "live";
}
__name(isLive, "isLive");
function life(room) {
  return isLive(room) ? room.limits.liveLifeMs : room.limits.lifeMs;
}
__name(life, "life");
function kept(room, m) {
  return m.host && isLive(room);
}
__name(kept, "kept");
function validSnap(s) {
  return !!s && typeof s === "object" && !!s.title && typeof s.title === "object" && typeof s.title.kind === "string" && s.title.kind.length <= 16 && typeof s.title.id === "string" && typeof s.playing === "boolean" && Number.isFinite(s.pos) && s.pos >= 0 && Number.isFinite(s.at);
}
__name(validSnap, "validSnap");
function sameText(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
__name(sameText, "sameText");

// relay/settings.ts
var HOUR = 60 * 60 * 1e3;
var MINUTE = 60 * 1e3;
var RELAY_SETTINGS = {
  // (At most 10: the TVs' party room has 10 seats.)
  PARTY_MAX_PEOPLE: { def: 10, min: 2, max: 10 },
  PARTY_MAX_HOURS: { def: 6, min: 1, max: 24 },
  // (A live channel's party: a match day.)
  PARTY_MAX_HOURS_LIVE: { def: 12, min: 1, max: 24 },
  PARTY_EMPTY_END_MINUTES: { def: 30, min: 1, max: 24 * 60 },
  PARTY_AWAY_DROP_MINUTES: { def: 30, min: 1, max: 24 * 60 },
  PARTY_UNUSED_END_MINUTES: { def: 2, min: 1, max: 60 },
  // (Rooms an hour per account, and per address.)
  PARTIES_PER_HOUR: { def: 10, min: 1, max: 1e4 },
  // (Rooms an hour per server key: every household on one Nightcap server together.)
  PARTIES_PER_HOUR_PER_KEY: { def: 200, min: 1, max: 1e5 },
  // (The home relay only: on Cloudflare each room is its own object.)
  PARTIES_OPEN_MAX: { def: 200, min: 1, max: 1e5 },
  PARTY_MAX_COMMANDS: { def: 6e3, min: 1, max: 1e6 },
  PARTY_MAX_STATUSES: { def: 1e3, min: 1, max: 1e6 },
  // (Wrong codes from everyone together an hour: past it, the relay is strict, see codes.ts. High, as
  // every join is a wrong code on each other relay the TV asks at the same time.)
  PARTY_WRONG_CODES_PER_HOUR: { def: 1e3, min: 1, max: 1e6 }
};
var MAX_NAME2 = 30;
var RELAY_ID = /^[A-Za-z0-9_-]{1,64}$/;
function readSettings(spec, from) {
  const out = {};
  for (const [name, s] of Object.entries(spec)) {
    const raw = Object.hasOwn(from, name) ? from[name] : void 0;
    const text2 = raw === void 0 || raw === null ? "" : String(raw).trim();
    if (text2 === "") {
      out[name] = s.def;
      continue;
    }
    const value = /^\d+$/.test(text2) ? Number(text2) : NaN;
    if (!(value >= s.min && value <= s.max)) {
      throw new Error(`${name} must be a whole number from ${s.min} to ${s.max} (default ${s.def}), not "${text2}"`);
    }
    out[name] = value;
  }
  return out;
}
__name(readSettings, "readSettings");
function relaySettings(from) {
  const s = readSettings(RELAY_SETTINGS, from);
  const limits = {
    maxPeople: s.PARTY_MAX_PEOPLE,
    lifeMs: s.PARTY_MAX_HOURS * HOUR,
    liveLifeMs: s.PARTY_MAX_HOURS_LIVE * HOUR,
    awayMs: s.PARTY_AWAY_DROP_MINUTES * MINUTE,
    emptyMs: s.PARTY_EMPTY_END_MINUTES * MINUTE,
    unusedMs: s.PARTY_UNUSED_END_MINUTES * MINUTE,
    maxCommands: s.PARTY_MAX_COMMANDS,
    maxStatuses: s.PARTY_MAX_STATUSES
  };
  const id = text(from, "PARTY_RELAY_ID");
  if (id && !RELAY_ID.test(id)) throw new Error(`PARTY_RELAY_ID must be 1 to 64 of A-Z a-z 0-9 _ - (the setup writes it), not "${id}"`);
  return {
    limits,
    perHour: s.PARTIES_PER_HOUR,
    perKeyHour: s.PARTIES_PER_HOUR_PER_KEY,
    openMax: s.PARTIES_OPEN_MAX,
    wrongPerHour: s.PARTY_WRONG_CODES_PER_HOUR,
    name: relayName(text(from, "PARTY_NAME")),
    relayId: id || null
  };
}
__name(relaySettings, "relaySettings");
function relayName(value) {
  return Array.from(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim()).slice(0, MAX_NAME2).join("").trim();
}
__name(relayName, "relayName");
function text(from, name) {
  const raw = Object.hasOwn(from, name) ? from[name] : void 0;
  return raw === void 0 || raw === null ? "" : String(raw).trim();
}
__name(text, "text");

// relay/codes.ts
var REST_MS = 60 * 60 * 1e3;
var WRONG_PER_MINUTE = 10;
var STRICT_PER_HOUR = 3;
var BUCKETS = 1024;
var SLOT_MS = 10 * 60 * 1e3;
var SLOTS = 6;
var CLEARS_PER_HOUR = 3;
var MINUTE_RANGES = 5e3;
var HOUR2 = 60 * 60 * 1e3;
var MINUTE2 = 60 * 1e3;
function randomCode() {
  return String(1e5 + crypto.getRandomValues(new Uint32Array(1))[0] % 9e5);
}
__name(randomCode, "randomCode");
function pickCode(taken) {
  for (let i = 0; i < 30; i++) {
    const code = randomCode();
    if (!taken(code)) return code;
  }
  return null;
}
__name(pickCode, "pickCode");
var Recent = class {
  static {
    __name(this, "Recent");
  }
  seen = /* @__PURE__ */ new Map();
  most;
  windowMs;
  constructor(most, windowMs = MINUTE2) {
    this.most = most;
    this.windowMs = windowMs;
  }
  full(key, now) {
    return this.recent(key, now).length >= this.most;
  }
  add(key, now) {
    this.seen.set(key, [...this.recent(key, now), now]);
    if (this.seen.size > MINUTE_RANGES) for (const k of [...this.seen.keys()]) this.recent(k, now);
  }
  forget(key) {
    this.seen.delete(key);
  }
  recent(key, now) {
    const recent = (this.seen.get(key) || []).filter((t) => now - t < this.windowMs);
    if (recent.length) this.seen.set(key, recent);
    else this.seen.delete(key);
    return recent;
  }
};
var WrongCodes = class {
  static {
    __name(this, "WrongCodes");
  }
  perMinute = new Recent(WRONG_PER_MINUTE);
  clears = new Recent(CLEARS_PER_HOUR, HOUR2);
  perHour;
  state;
  dirty = false;
  constructor(perHour, state) {
    this.perHour = perHour;
    this.state = { minutes: {}, strictSince: null, slots: {}, salt: newSalt(), ...state };
  }
  /** Asked before looking a code up: null (look it up), "too_many" (this range had 10 wrong codes in
   *  the last minute) or "busy" (the relay is strict and this range's bucket has had its 3). */
  refusal(range, now) {
    if (this.perMinute.full(range, now)) return "too_many";
    this.settle(now);
    if (this.state.strictSince === null) return null;
    const b = this.bucket(range);
    let used = 0;
    for (const counts of Object.values(this.state.slots)) used += Number(counts[b]);
    return used >= STRICT_PER_HOUR ? "busy" : null;
  }
  /** A code was found: its range's minute is cleared (at most 3 times an hour); strict counts stay. */
  found(range, now) {
    if (this.clears.full(range, now)) return;
    this.clears.add(range, now);
    this.perMinute.forget(range);
  }
  /** A code wasn't found. */
  wrong(range, now) {
    this.perMinute.add(range, now);
    this.settle(now);
    const st = this.state, minute = String(Math.floor(now / MINUTE2));
    st.minutes[minute] = (Object.hasOwn(st.minutes, minute) ? st.minutes[minute] : 0) + 1;
    if (st.strictSince !== null) {
      const slot = String(Math.floor(now / SLOT_MS)), b = this.bucket(range);
      const counts = Object.hasOwn(st.slots, slot) ? st.slots[slot] : "0".repeat(BUCKETS);
      st.slots[slot] = counts.slice(0, b) + String(Math.min(9, Number(counts[b]) + 1)) + counts.slice(b + 1);
    }
    this.dirty = true;
    this.settle(now);
  }
  /** The range's bucket: two FNV-1a lanes over the salt and the range (64 bits of state, each lane also
   *  stirred by the other), their bits then mixed (MurmurHash3's last step), so ranges that look alike
   *  land far apart. */
  bucket(range) {
    let a = 2166136261, b = 84696351;
    for (const c of this.state.salt + range) {
      const x = c.charCodeAt(0);
      a = Math.imul(a ^ x, 16777619);
      b = Math.imul(b ^ x ^ a >>> 7, 16777619);
    }
    let h = a ^ Math.imul(b, 2654435761);
    h = Math.imul(h ^ h >>> 16, 2246822507);
    h = Math.imul(h ^ h >>> 13, 3266489909);
    return ((h ^ h >>> 16) >>> 0) % BUCKETS;
  }
  /** Keeps the state right for [now]: only the last hour's minutes; strict at the cap, not below it;
   *  the buckets' last 6 slots only. */
  settle(now) {
    const st = this.state, minute = Math.floor(now / MINUTE2), slot = Math.floor(now / SLOT_MS);
    let all = 0;
    for (const [m, n] of Object.entries(st.minutes)) {
      if (Number(m) > minute - 60) all += n;
      else {
        delete st.minutes[m];
        this.dirty = true;
      }
    }
    const strict = all >= this.perHour;
    if (strict !== (st.strictSince !== null)) {
      st.strictSince = strict ? now : null;
      st.slots = {};
      if (strict) st.salt = newSalt();
      this.dirty = true;
    }
    for (const s of Object.keys(st.slots)) {
      if (Number(s) > slot - SLOTS) continue;
      delete st.slots[s];
      this.dirty = true;
    }
  }
};
function newSalt() {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
__name(newSalt, "newSalt");

// relay/limits.ts
var HOUR3 = 60 * 60 * 1e3;
function settle(p, now) {
  return {
    made: (p?.made ?? []).filter((t) => now - t < HOUR3),
    nonces: Object.fromEntries(Object.entries(p?.nonces ?? {}).filter(([, until]) => until >= now))
  };
}
__name(settle, "settle");
function take(p, now, most, nonce, until) {
  if (nonce && Object.hasOwn(p.nonces, nonce)) return { stamp: null, why: "used" };
  if (p.made.length >= most) return { stamp: null, why: "too_many" };
  const stamp = Math.max(now, ...p.made.map((t) => t + 1));
  p.made.push(stamp);
  if (nonce) p.nonces[nonce] = until ?? now;
  return { stamp };
}
__name(take, "take");
function give(p, stamp, nonce) {
  p.made = p.made.filter((t) => t !== stamp);
  if (nonce) delete p.nonces[nonce];
}
__name(give, "give");
var empty = /* @__PURE__ */ __name((p) => !p.made.length && !Object.keys(p.nonces).length, "empty");

// relay/tickets.ts
var TICKET_LIFE_MS = 5 * 60 * 1e3;
var CLOCK_LEEWAY_MS = 60 * 1e3;
var KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;
var RELAY_ID2 = /^[A-Za-z0-9_-]{1,64}$/;
var HEX32 = /^[0-9a-f]{32}$/;
var EXPIRY = /^[1-9]\d{0,15}$/;
var SIG = /^[A-Za-z0-9_-]{43}$/;
var MIN_SECRET_BYTES = 32;
function hostSecrets(value) {
  const text2 = typeof value === "string" ? value.trim() : "";
  const out = /* @__PURE__ */ new Map();
  if (!text2) return out;
  text2.split(",").forEach((entry, i) => {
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
__name(hostSecrets, "hostSecrets");
async function hostKeys(secrets) {
  const out = /* @__PURE__ */ new Map();
  for (const [keyId, secret] of secrets) {
    out.set(keyId, await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]));
  }
  return out;
}
__name(hostKeys, "hostKeys");
async function checkTicket(header, keys, relayId, now) {
  const text2 = /^Bearer ([!-~]{1,400})$/i.exec(header || "")?.[1] ?? "";
  const parts = text2.split(".");
  if (parts.length !== 7) return { error: "ticket" };
  const [v, keyId, rid, expiry, accountHash, nonce, sig] = parts;
  if (v !== "v1" || !KEY_ID.test(keyId) || !RELAY_ID2.test(rid) || !EXPIRY.test(expiry) || !HEX32.test(accountHash) || !HEX32.test(nonce) || !SIG.test(sig)) return { error: "ticket" };
  const key = keys.get(keyId);
  if (rid !== relayId || !key) return { error: "ticket" };
  const signed = new TextEncoder().encode(text2.slice(0, text2.lastIndexOf(".")));
  if (!await crypto.subtle.verify("HMAC", key, fromBase64url(sig), signed)) return { error: "ticket" };
  const at = Number(expiry);
  if (at > now + TICKET_LIFE_MS + CLOCK_LEEWAY_MS || at < now - CLOCK_LEEWAY_MS) return { error: "ticket_time" };
  return { keyId, relayId: rid, expiry: at, accountHash, nonce };
}
__name(checkTicket, "checkTicket");
function fromBase64url(text2) {
  if (!/^[A-Za-z0-9_-]*$/.test(text2) || text2.length % 4 === 1) return null;
  const bin = atob(text2.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - text2.length % 4) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
__name(fromBase64url, "fromBase64url");

// relay/worker.ts
var ROOM_PATH = /^\/v1\/rooms\/([0-9a-f]{32})$/;
var CODE_PATH = /^\/v1\/codes\/(\d{6})$/;
var STATE_PATH = /^\/v1\/rooms\/([0-9a-f]{32})\/state$/;
var BURST = 40;
var OPENS_PER_MINUTE = 12;
var DAY_MS = 24 * 60 * 60 * 1e3;
var nearby = new Recent(WRONG_PER_MINUTE);
var asking = new Recent(STATES_PER_MINUTE);
var keysFor = null;
function hex(bytes) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
__name(hex, "hex");
function clientIp(req) {
  return addressKey(req.headers.get("cf-connecting-ip") || "?");
}
__name(clientIp, "clientIp");
function keysOf(env) {
  const text2 = env.PARTY_HOST_KEYS ?? "";
  if (keysFor?.text !== text2) keysFor = { text: text2, keys: hostKeys(hostSecrets(text2)) };
  return keysFor.keys;
}
__name(keysOf, "keysOf");
var codesObject = /* @__PURE__ */ __name((env) => env.CODES.get(env.CODES.idFromName("codes")), "codesObject");
var post = /* @__PURE__ */ __name((body) => ({ method: "POST", body: JSON.stringify(body) }), "post");
var worker_default = {
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const bad = settingsProblem(() => [relaySettings(env), hostSecrets(env.PARTY_HOST_KEYS)]);
    if (bad) return bad;
    const s = relaySettings(env);
    const path = new URL(req.url).pathname;
    if (req.method === "GET" && path === "/v1/time") return json(200, { now: Date.now() });
    if (req.method === "GET" && path === "/v1/info") return json(200, { proto: PROTO, name: s.name, relayId: s.relayId });
    if (req.method === "POST" && path === "/v1/rooms") {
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
  }
};
async function createRoom(req, env, s) {
  const keys = await keysOf(env);
  if (!keys.size || !s.relayId) return json(503, { error: "not_setup" });
  const ticket = await checkTicket(req.headers.get("authorization"), keys, s.relayId, Date.now());
  if ("error" in ticket) return json(401, { error: ticket.error });
  const counts = [
    { key: `account:${ticket.accountHash}`, most: s.perHour, nonce: ticket.nonce, until: ticket.expiry + CLOCK_LEEWAY_MS },
    { key: `key:${ticket.keyId}`, most: s.perKeyHour },
    { key: `address:${clientIp(req)}`, most: s.perHour }
  ];
  const taken = [];
  const giveBack = /* @__PURE__ */ __name(() => Promise.all(taken.map((t, i) => limit(env, t.key, "give", { stamp: t.stamp, nonce: i === 0 ? ticket.nonce : void 0 }))), "giveBack");
  const roomId = hex(16), hostToken = hex(16);
  let code = null;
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
    code = (await made.json()).code;
    const room = await env.ROOMS.get(env.ROOMS.idFromName(roomId)).fetch("https://room/init", post({ roomId, hostToken, code, createdAt: now, madeBy: taken }));
    if (!room.ok) throw new Error(`room answered ${room.status}`);
    return json(201, { roomId, hostToken, code });
  } catch (e) {
    console.warn("Couldn't make a room:", e?.message);
    if (code) await codesObject(env).fetch("https://codes/free", post({ code, roomId })).catch(() => {
    });
    await giveBack().catch(() => {
    });
    return json(503, { error: "busy" });
  }
}
__name(createRoom, "createRoom");
async function limit(env, key, what, body) {
  const answer = await env.LIMITS.get(env.LIMITS.idFromName(key)).fetch(`https://limits/${what}`, post(body));
  if (!answer.ok) throw new Error(`limits answered ${answer.status}`);
  return answer.json();
}
__name(limit, "limit");
async function findCode(req, env, code) {
  const range = clientIp(req), now = Date.now();
  if (nearby.full(range, now)) return json(429, { error: "too_many" });
  const answer = await codesObject(env).fetch(`https://codes/find?code=${code}&range=${encodeURIComponent(range)}`);
  if (answer.status === 404) nearby.add(range, now);
  else if (answer.status === 200) nearby.forget(range);
  return json(answer.status, await answer.json());
}
__name(findCode, "findCode");
async function roomState(req, env, roomId) {
  const range = clientIp(req), now = Date.now();
  if (asking.full(range, now)) return json(429, { error: "too_many" });
  asking.add(range, now);
  const answer = await env.ROOMS.get(env.ROOMS.idFromName(roomId)).fetch("https://room/state");
  return answer.status === 200 ? json(200, { open: true }) : json(404, { error: "not_found" });
}
__name(roomState, "roomState");
async function checkOnly(req, env, s) {
  const range = clientIp(req), now = Date.now();
  if (asking.full(range, now)) return json(429, { error: "too_many" });
  asking.add(range, now);
  const keys = await keysOf(env);
  if (!keys.size || !s.relayId) return json(503, { error: "not_setup" });
  const ticket = await checkTicket(req.headers.get("authorization"), keys, s.relayId, now);
  return "error" in ticket ? json(401, { error: ticket.error }) : json(200, { ok: true });
}
__name(checkOnly, "checkOnly");
var Limits = class {
  constructor(ctx, env) {
    this.ctx = ctx;
  }
  ctx;
  static {
    __name(this, "Limits");
  }
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const body = await req.json();
    const now = Date.now();
    const p = settle(await this.ctx.storage.get("state"), now);
    if (path === "/give") {
      give(p, body.stamp, body.nonce);
      await this.store(p);
      return json(200, { stamp: null });
    }
    const got = take(p, now, body.most ?? 0, body.nonce, body.until);
    if (got.stamp !== null) await this.store(p);
    return json(200, got);
  }
  async store(p) {
    if (empty(p)) await this.ctx.storage.deleteAll();
    else await this.ctx.storage.put("state", p);
  }
};
var Codes = class {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.perHour = relaySettings(env).wrongPerHour;
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS codes (
      code TEXT PRIMARY KEY, room_id TEXT NOT NULL, until INTEGER NOT NULL, freed_at INTEGER, reuse_at INTEGER NOT NULL)`);
  }
  ctx;
  static {
    __name(this, "Codes");
  }
  sql;
  wrong;
  perHour;
  async fetch(req) {
    const url = new URL(req.url);
    const now = Date.now();
    if (url.pathname === "/make") {
      const { roomId, until } = await req.json();
      const code = pickCode((c) => this.sql.exec("SELECT 1 FROM codes WHERE code = ? AND reuse_at > ?", c, now).toArray().length > 0);
      if (!code) return json(503, { error: "busy" });
      this.sql.exec(
        `INSERT INTO codes (code, room_id, until, freed_at, reuse_at) VALUES (?, ?, ?, NULL, ?)
        ON CONFLICT (code) DO UPDATE SET room_id = excluded.room_id, until = excluded.until, freed_at = NULL, reuse_at = excluded.reuse_at`,
        code,
        roomId,
        until,
        until + REST_MS
      );
      if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(now + DAY_MS);
      return json(201, { code });
    }
    if (url.pathname === "/free") {
      const { code, roomId } = await req.json();
      this.sql.exec("UPDATE codes SET freed_at = ?, reuse_at = ? WHERE code = ? AND room_id = ? AND freed_at IS NULL", now, now + REST_MS, code, roomId);
      return json(204, null);
    }
    if (url.pathname === "/find") return this.find(url.searchParams.get("code") || "", url.searchParams.get("range") || "?", now);
    return json(404, { error: "not_found" });
  }
  async find(code, range, now) {
    this.wrong ??= new WrongCodes(this.perHour, await this.ctx.storage.get("guard") ?? void 0);
    const refused = this.wrong.refusal(range, now);
    let answer;
    if (refused) answer = json(429, { error: refused });
    else {
      const row = this.sql.exec("SELECT room_id FROM codes WHERE code = ? AND freed_at IS NULL AND until > ?", code, now).toArray()[0];
      if (row) {
        this.wrong.found(range, now);
        answer = json(200, { roomId: row.room_id });
      } else {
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
};
var PartyRoom = class {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
  }
  ctx;
  env;
  static {
    __name(this, "PartyRoom");
  }
  room;
  saved = "";
  alarmAt;
  bursts = /* @__PURE__ */ new Map();
  opens = /* @__PURE__ */ new Map();
  async load() {
    if (this.room === void 0) {
      this.room = await this.ctx.storage.get("room") ?? null;
      if (this.room) this.saved = this.holds(this.room);
    }
    if (this.room) this.heardPings(this.room);
    return this.room;
  }
  /** Pings Cloudflare answered never reached the room: their times count as the TV being heard. */
  heardPings(room) {
    for (const ws of this.ctx.getWebSockets()) {
      const conn = this.connOf(ws);
      const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime();
      if (pinged && Object.hasOwn(room.conns, conn)) room.conns[conn].last = Math.max(room.conns[conn].last, pinged);
    }
  }
  /** What the room holds, leaving out when each connection was last heard (it changes with every
   *  message; after a sleep, the times Cloudflare answered pings stand in for it). */
  holds(room) {
    return JSON.stringify({ ...room, conns: Object.fromEntries(Object.entries(room.conns).map(([k, c]) => [k, { ...c, last: 0 }])) });
  }
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/init") {
      const { roomId, hostToken, code, createdAt, madeBy } = await req.json();
      this.room = newRoom(roomId, hostToken, code, createdAt, relaySettings(this.env).limits, madeBy);
      await this.save();
      return json(201, { ok: true });
    }
    const room = await this.load();
    if (path === "/state") return room && !room.ended ? json(200, { open: true }) : json(404, { error: "not_found" });
    if (!room) return new Response("Not found", { status: 404 });
    const ip = clientIp(req), now = Date.now();
    const recent = (this.opens.get(ip) || []).filter((t) => now - t < 6e4);
    if (recent.length >= OPENS_PER_MINUTE) return new Response("Too many", { status: 429 });
    this.opens.set(ip, [...recent, now]);
    const [client, server] = Object.values(new WebSocketPair());
    const conn = hex(8);
    this.ctx.acceptWebSocket(server, [conn]);
    server.serializeAttachment({ conn });
    await this.apply(room, open(room, conn, ip, now));
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, data) {
    const room = await this.load();
    if (!room || typeof data !== "string") return;
    const conn = this.connOf(ws);
    const now = Date.now();
    const b = this.bursts.get(conn);
    if (!b || now - b.from > 1e4) this.bursts.set(conn, { from: now, count: 1 });
    else if (++b.count > BURST) {
      try {
        ws.close(1008, "too_many");
      } catch {
      }
      await this.apply(room, close(room, conn, now));
      return;
    }
    await this.apply(room, message(room, conn, data, now));
  }
  async webSocketClose(ws) {
    try {
      ws.close(1e3, "bye");
    } catch {
    }
    const conn = this.connOf(ws);
    this.bursts.delete(conn);
    const room = await this.load();
    if (room) await this.apply(room, close(room, conn, Date.now()));
  }
  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
  async alarm() {
    this.alarmAt = null;
    const room = await this.load();
    if (!room) return;
    await this.apply(room, tick(room, Date.now()));
  }
  connOf(ws) {
    return ws.deserializeAttachment()?.conn ?? "";
  }
  socket(conn) {
    return this.ctx.getWebSockets(conn)[0];
  }
  /** Carries out what the room's rules asked for, then saves the room (or deletes it, once ended). */
  async apply(room, effects) {
    for (const e of effects) {
      try {
        if (e.kind === "send") this.socket(e.conn)?.send(JSON.stringify(e.msg));
        else if (e.kind === "close") this.socket(e.conn)?.close(1e3, e.reason);
      } catch {
      }
    }
    await this.save();
  }
  async save() {
    const room = this.room;
    if (!room) return;
    if (room.ended) {
      for (const ws of this.ctx.getWebSockets()) try {
        ws.close(1e3, "ended");
      } catch {
      }
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.deleteAlarm();
      this.room = null;
      this.saved = "";
      await codesObject(this.env).fetch("https://codes/free", post({ code: room.code, roomId: room.id })).catch((e) => console.warn("Couldn't free code:", e?.message));
      if (room.ended === "unused") {
        for (const by of room.madeBy) await limit(this.env, by.key, "give", { stamp: by.stamp }).catch(() => {
        });
      }
      return;
    }
    const holds = this.holds(room);
    if (holds !== this.saved) {
      await this.ctx.storage.put("room", room);
      this.saved = holds;
    }
    const at = nextWake(room);
    if (this.alarmAt === void 0) this.alarmAt = await this.ctx.storage.getAlarm();
    if (at !== null && (this.alarmAt === null || at < this.alarmAt || this.alarmAt <= Date.now())) {
      await this.ctx.storage.setAlarm(at);
      this.alarmAt = at;
    }
  }
};
export {
  Codes,
  Limits,
  PartyRoom,
  worker_default as default
};
//# sourceMappingURL=worker.js.map
