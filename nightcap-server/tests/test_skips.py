"""An episode's intro and credits times from SkipDB and TheIntroDB (skips.py).

Run from nightcap-server/:  env -u DATABASE_URL TMDB_API_KEY=x .venv/bin/python -m unittest tests.test_skips
"""

import os
import time
import unittest
from unittest import mock

os.environ.setdefault("TMDB_API_KEY", "test")

from nightcap import cache, skips, store  # noqa: E402

VID = "tt0386676:8:2"
LEN = 1_300_000         # 21:40


def skipdb(intro=None, outro=None):
    return 200, {"segments": {"intro": intro, "recap": None, "outro": outro, "preview": None}}


def sdb(start, end, match="exact", adjusted=False, confidence=0.93):
    return {"start_ms": start, "end_ms": end, "match": match, "adjusted": adjusted, "offset_ms": 0,
            "confidence": confidence}


def tidb(intro=(), credits=(), group=LEN, season=8, episode=2, kind="tv"):
    return 200, {"type": kind, "season": season, "episode": episode, "group_duration_ms": group,
                 "intro": list(intro), "credits": list(credits)}


def seg(start, end, confidence=0.9, count=3):
    return {"start_ms": start, "end_ms": end, "confidence": confidence, "submission_count": count}


INTRO = sdb(60_000, 90_000)
CREDITS_TO_END = sdb(LEN - 60_000, LEN)


