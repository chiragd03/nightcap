# Watch party protocol, version 1

Two parties: the **TVs** (and the web app) and a **relay**, which passes messages within a room and
keeps its rooms' 6-digit codes. Each Nightcap server's owner runs one relay for it (at home, or a
Cloudflare Worker); every household on that server starts its parties there, and joins parties on it
and on any other relays it has added. There is no central service: every relay is its own phone book,
and a TV asks each relay it knows for a code. Video and file names never travel here, nor a film's
stream links; a live channel's party carries the channel's public addresses (the host's TV's own, so
everyone plays the same stream). All JSON, UTF-8. HTTPS / WSS, or plain HTTP / WS for a relay on a home
network address.

## Relay (HTTP)

| Call | Answer |
| --- | --- |
| `GET /v1/info` | `{proto: 1, name, relayId}`: the relay's name (`PARTY_NAME`; control, invisible and direction-changing characters taken out, at most 30 characters; `""` when unset) and id (`PARTY_RELAY_ID`; `null` when unset) |
| `GET /v1/time` | `{now}`: relay time in ms; never wakes a room |
| `POST /v1/rooms` (`Authorization: Bearer <ticket>`, no body) | 201 `{roomId, hostToken, code}`: the room and its own code |
| `GET /v1/check` (`Authorization: Bearer <ticket>`) | 200 `{ok: true}` when `POST /v1/rooms` would take the ticket (its relay, key, signature and time); else 401 `{error: "ticket" \| "ticket_time"}`, or 503 `{error: "not_setup"}`. Nothing is used up (not its nonce, not the hour's rooms) and no room is made: a server checks a relay's key with it when the owner saves the relay |
| `GET /v1/codes/{code}` | 200 `{roomId}` while the code's room is on; else 404 `{error: "not_found"}` (also for anything that isn't 6 digits) |
| `GET /v1/rooms/{roomId}/state` | 200 `{open: true}` while the room is open; else 404 `{error: "not_found"}` (ended, or never was). A page tells "the party is over" from "the network is down" with it; it never joins or wakes the party |
| `GET /v1/rooms/{roomId}` (WebSocket upgrade) | the room's socket; the first message must be `hello` |
| `OPTIONS` (any path) | 204, the CORS headers below |
| `GET /health` (the home relay only) | `{ok: true}` (the k3s readiness check) |

`roomId` is 128 random bits (hex); `hostToken` is 128 random bits, kept on the host's TV per room.
Every HTTP answer carries `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: GET, POST,
OPTIONS`, `Access-Control-Allow-Headers: Authorization, Content-Type` (the web app calls the relay
directly; nothing rides on cookies). Errors are `{error}`:

