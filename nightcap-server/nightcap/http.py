"""Talking to other services: JSON over HTTP, TMDB, and Cinemeta's episode lists.

Every fetch here goes through checked connections (OPENER): add-on addresses are a household's own,
so the server must not be steered by one (or by a redirect) to itself or the cloud's metadata
service. The host is looked up once, each address checked, and the connection made to that checked
address (so a second lookup can't swap it), again on every redirect. In the cloud only public
addresses on ports 80 and 443 are reached; at home the network's own (a self-hosted AIOStreams at
192.168.x.x:3000) are too. The exceptions are the plugins the owner runs next to the server (the setting plugin_urls), on addresses like localhost:3000
or my-addon:8080: set by the server's owner, so their exact hosts and ports are let through, nothing
else.

A household's own AI address (an OpenAI-compatible service, see ai.py) is fetched the same way, through
CheckedTransport: the AI library's requests go over these checked connections, never redirected, and
the owner's plugins aren't let through for it.
"""

import http.client
import logging
import ipaddress
import json
import os
import socket
import ssl
import re
import threading
from datetime import datetime
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib import parse as urllib_parse
from urllib import request as urllib_request
from urllib.request import HTTPHandler, HTTPSHandler, Request, build_opener

import certifi
import httpx2

from .cache import cached
from .config import AT_HOME, S, TMDB_API_KEY

log = logging.getLogger(__name__)


# python.org builds on macOS ship without system CA roots, so use certifi's bundle.
SSL_CONTEXT = ssl.create_default_context(cafile=certifi.where())


class Blocked(OSError):
    """An address the server doesn't fetch from."""


def plugin_addresses(text):
    """{(host, port)} from the setting plugin_urls ("my-addon:8080,[::1]:8081"). One that isn't host:port
    is left out, said in the logs."""
    found = set()
    for n, entry in enumerate((text or "").split(","), 1):
        entry = entry.strip()
        if not entry:
            continue
        m = re.fullmatch(r"(?:\[([0-9A-Fa-f:.]+)\]|([^\s:/\[\]@?#]+)):(\d{1,5})", entry)
        port = int(m.group(3)) if m else 0
        if not m or not 0 < port < 65536:
            # (Not said as written: a whole address pasted in by mistake may hold a token.)
            log.warning("Setting plugin_urls: entry %d isn't host:port, left out", n)
            continue
        found.add(((m.group(1) or m.group(2)).lower(), port))
    return found


PLUGINS = plugin_addresses(S.server.plugin_urls)


def _unwrapped(address):
    """[address] as an IP address, an IPv4 one inside an IPv6 one taken out (::ffff:a.b.c.d, the old
    ::a.b.c.d, NAT64's 64:ff9b::a.b.c.d, 6to4's 2002:…), so 127.0.0.1 or 169.254.169.254 can't come in
    disguised."""
    ip = ipaddress.ip_address(address.split("%")[0])
    if ip.version == 6:
        inner = ip.ipv4_mapped or ip.sixtofour
        if inner is None and (ip in _NAT64 or (ip in _COMPATIBLE and int(ip) > 1)):
            inner = ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF)
        ip = inner or ip
    return ip


_NAT64 = ipaddress.ip_network("64:ff9b::/96")
_NAT64_LOCAL = ipaddress.ip_network("64:ff9b:1::/48")
_COMPATIBLE = ipaddress.ip_network("::/96")


def _never(ip):
    # Never: the server itself, link-local (the cloud's metadata service, 169.254.169.254), and the like.
    return (ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_unspecified or ip.is_reserved
            or (ip.version == 6 and ip in _NAT64_LOCAL))


def _global(ip):
    # (IPv6's old site-local range, fec0::/10, counts as global to Python: it's a network's own.)
    return ip.is_global and not (ip.version == 6 and ip.is_site_local)


def allowed(address, port):
    ip = _unwrapped(address)
    if _never(ip):
        return False
    return True if AT_HOME else _global(ip) and port in (80, 443)


def public(address, port=None):
    """Whether [address] is on the public internet: never this server, a home network's, or the cloud's
    metadata service, at home or in the cloud alike (any port: the caller connects only to the one it
    was given)."""
    ip = _unwrapped(address)
    return not _never(ip) and _global(ip)


def is_plugin(url):
    """Whether [url] is on one of the owner's plugins (plugin_urls)."""
    p = urlsplit(url)
    try:
        port = p.port or (443 if p.scheme == "https" else 80)
    except ValueError:
        return False
    return p.hostname is not None and (p.hostname.lower(), port) in PLUGINS


