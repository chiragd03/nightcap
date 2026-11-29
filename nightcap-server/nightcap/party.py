"""Watch parties on the server: which party relays a household's TVs use, and the tickets that let them
start a party (see nightcap-party/PROTOCOL.md).

Each server has one party relay, where every household on it starts its parties: the owner pastes its
connection code on the owner's page (made by the setup with the relay: its address, its relay id, this
server's key id and secret, and a name), the server checks it and keeps it in the database (party_relay,
the secret encrypted with SECRETS_KEY), and reads it every few seconds, so a change needs no restart. A household
can't change it. Each household (account) may also add up to MOST_RELAYS other relays to join parties
on (a friend's), kept in its settings (party_relays); any of its profiles may change that list.

A TV starts a party with a ticket from its own server: the relay checks the ticket's signature with
the same secret, so no secret is ever on a TV. The secret is never logged, nor sent anywhere.

Addresses (the server's relay and a household's alike), each in one form only (canonical: see address):
https with a public host name, on any port (a quick tunnel, *.trycloudflare.com, too: its address
changes every time it's started); or http with a home network's IP address (10/8, 172.16/12,
192.168/16, fd00::/8): "home", reached only from that home's network. Nothing else: no names over
http (a TV may not find a .local name, and a name can point anywhere), never this device, link-local or
shared addresses.
"""

import base64
import binascii
import hashlib
import hmac
import ipaddress
import json
import logging
import os
import re
import secrets
import threading
import time
import unicodedata

from . import accounts, cache, http, store
from .cache import cached
from .config import AT_HOME, S

log = logging.getLogger(__name__)

MOST_RELAYS = 5
LONGEST_NAME = 30
# The server's relay row is read again after this long.
ROW_SECONDS = 5
# A household's list may be saved this many times a minute (each save may ask its new relays).
SAVES_A_MINUTE = 10
# All the new relays in a save are asked at once, for this long in all.
PROBE_SECONDS = 3.0
TICKET_LIFE_MS = 5 * 60 * 1000

# The relay's own rules for a ticket's parts (nightcap-party/relay/tickets.ts).
KEY_ID = re.compile(r"[A-Za-z0-9_-]{1,32}")
RELAY_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
MIN_SECRET_BYTES = 32