| Call | Status | `error` | Means |
| --- | --- | --- | --- |
| any | 503 | `settings` | a bad setting (Cloudflare: which one is in the Worker's log only; the home relay doesn't start) |
| any | 404 | `not_found` | no such call |
| `POST /v1/rooms` | 503 | `not_setup` | the relay has no `PARTY_HOST_KEYS` or no `PARTY_RELAY_ID`: it makes no rooms |
| | 401 | `ticket` | no ticket, a bad one, one for another relay or a key it doesn't have, or one already used |
| | 401 | `ticket_time` | a good ticket, but its time is too far from the relay's clock (one of the clocks is off) |
| | 429 | `too_many` | the account, the server key or the address made its rooms for this hour |
| | 503 | `busy` | the relay is stopping or full (`PARTIES_OPEN_MAX`), has no free code, or (Cloudflare) one of its objects failed; whatever was taken for the room (the hour's places, the nonce, the code) is given back |
| | 500 | `failed` | the home relay only: something unexpected (logged) |
| `GET /v1/codes/{code}` | 429 | `too_many` | 10 wrong codes in the last minute from this address range |
| | 429 | `busy` | the relay is strict (too many wrong codes from everyone) and this range's bucket has had its 3 |
| `GET /v1/rooms/{roomId}/state` | 429 | `too_many` | 30 in the last minute from this address range (its own count: it never uses up the wrong codes') |
| `GET /v1/check` | 429 | `too_many` | counted with `/state`: 30 in the last minute from this address range |
| room socket (Cloudflare) | 429 | (plain text) | more than 12 connections to one room in a minute from one address range |

An **address range** is an IPv4 address or an IPv6 /48 (a home or a small provider gets a /48 or /56).
On the home relay's home-network port (`PORT`), where every device in the house shares one /64, an IPv6
caller is counted by its whole address instead (each device its own, as with IPv4 at home).

### Codes
The relay makes each room's code: 6 random digits (100000–999999), unique among its open rooms. A code is
its room's until the room ends (or, if the end is never heard of, until the room's longest life, the
longer of `PARTY_MAX_HOURS` and `PARTY_MAX_HOURS_LIVE`), then rests an hour before it's given out again.
Two relays may hand out the same code at once (about 1 in a million per open room): a TV asking several
relays joins the first that answers (accepted as rare). A home relay that restarts forgets every room and
code. On Cloudflare, if a room's end can't reach the codes object (a restart at that very moment), its
code stays findable until the room's longest life: a TV joining it then finds the room gone ("Party
ended").

A TV joining asks every relay it knows at once (its household's and the ones it added), so a normal
join is a wrong code on each relay that doesn't hold it. The main protection against that is the high
relay-wide cap (1000 an hour by default), which normal use doesn't reach.

Wrong codes (codes not found) are held back before the code is looked at, so a held-back caller learns
nothing, not even about a right code: 10 a minute per address range (then `too_many`). The relay-wide
cap, `PARTY_WRONG_CODES_PER_HOUR` (1000), counts everyone's wrong codes in the last hour; at the cap the
relay is **strict**: only wrong codes made since then count; each address range is put in one of 1024
buckets (a hash with a random salt, drawn anew each time strict mode turns on, so which ranges share
a bucket can't be known beforehand; someone flooding could, with effort, work it out during one strict
spell and aim at one range's bucket, which blocks no more than a flood of thousands does), and each bucket may have 3 wrong codes an hour (counted per 10 minutes), then every range in
it gets `busy`; it stays strict until everyone's wrong codes in the last hour are back under the cap.
A flood from a few hundred ranges blocks only the newcomers who share a bucket with one of them (300
ranges: about 1 newcomer in 4); a flood from thousands of ranges can still block most newcomers until
it stops. A code that's found never counts. It clears its range's minute count (so a household whose
joins were wrong codes here can still look up its own party), at most 3 times an hour per range; it
never clears a strict bucket, and it can't help a range already refused, as refusing comes before the
look-up. Someone who knows one real code can thereby make up to 30 more wrong guesses an hour outside
strict mode (none while strict): accepted as small. On Cloudflare the codes live in one Durable Object ("codes"), and each Worker also remembers
codes not found per address range for a minute, answering a range past its 10 itself (`too_many`)
without waking that object. (Cloudflare's free plan puts no rate limit in front of a workers.dev
address: a flood of requests can use up the day's 100,000, after which new parties can't start until
00:00 UTC; running ones go on.)

### Tickets
A room is made only with a ticket from a Nightcap server that holds one of the relay's keys. The server
makes it for one of its accounts (any profile of it), the TV passes it on; no secret is ever on a TV.

    v1.<keyId>.<relayId>.<expiryMs>.<accountHash>.<nonce>.<sig>

| Part | Rule |
| --- | --- |
| `keyId` | 1–32 of `A–Z a–z 0–9 _ -`: which of the relay's keys signed it |
| `relayId` | the relay's own `PARTY_RELAY_ID` (a ticket for one relay is refused by every other) |
| `expiryMs` | when it expires (ms since 1970): at most 5 minutes ahead; the relay accepts it from 60 s before (`expiryMs ≤ now + 5 min + 60 s`) until 60 s after (`expiryMs ≥ now − 60 s`) |
| `accountHash` | 32 lowercase hex: the account, as the server chooses to hide it (rooms an hour are counted by it) |
| `nonce` | 32 lowercase hex, random: one ticket makes one room |
| `sig` | base64url, no padding, of HMAC-SHA256(the key's secret, everything before the last `.`) |

The relay checks, in order: the ticket's form, its relay id and key, the signature (any of these
wrong: `ticket`), then the time (`ticket_time`), then whether the nonce was used (`ticket`), and only
then its limits: rooms an hour per account (`PARTIES_PER_HOUR`), per key (`PARTIES_PER_HOUR_PER_KEY`) and
per address (`PARTIES_PER_HOUR`). A nonce is used up only when a room is made (a ticket refused by a
limit can be used again) and remembered until the ticket's time is over (`expiryMs` + 60 s, that
millisecond included). On Cloudflare the room is made to the end even if the caller hangs up, so a
cancelled start never keeps places, a nonce or a code without a room. Keys: `PARTY_HOST_KEYS` =
`keyId:secret[,keyId:secret]`, each secret base64url, at least 32 bytes; two Nightcap servers on one
relay are two keys. relay/tickets.ts `makeTicket` is the reference for making one.

### What a relay's owner can see
Whoever runs a relay can read everything that passes through it: each member's address and name (and
picture's name), when they come and go, the title in play (a film's id; a live channel's name, logo and
its public stream addresses), everyone's statuses and copies (qualities, languages, sizes, match codes:
never a file's name or link), each room's code, and the account hashes and key ids in tickets. It can't
read a server's secrets from tickets, or anything from the households' servers. Add a friend's relay only
if you trust them with that.

## Room messages (WebSocket, one JSON object each, at most 4 KB)

Every message has `t` (its type). Unknown types are ignored by everyone.

From a TV:

| t | Fields | Who |
| --- | --- | --- |
| `hello` | `proto` (1), `client` ("androidtv/<version>", "web/<build>"), `session` (random, kept per install so a restart takes its own place again: 8–64 of A–Z a–z 0–9 -), `name` (≤ 40 characters), `avatar`? (a profile picture's name: 1–24 of a–z and _; anything else is dropped), `hostToken`? (host rights come from it on every hello) | first message, within 10 s of connecting; again on every reconnect |
| `cmd` | `snap`: `{title: {kind: "vod", id}, pick? (the party's file: `{files, torrent, quality, size, length (ms, 0: not known), language, original}`; every TV plays the first of `files` it has; kept from the first start on), playing, pos (ms), at (relay ms), jumpWait (ms), countdown (ms), open?, started?, stall?}` (`open`: everyone's player opens it; `started`: its first start has happened; `stall`: a pause the host's TV made to catch up after falling behind, not the host's own, so the others say they're waiting for its TV; `jumpWait`, `countdown`: the host's timings in ms (a jump in a playing party lands `jumpWait` ahead; a first start is counted down `countdown`), which every TV follows instead of its own server's, as people in a party can be on different servers; the relay passes all these on unread) | host only |
| `status` | `status`: any object up to 512 bytes. A film's: `{title, ready, copy?, behindMs?, paused?, watching?, q?, more?}`; `more`: how many of this home's add-ons are still answering (its files come as they do; Start is never held for it: "Start now · 1 still gathering"), with `copy: "checking"` while nothing it has could play yet; `watching: false` once the TV's player has closed (Home, Back, another app) while it stays in the party: its seat says "Away" ("Host · Away" for the host; left out while a film opens or plays; `ready: false` alone is "Opening…") | anyone; sent only when it changes |
| `copies` | `copies`: an object up to 3.5 KB: `{title, list}`, every file the TV can play for the picked title (see "Which file everyone plays"), in its own server's order, as many as fit: each a string `"ids|quality|languages|ready|seconds"`; never a name or link. The host's TV picks the party's file from everyone's (the relay passes them on unread) | anyone; sent once its check is done, again as more of its add-ons answer (only when its files changed, at most 20 times a title), and again after a reconnect |
| `leave` | | anyone |
| `end` | | host only |
| `ping` | | keep-alive, every 30 s; answered `{"t":"pong"}` without waking a sleeping room |

From the relay:

| t | Fields |
| --- | --- |
| `welcome` | `you` (member id), `host` (bool), `members` [{`id`, `name`, `avatar`, `host`, `here`, `status`, `copies`}], `n`, `snap`, `now`, `limits` {`maxPeople` (the room's places, the host's included), `lifeMs` (the room ends this long after it was made), `liveLifeMs` (the same while it's on a live channel), `awayMs` (a member away this long is dropped)} |
| `snap` | `n` (room-wide number, only ever goes up), `snap` |
| `joined` | `member` (as in `members`) |
| `status` | `id`, `status` |
| `copies` | `id`, `copies` |
| `away` | `id` (disconnected; may come back) |
| `left` | `id` |
| `host` | `here` (the host connected or not) |
| `ended` | `reason`: `host`, `idle` (30 min with nobody), `expired` (6 h; 12 h on a live channel), `host_gone` (the host away 30 min; never on a live channel, whose room instead ends `idle` 30 min after everyone has gone), `unused` (nobody said hello within 2 min of it being made: its maker gave up; it doesn't count toward that hour's rooms), `budget`, `stopped` (the relay was stopped) (times as by default: see Settings) |
| `error` | `code`: `bad`, `too_big`, `too_many`, `not_host`, `full`, `no_hello`, `replaced` |

The Cloudflare relay also closes a connection that sends more than 40 messages in 10 seconds (close
code 1008, reason `too_many`); the room takes it as that TV gone for now.

TVs apply a `snap` only when its `n` is higher than the last one they applied.

### Which file everyone plays
Each file's **ids** are the first 12 hex digits of HMAC-SHA256(key: the party's code, text), for each that
applies: `ih|<infoHash, 40 lowercase hex>|<name>` (it has a torrent id and a name) and `ns|<name>|<size>` (its
size is the file's exact byte count, `sizeExact`), where `name` is its file name as `normalName` makes it
(nightcap-tv PartyMatch.kt); a YouTube video's is `yt|<video id>`. A plugin's stream, or a file with no name,
has none and isn't said. Its torrent-only id is `ih|<infoHash>`. Two homes have the same file when any id is
shared.

A file as a TV says it: `"<id>[.<id>]|<quality>|<lang>[,<lang>]|<ready>|<seconds>"`: its ids, its resolution
("4K", "1080p", …, or "": letters and digits only), its audio languages (two letters, lower case; empty when the
file doesn't say: it's then taken as the title's own, and as any language when that isn't known either), `ready`
2 (the source says it's ready), 1 (a direct file, or not said) or 0 (not downloaded yet), and
its running seconds as its server read it ("" when not read). The same file seen through several services is
said once (at most 3 ids). Files in the TV's own server's order (its player's first choice first), as many as fit:
those it could play now first (`ready` 2 or 1), then those not downloaded yet (0), so a good file that came late
isn't cut for one that isn't ready. The host's TV picks again as copies change, until Start (as before).

The host's TV picks, from every home's files (PartyMatch.version): the party's language (the host's choice,
else the one most homes have ready); then, among the files in it that the host can play (ready, if it has
any ready), the one the most homes have with `ready` 2, then 1 or 2, then at all; then the host's quality (the play answer's
`quality`: its own resolution first, or for `best` the sharpest; none: not looked at); then the lowest sum of its
places in each home's list (a home without it counts its list's length); then the host's own order. "Match
my TV": the host's own first ready file. When the file picked is in no other home (and not "Match my TV"): the
cut most homes have (files within 5 s of each other's length) among those with a file the host can play (the
host keeps the party's time), the host's ready file in it first, then that cut's other files by the same
ranking. Otherwise `pick.files` is the picked file's ids, then its backups': the host's other files of the same
cut (the same torrent, or known to run as long), by the same ranking. At most 12. Every TV, the host's too, plays the first of `pick.files` it has, in that order, ready before not
downloaded: the first one is the party's very file (`copy: "exact"`), a backup is `"close"`. With none: the
same torrent (`torrent`, not another cut), a file that runs as long, or the same quality within 2% of `size`
(`"close"`); else its own (`"other"`).

When a file fails, a device tries the next of `pick.files`, then the close copies; when none is left, its own
files, **in the party's language first**. Whatever it plays, its seat word is `copyFor` of that file, checked
again with the file's own length once it opens (`afterOpening`): `"language"` ("Different language") when
the file isn't in the party's language, `"other"` ("May go out of step") when it's another file, `"different"`
when its length is more than 5 s off. The golden file's `copyFor` cases cover these.

A busy file is not a failed one: an answer 429, or 503 saying when to ask again (a `Retry-After` header, or
`retry_after` in a JSON body, such as `{"error": "…", "retry_after": 5}`), is asked again after
that many seconds (1 to 10) up to **3 times** before the device moves on (a 503 without it: once). In normal
playback too.

### A live channel's party
`snap.title` is `{kind: "live", id, name, logo?, links: [{url, hls}] (the host's channel's public
addresses, the one it plays first; as many as fit the message limit), link (the index everyone plays)}`; `playing` is true,
`at` the relay time of an anchor and `pos` the broadcast moment then: the clock stamp of the picture
in ms (HLS `EXT-X-PROGRAM-DATE-TIME`), or, with no stamps, `seq` (the HLS segment number) and `pos` ms
into that segment. The broadcast runs at 1x, so the target is `pos + (now - at)`; it doesn't depend on
the host being there. A room on a live channel lives `liveLifeMs`, and the host away never ends it (it
ends `idle` once it's been empty 30 minutes).
The Android TV also puts `meta` (the line under the name), `mono`, `hue` and `src` (the source playing:
an event's member channel) in the title, and a link opened by the household's own handler carries its
`recipe`. `pos` 0 with no `seq` means the host's stream names no moment (a plain TS stream): everyone
plays near the live edge. Each TV's status in a live party is `{live: true, word}`, `word` one of
`in`, `tuning`, `off`, `paused`, `slow`, `cant`, `away` (out of the player, still in the party), sent only
when it changes.

## Limits
(The defaults: most can be changed, see Settings.) 10 members (connected or away; the host always gets in, the member away longest making room) · 30
open connections, at most 3 not yet said hello from one address range · 4 KB per message from a TV (the
relay's `welcome` can be larger) · `status` is an object up to 512 bytes, 1,000 per member, and `copies` up to 3.5 KB, 1,000 per member (more are
refused with `too_many`) · 6,000 host commands per room · a connection that hasn't said hello within
10 s, or has sent nothing (pings included) for 90 s, is closed · a room nobody has said hello in ends 2 minutes after it was made (and is given back to its maker's hours) · a room ends 30 minutes after the last TV that said hello disconnects, or 6
hours after it was made (12 on a live channel) · away members are dropped after 30 minutes · one host: a hello with the
token replaces the host's earlier entry · rooms: 10 an hour per account and per address range, 200 an
hour per server key · codes: 10 wrong a minute per address range, 1000 wrong an hour from everyone
before the relay turns strict (3 an hour per bucket of 1024 then) · Cloudflare:
12 connections a minute to one room per address range, 40 messages in 10 seconds per connection.

## Settings
Read once as the relay starts (relay/settings.ts, relay/tickets.ts): a missing or empty one takes its
default; one that isn't right stops it with a message naming it (never showing a secret): the home
relay doesn't start; on Cloudflare every request is answered 503 `{error: "settings"}`, and the Worker's
log names it, until it's put right. A room keeps the limits it was made with.

Environment variables at home (compose.yaml and k3s.yaml pass them on), Worker vars on Cloudflare
(wrangler.relay.toml), but `PARTY_HOST_KEYS`, a Worker secret (`wrangler secret put PARTY_HOST_KEYS`):

| Setting | Default | Range | What it does |
| --- | --- | --- | --- |
| `PARTY_HOST_KEYS` | none | `keyId:secret[,…]` | the Nightcap servers' keys for tickets (secret: base64url, ≥ 32 bytes); none: no rooms (`not_setup`). At home also `PARTY_HOST_KEYS_FILE`, a file holding it (one or the other) |
| `PARTY_RELAY_ID` | none | 1–64 of `A–Z a–z 0–9 _ -` | the relay's id (random, from the setup): tickets must name it; none: no rooms |
| `PARTY_NAME` | `""` | text | the name `/v1/info` shows people choosing a relay (not your full name); cleaned, ≤ 30 characters |
| `PARTY_MAX_PEOPLE` | 10 | 2–10 | people per room, connected or away, the host's place included (the TVs' room has 10 seats) |
| `PARTY_MAX_HOURS` | 6 | 1–24 | a room ends this long after it was made (`expired`) |
| `PARTY_MAX_HOURS_LIVE` | 12 | 1–24 | the same while the room is on a live channel (a match day) |
| `PARTY_EMPTY_END_MINUTES` | 30 | 1–1440 | a room ends this long after the last TV that said hello disconnects (`idle`) |
| `PARTY_AWAY_DROP_MINUTES` | 30 | 1–1440 | a member away this long is dropped; the host: the party ends (`host_gone`) |
| `PARTY_UNUSED_END_MINUTES` | 2 | 1–60 | a room nobody said hello in ends this soon (`unused`) |
| `PARTIES_PER_HOUR` | 10 | 1–10000 | rooms one account may make an hour, and one address range |
| `PARTIES_PER_HOUR_PER_KEY` | 200 | 1–100000 | rooms one server key (every household on that server) may make an hour |
| `PARTIES_OPEN_MAX` | 200 | 1–100000 | rooms open at once (the home relay only; on Cloudflare each room is its own object) |
| `PARTY_MAX_COMMANDS` | 6000 | 1–1000000 | the host's commands per room (past it the room ends: `budget`) |
| `PARTY_MAX_STATUSES` | 1000 | 1–1000000 | each member's `status` messages per room, and its `copies` messages, each counted on its own (more are refused: `too_many`) |
| `PARTY_WRONG_CODES_PER_HOUR` | 1000 | 1–1000000 | wrong codes from everyone in an hour before the relay turns strict |

The home relay's listeners (environment only):

| Setting | Default | What it does |
| --- | --- | --- |
| `PORT` | 8080 (compose and k3s: 8787) | the home network's port, published: each caller counted by the connection's own address; `CF-Connecting-IP` never believed |
| `TUNNEL_PORT` | none (compose and k3s: 8788) | the tunnel's port, never published: only the tunnel reaches it (compose runs it in the relay's own network, k3s as a sidecar), so there the relay counts each caller by the `CF-Connecting-IP` header the tunnel adds |
| `TUNNEL_HOST` | 127.0.0.1 | where the tunnel's port listens (keep it on 127.0.0.1: anything that reaches that port can claim any address) |

compose.yaml publishes 8787 as `PARTY_PORT` (default 8787); k3s.yaml as a hostPort on the node, so the
relay sees each device's own address. Docker Desktop (Mac, Windows) hands the relay every caller from
one address, its VM's: the whole home then shares one set of limits.

A quick tunnel (`https://<words>.trycloudflare.com`, no Cloudflare account) gets a new address every
time it starts: fine for one evening's party (share the address, close it after); a named tunnel, a
custom domain or the Worker keeps one.

Kept in code, on purpose (changing them breaks sync or lets one TV flood a room): 4 KB per message,
512 B per status, hello within 10 s, quiet 90 s, 30 connections and 3 not yet said hello per address
range, 40-character names, a ticket's 5 minutes and 60 s clock leeway, a code's hour of rest, 10 wrong
codes a minute per range, 3 an hour per bucket (1024 buckets) while strict, a find clearing its
range's minute at most 3 times an hour, and on Cloudflare 12 connections a minute per room and range and 40
messages in 10 seconds.