class Skips(unittest.TestCase):
    def setUp(self):
        self.kept = {}
        self.asked = []
        self.answers = {}
        for p in (mock.patch.object(skips, "me", return_value="p1"),
                  mock.patch.object(store, "account_of", return_value="a1"),
                  mock.patch.object(cache, "get", side_effect=lambda k, ttl=None: self.kept.get(k)),
                  mock.patch.object(cache, "put", side_effect=lambda k, v, started=None: self.kept.__setitem__(k, (started, v))),
                  mock.patch.object(skips, "_get", side_effect=self.fake_get)):
            p.start()
            self.addCleanup(p.stop)
        skips._paused.update({skips.SKIPDB: 0.0, skips.THEINTRODB: 0.0})
        skips._skipdb_minute.clear()
        skips._theintrodb_burst.clear()
        skips._theintrodb_day[:] = [0, 0]
        skips._household_hour.clear()

    def fake_get(self, host, path):
        self.asked.append((host, path))
        a = self.answers.get(host, (404, None))
        if isinstance(a, Exception):
            raise a
        return a

    def times(self, vid=VID, length=LEN):
        return skips.times(vid, length)

    # ---- SkipDB ----

    def test_skipdb_exact(self):
        self.answers[skips.SKIPDB] = skipdb(INTRO, CREDITS_TO_END)
        out = self.times()
        self.assertEqual(out["intro"], {"startMs": 60_000, "endMs": 90_000})
        self.assertEqual(out["credits"], {"startMs": LEN - 60_000})
        self.assertEqual((out["lengthMs"], out["toleranceMs"]), (LEN, 2000))
        host, path = self.asked[0]
        self.assertEqual(host, skips.SKIPDB)
        self.assertIn("imdb_id=tt0386676&season=8&episode=2&duration=1300&adjust=none", path)
        self.assertEqual(len(self.asked), 1)        # both found: TheIntroDB isn't asked

    def test_skipdb_not_exact_or_adjusted_or_unsure(self):
        for bad in (sdb(60_000, 90_000, match="shifted"), sdb(60_000, 90_000, adjusted=True),
                    sdb(60_000, 90_000, confidence=0.5), sdb(60_000, 90_000, confidence=None),
                    sdb("60000", 90_000), sdb(60_000, None)):
            self.kept.clear()
            self.answers[skips.SKIPDB] = skipdb(bad)
            self.assertIsNone(self.times()["intro"], bad)

    def test_skipdb_confirmed_none_stops_fallback(self):
        self.answers[skips.SKIPDB] = skipdb(sdb(0, 0), CREDITS_TO_END)
        self.answers[skips.THEINTRODB] = tidb(intro=[seg(60_000, 90_000)])
        self.assertIsNone(self.times()["intro"])
        self.assertEqual([h for h, _ in self.asked], [skips.SKIPDB])

    def test_skipdb_zero_unsure_is_unknown(self):
        self.answers[skips.SKIPDB] = skipdb(sdb(0, 0, confidence=0.2), CREDITS_TO_END)
        self.answers[skips.THEINTRODB] = tidb(intro=[seg(60_000, 90_000)])
        self.assertEqual(self.times()["intro"], {"startMs": 60_000, "endMs": 90_000})

    # ---- TheIntroDB ----

    def test_theintrodb_fills_what_skipdb_left(self):
        self.answers[skips.SKIPDB] = skipdb(INTRO, None)
        self.answers[skips.THEINTRODB] = tidb(credits=[seg(LEN - 50_000, None)])
        out = self.times()
        self.assertEqual(out["intro"]["startMs"], 60_000)
        self.assertEqual(out["credits"], {"startMs": LEN - 50_000})     # no end: to the end
        path = self.asked[1][1]
        self.assertIn("merge_unknown=false", path)
        self.assertIn(f"duration_ms={LEN}", path)
        self.assertIn("details=true", path)

    def test_theintrodb_null_and_zero(self):
        self.answers[skips.THEINTRODB] = tidb(intro=[seg(None, 45_000)], credits=[seg(0, None)])
        out = self.times()
        self.assertEqual(out["intro"], {"startMs": 0, "endMs": 45_000})
        self.assertIsNone(out["credits"])
        self.kept.clear()
        self.answers[skips.THEINTRODB] = tidb(intro=[seg(10_000, 0)])
        self.assertIsNone(self.times()["intro"])

    def test_theintrodb_other_cut_episode_or_shape(self):
        for body in (tidb(intro=[seg(60_000, 90_000)], group=LEN + 2001),
                     tidb(intro=[seg(60_000, 90_000)], group=None),
                     tidb(intro=[seg(60_000, 90_000)], episode=3),
                     tidb(intro=[seg(60_000, 90_000)], kind="movie"),
                     (200, {"episodes": []}), (200, ["x"])):
            self.kept.clear()
            self.answers[skips.THEINTRODB] = body
            self.assertIsNone(self.times()["intro"], body)

    def test_theintrodb_confidence_and_submissions(self):
        for s in (seg(60_000, 90_000, confidence=0.5), seg(60_000, 90_000, count=1)):
            self.kept.clear()
            self.answers[skips.THEINTRODB] = tidb(intro=[s])
            self.assertIsNone(self.times()["intro"])

    def test_theintrodb_two_intros_first_sane(self):
        self.answers[skips.THEINTRODB] = tidb(intro=[seg(120_000, 150_000), seg(30_000, 32_000), seg(40_000, 80_000)])
        self.assertEqual(self.times()["intro"], {"startMs": 40_000, "endMs": 80_000})

    # ---- Checks ----

    def test_sanity(self):
        for intro in (sdb(60_000, 62_000), sdb(0, 200_000), sdb(500_000, 560_000), sdb(90_000, 60_000)):
            self.kept.clear()
            self.answers[skips.SKIPDB] = skipdb(intro)
            self.assertIsNone(self.times()["intro"], intro)

    def test_credits_rules(self):
        # Too early for Next Up (before the last 10%), or a scene after them.
        for outro in (sdb(LEN - 200_000, LEN), sdb(LEN - 60_000, LEN - 30_000)):
            self.kept.clear()
            self.answers[skips.SKIPDB] = skipdb(INTRO, outro)
            self.assertIsNone(self.times()["credits"], outro)
        self.kept.clear()
        self.answers[skips.SKIPDB] = skipdb(INTRO, sdb(LEN - 60_000, LEN - 4000))
        self.assertEqual(self.times()["credits"], {"startMs": LEN - 60_000})

    def test_checks_apply_to_kept_answers(self):
        self.answers[skips.SKIPDB] = skipdb(INTRO, CREDITS_TO_END)
        self.times()
        with mock.patch.object(skips.K, "credits_last_percent", 1):
            self.assertIsNone(self.times()["credits"])
        self.assertEqual(len(self.asked), 1)

    # ---- Not asked ----

    def test_not_an_episode_or_off(self):
        for vid in ("tt0386676", "tt123:1:1", "tt0386676:8", "x"):
            self.assertIsNone(self.times(vid)["intro"])
        with mock.patch.object(skips.K, "enabled", False):
            self.assertIsNone(self.times()["intro"])
        self.assertEqual(self.asked, [])

    # ---- Keeping ----

    def test_kept_and_not_asked_again(self):
        self.answers[skips.SKIPDB] = skipdb(INTRO, CREDITS_TO_END)
        self.times()
        self.assertIn(f"skips:{VID}:1300", self.kept)
        self.times()
        self.assertEqual(len(self.asked), 1)

    def test_nothing_found_kept_as_none(self):
        self.times()
        self.assertEqual(self.kept[f"skips:{VID}:1300"][1], None)

    def test_failure_not_kept(self):
        self.answers[skips.SKIPDB] = skips.Failed("down")
        self.answers[skips.THEINTRODB] = tidb(intro=[seg(60_000, 90_000)])
        out = self.times()
        self.assertEqual(out["intro"]["startMs"], 60_000)       # what was found is still given
        self.assertEqual(self.kept, {})

    def test_too_many_requests_pauses(self):
        skips._paused[skips.SKIPDB] = time.time() + 100
        self.answers[skips.THEINTRODB] = tidb()
        self.times()
        self.assertEqual([h for h, _ in self.asked], [skips.THEINTRODB])
        self.assertEqual(self.kept, {})

    def test_household_limit(self):
        # (Counted once per episode looked up, whichever databases it needs.)
        with mock.patch.object(skips.K, "per_household_per_hour", 2):
            for n in range(3):
                skips.times(VID, LEN + n * 10_000)
        self.assertEqual(len(self.asked), 4)
        self.assertEqual(len(self.kept), 2)

    def test_theintrodb_burst_limit(self):
        with mock.patch.object(skips.K, "theintrodb_per_10_seconds", 1):
            skips.times(VID, LEN)
            skips.times(VID, LEN + 10_000)
        self.assertEqual([h for h, _ in self.asked], [skips.SKIPDB, skips.THEINTRODB, skips.SKIPDB])
        self.assertEqual(len(self.kept), 1)

    def test_fallback_after_rejected_skipdb(self):
        self.answers[skips.SKIPDB] = skipdb(sdb(60_000, 90_000, match="shifted"))
        self.answers[skips.THEINTRODB] = tidb(intro=[seg(61_000, 91_000)])
        self.assertEqual(self.times()["intro"], {"startMs": 61_000, "endMs": 91_000})

    def test_skipdb_credits_none_theintrodb_intro(self):
        self.answers[skips.SKIPDB] = skipdb(None, sdb(0, 0))
        self.answers[skips.THEINTRODB] = tidb(intro=[seg(60_000, 90_000)], credits=[seg(LEN - 50_000, None)])
        out = self.times()
        self.assertEqual(out["intro"]["startMs"], 60_000)
        self.assertIsNone(out["credits"])

    def test_not_whole_numbers_rejected(self):
        for body in (tidb(credits=[seg(LEN - 60_000, LEN - 30_000.0)]), tidb(intro=[seg("30000", 60_000)])):
            self.kept.clear()
            self.answers[skips.THEINTRODB] = body
            out = self.times()
            self.assertEqual((out["intro"], out["credits"]), (None, None), body)

    def test_skipdb_error_not_kept(self):
        self.answers[skips.SKIPDB] = (400, {"error": "x"})
        self.times()
        self.assertEqual(self.kept, {})

    def test_theintrodb_daily_limit(self):
        with mock.patch.object(skips.K, "theintrodb_per_day", 1):
            skips.times(VID, LEN)
            skips.times(VID, LEN + 10_000)
        self.assertEqual([h for h, _ in self.asked], [skips.SKIPDB, skips.THEINTRODB, skips.SKIPDB])


