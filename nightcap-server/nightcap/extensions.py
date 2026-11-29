"""Extensions: optional plug-ins this server loads as it starts, from a GitHub repository's releases.

Off unless S.extensions.repo (NIGHTCAP_EXTENSIONS_REPO, "owner/repo") and GITHUB_TOKEN (read-only) are
both set. Then, as the server starts, the newest release holding extensions-<VERSION>.tar.gz (this
server's own version, see version.py) and its signature, extensions-<VERSION>.tar.gz.sig, is
downloaded. The signature (Ed25519, its 64 bytes, of signed(): the bundle with its name before it,
so one version's bundle isn't taken for another's) is checked against S.extensions.key
(NIGHTCAP_EXTENSIONS_KEY: the public key, its 32 bytes in base64) before anything in it is unpacked:
no key, or one that doesn't match, and nothing is loaded. The bundle is unpacked into a folder of
its own and each plug-in in it loaded. A plug-in is a Python file at the bundle's top (name.py, or a
folder name/ with an __init__.py), found by its name: get("name"). Its other files may sit next to it
(a name starting with _ isn't a plug-in). Each is loaded as a module of nightcap.extension_plugins,
so from name.py "from .. import http" reaches the server's own modules (from a folder's files:
"from ... import http"). Only a published release is used (not a draft or a pre-release), among the
newest 100.

The server waits for the first try at most S.advanced.timeouts.extensions_seconds, then starts
(with them or without). One that didn't load is tried again in the background, after
S.extensions.retry_first_minutes, then twice as long each time up to S.extensions.retry_most_minutes,
until it loads: a server that started before its network was up gets them once it is. Not when
trying again wouldn't change it (wrong settings, a signature that doesn't match, a signed bundle that
won't unpack or load): then not until the server starts again. Once loaded, they stay until the
server stops. While they're set up (expected()) but not loaded, what needs them keeps what it has
rather than go on without them; waiting() says whether they're still being tried.

The bundle may also hold files for the web and Samsung/LG apps, in its web/ folder: web/name.js is
served at /app/extensions/name.js (web_file) to a device of the server's, with a ticket it asked for
with its key (ticket(), ticket_ok()), for the apps to load as they run (none: 404; a name starting
with _ isn't served, it's for the others to use). The ticket is in the address, so this server's own
access log leaves out its query (api.py). On Cloud Run, Google's own request log may show a ticket
for its 5 minutes; only the server's owner can read that log.

Anything wrong (no network, no such file for this version, a signature that doesn't match, a bundle
that won't unpack, a plug-in that won't load) is one line in the log, and the server goes on without
it: never a crash, and the token never in a log. Nothing is kept on disk between starts: each start
downloads it again.
"""

import atexit
import base64
import hashlib
import hmac
import importlib
import io
import json
import logging
import os
import re
import shutil
import sys
import tarfile
import tempfile
import threading
import time
import types
import zlib
from urllib.error import HTTPError
from urllib.request import Request

from .appupdate import API, OPENER, _headers
from .config import GITHUB_TOKEN, S
from .version import VERSION

log = logging.getLogger(__name__)

PACKAGE = "nightcap.extension_plugins"
MAX_BYTES = 20 * 1024 * 1024         # the bundle, downloaded and unpacked (each)
MAX_FILES = 1000                      # files and folders in it
SIGNATURE_BYTES = 64                  # an Ed25519 signature
KEY_BYTES = 32                        # an Ed25519 public key
MIN_RETRY_SECONDS = 10                # the shortest wait before trying again
_REPO = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")

_loaded = {}                          # name: the plug-in's module
_folder = []                          # the loaded bundle's folder (removed when the server stops)
_trying = []                          # the Event that stops the loader still trying (none: none is)
_lock = threading.Lock()              # (a bundle is loaded, or all of it forgotten, at one time)
_PLAIN = (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE)


def get(name):
    """The plug-in [name] of the loaded extensions, or None."""
    return _loaded.get(name)


def expected():
    """Whether extensions are set up (a repository is set): what needs one that isn't loaded (yet, or
    at all: see the log) keeps what it has, rather than go on without it."""
    return bool(S.extensions.repo.strip())


def waiting():
    """Whether they're still being tried (see above): one that isn't loaded may yet be."""
    return bool(_trying)


def web_file(name):
    """The loaded bundle's web/[name].js (its path), or None."""
    folder = _folder[:1]
    if not folder or not _NAME.fullmatch(name) or name.startswith("_"):
        return None
    base = os.path.realpath(os.path.join(folder[0], "web"))
    found = os.path.realpath(os.path.join(base, name + ".js"))
    return found if found.startswith(base + os.sep) and os.path.isfile(found) else None


