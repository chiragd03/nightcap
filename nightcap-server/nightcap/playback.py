"""The player's sources: streams and subtitles from the account's add-ons, ranked."""

import logging
import re
import threading
import unicodedata
from contextlib import contextmanager
from contextvars import ContextVar
import time
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from functools import lru_cache
from datetime import datetime, timedelta, timezone
from urllib.error import HTTPError, URLError

from guessit import guessit

from . import accounts, linkstate, playlinks, skips, sources, store
from . import cache
from .cache import cached
from .config import LOOKUP_BUDGET_S as LOOKUP_BUDGET, S
from .context import for_me, me
from .episodes import early, is_out, next_card, out_at, ready_key, sources_known
from .http import Blocked, cinemeta, get_json, is_plugin
from .languages import AUDIO_LANGUAGES
from .titles import film_releases, original_language, title_extras
from .watching import library_state

log = logging.getLogger(__name__)


# Once an episode is out by the clock (or, known only by its air date, from midday UTC of that day:
# episodes.early), one look at the add-ons says whether it can really be played: until then it
# doesn't count as new, and an early one found playable counts as out (a daily show's, hours before
# its air day ends in UTC).
# Building Home notes the episodes to look for (sources_due); the TV's refresh of Home looks
# (look_for_sources), at most every half hour per episode, for two days at most after it's out.

T = S.advanced.timeouts
SOURCES_FOR_DAYS = S.advanced.cache.new_episode_check_days
# An add-on's answer for a title with sources known to be it is kept this long (and "Look for more
# sources" remembered as long).
PLAY_TTL = S.advanced.cache.sources_minutes * 60
_checking = set()
_checking_lock = threading.Lock()


_due = ContextVar("sources_due", default=None)


@contextmanager
def sources_due():
    """While Home is built: collects the episodes whose sources should be looked for (yields the set)."""
    due = set()
    token = _due.set(due)
    try:
        yield due
    finally:
        _due.reset(token)


def look_for_sources(vid):
    """Are there sources for this new episode? Looks now (the list is kept for the player) and returns
    True if there are. Kept as "verified" when one is known to be it, "some" otherwise: an episode out
    by the clock counts as new with any (a daily show's files are often named by date, not episode),
    one found early on its air day only with a verified one (an add-on's unnamed links, "HD Server",
    turn up for any episode, even one that isn't out). One look at a time per episode: another one
    asking gets None."""
    with _checking_lock:
        if vid in _checking:
            return None
        _checking.add(vid)
    try:
        started = time.time()
        streams, _, _, _ = play_sources("series", vid, mode="look", background=True)
        ready = ("verified" if any(s["_verified"] for s in streams) else "some") if streams else False
        cache.put(ready_key(vid), ready, started)
        log.info("Sources for new episode %s: %d (%s)", vid, len(streams), ready or "none")
        return bool(ready)
    except Exception:
        log.exception("Looking for sources for %s", vid)
        return None
    finally:
        with _checking_lock:
            _checking.discard(vid)


def waiting_for_sources(v):
    """Whether an episode that's out by the clock, or may be out early on its air day (episodes.early),
    has no sources yet; looked for if not looked yet. Not after two days from when it's out."""
    if not v or not (is_out(v) or early(v)):
        return False
    out = datetime.strptime(out_at(v), "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)
    if datetime.now(timezone.utc) - out > timedelta(days=SOURCES_FOR_DAYS):
        return False
    # (Before it's out by the clock, only a verified source settles it: see episodes.sources_known.)
    known = sources_known(v["id"], early=out_at(v) > time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()))
    if known is None and _due.get() is not None:
        _due.get().add(v["id"])
    return not known



def account_addons():
    """The account's stream and subtitle add-ons: addresses from its secrets, manifests fetched, each
    {"transportUrl", "manifest", "kind": "stream" | "subtitle"}. Every stream add-on is the same as the
    next: none comes first. One whose manifest asks to be a last resort (a plugin: "lastResort") is only
    marked as that, and not fetched again. The list is kept an hour, or only a few minutes while an add-on
    is missing, so it comes back."""
    account = accounts.account_id()
    key = f"addons:{account}"
    hit = cache.get(key)
    if hit and time.time() - hit[0] < (ADDONS_KEPT_S if hit[1]["complete"] else ADDONS_MISSING_KEPT_S):
        return hit[1]["addons"]
    s = store.secrets(account)
    streams = [u for u in s["stream_urls"] if not u.endswith(sources.LAST_RESORT)]
    wanted = [(u, "subtitle") for u in s["subtitle_urls"]] + [(u, "stream") for u in streams]

    def load(item):
        url, kind = item
        try:
            return {"transportUrl": url, "manifest": get_json(url, retries=0, timeout=T.addon_manifest_seconds) or {},
                    "kind": kind}
        except Exception as e:
            log.warning("Add-on manifest unavailable from %s: %s", url.split("/")[2], e)
            return None
    found = [j.result() for j in [_manifest_pool.submit(load, item) for item in wanted]]
    addons = [a for a in found if a]
    for a in addons:
        if a["kind"] == "stream" and (a["manifest"].get("nightcap") or {}).get("lastResort"):
            a["lastResort"] = True
            sources.remember_last_resort(account, a["transportUrl"])
    addons += [{"transportUrl": u.removesuffix(sources.LAST_RESORT), "manifest": {}, "kind": "stream", "lastResort": True}
               for u in s["stream_urls"] if u.endswith(sources.LAST_RESORT)]
    cache.put(key, {"addons": addons, "complete": len(addons) == len(found)})
    return addons


def addon_serves(manifest, resource, ctype, vid):
    for r in manifest.get("resources", []):
        spec = r if isinstance(r, dict) else {}
        if (spec.get("name") or r) != resource:
            continue
        types = spec.get("types") or manifest.get("types") or []
        prefixes = spec.get("idPrefixes") or manifest.get("idPrefixes")
        return ctype in types and (not prefixes or any(vid.startswith(x) for x in prefixes))
    return False


# The household's add-on list (manifests read) is kept this long, or this long while one is missing.
ADDONS_KEPT_S = S.advanced.cache.addons_minutes * 60
ADDONS_MISSING_KEPT_S = S.advanced.cache.addons_missing_minutes * 60
# An add-on's answer with no verified stream (or this few to play: one that may not play) is asked for
# again after this; one with verified streams is kept PLAY_TTL. Counted from when it came.
UNSURE_TTL = S.advanced.cache.extras_only_minutes * 60
THIN_ANSWER = S.advanced.cache.thin_answer_streams
# An add-on's answer with nothing in it is kept only this long (a new episode's files may be in a moment later).
EMPTY_TTL = S.advanced.cache.empty_answer_seconds
THIN_RETRY_AFTER_S = T.thin_retry_seconds
# One ask of an add-on: at most this long (it answers in the background, see play_sources).
ADDON_ASK_S = T.addon_ask_seconds
# An add-on that failed isn't asked again for this long by Home's background look (a play asks again).
FAILED_S = T.addon_failed_seconds
# Subtitles are waited for at most this long after the streams are in (any later come with the next ask).
SUBTITLES_WAIT_S = T.subtitles_wait_seconds
# A file in the wanted language that could play, but not in the wanted quality: the others get this much
# longer to bring one in the quality too (the wanted language itself is waited for to PLAY_FALLBACK_S).
QUALITY_WAIT_S = T.quality_wait_seconds
# A play: answered as soon as a stream matches; with none by this, with the best found.
PLAY_FALLBACK_S = S.playback.play_fallback_seconds
POLL_WAIT_S = S.playback.poll_wait_seconds
# With nothing known to be the title by then, the plugins are asked alongside the add-ons.
PLUGINS_AFTER_S = T.plugins_after_seconds
# A plugin's search, with its service waking up (about 33 s and 9 s). It isn't asked with less than
# PLUGIN_MIN_S left. Its answers are kept like the add-ons': its links may not last much longer.
PLUGIN_S = T.plugin_seconds
PLUGIN_MIN_S = T.plugin_min_seconds
# The wait before asking a plugin once more (it was waking, or answered 429/503).
PLUGIN_RETRY_S = T.plugin_retry_seconds
PLUGIN_TTL = S.advanced.cache.plugin_minutes * 60
YOUTUBE_ID = re.compile(r"[A-Za-z0-9_-]{11}")


def playable(streams):
    """How many of an add-on's streams have something to play (some are just notes or links)."""
    return sum(1 for s in streams if isinstance(s, dict) and s.get("url"))