HOME_NETWORKS = [ipaddress.ip_network(n) for n in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fd00::/8")]
# Names that are never on the public internet (a home network's, or kept for tests and examples).
LOCAL_NAMES = ("localhost", "local", "lan", "home", "internal", "intranet", "localdomain", "corp", "private",
               "arpa", "invalid", "test", "example", "onion")
LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")


class BadRelay(ValueError):
    """A household's list refused: [index] is the entry at fault (from 0), None for the list itself."""

    def __init__(self, message, index=None):
        super().__init__(message)
        self.index = index


class TooManySaves(Exception):
    pass


# ---------- Addresses ----------

def address(text):
    """(the address in its one form, home) for a relay's address, ValueError (saying why) for one that
    isn't allowed. The one form: scheme and host in lower case, no default port, nothing after the host
    (a single "/" is dropped), an IPv6 address as Python writes it ([fd00::1])."""
    if not isinstance(text, str):
        raise ValueError("An address is text, like https://party.example.com")
    text = text.strip()
    m = re.fullmatch(r"([A-Za-z][A-Za-z0-9+.-]*)://([^/?#]*)(.*)", text)
    if not m:
        raise ValueError("An address starts with https://, like https://party.example.com")
    scheme, where, rest = m.group(1).lower(), m.group(2), m.group(3)
    if scheme not in ("https", "http"):
        raise ValueError("An address starts with https:// (or http:// for a home network address)")
    if "@" in where:
        raise ValueError("No user name or password in the address")
    if rest not in ("", "/"):
        raise ValueError("Just the address: nothing after it (no path, ? or #)")
    if any(c.isspace() or c in "\\%" for c in where):
        raise ValueError("No spaces, \\ or % in the address")
    hm = re.fullmatch(r"(\[[^\]]*\]|[^:\[\]]*)(?::(\d{1,5}))?", where)
    if not hm or not hm.group(1):
        raise ValueError("That isn't an address")
    host, port = hm.group(1), hm.group(2)
    if port is not None:
        port = int(port)
        if not 0 < port < 65536:
            raise ValueError("A port is 1 to 65535")
    if port == (443 if scheme == "https" else 80):
        port = None
    ip = _ip(host)
    if scheme == "https":
        if ip is not None:
            raise ValueError("https needs the relay's name, not a number address")
        host = _public_name(host)
        home = False
    else:
        if ip is None or not any(ip in n for n in HOME_NETWORKS if n.version == ip.version):
            raise ValueError("http is only for a home network address (like http://192.168.1.10:8787); use https otherwise")
        host = f"[{ip.compressed}]" if ip.version == 6 else str(ip)
        home = True
    return f"{scheme}://{host}" + (f":{port}" if port else ""), home


def _ip(host):
    """The IP address [host] is written as ("192.168.1.10", "[fd00::1]"), else None (a name). Only
    the usual forms: four plain numbers (no 0x, no leading zeros), IPv6 in brackets without a zone."""
    if host.startswith("["):
        try:
            ip = ipaddress.IPv6Address(host[1:-1])
        except ValueError:
            raise ValueError("That isn't an IPv6 address")
        if ip.ipv4_mapped:
            raise ValueError("Write an IPv4 address as four numbers (192.168.1.10)")
        return ip
    if re.fullmatch(r"[0-9.]+", host):
        try:
            return ipaddress.IPv4Address(host)
        except ValueError:
            raise ValueError("That isn't an IP address (four numbers 0 to 255)")
    return None


def _public_name(host):
    """[host] as a public name in lower case (one dot at its end dropped), ValueError otherwise."""
    if not host.isascii():
        raise ValueError("Write a name with other letters in its xn-- form")
    name = host.lower()
    if name.endswith("."):
        name = name[:-1]
    labels = name.split(".")
    if len(name) > 253 or len(labels) < 2 or not all(LABEL.fullmatch(x) for x in labels):
        raise ValueError("That isn't a relay's name (like party.example.com)")
    if not re.fullmatch(r"[a-z][a-z0-9-]*", labels[-1]):
        raise ValueError("That isn't a relay's name (like party.example.com)")
    if labels[-1] in LOCAL_NAMES:
        raise ValueError("That name isn't on the internet: use a public name, or http with a home network address")
    return name


def host_of(url):
    """The address without its scheme ("party.example.com", "192.168.1.10:8787"): a relay's name by default."""
    return url.split("://", 1)[1]


def clean_name(value):
    """A relay's name as people see it: no control, invisible or direction-changing characters, spaces
    run together, trimmed."""
    text = "".join(" " if c.isspace() else c for c in str(value))
    text = "".join(c for c in text if not unicodedata.category(c).startswith("C"))
    return " ".join(text.split())


# ---------- The server's relay ----------

_said = {"last": None}


def server_relay():
    """This server's party relay, from the database (read again every ROW_SECONDS): {"url", "name", "home",
    "relayId", "keyId", "secret" (bytes)}, or None when it has none, or one that isn't complete or right
    (said in the logs, once a change)."""
    return cached("party-relay", _read_row, ttl=ROW_SECONDS)


def _read_row():
    try:
        row = store.party_relay() if store.configured() else None
    except KeyError:
        _say("no SECRETS_KEY: the party relay's secret can't be read, so TVs start no parties")
        return None
    except Exception as e:
        # (Never the error's text: a decrypting one may say more than it should.)
        if _wrong_key(e):
            _say("its secret can't be decrypted with this server's SECRETS_KEY (it was encrypted with another key, "
                 "or not with pgp_sym_encrypt): TVs start no parties")
        else:
            _say(f"couldn't read it ({type(e).__name__}): TVs start no parties until it can be")
        return None
    if not row:
        _say("none set up: TVs start no parties (they may join them on the households' own relays)")
        return None
    try:
        relay = _checked_row(row)
    except ValueError as e:
        _say(f"not used: {e}")
        return None
    if relay["home"] and not AT_HOME:
        _say(f"{relay['url']} is a home network address and this server runs in the cloud: only TVs on that home's "
             "network can start or join its parties", warning=True)
    else:
        _say(f"{relay['url']} ({relay['name']})", warning=False)
    return relay


def _wrong_key(e):
    """Whether [e] is pgcrypto's "Wrong key or corrupt data" (SQLSTATE 39000)."""
    return getattr(e, "sqlstate", None) == "39000" or "wrong key" in str(e).lower()


def _checked_row(row):
    url, home = address(row.get("url"))
    relay_id, key_id = str(row.get("relay_id") or "").strip(), str(row.get("key_id") or "").strip()
    if not RELAY_ID.fullmatch(relay_id):
        raise ValueError("its relay_id isn't 1 to 64 of A-Z a-z 0-9 _ -")
    if not KEY_ID.fullmatch(key_id):
        raise ValueError("its key_id isn't 1 to 32 of A-Z a-z 0-9 _ -")
    secret = secret_bytes(row.get("secret"))
    if secret is None:
        raise ValueError(f"its secret isn't base64url of at least {MIN_SECRET_BYTES} bytes")
    name = clean_name(row.get("name") or "")[:LONGEST_NAME] or host_of(url)[:LONGEST_NAME]
    return {"url": url, "name": name, "home": home, "relayId": relay_id, "keyId": key_id, "secret": secret}


def secret_bytes(text):
    """The secret's bytes, read as the relay reads it (base64url, "=" at the end allowed), or None when it
    isn't base64url of at least MIN_SECRET_BYTES bytes."""
    if isinstance(text, (bytes, bytearray)):
        text = bytes(text).decode("utf-8", "replace")
    text = str(text or "").strip().rstrip("=")
    if not re.fullmatch(r"[A-Za-z0-9_-]*", text) or len(text) % 4 == 1:
        return None
    try:
        raw = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    except (binascii.Error, ValueError):
        return None
    return raw if len(raw) >= MIN_SECRET_BYTES else None


def _say(text, warning=True):
    """Said in the logs once, until what's said changes (the row is read every few seconds)."""
    if _said["last"] != text:
        _said["last"] = text
        log.log(logging.WARNING if warning else logging.INFO, "Party relay: %s", text)


def check_at_start():
    """Reads the server's relay once as the server starts, so what's wrong with it is said then."""
    try:
        server_relay()
    except Exception:
        log.exception("Party relay: couldn't check it")


def public_host(relay, with_id=False):
    """What the TVs and the web app are told about the server's relay (never its key or secret)."""
    if not relay:
        return None
    out = {"url": relay["url"], "name": relay["name"], "home": relay["home"]}
    return {**out, "relayId": relay["relayId"]} if with_id else out


# ---------- A household's relays to join parties on ----------

def join_relays(account_id, host=None, warnings=False):
    """The household's own relays ([{"url", "name", "home"}], as saved), without any that isn't allowed
    (now), repeats, or the server's own relay ([host]). [warnings]: each with "warning" too, what the
    server found when it last asked it (see WARNINGS; None: it answered as a relay, or it's a home one)."""
    seen = {host["url"]} if host else set()
    out = []
    for entry in accounts.settings_of(account_id).get("party_relays") or []:
        try:
            url, home = address(entry.get("url"))
        except (ValueError, AttributeError):
            continue
        if url in seen:
            continue
        seen.add(url)
        out.append({"url": url, "name": clean_name(entry.get("name") or "")[:LONGEST_NAME] or host_of(url)[:LONGEST_NAME],
                    "home": home})
        if warnings:
            out[-1]["warning"] = entry.get("warning") if entry.get("warning") in WARNINGS else None
    return out[:MOST_RELAYS]


def relays_page(account_id):
    """GET /launcher/party/relays: {"relays": the household's (with their warnings), "host": the server's
    (or None)}."""
    host = server_relay()
    return {"relays": join_relays(account_id, host, warnings=True), "host": public_host(host)}


def save_relays(account_id, body):
    """PUT /launcher/party/relays {"relays": [{"url", "name"?}]}: the household's whole list, checked
    (BadRelay), its new https relays (and ones that had a warning) asked whether they're relays, then
    saved, each with what was found: relays_page's answer and "warnings" ([{"url", "warning", "message"}])
    for relays asked now that didn't answer as one (saved all the same).
    TooManySaves after SAVES_A_MINUTE in a minute."""
    _count_save(account_id)
    given = body.get("relays") if isinstance(body, dict) else None
    if not isinstance(given, list):
        raise BadRelay('Send {"relays": [{"url", "name"}]}')
    if len(given) > MOST_RELAYS:
        raise BadRelay(f"At most {MOST_RELAYS} party relays")
    host = server_relay()
    before = {r["url"]: r["warning"] for r in join_relays(account_id, host, warnings=True)}
    seen, wanted = {}, []
    for i, entry in enumerate(given):
        if not isinstance(entry, dict):
            raise BadRelay("Each relay is {url, name}", i)
        try:
            url, home = address(entry.get("url"))
        except ValueError as e:
            raise BadRelay(str(e), i)
        if host and url == host["url"]:
            raise BadRelay("That's this server's own party relay: it's always used", i)
        if url in seen:
            raise BadRelay(f"That relay is in the list already (number {seen[url] + 1})", i)
        seen[url] = i
        name = entry.get("name")
        if name is not None and not isinstance(name, str):
            raise BadRelay("A name is text", i)
        name = clean_name(name or "")
        if len(name) > LONGEST_NAME:
            raise BadRelay(f"A name is at most {LONGEST_NAME} characters", i)
        wanted.append({"url": url, "name": name or host_of(url)[:LONGEST_NAME], "home": home})
    asked = probe_all([r["url"] for r in wanted if not r["home"] and (r["url"] not in before or before[r["url"]])],
                      account_id)
    saved = []
    for r in wanted:
        warning = asked[r["url"]] if r["url"] in asked else before.get(r["url"])
        saved.append({"url": r["url"], "name": r["name"], **({"warning": warning} if warning else {})})
    store.update_account_settings(account_id, {"party_relays": saved or None})
    accounts.forget_settings(account_id)
    return {**relays_page(account_id),
            "warnings": [{"url": url, "warning": w, "message": WARNINGS[w]} for url, w in asked.items() if w]}


_saves = {}
_saves_lock = threading.Lock()


def _count_save(account_id):
    """Counts a save of the household's list (in this copy of the server), TooManySaves past the minute's."""
    now = time.monotonic()
    with _saves_lock:
        for aid in [a for a, times in _saves.items() if not times or now - times[-1] >= 60]:
            del _saves[aid]
        times = [t for t in _saves.get(account_id, []) if now - t < 60]
        if len(times) >= SAVES_A_MINUTE:
            _saves[account_id] = times
            raise TooManySaves()
        _saves[account_id] = times + [now]


WARNINGS = {"unreachable": "Couldn't reach it now", "not_a_relay": "It answered, but not as a party relay",
            "not_public": "Its name leads to a private address: the server can't check it (TVs may still reach it)"}
# Relays being asked at once, in all of this copy of the server (any household's saves): past it, one is
# answered "unreachable" at once rather than asked.
MOST_PROBES = 20
# …and of those, at most this many for one household (so one can't keep the others' from being asked).
MOST_PROBES_EACH = 5
_probes = threading.BoundedSemaphore(MOST_PROBES)
_probing = {}
_probing_lock = threading.Lock()


def _take_place(account_id):
    """A place to ask a relay in (True), or none free (False): see MOST_PROBES and MOST_PROBES_EACH."""
    with _probing_lock:
        if _probing.get(account_id, 0) >= MOST_PROBES_EACH or not _probes.acquire(blocking=False):
            return False
        _probing[account_id] = _probing.get(account_id, 0) + 1
        return True


def _give_place(account_id):
    with _probing_lock:
        _probes.release()
        left = _probing.get(account_id, 1) - 1
        if left > 0:
            _probing[account_id] = left
        else:
            _probing.pop(account_id, None)


def probe_all(urls, account_id=None):
    """Asks each of [urls] (https) at once whether it's a party relay, PROBE_SECONDS in all: {url: its
    warning (see WARNINGS) or None}, for the household [account_id]. Each ask is cut at the end of that
    time wherever it's up to, so none is left running (one still looking its name up ends when the
    look-up does, holding its place till then). With no place free: "unreachable" at once."""
    found, asks = {}, []
    started = time.monotonic()
    for url in urls:
        if not _take_place(account_id):
            found[url] = "unreachable"
            continue
        deadline = http.Deadline(PROBE_SECONDS)
        done = threading.Event()

        def run(url=url, deadline=deadline, done=done):
            try:
                found[url] = probe(url, deadline)
            finally:
                _give_place(account_id)
                done.set()
        try:
            # (Daemon threads: a server stopping never waits for one.)
            threading.Thread(target=run, name="party-probe", daemon=True).start()
        except RuntimeError:
            # (No thread to be had: the place goes back, and the relay counts as not reached.)
            _give_place(account_id)
            found[url] = "unreachable"
            continue
        asks.append((url, deadline, done))
    for url, deadline, done in asks:
        done.wait(max(0.0, deadline.at - time.monotonic()))
        deadline.end()
        if not done.is_set():
            found.setdefault(url, "unreachable")
    out = {url: found.get(url, "unreachable") for url in urls}
    if urls:
        log.info("Party relays asked: %d in %.1f s, %d not answering as one", len(urls), time.monotonic() - started,
                 sum(1 for w in out.values() if w))
    return out


def probe(url, deadline):
    """None when [url] answers GET /v1/info as a party relay ({"proto": 1}); else a warning: "unreachable",
    "not_public" (its name leads only to addresses that aren't public) or "not_a_relay". Only on a public
    address (never a private one, wherever the server runs), on the address's own port, never redirected,
    all before [deadline] (an http.Deadline)."""
    hostport = host_of(url)
    host, _, port = hostport.partition(":")
    try:
        status, body = http.public_json(host, int(port or 443), "/v1/info", deadline)
    except http.Blocked:
        return "not_public"
    except OSError:
        return "unreachable"
    except Exception:
        log.warning("Party relay check failed", exc_info=True)
        return "unreachable"
    # (Exactly the number 1: not true, "1" or 1.0.)
    return None if isinstance(body, dict) and type(body.get("proto")) is int and body["proto"] == 1 else "not_a_relay"


# ---------- The server's relay, set on the owner's page ----------

# A relay's connection code: this, then base64url (no padding) of {"url", "relayId", "keyId", "secret", "name"?}.
CODE_PREFIX = "nightcap-relay:v1:"
MOST_CODE = 4096
# (The owner's saves and checks, counted as one household's.)
OWNER = "\0owner"
DAMAGED = "That connection code is damaged: copy it again, all of it."


def read_code(code):
    """The relay in a connection code: {"url", "home", "relayId", "keyId", "secret" (as given), "name"}, or
    BadRelay saying what's wrong. Spaces and line breaks in it (a code pasted across lines) are dropped."""
    text = "".join(str(code or "").split())
    if not text.startswith(CODE_PREFIX):
        raise BadRelay("That isn't a relay connection code: it starts with nightcap-relay:v1:")
    raw = text[len(CODE_PREFIX):].rstrip("=")
    if not raw or len(raw) > MOST_CODE or not re.fullmatch(r"[A-Za-z0-9_-]+", raw) or len(raw) % 4 == 1:
        raise BadRelay(DAMAGED)
    try:
        o = json.loads(base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)).decode("utf-8"))
    except (binascii.Error, ValueError, UnicodeDecodeError):
        raise BadRelay(DAMAGED)
    if not isinstance(o, dict):
        raise BadRelay(DAMAGED)
    try:
        url, home = address(o.get("url"))
    except ValueError as e:
        raise BadRelay(f"Its address: {e}")
    relay_id, key_id, secret, name = o.get("relayId"), o.get("keyId"), o.get("secret"), o.get("name")
    if not isinstance(relay_id, str) or not RELAY_ID.fullmatch(relay_id):
        raise BadRelay("Its relay id isn't 1 to 64 of A-Z a-z 0-9 _ -")
    if not isinstance(key_id, str) or not KEY_ID.fullmatch(key_id):
        raise BadRelay("Its key id isn't 1 to 32 of A-Z a-z 0-9 _ -")
    if not isinstance(secret, str) or secret_bytes(secret) is None:
        raise BadRelay(f"Its secret isn't base64url of at least {MIN_SECRET_BYTES} bytes")
    if name is not None and not isinstance(name, str):
        raise BadRelay("Its name is text")
    return {"url": url, "home": home, "relayId": relay_id, "keyId": key_id, "secret": secret.strip(),
            "name": clean_name(name or "")[:LONGEST_NAME]}