def _web_files(folder):
    """The names of the bundle's web/name.js files."""
    web = os.path.join(folder, "web")
    if not os.path.isdir(web):
        return []
    return sorted(f[:-3] for f in os.listdir(web)
                  if f.endswith(".js") and _NAME.fullmatch(f[:-3]) and not f.startswith("_")
                  and os.path.isfile(os.path.join(web, f)))


# ---------- Tickets for the web files ----------

def _ticket_secret():
    key = os.environ.get("SECRETS_KEY", "")
    return hmac.new(key.encode(), b"extension-ticket", hashlib.sha256).digest() if key else None


_UNTIL = re.compile(r"^[0-9]{1,12}$")
_MAC = re.compile(r"^[0-9a-f]{32}$")


def _mac(secret, until):
    return hmac.new(secret, f"web-file|{until}".encode(), hashlib.sha256).hexdigest()[:32]


def ticket(now=None):
    """A ticket to load the web files with (web_file), good for S.extensions.ticket_seconds: the time
    it ends and its signature (keyed to SECRETS_KEY, so any copy of the server takes it). None without
    SECRETS_KEY."""
    secret = _ticket_secret()
    if not secret:
        return None
    until = int(time.time() if now is None else now) + S.extensions.ticket_seconds
    return f"{until}.{_mac(secret, until)}"


def ticket_ok(given, now=None):
    """Whether [given] is a ticket this server gave (ticket()) that hasn't ended."""
    secret = _ticket_secret()
    until, _, mac = (given or "").partition(".")
    if not secret or not _UNTIL.fullmatch(until) or not _MAC.fullmatch(mac):
        return False
    if int(until) < (time.time() if now is None else now):
        return False
    return hmac.compare_digest(mac.encode(), _mac(secret, int(until)).encode())


# ---------- Loading them ----------

def asset_name(version=VERSION):
    return f"extensions-{version}.tar.gz"


def load(seconds=None):
    """Starts loading the extensions, if they're set up (see above), and waits for the first try at
    most [seconds] (unsaid: S.advanced.timeouts.extensions_seconds). Never raises."""
    _forget()
    repo = S.extensions.repo.strip()
    if not repo:
        return
    try:
        key = _key(repo)
    except _Skip as e:
        log.warning("Extensions not loaded: %s", e)
        return
    stop, tried = threading.Event(), threading.Event()
    with _lock:
        _trying.append(stop)
    threading.Thread(target=_keep_trying, args=(repo, key, stop, tried), name="extensions", daemon=True).start()
    seconds = S.advanced.timeouts.extensions_seconds if seconds is None else seconds
    if not tried.wait(seconds):
        log.warning("Extensions not loaded yet: GitHub didn't answer within %s s (the server starts without "
                    "them; they're loaded once it does)", seconds)


class _Skip(Exception):
    """Not loaded, for this reason (said in the log): tried again later."""


class _Passing(_Skip):
    """Not loaded because of this server, for now (its disk full, say): tried again later, even for a
    signed bundle."""


class _Final(_Skip):
    """Not loaded, and trying again wouldn't change it (until the server starts again): a signature
    that doesn't match, a signed bundle that won't unpack or load."""


def _key(repo):
    """The public key the bundle's signature is checked with, if the settings are right."""
    if not GITHUB_TOKEN:
        raise _Skip("GITHUB_TOKEN is missing: set it to a read-only token for the repository")
    if not _REPO.fullmatch(repo):
        raise _Skip("NIGHTCAP_EXTENSIONS_REPO isn't owner/repo: fix it")
    said = S.extensions.key.strip()
    if not said:
        raise _Skip("NIGHTCAP_EXTENSIONS_KEY is missing: set it to the public key the bundle is signed with")
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    except ImportError:
        raise _Skip("the cryptography library isn't installed")
    try:
        raw = base64.b64decode(said, validate=True)
        if len(raw) != KEY_BYTES:
            raise ValueError
        return Ed25519PublicKey.from_public_bytes(raw)
    except ValueError:
        raise _Skip(f"NIGHTCAP_EXTENSIONS_KEY isn't a valid key: set it to the Ed25519 public key ({KEY_BYTES} bytes, in base64)")


def _keep_trying(repo, key, stop, tried):
    """Tries to load them until they're loaded (or [stop]): again after a wait that doubles each time,
    unless trying again wouldn't change it (_Final)."""
    wait = _between(S.extensions.retry_first_minutes * 60)
    try:
        while not stop.is_set():
            try:
                _load(_fetch(repo, key), stop)
                _done(stop)
                return
            except _Final as e:
                if not stop.is_set():
                    log.warning("Extensions not loaded: %s", e)
                _done(stop)
                return
            except Exception as e:
                # (The kind only: an error's own words could hold an address.)
                if not stop.is_set():
                    log.warning("Extensions not loaded: %s (tried again in %s)",
                                e if isinstance(e, _Skip) else _said(e), _minutes(wait))
            finally:
                tried.set()
            if stop.wait(wait):
                return
            wait = _between(min(wait * 2, S.extensions.retry_most_minutes * 60))
    finally:
        _done(stop)