def _connect(host, port, timeout, source_address=None, own_ok=True, check=None, deadline=None):
    """A socket to [host]:[port] on an allowed address. Raises Blocked when it has none. [own_ok]: Nightcap's
    plugins are let through (not for an AI address: nothing there is an AI).
    [check]: which addresses are allowed (address, port), the usual rule unless given. [deadline] (a
    Deadline): each address is tried only in the time left, and none once it's over (socket.timeout)."""
    error, check = None, check or allowed
    where = ((host or "").lower(), port)
    trusted = own_ok and where in PLUGINS
    for family, kind, proto, _, address in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM):
        if not trusted and not check(address[0], port):
            error = Blocked(f"Not fetched from: {host}")
            continue
        if deadline:
            timeout = deadline.left()
        sock = socket.socket(family, kind, proto)
        try:
            if deadline:
                deadline.hold(sock)
            if timeout is not socket._GLOBAL_DEFAULT_TIMEOUT:
                sock.settimeout(timeout)
            if source_address:
                sock.bind(source_address)
            sock.connect(address)
            return sock
        except OSError as e:
            if deadline:
                deadline.release(sock)
            sock.close()
            error = e
    raise error or OSError(f"No address for {host}")


class _HTTPConnection(http.client.HTTPConnection):
    own_ok = True

    def connect(self):
        self.sock = _connect(self.host, self.port, self.timeout, self.source_address, self.own_ok)


class _HTTPSConnection(http.client.HTTPSConnection):
    own_ok = True

    def connect(self):
        sock = _connect(self.host, self.port, self.timeout, self.source_address, self.own_ok)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


class CheckedHTTPHandler(HTTPHandler):
    def http_open(self, req):
        return self.do_open(_HTTPConnection, req)


class CheckedHTTPSHandler(HTTPSHandler):
    def __init__(self):
        super().__init__(context=SSL_CONTEXT)

    def https_open(self, req):
        return self.do_open(_HTTPSConnection, req, context=self._context)


# No proxies from the environment: they would be connected to instead of the checked address.
OPENER = build_opener(urllib_request.ProxyHandler({}), CheckedHTTPHandler, CheckedHTTPSHandler)


class _AIHTTPConnection(_HTTPConnection):
    own_ok = False


class _AIHTTPSConnection(_HTTPSConnection):
    own_ok = False


class CheckedTransport(httpx2.BaseTransport):
    """The AI library's requests (httpx2, as both AI libraries use) made over the checked connections:
    one connection a request, the answer read whole (an AI's answers aren't streamed here), redirects
    never followed (http.client doesn't). Any failure is the same ConnectError, without the address (a
    household's secret), so the answer can't map which hosts and ports exist."""

    MOST = 16 * 1024 * 1024   # an answer, or a list of models, is far less

    def handle_request(self, request):
        url = request.url
        asked = request.extensions.get("timeout") or {}
        # (Connecting gets the library's connect time, a few seconds, so an address gone dark fails
        # fast; the answer, once connected, its read time: an AI can take minutes to write.)
        connect = asked.get("connect") or S.advanced.timeouts.http_seconds
        read = asked.get("read") or connect
        if url.scheme == "https":
            conn = _AIHTTPSConnection(url.host, url.port or 443, timeout=connect, context=SSL_CONTEXT)
        elif url.scheme == "http":
            conn = _AIHTTPConnection(url.host, url.port or 80, timeout=connect)
        else:
            raise httpx2.ConnectError("Couldn't reach that AI address", request=request)
        try:
            conn.connect()
            conn.sock.settimeout(read)
            target = url.raw_path.decode("ascii") or "/"
            conn.request(request.method, target, body=request.read(), headers=dict(request.headers))
            r = conn.getresponse()
            body = r.read(self.MOST + 1)
            if len(body) > self.MOST:
                raise OSError("too big")
            return httpx2.Response(r.status, headers=r.getheaders(), content=body, request=request)
        except (OSError, http.client.HTTPException):
            raise httpx2.ConnectError("Couldn't reach that AI address", request=request) from None
        finally:
            conn.close()