def _info(url, ticket):
    """GET [url]/v1/info, then GET /v1/check with [ticket], PROBE_SECONDS in all, cut then wherever it's up
    to: (warning, its relay id, its check): warning None when it answers as a party relay, else
    "unreachable", "not_public" or "not_a_relay" (see probe), or "busy" (no place to ask it in now); its
    check (with no warning) "ok" when the relay takes the ticket, else its error ("ticket", "ticket_time",
    "not_setup"), or "unreachable"."""
    found = {}
    deadline = http.Deadline(PROBE_SECONDS)
    done = threading.Event()
    host, _, port = host_of(url).partition(":")

    def run():
        try:
            found["r"] = http.public_json(host, int(port or 443), "/v1/info", deadline)
            found["c"] = http.public_json(host, int(port or 443), "/v1/check", deadline, most=4096,
                                          headers={"Authorization": f"Bearer {ticket}"}, any_status=True)
        except http.Blocked:
            found["w"] = "not_public"
        except OSError:
            found["w"] = "unreachable"
        except Exception:
            log.warning("Party relay check failed", exc_info=True)
            found["w"] = "unreachable"
        finally:
            # (Its place back once the ask has ended, wherever it was.)
            _give_place(OWNER)
            done.set()
    if not _take_place(OWNER):
        return "busy", None, None
    try:
        threading.Thread(target=run, name="party-probe", daemon=True).start()
    except RuntimeError:
        _give_place(OWNER)
        return "busy", None, None
    done.wait(max(0.0, deadline.at - time.monotonic()))
    deadline.end()
    if "r" not in found:
        return found.get("w", "unreachable"), None, None
    status, body = found["r"]
    if not (isinstance(body, dict) and type(body.get("proto")) is int and body["proto"] == 1):
        return "not_a_relay", None, None
    relay_id = body.get("relayId") if isinstance(body.get("relayId"), str) else None
    if "c" not in found:
        return None, relay_id, "unreachable"
    status, body = found["c"]
    if status == 200 and isinstance(body, dict) and body.get("ok") is True:
        return None, relay_id, "ok"
    error = body.get("error") if isinstance(body, dict) else None
    return None, relay_id, error if error in ("ticket", "ticket_time", "not_setup") else "unreachable"