def _done(stop):
    """The loader that [stop] stops isn't trying any more (before load() hears of its try)."""
    try:
        _trying.remove(stop)
    except ValueError:
        pass


def _between(seconds):
    # (Never less than this: a setting of 0 would ask GitHub over and over.)
    return max(seconds, MIN_RETRY_SECONDS)


def _minutes(seconds):
    m = seconds / 60
    return f"{m:g} min" if m < 60 else f"{m / 60:g} h"


def _load(folder, stop):
    """The plug-ins of the bundle unpacked in [folder] loaded, and its web files served (unless [stop]
    was set meanwhile: the server is stopping, or loading them again)."""
    try:
        names, web = _plugins(folder), _web_files(folder)
        if not names and not web:
            raise _Final("the bundle has no plug-in and no web file")
    except BaseException as e:
        shutil.rmtree(folder, ignore_errors=True)
        if isinstance(e, _Skip) and not isinstance(e, _Final):
            # (Signed as it is: the same again would be refused again.)
            raise _Final(str(e)) from None
        raise
    with _lock:
        if stop.is_set():
            shutil.rmtree(folder, ignore_errors=True)
            return
        _package(folder)
        loaded, failed = {}, []
        try:
            for name in names:
                # (Whatever a plug-in raises as it's loaded, even SystemExit, leaves the server running. One that
                # never finishes loading, or ends the process itself, can't be guarded against: it's the owner's.)
                try:
                    loaded[name] = importlib.import_module(f"{PACKAGE}.{name}")
                except (Exception, SystemExit) as e:
                    failed.append(f"{name} ({type(e).__name__})")
        except BaseException:
            # (Anything else, KeyboardInterrupt say: none of it kept, its folder neither.)
            shutil.rmtree(folder, ignore_errors=True)
            _drop_modules()
            raise
        if not loaded and not web:
            shutil.rmtree(folder, ignore_errors=True)
            _drop_modules()
            raise _Final("no plug-in loaded: " + ", ".join(failed))
        _loaded.update(loaded)
        _folder.append(folder)
    if failed:
        log.warning("Extensions: not loaded: %s", ", ".join(failed))
    log.info("Extensions %s loaded: %s", VERSION, "; ".join(
        x for x in (", ".join(sorted(loaded)), ", ".join(f"web/{n}.js" for n in web)) if x))


def _forget():
    """No plug-in loaded (none being tried any more), and the last bundle's folder removed."""
    for stop in list(_trying):
        stop.set()
    # (Not waited for long: a plug-in that never finishes loading mustn't keep the server from stopping.)
    if not _lock.acquire(timeout=10):
        return
    try:
        _trying.clear()
        _loaded.clear()
        _drop_modules()
        while _folder:
            shutil.rmtree(_folder.pop(), ignore_errors=True)
    finally:
        _lock.release()


def _drop_modules():
    for name in [m for m in sys.modules if m == PACKAGE or m.startswith(PACKAGE + ".")]:
        del sys.modules[name]


atexit.register(_forget)


def _said(e):
    if isinstance(e, HTTPError):
        if e.code in (401, 403, 404):
            return f"GitHub answered {e.code}: check GITHUB_TOKEN can read NIGHTCAP_EXTENSIONS_REPO"
        return f"GitHub answered {e.code}"
    return type(e).__name__


def _fetch(repo, key):
    """The bundle downloaded, its signature checked, and unpacked (its folder)."""
    data, signature = _download(repo)
    _check(data, signature, key)
    try:
        return _unpack(data)
    except _Passing:
        raise
    except _Skip as e:
        # (Signed as it is: the same again would be refused again.)
        raise _Final(str(e)) from None


def signed(data, version=VERSION):
    """What the signature is of: the bundle with its name before it, so a bundle signed for one version
    isn't taken as another's."""
    return b"nightcap-extensions\n" + asset_name(version).encode() + b"\n" + data


def _check(data, signature, key):
    """Refuses a bundle whose signature isn't the key's (before anything in it is looked at)."""
    from cryptography.exceptions import InvalidSignature
    if len(signature) != SIGNATURE_BYTES:
        raise _Final("the bundle's signature isn't one")
    try:
        key.verify(signature, signed(data))
    except InvalidSignature:
        raise _Final("the bundle's signature doesn't match: check NIGHTCAP_EXTENSIONS_KEY is the key it was signed with")