class Deadline:
    """A hard end for one fetch: at [seconds] from now, end() cuts its connection wherever it's up to
    (the TLS handshake, a header or body sent a byte at a time), so its thread ends then too. A timeout
    alone is per read, which a server sending slowly never reaches."""

    def __init__(self, seconds):
        self.at = time.monotonic() + seconds
        self.sock = self.copy = None
        self.over = False
        self.lock = threading.Lock()

    def left(self):
        """Seconds left; socket.timeout once there are none."""
        left = self.at - time.monotonic()
        if left <= 0 or self.over:
            raise socket.timeout("out of time")
        return left

    def hold(self, sock):
        """[sock] is the one end() cuts. The Deadline keeps its own copy of its file number (os.dup), and
        cuts through that: a number the fetch closed meanwhile can't be another connection's then."""
        with self.lock:
            if self.over:
                raise socket.timeout("out of time")
            self._let_go()
            self.sock = sock
            self.copy = socket.socket(fileno=os.dup(sock.fileno()))

    def release(self, sock=None):
        """[sock] (None: whichever is held) is done with: end() won't cut it, and the copy is closed."""
        with self.lock:
            if sock is None or self.sock is sock:
                self._let_go()

    def end(self):
        with self.lock:
            self.over = True
            if self.copy is not None:
                try:
                    # (A read waiting in another thread wakes; on a TLS socket too.)
                    self.copy.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
            self._let_go()

    def _let_go(self):
        if self.copy is not None:
            self.copy.close()
        self.sock = self.copy = None


class _PublicHTTPSConnection(http.client.HTTPSConnection):
    """To a public address only, on whatever port it's given (a party relay's, see public_json), within
    its Deadline."""

    def __init__(self, host, port, deadline, context):
        super().__init__(host, port, timeout=deadline.left(), context=context)
        self.deadline = deadline

    def connect(self):
        sock = _connect(self.host, self.port, self.deadline.left(), self.source_address, own_ok=False, check=public,
                        deadline=self.deadline)
        try:
            self.deadline.release(sock)
            sock = self._context.wrap_socket(sock, server_hostname=self.host, do_handshake_on_connect=False)
            self.deadline.hold(sock)
            sock.settimeout(self.deadline.left())
            sock.do_handshake()
        except BaseException:
            self.deadline.release(sock)
            sock.close()
            raise
        self.sock = sock


def public_json(host, port, path, deadline, most=64 * 1024, headers=None, any_status=False):
    """GET https://[host]:[port][path] as JSON, from a public address only (see public), never redirected,
    all of it (the name's look-up too) before [deadline] (a Deadline): (status, the JSON or None; the JSON
    only for a 200 unless [any_status]), with [headers] added. Raises OSError when it can't be reached
    (Blocked: its name leads only to addresses that aren't public)."""
    conn = _PublicHTTPSConnection(host, port, deadline, SSL_CONTEXT)
    try:
        conn.request("GET", path, headers={"User-Agent": "nightcap-server/1.0", "Accept": "application/json", **(headers or {})})
        r = conn.getresponse()
        raw = r.read(most + 1)
        deadline.left()
        if (r.status != 200 and not any_status) or len(raw) > most:
            return r.status, None
        try:
            return r.status, json.loads(raw)
        except (ValueError, RecursionError):
            return r.status, None
    except http.client.HTTPException as e:
        raise OSError("not HTTP") from e
    except ValueError as e:
        # (A read on a connection end() cut.)
        raise OSError("cut") from e
    finally:
        # (Whichever it holds: an answer that closes the connection itself has taken conn.sock already.)
        deadline.release()
        conn.close()


def checked_http_client():
    """An httpx2 client for the AI library that reaches only allowed addresses (see CheckedTransport)."""
    return httpx2.Client(transport=CheckedTransport(), follow_redirects=False, trust_env=False)


class Backoff:
    """A service's "too many requests": when it says so, every request to it (from any thread or
    profile: the server is one process) waits as long as it asks, at most [most] seconds, then goes
    on. Nothing waits otherwise: requests aren't queued or paced, so a search never waits behind a
    Home being built."""

    def __init__(self, most):
        self.most = most
        self.until = 0.0
        self.lock = threading.Lock()

    def wait(self):
        delay = self.until - time.monotonic()
        if delay > 0:
            time.sleep(delay)

    def hold(self, seconds):
        with self.lock:
            self.until = max(self.until, time.monotonic() + min(seconds, self.most))


def get_json(url, headers=None, retries=S.advanced.timeouts.http_retries, timeout=S.advanced.timeouts.http_seconds,
             backoff=None):
    """[backoff]: the service's Backoff: waited on (only while the service has said to wait), and held
    when it answers "too many requests", for as long as it says (Retry-After), or a little longer each
    time, never more than its most."""
    for attempt in range(retries + 1):
        if backoff:
            backoff.wait()
        try:
            # strem.io rejects the default Python-urllib user agent.
            req = Request(url, headers={"User-Agent": "nightcap-server/1.0", **(headers or {})})
            with OPENER.open(req, timeout=timeout) as r:
                return json.load(r)
        except HTTPError as e:
            if e.code == 429 and attempt < retries:
                after = e.headers.get("Retry-After") if e.headers else None
                wait = float(after) if after and after.replace(".", "", 1).isdigit() else 1 + attempt
                if backoff:
                    backoff.hold(wait)
                else:
                    time.sleep(min(wait, 10))
                continue
            if e.code == 404:
                return None
            raise
        except URLError as e:
            if attempt < retries and not isinstance(e.reason, Blocked):
                time.sleep(1)
                continue
            raise


