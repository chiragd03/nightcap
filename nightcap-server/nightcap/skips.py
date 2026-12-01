"""Skip intro: an episode's intro and credits times, from free public databases (SkipDB first, then
TheIntroDB for what SkipDB didn't say), for the file being played.

A time is only given when the database measured the same cut as the file (its length within
[skips] length_tolerance_ms) and is confident about it, and when it looks sensible; otherwise none,
and the player shows no button (a skip into the middle of a scene is worse than none). All that's sent
out is the episode's IMDb id, its season and episode, and the file's length.

What a database said is kept S.advanced.cache.skips_days (nothing found: skips_empty_hours), shared by
every household. A lookup that failed (unreachable, too slow, a limit reached) isn't kept: the next play
asks again. The checks after the lookup (sanity, the credits rules) are made on every answer, so a
change to them applies at once.
"""

import logging
import re
import threading
import time
from collections import defaultdict, deque
from urllib.parse import urlencode

from . import cache, http, store
from .config import S
from .context import me

log = logging.getLogger(__name__)

K = S.skips
EPISODE = re.compile(r"^(tt\d{7,8}):(\d{1,4}):(\d{1,4})$")
LENGTH_MIN_MS, LENGTH_MAX_MS = 60_000, 6 * 3600_000
FOUND_S = S.advanced.cache.skips_days * 86400
EMPTY_S = S.advanced.cache.skips_empty_hours * 3600
FETCH_S = S.advanced.timeouts.skips_seconds
MOST_BYTES = 256 * 1024
SKIPDB, THEINTRODB = "api.skipdb.tv", "api.theintrodb.org"
MATCHES = {m.strip() for m in K.skipdb_matches.split(",") if m.strip()}
NONE = "none"           # a database says the episode has no such segment: the other isn't asked


class Failed(Exception):
    """A database couldn't be asked or didn't answer usably: nothing is kept."""


# ---------- Limits (per running server) ----------

_lock = threading.Lock()
_paused = {SKIPDB: 0.0, THEINTRODB: 0.0}        # after a "too many requests", until this time
_skipdb_minute = deque()
_theintrodb_burst = deque()                     # its free limit is 30 requests in 10 seconds
_theintrodb_day = [0, 0]                        # [day number, lookups that day]
_household_hour = defaultdict(deque)


def _household_allowed(account):
    """Whether the household may look up one more episode this hour (counted if so)."""
    now = time.time()
    with _lock:
        if len(_household_hour) > 1000:     # (households not seen for an hour are forgotten)
            for gone in [a for a, d in _household_hour.items() if not d or now - d[-1] > 3600]:
                del _household_hour[gone]
        mine = _household_hour[account]
        while mine and now - mine[0] > 3600:
            mine.popleft()
        if len(mine) >= K.per_household_per_hour:
            return False
        mine.append(now)
        return True