def owner_page():
    """The owner's page: {"relay": {"url", "name", "home", "relayId", "keyId"} or None, "note": what to know
    about it, or None}; never the secret."""
    r = server_relay()
    if not r:
        return {"relay": None, "note": None}
    note = None
    if r["home"]:
        note = ("A home network address: only TVs on that network can start or join its parties"
                + ("." if AT_HOME else ", and this server runs in the cloud, so it couldn't check it."))
    return {"relay": {k: r[k] for k in ("url", "name", "home", "relayId", "keyId")}, "note": note}


def save_server_relay(code):
    """Saves the relay in the connection [code] as this server's (the owner's page), and answers as
    owner_page. An https relay is asked first: it must answer as a party relay, with the code's relay id,
    and take a ticket made with the code's key (its check, which uses nothing up).
    BadRelay saying what's wrong; TooManySaves past SAVES_A_MINUTE; KeyError without SECRETS_KEY."""
    if not os.environ.get("SECRETS_KEY"):
        raise KeyError("SECRETS_KEY")
    _count_save(OWNER)
    r = read_code(code)
    if not r["home"]:
        test = make_ticket({**r, "secret": secret_bytes(r["secret"])}, OWNER)["ticket"]
        warning, relay_id, key = _info(r["url"], test)
        if warning == "busy":
            raise BadRelay("The server is checking other relays right now. Try again in a moment.")
        if warning == "unreachable":
            raise BadRelay(f"Couldn't reach {r['url']} in {PROBE_SECONDS:g} s. Is the relay running, and is that its address?")
        if warning == "not_public":
            raise BadRelay(f"{r['url']} leads to a private network address. Use the relay's public https address, "
                           "or its home network address (http://192.168.…).")
        if warning == "not_a_relay":
            raise BadRelay(f"{r['url']} answered, but not as a Nightcap party relay.")
        if relay_id != r["relayId"]:
            raise BadRelay("The relay at that address has another relay id: this code is for another relay, or the "
                           "relay was set up again. Make a new code.")
        if key == "ticket":
            raise BadRelay("The relay doesn't know this code's key: the code is old, or the relay's keys were changed. "
                           "Make a new code on the relay.")
        if key == "ticket_time":
            raise BadRelay("The relay knows this key, but its clock and this server's are too far apart. Set both clocks right.")
        if key == "not_setup":
            raise BadRelay("The relay has no keys set up yet. Finish its setup, then make a new code.")
        if key != "ok":
            raise BadRelay(f"{r['url']} didn't say whether it knows this code's key. Is the relay up to date?")
    store.save_party_relay(r["url"], r["relayId"], r["keyId"], r["secret"], r["name"] or None)
    cache.drop("party-relay")
    log.info("Party relay: saved on the owner's page: %s", r["url"])
    return owner_page()