class RealGet(unittest.TestCase):
    def test_429_pauses_the_service(self):
        skips._paused[skips.SKIPDB] = 0.0
        with mock.patch.object(skips.http, "public_json", return_value=(429, None)):
            with self.assertRaises(skips.Failed):
                skips._get(skips.SKIPDB, "/x")
        self.assertGreater(skips._paused[skips.SKIPDB], time.time() + 200)
        skips._paused[skips.SKIPDB] = 0.0

    def test_too_slow(self):
        with mock.patch.object(skips, "FETCH_S", 0.05), \
                mock.patch.object(skips.http, "public_json", side_effect=lambda *a, **k: time.sleep(1.0)), \
                mock.patch.object(skips.http.Deadline, "end") as end:
            with self.assertRaises(skips.Failed):
                skips._get(skips.SKIPDB, "/x")
        end.assert_called_once()

    def test_unreachable(self):
        with mock.patch.object(skips.http, "public_json", side_effect=OSError("cut")):
            with self.assertRaises(skips.Failed):
                skips._get(skips.SKIPDB, "/x")


class RealCache(unittest.TestCase):
    """With cache.py itself (the database's part mocked): an empty answer is asked again after its time."""

    def test_empty_then_asked_again(self):
        asked = []
        with mock.patch.object(skips, "me", return_value="p1"), \
                mock.patch.object(store, "account_of", return_value="a1"), \
                mock.patch.object(store, "lookup", return_value=None), \
                mock.patch.object(store, "keep_lookup"), \
                mock.patch.object(skips, "_get", side_effect=lambda h, p: asked.append(h) or (404, None)):
            skips._household_hour.clear()
            vid = "tt0000001:1:1"
            skips.times(vid, LEN)
            skips.times(vid, LEN)
            self.assertEqual(len(asked), 2)             # kept: asked once (2 databases)
            key = f"skips:{vid}:1300"
            saved, value = cache.memory.get(key)
            cache.memory.put(key, (saved - skips.EMPTY_S - 1, value))
            skips.times(vid, LEN)
            self.assertEqual(len(asked), 4)
            cache.memory.drop_prefix("skips:")


if __name__ == "__main__":
    unittest.main()