# The asks to add-ons: a play's, and Home's refresh's (their own, so a refresh never holds a play up).
_play_pool = ThreadPoolExecutor(max_workers=S.advanced.pools.addon_requests)
_background_pool = ThreadPoolExecutor(max_workers=S.advanced.pools.addon_requests)
_manifest_pool = ThreadPoolExecutor(max_workers=S.advanced.pools.addon_manifests)
_lookup_pool = ThreadPoolExecutor(max_workers=S.advanced.pools.source_lookups)  # lookups that wait on them (never the same pool)
# Where a play asks its plugins alongside its add-ons (plugin_streams uses _lookup_pool itself).
_more_pool = ThreadPoolExecutor(max_workers=S.advanced.pools.more_sources)

# Each add-on's answer for a title, by "addon:{account}:{its id}:{video}" (streams) or
# "addonsubs:{account}:{its id}:{video}" (subtitles): {"items", "sure", "at"}, in memory only (its links
# carry the add-on's keys). Kept PLAY_TTL when sure (a verified stream, or subtitles), else UNSURE_TTL,
# from when it came ("at"). An ask runs once at a time for a key, whoever asked: a play that needs it while
# it runs waits for the same one, and its answer is kept when it comes, even after the play has answered
# (a player asking again gets it: see wait_for_more).
_asks = {}
_failed = {}
_asks_lock = threading.Lock()
# Notified whenever an add-on's answer comes (or fails): a player's held ask looks again.
_arrived = threading.Condition()


def answer_key(kind, account, url, vid):
    return f"{'addon' if kind == 'stream' else 'addonsubs'}:{account}:{sources.addon_id(url)}:{vid}"


def _kept_answer(key):
    hit = cache.get(key)
    if hit is None:
        return None
    got = hit[1]
    ttl = PLAY_TTL if got.get("sure") else UNSURE_TTL if got.get("items") else EMPTY_TTL
    return got if time.time() - got.get("at", hit[0]) < ttl else None


def _ask(job):
    """One add-on's answer for one title: its items (streams parsed, with "addonIndex"), or None when it
    failed. Runs in a pool, with no profile: everything it needs is in [job]."""
    name, url, resource, vid, names, account, profile, index, home = (job[k] for k in (
        "name", "url", "resource", "vid", "names", "account", "profile", "index", "home"))
    key = "streams" if resource == "stream" else "subtitles"
    started = time.time()
    tries = 0
    while True:
        tries += 1
        left = ADDON_ASK_S - (time.time() - started)
        try:
            found = (get_json(url, retries=0, timeout=left) or {}).get(key) or []
            break
        except Exception as e:
            log.warning("%s %s from %s failed (try %d): %s", resource, vid, name, tries, e)
            # (Tried again only after a quick failure, a dropped connection: a slow answer won't be faster.)
            if tries > 1 or "timed out" in str(e) or ADDON_ASK_S - (time.time() - started) < 5:
                try:
                    store.record_failure(account, profile, vid, name,
                                         "lookup_timed_out" if "timed out" in str(e) else "lookup_failed", str(e))
                except Exception:
                    log.exception("Couldn't record the failure of %s", name)
                return None
    if not isinstance(found, list):
        return None
    if resource != "stream":
        return {"items": [(name, x) for x in found if isinstance(x, dict)], "sure": True}
    streams = _streams(found, name, vid, names, index, home)
    # An add-on sometimes answers before its own sources are in (one with just its one stream of a
    # dozen, not known to be this title): asked once more a moment later, the fuller answer kept. Not one
    # with AIOStreams' details, or a stream known to be it: that answer is likely all.
    if 1 <= len(streams) <= THIN_ANSWER and not any(s["_verified"] or s.get("checked") for s in streams) \
            and ADDON_ASK_S - (time.time() - started) > THIN_RETRY_AFTER_S + 5:
        time.sleep(THIN_RETRY_AFTER_S)
        try:
            again = (get_json(url, retries=0, timeout=ADDON_ASK_S - (time.time() - started)) or {}).get(key) or []
            more = _streams(again, name, vid, names, index, home) if isinstance(again, list) else []
            if len(more) > len(streams):
                streams = more
        except Exception as e:
            log.warning("Stream %s from %s, asked again, failed: %s", vid, name, e)
    return {"items": streams, "sure": any(s["_verified"] for s in streams)
            and (len(streams) > THIN_ANSWER or any(s.get("checked") for s in streams))}


def _streams(found, name, vid, names, index, home):
    """An add-on's answer's streams, parsed (any it can't read left out)."""
    streams = []
    for i, x in enumerate(found):
        try:
            if not isinstance(x, dict) or not re.match(r"https?://", str(x.get("url") or ""), re.I):
                continue
            s = parse_stream(name, x, i)
            # (Its link can carry the add-on's keys when it's on the add-on's own host, or goes through a
            # service: the server follows it. A file somewhere else is opened by the device itself.)
            if not s["direct"] and not s["service"] and not s.get("checked") and playlinks.host_of(s["url"]) != home:
                s["direct"] = True
            s["addonIndex"] = index
            s["_verified"] = is_verified(s, vid, names)
            streams.append(s)
        except Exception:
            log.exception("Couldn't read a stream from %s", name)
    return streams


def _done(key, started, future):
    try:
        if future.cancelled():
            # (A background ask a play replaced before it started: nothing to keep, nothing failed.)
            return
        try:
            got = future.result()
        except Exception:
            log.exception("Couldn't keep an add-on's answer")
            got = None
        if got is None:
            _failed[key] = time.time()
            if len(_failed) > 5000:
                for k in [k for k, at in _failed.items() if time.time() - at > FAILED_S]:
                    _failed.pop(k, None)
        else:
            _failed.pop(key, None)
            # (Nothing or a thin unsure answer too, for a while: a player asking again doesn't ask it again.)
            cache.put(key, {**got, "at": time.time()}, started)
    finally:
        with _asks_lock:
            if _asks.get(key) is future:
                del _asks[key]
        with _arrived:
            _arrived.notify_all()


def start_asks(resource, ctype, vid, names, background=False, kinds=("stream",), new=True):
    """Each add-on of [kinds] that serves [resource] for [vid]: [(its index, its kept answer or None,
    the future of its ask or None, its answer's key)], and how many were left out for having failed a
    moment ago (only Home's background look leaves them out). The asks start now, or are joined (see
    _asks): a play doesn't join a background ask that hasn't started yet (it would wait behind Home's
    refresh), it asks itself. [new] False: none started, only kept answers and asks running (a player
    asking again)."""
    account, profile = accounts.account_id(), me()
    out, skipped, started, dropped = [], 0, [], []
    for i, a in enumerate(a for a in account_addons() if a.get("kind") in kinds and not a.get("lastResort")):
        base = (a.get("transportUrl") or "").removesuffix("/manifest.json")
        # Add-ons running on the phone or PC (Local Files) can't be reached from here; the owner's
        # plugins, next to the server, can.
        if (re.match(r"^https?://(127\.|localhost)", base) and not is_plugin(base)) or not base.startswith("http"):
            continue
        if not addon_serves(a.get("manifest") or {}, resource, ctype, vid):
            continue
        key = answer_key(resource, account, a["transportUrl"], vid)
        with _asks_lock:
            kept = _kept_answer(key)
            if kept is not None:
                out.append((i, kept, None, key))
                continue
            future = _asks.get(key)
            if not new:
                if future is not None:
                    out.append((i, None, future, key))
                continue
            if background and time.time() - _failed.get(key, 0) < FAILED_S:
                skipped += 1
                continue
            if future is not None and not background and getattr(future, "background", False) \
                    and not future.running() and not future.done():
                # (Cancelled once the lock is let go: cancelling runs its callback, which takes the lock.)
                dropped.append(future)
                future = None
            if future is None:
                job = {"name": a["manifest"].get("name") or "?", "url": f"{base}/{resource}/{ctype}/{vid}.json",
                       "resource": resource, "vid": vid, "names": names, "account": account, "profile": profile,
                       "index": i, "home": playlinks.host_of(base)}
                future = (_background_pool if background else _play_pool).submit(_ask, job)
                future.background = background
                _asks[key] = future
                started.append((key, future, time.time()))
        out.append((i, None, future, key))
    # (Outside the lock: a future already done runs its callback at once, and that takes the lock.)
    for future in dropped:
        future.cancel()
    for key, future, at in started:
        future.add_done_callback(lambda f, key=key, at=at: _done(key, at, f))
    return out, skipped


def asking(account, vid):
    """How many add-ons (streams or subtitles) are still answering for [vid] (the household's)."""
    heads, tail = (f"addon:{account}:", f"addonsubs:{account}:"), f":{vid}"
    with _asks_lock:
        return sum(1 for k in _asks if k.startswith(heads) and k.endswith(tail))