def _download(repo):
    """The bundle for this version and its signature: from the newest published release (not a draft or
    a pre-release) holding the bundle, the signature from the same release."""
    wanted = asset_name()
    with _open(f"{API}/repos/{repo}/releases?per_page=100") as r:
        releases = json.loads(_read(r))
    found = [(rel.get("published_at") or "", a, rel) for rel in (releases if isinstance(releases, list) else [])
             if isinstance(rel, dict) and not rel.get("draft") and not rel.get("prerelease") and rel.get("published_at")
             for a in rel.get("assets") or [] if isinstance(a, dict) and a.get("name") == wanted and a.get("url")]
    if not found:
        raise _Skip(f"no {wanted} in {repo}'s releases")
    _, asset, release = max(found, key=lambda x: x[0])
    signed = [a for a in release.get("assets") or [] if isinstance(a, dict) and a.get("name") == wanted + ".sig" and a.get("url")]
    if not signed:
        raise _Skip(f"no {wanted}.sig next to {wanted}")
    urls = str(asset["url"]), str(signed[0]["url"])
    # (The token goes only to GitHub's API: a release naming another address isn't followed.)
    if not all(url.startswith(f"{API}/") for url in urls):
        raise _Skip("the release's file isn't on GitHub")
    with _open(urls[0], accept="application/octet-stream") as r:
        data = _read(r)
    if isinstance(asset.get("size"), int) and len(data) != asset["size"]:
        # (Cut short on the way: not the signed bundle, but the whole one may come next time.)
        raise _Skip("the download was cut short")
    with _open(urls[1], accept="application/octet-stream") as r:
        signature = _read(r, most=1024)
    if isinstance(signed[0].get("size"), int) and len(signature) != signed[0]["size"]:
        raise _Skip("the download was cut short")
    return data, signature


def _open(url, accept="application/vnd.github+json"):
    # (appupdate's connections: checked, the token with GitHub only, never sent on where a file redirects.)
    return OPENER.open(Request(url, headers=_headers(accept)), timeout=S.advanced.timeouts.extensions_seconds)


def _read(r, most=MAX_BYTES):
    data = r.read(most + 1)
    if len(data) > most:
        raise _Skip("the download is too big")
    return data


def _unpack(data):
    """The bundle unpacked into a new folder: plain files and folders only (no links, no sparse or other
    kinds of file), all inside it, at most
    MAX_FILES of them and MAX_BYTES in all (unzipped no further than that: a bundle that would unpack
    huge is stopped there)."""
    try:
        unzip = zlib.decompressobj(wbits=31)        # (gzip)
        tar = unzip.decompress(data, MAX_BYTES + 1)
        if len(tar) > MAX_BYTES or unzip.unconsumed_tail:
            raise _Skip("the bundle unpacks too big")
        # (All of it, and only it: a download cut short isn't a smaller bundle.)
        if not unzip.eof or unzip.unused_data:
            raise _Skip("the bundle isn't a whole .tar.gz")
        bundle = tarfile.open(fileobj=io.BytesIO(tar), mode="r:")
        with bundle:
            members = []
            for m in bundle:
                members.append(m)
                if len(members) > MAX_FILES:
                    raise _Skip("the bundle has too many files")
                parts = m.name.replace("\\", "/").split("/")
                if m.type not in _PLAIN or m.name.startswith("/") or ".." in parts:
                    raise _Skip("the bundle has a file that isn't plain or is outside it")
            folder = tempfile.mkdtemp(prefix="nightcap-extensions-")
            try:
                bundle.extractall(folder, members=members, filter="data")
            except BaseException as e:
                shutil.rmtree(folder, ignore_errors=True)
                if isinstance(e, (tarfile.TarError, ValueError)):
                    raise _Skip("the bundle has a file that isn't plain or is outside it")
                if isinstance(e, OSError):
                    raise _Passing(f"the bundle couldn't be unpacked here ({type(e).__name__})")
                raise
        return folder
    except (tarfile.TarError, zlib.error, EOFError, ValueError):
        raise _Skip("the bundle isn't a .tar.gz")


def _plugins(folder):
    """The plug-ins at the bundle's top: name.py, or a folder name/ with an __init__.py (not both)."""
    names = []
    for entry in os.listdir(folder):
        path = os.path.join(folder, entry)
        if entry.endswith(".py") and os.path.isfile(path):
            name = entry[:-3]
        elif os.path.isfile(os.path.join(path, "__init__.py")):
            name = entry
        else:
            continue
        if _NAME.fullmatch(name) and not name.startswith("_"):
            if name in names:
                raise _Skip(f"the bundle has {name} twice (a file and a folder)")
            names.append(name)
    return sorted(names)


def _package(folder):
    """nightcap.extension_plugins: a package whose modules are the bundle's files."""
    package = types.ModuleType(PACKAGE)
    package.__path__ = [folder]
    package.__package__ = PACKAGE
    sys.modules[PACKAGE] = package