def delete_server_relay():
    """No relay for this server (the owner's page): its TVs start no parties."""
    store.delete_party_relay()
    cache.drop("party-relay")
    log.info("Party relay: turned off on the owner's page")
    return owner_page()


# ---------- Tickets ----------

def account_hash(account_id):
    """How a ticket names the account to the relay (which counts its rooms an hour by it): 32 hex, the
    same for the account every time, but not its id."""
    return hashlib.sha256(f"nightcap-party-account:{account_id}".encode()).hexdigest()[:32]


def make_ticket(relay, account_id, now_ms=None):
    """A ticket for one party room on [relay] for the account, as the relay reads it:
    v1.<keyId>.<relayId>.<expiryMs>.<accountHash>.<nonce>.<sig>, sig = base64url (no padding) of
    HMAC-SHA256(secret, everything before the last ".")."""
    expiry = (int(time.time() * 1000) if now_ms is None else now_ms) + TICKET_LIFE_MS
    body = f"v1.{relay['keyId']}.{relay['relayId']}.{expiry}.{account_hash(account_id)}.{secrets.token_hex(16)}"
    sig = base64.urlsafe_b64encode(hmac.new(relay["secret"], body.encode(), hashlib.sha256).digest()).rstrip(b"=").decode()
    return {"ticket": f"{body}.{sig}", "expiresAt": expiry}


def ticket(account_id):
    """POST /launcher/party/ticket: {"ticket", "expiresAt" (ms since 1970), "relay": the relay it's for
    ({"url", "name", "home", "relayId"}, from the same reading of the row: the TV starts the party there,
    whatever its profile list said)}, or None when the server has no party relay (set up and complete)."""
    relay = server_relay()
    return {**make_ticket(relay, account_id), "relay": public_host(relay, with_id=True)} if relay else None


# ---------- What the TVs are told ----------

def party_settings(account_id):
    """The profile list's "party": the server's relay to start parties on ("host": {"url", "name", "home",
    "relayId"} or None), the household's to join them on ("join"), and the timings (always)."""
    host = server_relay()
    p = S.party
    return {"host": public_host(host, with_id=True), "join": join_relays(account_id, host),
            "countdownSeconds": p.countdown_seconds, "jumpWaitSeconds": p.jump_wait_seconds,
            "stallWaitSeconds": p.stall_wait_seconds, "behindSeconds": p.behind_seconds,
            "joinGiveUpSeconds": p.join_give_up_seconds, "goodMatchSeconds": p.good_match_seconds}