def wait_for_more(vid, pending, seconds):
    """A player asking again, with [pending] add-ons still answering when it was last answered: held until
    one more has answered (or none is left), at most [seconds]."""
    account = accounts.account_id()
    until = time.time() + seconds
    with _arrived:
        while asking(account, vid) >= pending > 0 and time.time() < until:
            _arrived.wait(max(0.0, until - time.time()))


def gather(asks, until, enough=None, soon=None, also=None):
    """The items of [asks] (start_asks) in the add-ons' order, and how many asks were still running when
    it stopped: waited for until every ask has answered, [enough](items so far) says so, or [until] (a time).
    [soon]: [a test of the items so far, seconds, when it was first true (None until then: set here)]: once
    it's true, no more than that much longer. [also]: a future that ends the wait too when it's done (the
    plugins' ask)."""
    answers = {i: kept for i, kept, _, _ in asks if kept is not None}
    pending = {future: (i, key) for i, _, future, key in asks if future is not None}

    def items():
        return [x for i in sorted(answers) for x in answers[i]["items"]]
    while pending:
        # (A background ask a play took over before it started: the play's own is waited for instead.
        # Looked at each time round: a cancelled future isn't "done" for wait() until a worker reaches it.)
        for f in [f for f in pending if f.cancelled()]:
            i, key = pending.pop(f)
            with _asks_lock:
                instead = _asks.get(key)
            kept = _kept_answer(key)
            if kept is not None:
                answers[i] = kept
            elif instead is not None and instead is not f:
                pending[instead] = (i, key)
        if not pending or (enough and enough(items())) or (also is not None and also.done()):
            break
        if soon and soon[2] is None and soon[0](items()):
            soon[2] = time.time()
        if soon and soon[2] is not None:
            until = min(until, soon[2] + soon[1])
        done, _ = wait(list(pending) + ([also] if also is not None else []), timeout=max(0, until - time.time()),
                       return_when=FIRST_COMPLETED)
        if not done:
            break
        for f in done:
            if f is also:
                continue
            # (Taken over by a play: the next turn waits for the play's own, above.)
            if f.cancelled():
                continue
            i, key = pending.pop(f)
            try:
                got = f.result()
            except Exception:
                got = None
            if got is not None:
                answers[i] = got
    return items(), len(pending)


def first_match(text, table, default=None):
    return next((label for label, rx in table if re.search(rx, text, re.I)), default)


PIXEL_HEIGHTS = [("4K", r"2160p"), ("1080p", r"1080[pi]"), ("720p", r"720p"), ("480p", r"480p")]
RESOLUTIONS = PIXEL_HEIGHTS + [("4K", r"\b4k\b|\buhd\b")]
VIDEO_CODECS = [("AV1", r"\bav1\b"), ("HEVC", r"[xh]\.?265|hevc"), ("AVC", r"[xh]\.?264|\bavc\b"),
                ("VC-1", r"vc-?1"), ("MPEG-2", r"mpeg-?2")]
AUDIO_CODECS = [("Atmos", r"atmos"), ("TrueHD", r"truehd"), ("DTS-HD MA", r"dts-?hd[ .]?ma"), ("DTS:X", r"dts[-:. ]?x\b"),
                ("DTS", r"\bdts"), ("DD+", r"ddp|e-?ac-?3|dd\+"), ("DD", r"\bac-?3\b|\bdd[ .]?[25]|\bdd\b"),
                ("AAC", r"\baac"), ("FLAC", r"\bflac"), ("Opus", r"\bopus")]
SOURCES = [("CAM", r"\b(cam|hdcam|telesync|hdts|\bts\b|tc)\b"), ("Remux", r"remux"), ("Blu-ray", r"blu-?ray|bdrip|brrip"),
           ("WEB-DL", r"web-?dl"), ("WEBRip", r"webrip|\bweb\b"), ("HDTV", r"hdtv")]


FILENAME_LANGUAGES = [("hi", r"\bhindi\b|\bhin\b"), ("ta", r"\btamil\b|\btam\b"), ("te", r"\btelugu\b|\btel\b"),
                      ("en", r"\benglish\b|\beng\b")]


def stream_languages(filename):
    """Audio languages as two-letter codes, from the file name. (Never from how an add-on words its labels:
    a household's own AIOStreams can word them any way.)"""
    return [code for code, rx in FILENAME_LANGUAGES if re.search(rx, filename.replace(".", " "), re.I)]


# Language names as AIOStreams' stream details give them ("English", "Latino"), to two-letter codes.
# The ones that say how many there are ("Multi", "Dual Audio"), not which, are left out.
DETAIL_LANGUAGES = {"latino": "es", "malayalam": "ml", "kannada": "kn", "bengali": "bn", "punjabi": "pa",
                    "marathi": "mr", "urdu": "ur", "dutch": "nl", "swedish": "sv", "norwegian": "no", "danish": "da",
                    "finnish": "fi", "turkish": "tr", "greek": "el", "hebrew": "he", "thai": "th", "indonesian": "id",
                    "vietnamese": "vi", "romanian": "ro", "persian": "fa", "malay": "ms", "filipino": "tl",
                    "lithuanian": "lt", "latvian": "lv", "estonian": "et", "bulgarian": "bg", "croatian": "hr",
                    "serbian": "sr", "slovak": "sk", "slovenian": "sl", "catalan": "ca", "gujarati": "gu", "telugu": "te"}


def detail_languages(details):
    """Audio languages as two-letter codes from AIOStreams' stream details (streamData.parsedFile):
    its audio tracks when it read them from the file, else the languages it read from the name."""
    tracks = details.get("audioTracks") or []
    names = [t.get("lang") for t in tracks if t.get("lang")] or details.get("languages") or []
    codes = []
    for name in names:
        low = str(name).strip().lower()
        code = LANGUAGE_FOR_AUDIO.get(str(name).strip().title()) or DETAIL_LANGUAGES.get(low)
        if code and code not in codes:
            codes.append(code)
    return codes


def exact_size(size):
    """Whether [size] reads as a file's real byte count: a whole number, and not one a label's figure
    makes ("4.2 GB" = 4,200,000,000; "4.2 GiB" = 4,509,715,660), which two copies of different files
    can share."""
    if isinstance(size, bool) or not isinstance(size, (int, float)) or size <= 0 or size != int(size):
        return False
    for unit in (1e9, 2 ** 30, 1e6, 2 ** 20):
        for places in (0, 1, 2):
            if abs(size / unit * 10 ** places - round(size / unit * 10 ** places)) * unit / 10 ** places < 1:
                return False
    return True


# How add-ons without AIOStreams' details say in a stream's name that a service has the file ready or not:
# "[XX+]", "[XX⚡]" or "XX ⚡" ready; "[XX download]", "[XX⬇️]", "[XX⏳]" or "XX ⏳" not yet; XX (two or three
# letters in brackets, two or three capitals without) is the service, kept as its id so its limits are counted.
READY_MARK = re.compile(r"\[([A-Za-z]{2,3})(?:\+|\s*⚡)\uFE0F?\]|\b([A-Z]{2,3})\s*⚡")
NOT_READY_MARK = re.compile(r"\[([A-Za-z]{2,3})(?:\s+download|\s*⬇|\s*⏳)[^\]]*\]|\b([A-Z]{2,3})\s*[⏳⬇]")


def ready_mark(name):
    """(cached, service) as a stream's name marks it, or (None, None)."""
    for rx, ready in ((NOT_READY_MARK, False), (READY_MARK, True)):
        m = rx.search(name or "")
        if m:
            return ready, (m.group(1) or m.group(2)).lower()
    return None, None