def get_text(url, most, timeout=S.advanced.timeouts.http_seconds):
    """A text file (a channel list), refused (ValueError) once it's over [most] bytes. Errors never
    carry the address: it may be a household's secret."""
    req = Request(url, headers={"User-Agent": "nightcap-server/1.0"})
    with OPENER.open(req, timeout=timeout) as r:
        raw = r.read(most + 1)
    if len(raw) > most:
        raise ValueError(f"The list is over {most // (1024 * 1024)} MB")
    return raw.decode("utf-8", errors="replace")


TMDB_BACKOFF = Backoff(S.advanced.tmdb.most_wait_seconds)


def tmdb(path, **params):
    headers = {"accept": "application/json"}
    # v4 read-access tokens are JWTs; v3 keys go in the query string.
    if TMDB_API_KEY.startswith("eyJ"):
        headers["Authorization"] = f"Bearer {TMDB_API_KEY}"
    else:
        params["api_key"] = TMDB_API_KEY
    _count(path)
    return get_json(f"https://api.themoviedb.org/3{path}?{urlencode(params)}", headers, backoff=TMDB_BACKOFF,
                    retries=S.advanced.tmdb.retries)


# TMDB requests made, by kind (the path without its ids), for the logs and for measuring.
TMDB_CALLS = {}


def _count(path):
    kind = re.sub(r"/\d+", "/{id}", path)
    TMDB_CALLS[kind] = TMDB_CALLS.get(kind, 0) + 1


def cinemeta(ctype, imdb_id):
    meta = cached(f"cinemeta:{ctype}:{imdb_id}", lambda: (get_json(
        f"https://v3-cinemeta.strem.io/meta/{ctype}/{imdb_id}.json") or {}).get("meta") or {},
        ttl=S.advanced.cache.cinemeta_hours * 3600)
    return with_tmdb_episodes(meta) if ctype == "series" else meta


def with_tmdb_episodes(meta):
    """Cinemeta's episode list can lag a daily show by days, so a show's latest season gets TMDB's later episodes too, with their air dates
    (the dates decide when each counts as out). Only where the two clearly number that season alike:
    TMDB has every episode Cinemeta has, and dates Cinemeta's last one within a day of Cinemeta's own
    date (a finale TMDB splits in two, or seasons cut differently, fail that). Added in order, from the
    one after Cinemeta's last, stopping at the first TMDB hasn't dated. TMDB's season is kept as long
    as Cinemeta's list; a failed ask isn't kept, so it's tried again next time."""
    tmdb_id = meta.get("moviedb_id")
    eps = [v for v in meta.get("videos") or [] if (v.get("season") or 0) > 0 and v.get("episode")]
    if meta.get("type") != "series" or not tmdb_id or not eps:
        return meta
    season = max(v["season"] for v in eps)
    mine = {v["episode"]: v for v in eps if v["season"] == season}
    try:
        found = cached(f"tmdb-season:{tmdb_id}:{season}", lambda: tmdb(f"/tv/{tmdb_id}/season/{season}") or {},
                       ttl=S.advanced.cache.cinemeta_hours * 3600)
    except Exception as e:
        log.warning("TMDB episodes for %s unavailable: %s", meta.get("id"), e)
        return meta
    theirs = {e.get("episode_number"): e for e in found.get("episodes") or [] if e.get("episode_number")}
    last = max(mine)
    if not mine.keys() <= theirs.keys() or not _same_day(mine[last].get("released"), theirs[last].get("air_date")):
        return meta
    extra = []
    n = last + 1
    while (e := theirs.get(n)) and e.get("air_date"):
        extra.append({"id": f"{meta['id']}:{season}:{n}", "season": season, "episode": n, "number": n,
                      "name": e.get("name") or f"Episode {n}", "overview": e.get("overview") or "",
                      "released": f"{e['air_date']}T00:00:00.000Z"})
        n += 1
    return {**meta, "videos": (meta.get("videos") or []) + extra} if extra else meta


def _same_day(released, air_date):
    """Whether Cinemeta's date ("2026-11-11T00:00:00.000Z") and TMDB's ("2026-11-11") are within a day."""
    try:
        a = datetime.strptime((released or "")[:10], "%Y-%m-%d")
        b = datetime.strptime(air_date or "", "%Y-%m-%d")
    except ValueError:
        return False
    return abs((a - b).days) <= 1