def _allowed(host):
    """Whether one more ask of [host] is within its limits (counted if so)."""
    now = time.time()
    with _lock:
        if now < _paused[host]:
            return False
        if host == SKIPDB:
            while _skipdb_minute and now - _skipdb_minute[0] > 60:
                _skipdb_minute.popleft()
            if len(_skipdb_minute) >= K.skipdb_per_minute:
                return False
            _skipdb_minute.append(now)
        else:
            day = int(now // 86400)
            if _theintrodb_day[0] != day:
                _theintrodb_day[:] = [day, 0]
            while _theintrodb_burst and now - _theintrodb_burst[0] > 10:
                _theintrodb_burst.popleft()
            if _theintrodb_day[1] >= K.theintrodb_per_day or len(_theintrodb_burst) >= K.theintrodb_per_10_seconds:
                return False
            _theintrodb_day[1] += 1
            _theintrodb_burst.append(now)
        return True


def _get(host, path):
    """(status, JSON or None) from https://[host][path], all of it within FETCH_S. Raises Failed."""
    deadline = http.Deadline(FETCH_S)
    out, done = {}, threading.Event()

    def run():
        try:
            out["r"] = http.public_json(host, 443, path, deadline, most=MOST_BYTES, any_status=True)
        except Exception as e:      # (said below; the thread only hands it over)
            out["e"] = e
        finally:
            done.set()
    threading.Thread(target=run, name="skips", daemon=True).start()
    if not done.wait(FETCH_S + 0.5):
        deadline.end()
        raise Failed(f"{host}: too slow")
    if "e" in out:
        raise Failed(f"{host}: {type(out['e']).__name__}")
    status, body = out["r"]
    if status == 429:
        with _lock:
            _paused[host] = time.time() + K.pause_after_limit_seconds
        raise Failed(f"{host}: too many requests")
    return status, body


# ---------- Checks ----------

def _int(x):
    return x if isinstance(x, int) and not isinstance(x, bool) else None


class _Bad(Exception):
    """A segment with a time that's neither a whole number nor null: not used."""


def _time(seg, key):
    """[seg]'s [key]: a whole number, or None when it's null (or not there); anything else is _Bad."""
    x = seg.get(key)
    if x is None:
        return None
    if _int(x) is None:
        raise _Bad(key)
    return x


def _sane(kind, seg, length):
    """Whether [seg] ({"startMs", "endMs"}) looks like an intro or credits of a file [length] ms long."""
    start, end = seg["startMs"], seg["endMs"]
    if kind == "intro":
        return (0 <= start < end and K.intro_min_seconds * 1000 <= end - start <= K.intro_max_seconds * 1000
                and end <= length * K.intro_within_percent / 100)
    return length * K.credits_after_percent / 100 <= start < length and (end is None or start < end)


def _credits_usable(seg, length):
    """Credits the player may show Next Up at: in the file's last credits_last_percent, and running to its
    end (no end said: to the end), so there's no scene after them that Next Up would skip."""
    return (seg["startMs"] >= length * (100 - K.credits_last_percent) / 100
            and (seg["endMs"] is None or seg["endMs"] >= length - K.credits_end_slack_seconds * 1000))


def _confident(seg, least):
    c = seg.get("confidence")
    return isinstance(c, (int, float)) and not isinstance(c, bool) and c >= least


# ---------- The databases ----------

def _skipdb(imdb, season, episode, length):
    """{"intro"/"credits": a segment, or NONE} for what SkipDB is sure of, matched to [length]."""
    status, body = _get(SKIPDB, "/api/segments?" + urlencode({
        "imdb_id": imdb, "season": season, "episode": episode, "duration": round(length / 1000), "adjust": "none"}))
    if status == 404:
        return {}
    if status != 200 or not isinstance(body, dict):
        raise Failed(f"SkipDB: {status}")
    segments = body.get("segments") or {}
    if not isinstance(segments, dict):
        raise Failed("SkipDB: not segments")
    found = {}
    for kind, name in (("intro", "intro"), ("credits", "outro")):
        seg = segments.get(name)
        if not (isinstance(seg, dict) and seg.get("match") in MATCHES and seg.get("adjusted") is False
                and _confident(seg, K.skipdb_min_confidence)):
            continue
        start, end = _int(seg.get("start_ms")), _int(seg.get("end_ms"))
        if start == 0 and end == 0:
            found[kind] = NONE
        elif start is not None and end is not None and _sane(kind, t := {"startMs": start, "endMs": end}, length):
            found[kind] = t
    return found


def _theintrodb(imdb, season, episode, length, kinds):
    """{"intro"/"credits": a segment} for [kinds], from TheIntroDB's release group of [length]."""
    status, body = _get(THEINTRODB, "/v4/media?" + urlencode({
        "imdb_id": imdb, "season": season, "episode": episode, "details": "true", "merge_unknown": "false",
        "duration_ms": length}))
    if status == 404:
        return {}
    if status != 200 or not isinstance(body, dict):
        raise Failed(f"TheIntroDB: {status}")
    group = _int(body.get("group_duration_ms"))
    if (body.get("type") != "tv" or body.get("season") != season or body.get("episode") != episode
            or group is None or abs(group - length) > K.length_tolerance_ms):
        return {}
    found = {}
    for kind in kinds:
        segs = body.get(kind)
        if not isinstance(segs, list):
            continue
        for seg in sorted((s for s in segs if isinstance(s, dict)), key=lambda s: _int(s.get("start_ms")) or 0):
            if not (_confident(seg, K.theintrodb_min_confidence)
                    and (_int(seg.get("submission_count")) or 0) >= K.theintrodb_min_submissions):
                continue
            try:
                start, end = _time(seg, "start_ms"), _time(seg, "end_ms")
            except _Bad:
                continue
            if kind == "intro":
                t = {"startMs": start or 0, "endMs": end} if end else None      # (no start: from the beginning)
            else:
                t = {"startMs": start, "endMs": end} if start else None         # (no end: to the end)
            if t and _sane(kind, t, length):
                found[kind] = t
                break
    return found


def _look_up(imdb, season, episode, length, account):
    """({"intro", "credits"} with each a segment or None, whether every database needed answered)."""
    if not _household_allowed(account):
        return {"intro": None, "credits": None}, False
    found, complete = {}, True
    if _allowed(SKIPDB):
        try:
            found = _skipdb(imdb, season, episode, length)
        except Failed as e:
            log.info("Skip times: %s", e)
            complete = False
    else:
        complete = False
    left = [k for k in ("intro", "credits") if k not in found]
    if left:
        if _allowed(THEINTRODB):
            try:
                found = {**_theintrodb(imdb, season, episode, length, left), **found}
            except Failed as e:
                log.info("Skip times: %s", e)
                complete = False
        else:
            complete = False
    return {k: (found.get(k) if found.get(k) != NONE else None) for k in ("intro", "credits")}, complete


# ---------- The answer ----------

def times(vid, length):
    """What the player gets for episode [vid] in a file [length] ms long (see API.md)."""
    out = {"lengthMs": length, "toleranceMs": K.length_tolerance_ms, "hideBeforeEndMs": K.hide_before_end_ms,
           "intro": None, "credits": None}
    m = EPISODE.match(vid)
    if not K.enabled or not m or not LENGTH_MIN_MS <= length <= LENGTH_MAX_MS:
        return out
    imdb, season, episode = m.group(1), int(m.group(2)), int(m.group(3))
    key = f"skips:{vid}:{round(length / 1000)}"
    try:
        hit = cache.get(key, FOUND_S)
        if hit is not None and not (hit[1] is None and time.time() - hit[0] >= EMPTY_S):
            found = hit[1] or {}
        else:
            started = time.time()
            found, complete = _look_up(imdb, season, episode, length, store.account_of(me()))
            if complete:
                cache.put(key, found if any(found.values()) else None, started)
    except Exception:
        log.exception("Skip times failed")
        return out
    intro, credits = found.get("intro"), found.get("credits")
    if intro and _sane("intro", intro, length):
        out["intro"] = {"startMs": intro["startMs"], "endMs": intro["endMs"]}
    if credits and _sane("credits", credits, length) and _credits_usable(credits, length):
        out["credits"] = {"startMs": credits["startMs"]}
    return out