def parse_stream(addon, s, order):
    """A stream reduced to what the player and its source list need. AIOStreams' stream details
    (streamData, from an AIOStreams of the household's own) give its languages,
    service, whether it's cached, its size and bitrate; without them they're read from its labels."""
    hints = s.get("behaviorHints") or {}
    data = s.get("streamData") if isinstance(s.get("streamData"), dict) else {}
    details = data.get("parsedFile") or {}
    # Some add-ons only give the file name in their description.
    filename = hints.get("filename") or next(iter(re.findall(
        r"[\w.()\[\]-]+\.(?:mkv|mp4|m4v|avi|ts)\b", (s.get("title") or s.get("description") or ""))), "")
    text = " ".join([filename, s.get("name") or "", s.get("title") or "", s.get("description") or ""])
    clean = re.sub(r"[._]", " ", text)
    hdr = []
    if re.search(r"\b(dv|dovi|dolby ?vision)\b", clean, re.I):
        hdr.append("DV")
    if re.search(r"hdr10\+|hdr10plus", clean, re.I):
        hdr.append("HDR10+")
    elif re.search(r"\bhdr(10)?\b", clean, re.I):
        hdr.append("HDR")
    size = hints.get("videoSize") or 0
    # The file's own byte count (an add-on's videoSize): watch parties match files by it. A size read
    # off a label ("4.2 GB"), or a round one that was (AIOStreams passes those on as videoSize too), isn't.
    exact = exact_size(size)
    if not size and (m := re.search(r"([\d.]+)\s*(GB|MB)", text)):
        size = float(m.group(1)) * (1e9 if m.group(2) == "GB" else 1e6)
    mbps = re.search(r"([\d.]+)\s*Mbps", text)
    group = re.search(r"-([A-Za-z0-9]+)(?:\.[a-z0-9]{2,4})?$", filename)
    service = hints.get("service")
    # (None: it didn't say.)
    cached = hints.get("cached")
    direct = bool(s.get("direct"))
    languages = stream_languages(filename)
    via = None
    if not data and cached is None:
        cached, marked = ready_mark(s.get("name"))
        service = service or marked
    if data:
        on = data.get("service") or {}
        # A plain web link (an add-on that serves files itself, not through a debrid service) plays
        # straight away, like a cached one.
        plain = data.get("type") == "http"
        service = on.get("id") or (None if plain else service)
        cached = bool(on.get("cached")) if on else (plain or cached)
        direct = direct or plain
        exact = exact and (not data.get("size") or data.get("size") == size)
        size = data.get("size") or size
        # The add-on behind it in AIOStreams.
        via = data["addon"].get("name") if isinstance(data.get("addon"), dict) else data.get("addon")
        found = detail_languages(details)
        if found or details.get("languages") is not None:
            languages = found + [c for c, rx in FILENAME_LANGUAGES
                                 if c not in found and re.search(rx, filename.replace(".", " "), re.I)]
    return {
        "url": s["url"], "addon": addon, "order": order, "filename": filename,
        # An HLS stream, for players that have to know: the address they get (a playback link) won't say.
        "hls": bool(re.search(r"\.m3u8($|\?)", s["url"], re.I)),
        # The file name is the most reliable; add-on labels sometimes say "4K" for upscales.
        "resolution": first_match(filename, PIXEL_HEIGHTS) or first_match(clean, RESOLUTIONS, ""),
        "hdr": hdr,
        "video": first_match(clean, VIDEO_CODECS), "audio": first_match(clean, AUDIO_CODECS),
        "source": first_match(clean, SOURCES), "size": int(size), "sizeExact": exact and float(size) == float(int(size)),
        "mbps": round(details["bitrate"] / 1e6, 1) if details.get("bitrate") else float(mbps.group(1)) if mbps else None,
        "group": group.group(1) if group else None,
        "cached": cached, "service": service,
        "via": via if via != addon else None,
        "threeD": bool(re.search(r"\b3d\b|\bhsbs\b|\bhou\b", clean, re.I)),
        "bingeGroup": hints.get("bingeGroup"), "direct": direct,
        # (With AIOStreams' details: it went by the title's id and checked the file is this title.)
        "checked": bool(data),
        # AIOStreams' stream type and the file's hash (when it gives one): part of the file's key.
        "kind": data.get("type") if data else None,
        "infoHash": (data.get("torrent") or {}).get("infoHash") if isinstance(data.get("torrent"), dict) else s.get("infoHash"),
        "languages": languages,
        # Which season and episode AIOStreams read the file as (episode_marks).
        **({"fileEpisode": [details.get("seasons"), details.get("episodes")]}
           if details.get("seasons") and details.get("episodes") else {}),
    }


QUALITY_STEPS = {"480p": 1, "720p": 2, "1080p": 3, "4K": 4}


def resolution_score(resolution, quality):
    """The picture's part of a stream's score. With a chosen quality ("1080p"), that one wins, then
    the next one up, then the next one down; "best" (or none) means the sharpest."""
    if quality not in QUALITY_STEPS:
        return {"4K": 40, "1080p": 30, "720p": 12, "480p": 0}.get(resolution, 5)
    have = QUALITY_STEPS.get(resolution)
    if have is None:
        return 5
    gap = have - QUALITY_STEPS[quality]
    return {0: 40, 1: 28, -1: 24, 2: 14, -2: 12}.get(gap, 5)


def stream_score(s, prefs=None):
    """Higher is better for a 4K HDR TV on the home network, then
    the profile's choices: its quality, and versions in its audio language first (dubbed ones too)."""
    prefs = prefs or {}
    score = resolution_score(s["resolution"], prefs.get("quality"))
    # Language beats a step of quality: a 1080p Hindi version wins over a 4K English one.
    # Releases often list no language at all; those are nearly always in the original language.
    langs = s["languages"] or [prefs.get("original") or "en"]
    if prefs.get("language") and prefs["language"] in langs:
        score += 30
    score += {"Remux": 2, "Blu-ray": 4, "WEB-DL": 5, "WEBRip": 2, "HDTV": -4, "CAM": -200}.get(s["source"], 0)
    if "HDR" in s["hdr"] or "HDR10+" in s["hdr"]:
        score += 5
    # Dolby Vision without an HDR10 base layer shows wrong colours outside Dolby's own players.
    elif "DV" in s["hdr"]:
        score -= 25
    score += {"AV1": -20, "VC-1": -8, "MPEG-2": -8}.get(s["video"], 0)
    if s["mbps"] and s["mbps"] > 45:
        score -= 12
    elif s["mbps"] and s["mbps"] > 30:
        score -= 4
    if s["threeD"]:
        score -= 100
    if s["cached"] is False:
        score -= 60
    # Free hosts' files have more dead links than a service's: at the same quality, one through a service (or
    # with AIOStreams' details) goes first.
    if not s.get("service") and not s.get("checked"):
        score -= 3
    return score - s["order"] * 0.01


LANGUAGE_CODES = {"en": "English", "hi": "Hindi", "ta": "Tamil", "te": "Telugu", "es": "Spanish", "fr": "French",
                  "de": "German", "it": "Italian", "ja": "Japanese", "ko": "Korean", "ru": "Russian", "pt": "Portuguese",
                  "uk": "Ukrainian", "pl": "Polish", "cs": "Czech", "hu": "Hungarian", "zh": "Chinese", "ar": "Arabic",
                  # Every language a profile can pick for its audio is one (or picking it would do nothing).
                  **{code: name for code, _, name, _ in AUDIO_LANGUAGES}}


# The TV stores the audio language by name ("Hindi"); streams list two-letter codes.
LANGUAGE_FOR_AUDIO = {name: code for code, name in LANGUAGE_CODES.items()}


def stream_label(s):
    # Only worth saying when it isn't plain English.
    langs = " + ".join(LANGUAGE_CODES.get(x, x.upper()) for x in s["languages"]) if s["languages"] != ["en"] else None
    return "  ·  ".join(x for x in [s["resolution"], *s["hdr"], s["source"], s["video"], s["audio"], langs,
                                    f"{s['size'] / 1e9:.1f} GB" if s["size"] else None] if x)


LANGUAGES = {"eng": "English", "hin": "Hindi", "spa": "Spanish", "fre": "French", "fra": "French", "ger": "German",
             "deu": "German", "ita": "Italian", "por": "Portuguese", "pob": "Portuguese (Brazil)", "jpn": "Japanese",
             "kor": "Korean", "chi": "Chinese", "zho": "Chinese", "ara": "Arabic", "rus": "Russian", "dut": "Dutch",
             "nld": "Dutch", "swe": "Swedish", "nor": "Norwegian", "dan": "Danish", "fin": "Finnish", "pol": "Polish",
             "tur": "Turkish", "gre": "Greek", "ell": "Greek", "heb": "Hebrew", "tha": "Thai", "ind": "Indonesian",
             "tam": "Tamil", "tel": "Telugu", "pan": "Punjabi", "urd": "Urdu", "ben": "Bengali", "mal": "Malayalam"}
LANG_ALIASES = {"en": "eng", "hi": "hin", "es": "spa", "fr": "fre", "de": "ger", "it": "ita", "pt": "por",
                "ja": "jpn", "ko": "kor", "zh": "chi", "ar": "ara", "ru": "rus", "nl": "dut", "fra": "fre",
                "deu": "ger", "zho": "chi", "nld": "dut", "ell": "gre"}


def release_tokens(name):
    return {t for t in re.split(r"[^a-z0-9]+", (name or "").lower()) if len(t) > 2} - {"the", "and", "mkv", "mp4", "srt"}


def parse_subtitles(found, filename):
    """Subtitles grouped by language, best match for the chosen file first within each."""
    target = release_tokens(filename)
    seen, out = set(), []
    for addon, s in found:
        if not s.get("url") or s["url"] in seen:
            continue
        seen.add(s["url"])
        code = (s.get("lang") or "und").lower()
        code = LANG_ALIASES.get(code, code)
        release = s.get("title") or s.get("subtitleFileName") or s.get("movieReleaseName") or ""
        out.append({"url": s["url"], "lang": code, "language": LANGUAGES.get(code, code.upper()),
                    "release": release, "addon": addon, "match": len(target & release_tokens(release))})
    out.sort(key=lambda x: (x["language"] != "English", x["language"], -x["match"]))
    for x in out:
        del x["match"]
    return out


def could_play(s, account):
    """Whether a stream could do for the play by itself: known to be this title, not said to be not
    downloaded yet, not a cam copy or 3D, and not on a service that's refusing or busy right now."""
    if not s.get("_verified") or s.get("cached") is False or s["source"] == "CAM" or s["threeD"]:
        return False
    service = s.get("service")
    return not (service and (linkstate.refused(account, service, s.get("kind")) or linkstate.busy_until(account, service, s.get("kind"))))


def matches(s, account, prefs, want, binge):
    """Whether a stream is what the viewer wants, so nothing more is waited for: it could do, and has the
    wanted audio language (the one picked in the player, else the profile's; none wanted: any) and the
    profile's quality (its chosen one; "best" or none: 1080p or 4K); or, through a season, the previous
    episode's release (its binge group: the player sends it only when that one matched)."""
    if not could_play(s, account):
        return False
    language = want or prefs.get("language")
    # (Through a season: the previous episode's release, when it's in the wanted language too.)
    if binge and s.get("bingeGroup") == binge and (not language or meets_want(s, language, prefs.get("original"))):
        return True
    if language and not meets_want(s, language, prefs.get("original")):
        return False
    quality = prefs.get("quality")
    return s["resolution"] == quality if quality in QUALITY_STEPS else s["resolution"] in ("4K", "1080p")


def same_file(s):
    """What makes two add-ons' streams the same file: its torrent and name, else its name and exact size."""
    name = (s.get("filename") or "").lower()
    if not name:
        return None
    if s.get("infoHash"):
        return ("ih", str(s["infoHash"]).lower(), name, s.get("service"))
    return ("size", name, s["size"], s.get("service")) if s.get("sizeExact") else None


def play_sources(ctype, vid, prefs=None, want=None, binge=None, mode="play", has_plugins=False, background=False):
    """Every stream add-on's streams (parsed, in the add-ons' order, the same file from two add-ons once),
    the subtitles ([(add-on, subtitle)]), how many stream add-ons are still answering, and the plugins'
    ask when one was started ([streams], a Future, or None). Every add-on is asked at once (or its kept
    answer used, see start_asks); those still answering go on in the background. [mode]:
    - "play": answered as soon as one stream matches the viewer's wish (matches), else at
      PLAY_FALLBACK_S, else once all have answered; the plugins are asked alongside once nothing is known
      to be the title by PLUGINS_AFTER_S;
    - "all" (a watch party's check and its player: every file this home has, the rest as the room asks
      again): answered at the first stream known to be the title (not only at a match), else as "play";
    - "everything" (Look for more sources): every add-on to the end of the budget, and the plugins;
    - "again" (a player asking again): none asked, what's in by now;
    - "look" (Home's look for a new episode's sources): answered at the first stream known to be it.
    Subtitles: what's in when the streams answer (the subtitle add-ons are asked at once with them; any
    later ones come with the player's next ask)."""
    started = time.time()
    prefs = prefs or {}
    names = title_names(ctype, vid)
    account = str(accounts.account_id())
    new = mode != "again"
    subs, _ = start_asks("subtitles", ctype, vid, names, background, kinds=("subtitle", "stream"), new=new)
    asks, skipped = start_asks("stream", ctype, vid, names, background, new=new)
    plugins = None
    if mode == "everything":
        found, left = gather(asks, started + LOOKUP_BUDGET)
    elif mode == "again":
        found, left = gather(asks, started)
    else:
        # (A watch party's check, and Home's look: at the first stream known to be it, the rest asked again for.)
        enough = (lambda ss: any(matches(s, account, prefs, want, binge) for s in ss)) if mode == "play" else \
            (lambda ss: any(s["_verified"] for s in ss))
        # (A file in the wanted language that could play, but not in the quality: the others get only
        # QUALITY_WAIT_S more; the wanted language itself is waited for to the fallback.)
        language = want or prefs.get("language")
        soon = [lambda ss: any(could_play(s, account) and (not language or meets_want(s, language, prefs.get("original")))
                               for s in ss), QUALITY_WAIT_S, None] if mode == "play" else None
        found, left = gather(asks, min(started + PLUGINS_AFTER_S, started + PLAY_FALLBACK_S) if has_plugins else
                             started + PLAY_FALLBACK_S, enough, soon)
        if has_plugins and left and not (enough and enough(found)) and not any(s["_verified"] for s in found):
            at = time.time()
            plugins = _more_pool.submit(for_me(plugin_streams), ctype, vid, at)
            plugins.asked_at = at
            # (Until the plugins have answered: a stuck add-on doesn't hold their answer up.)
            found, left = gather(asks, min(started + PLAY_FALLBACK_S, at + PLUGIN_S), enough, soon, also=plugins)
        elif has_plugins and not (enough and enough(found)) and not any(s["_verified"] for s in found):
            # (Every add-on answered, none with a file known to be it: the plugins now.)
            at = time.time()
            plugins = _more_pool.submit(for_me(plugin_streams), ctype, vid, at)
            plugins.asked_at = at
        elif has_plugins and left and not (enough and enough(found)):
            # (Past the plugins' time with something known to be it: on to the fallback, or to the end of the
            # wanted language's short wait for its quality.)
            found, left = gather(asks, started + PLAY_FALLBACK_S, enough, soon)
    found_subs, subs_left = gather(subs, time.time() + (0 if mode == "again" else SUBTITLES_WAIT_S))
    # (The same file from two add-ons once: the one that could play, then with AIOStreams' details, then
    # the add-ons' order. One add-on's own copies, each through another service, all stay.)
    streams, seen = [], {}
    for s in found:
        same = same_file(s)
        at = seen.get(same) if same is not None else None
        if at is None or streams[at]["addonIndex"] == s["addonIndex"]:
            if same is not None and at is None:
                seen[same] = len(streams)
            streams.append(s)
        elif (could_play(s, account), bool(s.get("checked"))) > (could_play(streams[at], account), bool(streams[at].get("checked"))):
            streams[at] = s
    return streams, found_subs, left + skipped + subs_left, plugins


def pick_reasons(streams, prefs, binge=None):
    """Why the first stream is the one tried first, in a few words for the loading screen
    ("Hindi audio, your setting", "no 4K found")."""
    if not streams:
        return []
    top, out = streams[0], []
    if binge and top.get("bingeGroup") == binge:
        out.append("same version as the last episode")
    if want := prefs.get("language"):
        name = LANGUAGE_CODES.get(want, want)
        langs = top["languages"] or [prefs.get("original") or "en"]
        have = " + ".join(LANGUAGE_CODES.get(x, x.upper()) for x in langs)
        out.append(f"{name} audio, your setting" if want in langs else f"{have} audio (no {name} version)")
    quality = prefs.get("quality")
    if quality in QUALITY_STEPS:
        out.append(f"{quality}, your setting" if top["resolution"] == quality else
                   f"{top['resolution'] or 'best'} (no {quality} found)" if not any(s["resolution"] == quality for s in streams)
                   else top["resolution"] or "")
    elif top["resolution"]:
        sharpest = max(QUALITY_STEPS.get(s["resolution"], 0) for s in streams)
        out.append(f"{top['resolution']}, the sharpest" if QUALITY_STEPS.get(top["resolution"], 0) == sharpest else top["resolution"])
    return [x for x in out if x]


def words(text):
    """[text]'s words, lower case, for comparing a title with a file name. An apostrophe joins rather
    than splits ("India's" and "Indias" are both "indias"), as file names usually leave it out."""
    text = unicodedata.normalize("NFKD", text or "").encode("ascii", "ignore").decode()
    text = re.sub(r"['’`´]", "", text.lower()).replace("&", " and ")
    return " ".join(re.sub(r"[^a-z0-9]+", " ", text).split())


def other_title(filename, names):
    """Whether a file name seems to be for another title: it names something else first
    ("Ancient.Civilizations.S02E04.Rise.and.Fall" for Rise and Fall). Site tags in front
    ("[Site.to]", "www.site.com -") are ignored; no file name or no title name: not suspect."""
    names = [n for n in names or [] if len(words(n)) >= 2]
    if not filename or not names:
        return False
    name = re.sub(r"^(\s*(\[[^\]]*\]|\([^)]*\)|www\.\S+|\S+\.(com|org|net|to|in|me|cc)\b)\s*-?\s*)+", "", filename, flags=re.I)
    have = words(name)
    return not any(have.startswith(words(n)) for n in names)


# Which episode a file is: AIOStreams' own reading of its name when it gives one (parsedFile), else
# guessit's (a library made for reading file names, tested on a great many). Neither is ours to get wrong:
# hand-made patterns read "S02E05.720p" as episodes 5 to 720. The rules guessit needn't run are left
# out (it's then about 10 ms a name, and each name is read once). A bare number stays a number: by
# default guessit splits "One.Piece.1071" into season 10, episode 71 (an anime's episodes are often
# counted from the first); kept whole, it has no season, so it names no episode here.
GUESSIT = {"type": "episode", "episode_prefer_number": True, "excludes": [
    "language", "subtitle_language", "country", "release_group", "website", "streaming_service", "audio_codec",
    "audio_channels", "audio_profile", "video_codec", "video_profile", "color_depth", "container", "mimetype",
    "edition", "crc32", "uuid", "size", "bonus", "cd", "part", "disc", "film", "proper_count", "aspect_ratio",
    "bit_rate", "audio_bit_rate", "video_bit_rate", "frame_rate", "other"]}


def as_marks(seasons, episodes):
    """((seasons), (episodes)) from a reading's season and episode (a number or a list), or None unless
    there are both: an episode without a season ("HD Server 3" is read as episode 3) says nothing."""
    def numbers(x):
        return tuple(n for n in (x if isinstance(x, (list, tuple)) else [x]) if isinstance(n, int) and not isinstance(n, bool))
    s, e = numbers(seasons), numbers(episodes)
    return (s, e) if s and e else None


@lru_cache(maxsize=8192)
def guessed_episode(filename):
    try:
        g = guessit(filename, GUESSIT)
    except Exception:
        log.warning("Couldn't read a file name's episode")
        return None
    return as_marks(g.get("season"), g.get("episode"))


def episode_marks(s):
    """The seasons and episodes a source's file says it is, or None if it doesn't say both."""
    said = s.get("fileEpisode")
    return as_marks(*said) if said else guessed_episode(s.get("filename") or "")


def other_episode(s, vid):
    """The episode a source's file says it is, as "S2 E12", when that's not [vid]'s; None for one that
    names no episode, or this one (a two-episode file with it too)."""
    parts = vid.split(":")
    marks = episode_marks(s) if len(parts) == 3 else None
    if not marks or (int(parts[1]) in marks[0] and int(parts[2]) in marks[1]):
        return None
    return f"S{marks[0][0]} E{marks[1][0]}"


def title_names(ctype, vid):
    """The names a title goes by here, to compare file names with: TMDB's, Cinemeta's and its own
    language's ("La casa de papel")."""
    imdb_id = vid.split(":")[0]
    known = store.title(imdb_id) or {}
    try:
        original = title_extras(imdb_id, ctype).get("originalName")
    except Exception:
        original = None
    return list(dict.fromkeys(n for n in (known.get("name"), cinemeta(ctype, imdb_id).get("name"), original) if n))


def is_verified(s, vid, names):
    """Whether a stream is known to be this film or episode, so it can be played by itself: a plugin says
    so (it goes by the title's id and the exact episode); otherwise its file name has to. An episode's
    must give this season and episode, and a film's must be there at all. A stream with AIOStreams' details
    was checked by it; any other's file name is compared with the title's names here (when they're known).
    "HD Server 3" says nothing: unverified."""
    if s.get("plugin"):
        return bool(s.get("verified"))
    if s.get("otherLength"):
        return False
    name = s["filename"]
    if not name or (not s.get("checked") and other_title(name, names)):
        return False
    parts = vid.split(":")
    if len(parts) != 3:
        return True
    marks = episode_marks(s)
    return bool(marks) and int(parts[1]) in marks[0] and int(parts[2]) in marks[1]


# A file that runs far from the title's length is another title, a sample or a stub. The right file
# runs close to the film's runtime (extended cuts too); another film of the same name, a sample or a
# stub runs far shorter. A show's runtime is its usual episode's, so its episodes are let run further from it.
FILM_LENGTH = (0.8, 1.3)
EPISODE_LENGTH = (0.5, 2.0)
# The first few a play would try are read, all at once; once more if some were off.
LENGTH_CHECKED = 4
LENGTH_ROUNDS = 2
LENGTH_CHECK_S = S.advanced.timeouts.length_check_seconds
# What a file was found to run, by its link: a play asked again (a reconnect) doesn't read it again.
LENGTH_KEPT_S = 6 * 3600
# One that couldn't be read is tried again after this (it may only have been busy).
LENGTH_FAILED_S = 120
_lengths = {}
_lengths_lock = threading.Lock()
_length_pool = ThreadPoolExecutor(LENGTH_CHECKED * 2, thread_name_prefix="lengths")


def title_runtime(ctype, vid, known):
    """How long the title runs, in seconds (a film; a show's usual episode), or None."""
    if known.get("runtime_min"):
        return known["runtime_min"] * 60
    m = re.search(r"\d+", str(cinemeta(ctype, vid.split(":")[0]).get("runtime") or ""))
    return int(m.group()) * 60 if m and int(m.group()) else None


def file_seconds(s):
    """How long a source's file runs, read from its header (filetracks.py), or None."""
    return file_header(s)["seconds"]


def file_header(s, account=None, vid=None):
    """What a source's file says about itself (filetracks.file_info: its audio tracks' languages, in
    order, and how long it runs), read once and kept a while; each None when it couldn't be read.
    [account]: the household it's read for (taken on the request's thread: the reads run in a pool
    with no profile), so it's kept by the file's key under that household (the add-on's link changes on
    every lookup) and counted within its debrid service's limits. A read that worked is kept
    LENGTH_KEPT_S; one that failed, a couple of minutes; a file still being prepared, not at all; and
    none is tried while the household's service is limiting it. A file of [vid] that turns out gone is
    written down (playlinks._sighting)."""
    from . import filetracks  # (It uses this module's language tables.)
    key = (account, playlinks.stream_key(s)) if account else s["url"]
    hit = _lengths.get(key)
    if hit and time.time() - hit[0] < hit[2]:
        return hit[1]
    follow = playlinks.Follow(account, s.get("service"), s.get("kind"), playlinks.stream_key(s), s.get("addon"),
                              guess=True) if account else None
    if follow and follow.service and not s.get("direct"):
        if (linkstate.busy_until(account, follow.service, follow.kind) or linkstate.refused(account, follow.service, follow.kind)
                or linkstate.count(account, follow.service, follow.kind, guess=True)):
            return dict(filetracks.NOTHING)
    kept = LENGTH_KEPT_S
    try:
        info = filetracks.file_info(playlinks.file_reader(s["url"], bool(s.get("direct")), LENGTH_CHECK_S, follow))
    except playlinks.Preparing:
        return dict(filetracks.NOTHING)
    except playlinks.Gone:
        if follow and not s.get("direct"):
            playlinks._sighting(account, vid, {"c": 0 if s.get("cached") is False else 1, "s": follow.service,
                                               "a": s.get("addon"), "k": follow.key})
        info, kept = dict(filetracks.NOTHING), LENGTH_FAILED_S
    except playlinks.Unavailable:
        info, kept = dict(filetracks.NOTHING), LENGTH_FAILED_S
    except Exception:
        log.exception("Couldn't read a file's header")
        info, kept = dict(filetracks.NOTHING), LENGTH_FAILED_S
    with _lengths_lock:
        _lengths[key] = (time.time(), info, kept)
        if len(_lengths) > 5000:
            for k in [k for k, (at, _, ttl) in _lengths.items() if time.time() - at >= ttl]:
                _lengths.pop(k, None)
    return info


def how_long(seconds):
    m = round(seconds / 60)
    return f"{round(seconds)} s" if seconds < 90 else f"{m} min" if m < 60 else f"{m // 60} h {m % 60:02d} min"


def check_lengths(streams, runtime, episode, rank, vid=None):
    """[streams] in the order they'd be tried ([rank] sorts them), with the first few a play would try
    by itself read for how long they run; one far from [runtime] is marked (otherLength, what it runs),
    and so goes last and is never tried by itself. One that couldn't be read is left as it was."""
    if not runtime:
        return streams
    low, high = EPISODE_LENGTH if episode else FILM_LENGTH
    checked, off, heard = set(), 0, False
    # (The household, taken here: the reads run in a pool with no profile.)
    try:
        account = str(accounts.account_id())
    except Exception:
        account = None
    for _ in range(LENGTH_ROUNDS):
        # (Verified ones only, as rank placed them (_tier): the others aren't tried first anyway. Only one
        # a service says is ready, or one no service is behind: any other's link could start a download.)
        # (A source with no address, as a plugin's YouTube video, has no file to read: it's left out.)
        batch = [s for s in streams if s.get("url") and s["url"] not in checked and s.get("_tier", 0) <= 1
                 and (s.get("cached") is True or (s.get("cached") is None and not s.get("service")))][:LENGTH_CHECKED]
        if not batch:
            break
        futures = {_length_pool.submit(file_header, s, account, vid): s for s in batch}
        done, _ = wait(futures, timeout=LENGTH_CHECK_S + 1)
        checked.update(s["url"] for s in batch)
        found = 0
        for f in done:
            info, s = f.result(), futures[f]
            seconds = info["seconds"]
            # (Its audio tracks' languages, in order, come with it: the player opens it in the wanted one.)
            if info["audio"]:
                s["fileAudio"] = info["audio"]
                heard = True
            # (How long it runs, for a watch party: homes with copies that run as long have the same cut.)
            if seconds:
                s["seconds"] = round(seconds)
            if seconds and not low <= seconds / runtime <= high:
                s["otherLength"] = f"Runs {how_long(seconds)}, not {how_long(runtime)}"
                found += 1
        off += found
        if not found:
            break
        streams = rank(streams)
    # (A file's own header saying its languages can move it: the wanted language first.)
    if heard:
        streams = rank(streams)
    if off:
        log.info("Lengths: %d of %d read run far from %s", off, len(checked), how_long(runtime))
    return streams


# The player's words when every source found seems to be another title's or episode's file.
NOTHING_YET = "No sources found for this one yet. Try again later."


def source_tier(s, vid, names):
    """The order sources are tried in, lowest first: verified ones the server follows, verified files the
    device opens itself (a free host's), a plugin's, the ones that can't be verified (another title's
    name, or none), and last one that says it's another episode or runs far from the title's length. A
    wrong episode is worse than a wait."""
    if s.get("plugin"):
        return 2 if s.get("verified") else 3
    if s.get("otherLength"):
        return 4
    if not s.get("checked") and (other_episode(s, vid) or other_title(s["filename"], names)):
        return 4
    if not is_verified(s, vid, names):
        return 3
    return 1 if s.get("direct") else 0


def youtube_id(s):
    """The YouTube video a plugin's stream is, when it has no address of its own (Stremio's ytId). The apps
    play it themselves, so it's only taken when it's the shape of a video's id."""
    yt = s.get("ytId")
    return yt if not s.get("url") and isinstance(yt, str) and YOUTUBE_ID.fullmatch(yt) else None


def plugin_stream(addon, s, order):
    """A plugin's stream, parsed like an add-on's, with what it says of itself. It has no file name, so it
    goes by the plugin's: what the source lists show for one with nothing else to say. A YouTube video has
    "youtube" (its id) in place of "url", and its description is the uploader's title, not a release's:
    "4K" or "CAM" in it says nothing, so it isn't read."""
    says = s.get("nightcap") or {}
    hints = {**(s.get("behaviorHints") or {}), "cached": True}
    yt = youtube_id(s)
    video = {"url": "", "title": "", "description": ""} if yt else {}
    # (Named after the plugin, not a file: never matched across households by size.)
    out = {**parse_stream(addon, {**s, **video, "direct": True, "behaviorHints": hints}, order), "filename": addon, "plugin": True, "sizeExact": False, "hls": says.get("type") == "hls",
           "verified": bool(says.get("verified")), "browser": bool(says.get("browser")), "lengthS": says.get("lengthS")}
    if yt:
        del out["url"]
        out["youtube"] = yt
    return out


def worth_retrying(e):
    """A plugin's failure that a moment's wait may get past: 429, 503, or a connection that didn't
    connect or dropped. Not another 4xx, nor running out of time (that wait was the play's)."""
    if isinstance(e, HTTPError):
        return e.code in (429, 503)
    if isinstance(e, URLError):
        return not isinstance(e.reason, (TimeoutError, Blocked))
    return isinstance(e, ConnectionError)


def short_error(e):
    """What went wrong, without the address (a plugin's holds its token)."""
    return f"HTTP {e.code}" if isinstance(e, HTTPError) else type(getattr(e, "reason", None) or e).__name__


def plugin_streams(ctype, vid, started, kept_only=False):
    """What the household's plugins have for this title. Only asked here, for a play: never by the look
    for a new episode's sources, or for titles nobody is playing. A stream that needs headers is left out,
    as players can't send them. A plugin that fails or runs out of time counts for nothing and isn't kept
    (an empty answer is: it looked), so the next play asks it again. Their addresses hold tokens: never logged.
    [kept_only]: what they answered lately, none asked."""
    def ask(n, url):
        if kept_only:
            hit = cache.get(f"plugin:{account}:{n}:{vid}", PLUGIN_TTL)
            return hit[1] if hit and isinstance(hit[1], list) else []
        left = PLUGIN_S - (time.time() - started)
        if left < PLUGIN_MIN_S:
            # (Not an error for the play: what the add-ons found still goes out.)
            log.warning("Plugin %d not asked for %s: %.0f s left", n, vid, left)
            return []

        def fetch():
            base = url.removesuffix("/manifest.json")
            # (Its manifest isn't read again, so it isn't asked what it serves: it answers for what it doesn't.)
            for again in (False, True):
                try:
                    answer = get_json(f"{base}/stream/{ctype}/{vid}.json", retries=0,
                                      timeout=PLUGIN_S - (time.time() - started)) or {}
                    break
                except Exception as e:
                    # Waking, or an old instance going away (Cloud Run's 429 or 503, a dropped
                    # connection): once more after a moment, if the play's time allows.
                    left_after = PLUGIN_S - (time.time() - started) - PLUGIN_RETRY_S
                    if again or not worth_retrying(e) or left_after < PLUGIN_MIN_S:
                        raise
                    log.info("Plugin %d: %s for %s, asking once more in %d s", n, short_error(e), vid, PLUGIN_RETRY_S)
                    time.sleep(PLUGIN_RETRY_S)
            return [plugin_stream(s.get("name") or "Plugin", s, 1000 + i) for i, s in enumerate(answer.get("streams") or [])
                    if (s.get("url") or youtube_id(s)) and not (s.get("nightcap") or {}).get("needsHeaders")]
        try:
            return cached(f"plugin:{account}:{n}:{vid}", fetch, ttl=PLUGIN_TTL)
        except Exception as e:
            log.warning("Plugin %d failed for %s: %s", n, vid, type(e).__name__)
            return []
    account = accounts.account_id()
    plugins = [a["transportUrl"] for a in account_addons() if a.get("lastResort")]
    jobs = [_lookup_pool.submit(for_me(ask), n, url) for n, url in enumerate(plugins, 1)]
    return [s for job in jobs for s in job.result()]


def more_key(vid):
    return f"more:{me()}:{vid}"


def meets_want(s, want, original):
    """How well a file has the wanted audio language: 3 its own header says so, 2 its name does, 1 it
    names none and [want] is English or the title's own, 0 not. The TV's rule (PlayOrder.level)."""
    if not want:
        return 0
    heard = s.get("fileAudio")
    if heard:
        return 3 if want in heard else 0
    if s.get("languages"):
        return 2 if want in s["languages"] else 0
    return 1 if want in ("en", original) else 0


def play_info(ctype, vid, binge=None, more=False, audio=None, every_addon=False, again=False):
    """What the Nightcap player needs: ranked streams, subtitles matched to the best one, where to
    resume (always fresh), and the next episode. [binge] is the release the previous episode
    played, kept when it's there so quality and audio stay the same through a season. With no verified
    source, the plugins are asked too (plugin_streams). [more]: the viewer asked for every source (Look
    for more sources): every add-on waited for, and the plugins too; remembered for PLAY_TTL, so a fresh
    answer for the same play (new links, a reconnect) keeps them. [audio]: the language picked
    in the player ("hi"), "*" for the one saved for this title, or "" / None for none: files with it
    are tried first. [every_addon]: no answer at the first match (a watch party's check and its player:
    the room is told every file). [again]: a player asking again while add-ons were still answering:
    nothing asked, what's in by now (see play_sources). "pending": how many add-ons are still answering;
    each stream's "match": whether it's what the viewer wants (the player switches to one that comes
    later, see the TV's)."""
    started = time.time()
    # A film that isn't out yet has no sources: whatever turns up is another title of the same name
    # (an old film, a book). None are looked for; the answer says when it comes out.
    releases = film_releases(vid) if ctype == "movie" else None
    names = title_names(ctype, vid)
    settings = store.profile_settings(me())
    prefs = {"quality": settings.get("quality"),
             "language": LANGUAGE_FOR_AUDIO.get(settings.get("audio_language") or "English"),
             "original": original_language(vid.split(":")[0], ctype)}
    imdb_id = vid.split(":")[0]
    known = store.title(imdb_id) or {}
    try:
        st = library_state(imdb_id)
    except Exception:
        log.exception("Couldn't read watch state for %s", vid)
        st = {}
    want = st.get("audioPick") if audio == "*" else audio or None
    if more and releases is None:
        cache.put(more_key(vid), True)
    everything = releases is None and not again and (more or bool(cache.get(more_key(vid), PLAY_TTL)))
    has_plugins = any(a.get("lastResort") for a in account_addons()) if releases is None else False
    # Asked for every source: the plugins start now, alongside the add-ons (which can take the whole
    # budget), not after them.
    plugins_early = _more_pool.submit(for_me(plugin_streams), ctype, vid, started) if everything else None
    account = str(accounts.account_id())
    plugins = None
    if releases is not None:
        streams, found_subs, left = [], [], 0
    else:
        mode = "everything" if everything else "again" if again else "all" if every_addon else "play"
        streams, found_subs, left, plugins = play_sources(ctype, vid, prefs, want, binge, mode, has_plugins)
    verified = sum(s["_verified"] for s in streams)
    matched = any(matches(s, account, prefs, want, binge) for s in streams)
    # The plugins: asked alongside when nothing was known to be the title (waited for unless something
    # matches: they go on, and come with the player's next ask); every source asked for; a player asking
    # again gets what they had by then.
    if plugins_early:
        from_plugins = plugins_early.result()
    elif plugins and not matched and not verified:
        try:
            # (Their own time, from when they were asked.)
            from_plugins = plugins.result(timeout=max(0, plugins.asked_at + PLUGIN_S - time.time()))
        except Exception:
            from_plugins = []
    else:
        from_plugins = plugin_streams(ctype, vid, started, kept_only=True) if has_plugins else []
    asked = plugins_early is not None or plugins is not None
    # What the viewer may ask for (Look for more sources): the plugins, when this play didn't ask them.
    more_to_ask = not everything and releases is None and bool(streams) and has_plugins and not asked and verified > 0
    if releases is not None:
        log.info("Play %s: not out yet (%s), no sources looked for", vid, releases or "no date")
    else:
        log.info("Play %s: %d verified, %d not, %s%s", vid, verified, len(streams) - verified,
                 f"{len(from_plugins)} from plugins" if asked else "plugins not asked",
                 ", every source (asked for more)" if everything else ", more to ask" if more_to_ask else "")
    # Files of this household's seen gone lately (store.file_health): a dead one goes after the rest.
    try:
        health = store.file_health(str(accounts.account_id()), vid) if streams or from_plugins else {}
    except Exception:
        log.exception("Couldn't read which files were seen gone for %s", vid)
        health = {}
    # Nothing unverified is dropped (a file can be named in a way this doesn't recognise): it's kept for last.
    def rank(found):
        for s in found:
            s["_tier"] = source_tier(s, vid, names)
            s.setdefault("key", playlinks.stream_key(s))
        # (Verified ones first; among them the wanted language; then not dead; then as before.)
        return sorted(found, key=lambda s: (s["_tier"] <= 2, meets_want(s, want, prefs["original"]),
                                            health.get(s["key"]) != "dead", -s["_tier"],
                                            bool(binge) and s.get("bingeGroup") == binge, stream_score(s, prefs)),
                      reverse=True)
    # (Copies: the cached answer's sources aren't marked.)
    streams = rank([dict(s) for s in streams + from_plugins])
    # A file that runs far from the title's length is another title, a sample or a stub: read for the
    # first few, before any is tried.
    if releases is None:
        streams = check_lengths(streams, title_runtime(ctype, vid, known), ctype == "series", rank, vid)
    # What the viewer wants: by the one rule, and not a file found to be another cut or episode; none with
    # the quality as well: the wanted language alone (it beats quality), so the player keeps to it.
    for s in streams:
        s["match"] = not s.get("plugin") and not s.get("otherLength") and not (not s.get("checked") and other_episode(s, vid)) \
            and matches(s, account, prefs, want, binge)
    language = want or prefs.get("language")
    if language and not any(s["match"] for s in streams):
        for s in streams:
            s["match"] = not s.get("plugin") and not s.get("otherLength") and could_play(s, account) \
                and bool(meets_want(s, language, prefs.get("original")))
    for s in streams:
        for k in ("_tier", "_verified", "addonIndex"):
            s.pop(k, None)
    why = pick_reasons(streams, prefs, binge)
    # A file that says it's another episode is never played by itself (the TV tries the others);
    # it's left in the list, marked, for picking by hand (a name can be misread).
    streams = [{**s, "label": stream_label(s) or s["filename"], "verified": is_verified(s, vid, names),
                # (A file seen gone: "dead" twice, 30 min apart, tried last; "seen" once lately, last in its group.)
                **({health[s["key"]]: True} if s["key"] in health else {}),
                **({"otherEpisode": other} if not s.get("checked") and (other := other_episode(s, vid)) else {})}
               for s in streams]
    for s in streams:
        # (Only the server's own note.)
        s.pop("checked", None)
    subtitles = parse_subtitles(found_subs, streams[0]["filename"] if streams else "")
    same = ctype == "movie" or st.get("video_id") == vid
    meta = cinemeta(ctype, vid.split(":")[0])
    parts = vid.split(":")
    episode = next((v for v in meta.get("videos") or [] if v.get("id") == vid), {}) if len(parts) == 3 else {}
    return {
        "id": vid, "type": ctype, "name": meta.get("name") or vid,
        "episode": f"S{parts[1]} E{parts[2]}  ·  {episode.get('name') or episode.get('title') or ''}".strip(" ·")
        if len(parts) == 3 else None,
        "resume": (st.get("timeOffset") or 0) if same else 0,
        # How long it runs (a film; a show's usual episode), so the player can tell a clip that isn't it.
        "runtimeMs": known["runtime_min"] * 60_000 if known.get("runtime_min") else None,
        "streams": streams, "subtitles": subtitles, "why": why,
        # What the player says when none of them would be tried by itself (each another episode's file,
        # or far from its length): plain words for the viewer, not why (the Source list still has them).
        "notice": NOTHING_YET if streams and all(s.get("otherEpisode") or s.get("otherLength") for s in streams) else None,
        # The audio language wanted (a code, "en"), and the title's original one: a player that can't
        # pick an audio track (a browser) prefers files in that language alone.
        "audioLanguage": prefs["language"] or prefs["original"], "originalLanguage": prefs["original"],
        # The audio language picked in the player for this title, if one was ("hi").
        "titleAudio": st.get("audioPick"),
        # The subtitles picked in the player for this title, if any were ("eng", "off").
        "titleSubtitles": st.get("subtitlePick"),
        "next": next_card(vid) if ctype == "series" else None,
        # For the one-time questions: already rated? already asked? episodes finished so far.
        "myRating": store.rating(me(), vid.split(":")[0]),
        "asked": sorted(store.prompts(me(), vid.split(":")[0])),
        "finishedEpisodes": len(store.ticks(me(), vid.split(":")[0])) if ctype == "series" else None,
        # A film that isn't out yet: when it comes out ("2026-11-04", "" if not known). No streams then.
        **({"releases": releases} if releases is not None else {}),
        # Sources this play didn't ask (the plugins): asked for with ?more=1.
        **({"moreSources": True} if more_to_ask else {}),
        # Add-ons still answering: the player asks again (held until one more has answered), and switches
        # to a stream that matches when the one playing doesn't, within switchWithinMs of its start, unless
        # their lengths are further apart than switchLengthDiffMs.
        "pending": left, "switchWithinMs": S.playback.switch_within_seconds * 1000,
        # The profile's quality ("1080p", or "best"): a watch party's host prefers it in the party's file.
        "quality": prefs["quality"] if prefs["quality"] in QUALITY_STEPS else "best",
        "switchLengthDiffMs": S.playback.switch_length_diff_seconds * 1000,
        # The last this-percent of an episode the player looks up the next one in (see defaults.toml).
        "nextLookupPercent": S.playback.next_episode_lookup_percent,
        # A language picked in Audio: how many versions the player may switch to and check, and for how long.
        "audioPickSwitches": S.playback.audio_pick_switches, "audioPickChecks": S.playback.audio_pick_checks,
        "audioPickMs": S.playback.audio_pick_seconds * 1000,
        # An episode's player asks /launcher/skips once the file's length has stayed the same this long
        # (none: skip times are off on this server, and it never asks).
        "skipsSteadyMs": S.skips.steady_ms if S.skips.enabled and skips.EPISODE.match(vid) else None,
    }
