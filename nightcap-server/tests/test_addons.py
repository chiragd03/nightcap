"""The household's stream add-ons (playback.account_addons, start_asks, gather, play_sources): every add-on
the same as the next, all asked at once; a play answers as soon as a stream matches the viewer's wish;
each add-on's answer kept by itself; which links the server follows and which the device opens.

Run from nightcap-server/:  env -u DATABASE_URL TMDB_API_KEY=x .venv/bin/python -m unittest tests.test_addons
"""

import os
import threading
import time
import unittest
from concurrent.futures import Future
from unittest import mock

os.environ.setdefault("TMDB_API_KEY", "test")
os.environ.setdefault("SECRETS_KEY", "test-secret")

from nightcap import playback  # noqa: E402

MANIFEST = {"name": "?", "resources": ["stream"], "types": ["movie"]}
DETAILS = {"type": "debrid", "service": {"id": "servicea", "cached": True}}
VID = "tt1234567"
NAMES = ["Film"]


def stream(name="Film.2010.1080p.WEB-DL.mkv", url="https://one.example/p/1", **o):
    return {"url": url, "name": o.pop("label", "Add-on 1080p"), "behaviorHints": {"filename": name}, **o}


class Base(unittest.TestCase):
    def setUp(self):
        playback._asks.clear()
        playback._failed.clear()
        playback.cache.memory.drop_prefix("addon")
        for p in (mock.patch.object(playback.accounts, "account_id", return_value="acc"),
                  mock.patch.object(playback, "me", return_value="p1"),
                  mock.patch.object(playback.store, "record_failure"),
                  mock.patch.object(playback, "title_names", return_value=NAMES),
                  mock.patch.object(playback, "THIN_RETRY_AFTER_S", 0),
                  mock.patch.object(playback, "for_me", side_effect=lambda f: f),
                  mock.patch.object(playback.store, "lookup", return_value=None),
                  mock.patch.object(playback.store, "keep_lookup")):
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(playback.cache.memory.drop_prefix, "addon")

    def addons(self, *hosts):
        return [{"transportUrl": f"https://{h}/manifest.json", "manifest": {**MANIFEST, "name": h}, "kind": "stream"}
                for h in hosts]

    def ask(self, item, job):
        """One add-on's parsed answer as _ask gives it, for [item] (a raw stream)."""
        with mock.patch.object(playback, "get_json", return_value={"streams": [item]}):
            got = playback._ask({"name": "A", "url": f"https://{job}/stream/movie/{VID}.json", "resource": "stream",
                                 "vid": VID, "names": NAMES, "account": "acc", "profile": "p1", "index": 0, "home": job})
        return got["items"][0] if got["items"] else None


class Addons(Base):
    def test_no_order_and_a_last_resort_is_only_marked(self):
        def manifest(url, **k):
            host = url.split("/")[2]
            return {**MANIFEST, "name": host, **({"nightcap": {"lastResort": True}} if host == "plugin.example" else {})}
        secrets = {"stream_urls": ["https://plugin.example/manifest.json", "https://aio.example/manifest.json"],
                   "subtitle_urls": ["https://subs.example/manifest.json"]}
        playback.cache.drop("addons:acc")
        self.addCleanup(playback.cache.drop, "addons:acc")
        with mock.patch.object(playback.store, "secrets", return_value=secrets), \
                mock.patch.object(playback, "get_json", side_effect=manifest), \
                mock.patch.object(playback.sources, "remember_last_resort"):
            a = playback.account_addons()
        self.assertEqual([(x["transportUrl"].split("/")[2], x["kind"], x.get("lastResort")) for x in a],
                         [("subs.example", "subtitle", None), ("plugin.example", "stream", True), ("aio.example", "stream", None)])
        self.assertFalse(any("main" in x for x in a))


class WhoOpens(Base):
    def test_the_server_follows_links_that_can_carry_keys(self):
        # (On the add-on's own host, through a service it names, or with AIOStreams' details: followed.)
        self.assertFalse(self.ask(stream(url="https://one.example/resolve/KEY/1"), "one.example")["direct"])
        self.assertFalse(self.ask(stream(url="https://cdn.example/f/1", label="[AB+] Add-on"), "one.example")["direct"])
        self.assertFalse(self.ask(stream(url="https://cdn.example/f/1", streamData=DETAILS), "one.example")["direct"])
        # (A file on some other host, no service: the device opens it, as a free host's.)
        self.assertTrue(self.ask(stream(url="https://files.example/f/1"), "one.example")["direct"])

    def test_ready_is_what_the_addon_says_never_made_up(self):
        self.assertIsNone(self.ask(stream(url="https://files.example/f/1"), "one.example")["cached"])
        s = self.ask(stream(label="[AB download] Add-on"), "one.example")
        self.assertEqual((s["cached"], s["service"]), (False, "ab"))
        self.assertTrue(self.ask(stream(label="Add-on AB ⚡"), "one.example")["cached"])
        # (Three capitals without brackets too.)
        s = self.ask(stream(label="Add-on ABC ⚡"), "one.example")
        self.assertEqual((s["cached"], s["service"]), (True, "abc"))
        self.assertFalse(self.ask(stream(label="Add-on ABC ⏳"), "one.example")["cached"])

    def test_a_bad_item_or_no_link_is_left_out(self):
        with mock.patch.object(playback, "get_json", return_value={"streams": ["x", {"name": "no link"}, {"url": "magnet:?x"}, stream()]}):
            got = playback._ask({"name": "A", "url": "https://one.example/s.json", "resource": "stream", "vid": VID,
                                 "names": NAMES, "account": "acc", "profile": "p1", "index": 0, "home": "one.example"})
        self.assertEqual([s["url"] for s in got["items"]], ["https://one.example/p/1"])

    def test_another_titles_file_isnt_verified_unless_checked(self):
        self.assertFalse(self.ask(stream(name="Other.Film.2010.1080p.mkv"), "one.example")["_verified"])
        self.assertTrue(self.ask(stream(name="Other.Film.2010.1080p.mkv", streamData=DETAILS), "one.example")["_verified"])


def answer(*streams, sure=True):
    return {"items": list(streams), "sure": sure}


def parsed(url, resolution="1080p", verified=True, **o):
    return {"url": url, "resolution": resolution, "_verified": verified, "cached": o.pop("cached", True),
            "source": o.pop("source", "WEB-DL"), "threeD": False, "service": None, "kind": None,
            "languages": o.pop("languages", []), "filename": url.rsplit("/", 1)[-1] + ".mkv", "size": 1,
            "sizeExact": False, **o}


class Waiting(Base):
    """play_sources' rules for when a play answers."""

    def run_play(self, timeline, prefs=None, mode="play", has_plugins=False, binge=None):
        """timeline: {host: (seconds, answer)}; returns (urls, seconds the play took, add-ons still answering)."""
        def start(resource, ctype, vid, names, background=False, kinds=("stream",), new=True):
            if resource != "stream":
                return [], 0
            out = []
            for i, (host, (after, got)) in enumerate(timeline.items()):
                for x in got["items"]:
                    x["addonIndex"] = i
                f = Future()
                if new:
                    threading.Timer(after, f.set_result, [got]).start()
                    out.append((i, None, f, host))
                elif after == 0:
                    out.append((i, got, None, host))
            return out, 0
        with mock.patch.object(playback, "start_asks", side_effect=start), \
                mock.patch.object(playback, "PLAY_FALLBACK_S", 2), mock.patch.object(playback, "PLUGINS_AFTER_S", 0.5), \
                mock.patch.object(playback, "QUALITY_WAIT_S", 0.4), \
                mock.patch.object(playback, "plugin_streams", return_value=[]) as plugins:
            t = time.time()
            streams, _, left, asked = playback.play_sources("movie", VID, prefs or {"language": "en", "original": "en"},
                                                            binge=binge, mode=mode, has_plugins=has_plugins)
            if asked:
                asked.result(2)
            self.plugins = plugins
            return [s["url"] for s in streams], round(time.time() - t, 1), left

    def test_a_match_answers_at_once_the_rest_go_on(self):
        urls, took, left = self.run_play({"fast": (0.1, answer(parsed("https://a/1"))), "slow": (1.5, answer(parsed("https://b/2")))})
        self.assertEqual((urls, left), (["https://a/1"], 1))
        self.assertLess(took, 0.5)

    def test_no_match_waits_for_all_or_the_fallback(self):
        # (Not the wanted language: every add-on waited for, as long as they're answering.)
        fr = lambda url: parsed(url, languages=["fr"])
        urls, took, left = self.run_play({"a": (0.1, answer(fr("https://a/1"))), "b": (0.8, answer(fr("https://b/2")))})
        self.assertEqual((urls, left), (["https://a/1", "https://b/2"], 0))
        self.assertTrue(0.8 <= took < 1.2, took)
        # (One still answering at the fallback: answered with what's in, it goes on.)
        urls, took, left = self.run_play({"a": (0.1, answer(fr("https://a/1"))), "slow": (3, answer())})
        self.assertEqual((urls, round(took), left), (["https://a/1"], 2, 1))

    def test_the_language_without_the_quality_waits_only_a_little(self):
        # (Hindi in 720p for a "best" profile: the others get a little longer, not the whole wait.)
        prefs = {"language": "hi", "original": "en"}
        urls, took, left = self.run_play({"a": (0.1, answer(parsed("https://a/1", "720p", languages=["hi"]))), "slow": (3, answer())}, prefs)
        self.assertEqual((urls, left), (["https://a/1"], 1))
        self.assertTrue(0.4 <= took < 1.0, took)
        # (Another language only: the wanted one is waited for to the fallback.)
        urls, took, _ = self.run_play({"a": (0.1, answer(parsed("https://a/1", languages=["en"]))), "slow": (3, answer())}, prefs)
        self.assertEqual(round(took), 2)

    def test_not_ready_or_cam_doesnt_end_the_wait(self):
        urls, took, _ = self.run_play({"a": (0.1, answer(parsed("https://a/1", cached=False), parsed("https://a/2", source="CAM"))),
                                       "b": (0.5, answer(parsed("https://b/3")))})
        self.assertEqual(urls, ["https://a/1", "https://a/2", "https://b/3"])

    def test_the_wanted_language_and_the_seasons_release(self):
        prefs = {"language": "hi", "original": "en"}
        urls, _, _ = self.run_play({"a": (0.1, answer(parsed("https://a/1", languages=["en"]))),
                                    "b": (0.3, answer(parsed("https://b/2", languages=["hi"])))}, prefs)
        self.assertEqual(urls, ["https://a/1", "https://b/2"])
        # (The previous episode's release matches; or, without it, the language and quality.)
        urls, _, _ = self.run_play({"a": (0.1, answer(parsed("https://a/1", "720p", bingeGroup="x"))),
                                    "b": (0.3, answer(parsed("https://b/2", "720p", bingeGroup="season")))}, binge="season")
        self.assertEqual(urls, ["https://a/1", "https://b/2"])
        urls, _, _ = self.run_play({"a": (0.1, answer(parsed("https://a/1", bingeGroup="x"))),
                                    "b": (1.5, answer(parsed("https://b/2", bingeGroup="season")))}, binge="season")
        self.assertEqual(urls, ["https://a/1"])

    def test_a_party_check_answers_at_the_first_file_known_to_be_it(self):
        # (Not only at a match: the room keeps asking for the rest.)
        urls, _, left = self.run_play({"a": (0.1, answer(parsed("https://a/1", "720p", languages=["en"]))),
                                       "b": (0.5, answer(parsed("https://b/2")))}, mode="all", prefs={"language": "hi"})
        self.assertEqual((urls, left), (["https://a/1"], 1))

    def test_asking_again_is_what_is_in(self):
        urls, took, _ = self.run_play({"a": (0, answer(parsed("https://a/1"))), "b": (1, answer(parsed("https://b/2")))}, mode="again")
        self.assertEqual(urls, ["https://a/1"])
        self.assertLess(took, 0.2)

    def test_plugins_alongside_when_nothing_is_known_to_be_it(self):
        self.run_play({"a": (0.1, answer(parsed("https://a/1", verified=False))), "b": (1, answer())}, has_plugins=True)
        self.plugins.assert_called_once()
        self.run_play({"a": (0.1, answer(parsed("https://a/1", "720p"))), "b": (1, answer())}, has_plugins=True)
        self.plugins.assert_not_called()

    def test_order_is_the_addons_not_who_answered_first(self):
        urls, _, _ = self.run_play({"first": (0.3, answer(parsed("https://a/1", "720p"))), "second": (0.1, answer(parsed("https://b/2", "720p")))})
        self.assertEqual(urls, ["https://a/1", "https://b/2"])

    def test_the_same_file_from_two_addons_once(self):
        a = parsed("https://a/1", infoHash="AB" * 20)
        b = parsed("https://b/1", infoHash="ab" * 20, checked=True)
        b["filename"] = a["filename"]
        urls, _, _ = self.run_play({"a": (0.1, answer(a)), "b": (0.1, answer(b))}, mode="everything")
        self.assertEqual(urls, ["https://b/1"])
        # (The one that could play wins over the add-ons' order.)
        c = parsed("https://c/1", infoHash="cd" * 20, cached=False)
        d = parsed("https://d/1", infoHash="cd" * 20)
        d["filename"] = c["filename"]
        urls, _, _ = self.run_play({"c": (0.1, answer(c)), "d": (0.1, answer(d))}, mode="everything")
        self.assertEqual(urls, ["https://d/1"])

    def test_one_addons_copies_through_two_services_both_stay(self):
        a = parsed("https://a/1", infoHash="ef" * 20, service="rd", cached=False)
        b = parsed("https://a/2", infoHash="ef" * 20, service="ad")
        b["filename"] = a["filename"]
        urls, _, _ = self.run_play({"a": (0.1, answer(a, b))}, mode="everything")
        self.assertEqual(urls, ["https://a/1", "https://a/2"])


class PartyCheck(Base):
    """A watch party's check (all=1) waits for every add-on, without asking for every source."""

    def test_every_addon_is_waited_for(self):
        got = {}

        def sources(ctype, vid, prefs, want, binge, mode, has_plugins):
            got["mode"] = mode
            return [], [], 0, None
        with mock.patch.object(playback, "play_sources", side_effect=sources), \
                mock.patch.object(playback, "film_releases", return_value=None), \
                mock.patch.object(playback.store, "profile_settings", return_value={}), \
                mock.patch.object(playback, "original_language", return_value="en"), \
                mock.patch.object(playback.store, "title", return_value={}), \
                mock.patch.object(playback, "library_state", return_value={}), \
                mock.patch.object(playback, "account_addons", return_value=[]), \
                mock.patch.object(playback, "plugin_streams", return_value=[]), \
                mock.patch.object(playback.cache, "put") as put, \
                mock.patch.object(playback, "cinemeta", return_value={}), \
                mock.patch.object(playback.store, "rating", return_value=None), \
                mock.patch.object(playback.store, "prompts", return_value=[]):
            info = playback.play_info("movie", VID, every_addon=True)
        self.assertEqual(got["mode"], "all")
        # ("Look for more" isn't remembered for it.)
        put.assert_not_called()
        self.assertNotIn("moreSources", info)
        self.assertEqual(info["pending"], 0)


class Kept(Base):
    """Each add-on's answer kept by itself; one ask at a time per add-on; a failure remembered a while."""

    def start(self, hosts, **k):
        with mock.patch.object(playback, "account_addons", return_value=self.addons(*hosts)):
            return playback.start_asks("stream", "movie", VID, NAMES, **k)[0]

    def settle(self):
        for _ in range(100):
            if not playback._asks:
                return
            time.sleep(0.02)

    def test_a_late_answer_is_kept_and_an_ask_is_joined(self):
        release = threading.Event()

        def slow(url, **k):
            release.wait(5)
            return {"streams": [stream()]}
        with mock.patch.object(playback, "get_json", side_effect=slow):
            first = self.start(["one.example"])
            second = self.start(["one.example"])
            self.assertIs(first[0][2], second[0][2])
            release.set()
            first[0][2].result(5)
        self.settle()
        kept = self.start(["one.example"])
        self.assertIsNone(kept[0][2])
        self.assertEqual([s["url"] for s in kept[0][1]["items"]], ["https://one.example/p/1"])

    def test_a_failed_addon_isnt_asked_again_at_once_by_home(self):
        with mock.patch.object(playback, "get_json", side_effect=OSError("timed out")):
            self.start(["one.example"])[0][2].result(5)
        self.settle()
        with mock.patch.object(playback, "account_addons", return_value=self.addons("one.example")):
            self.assertEqual(playback.start_asks("stream", "movie", VID, NAMES, background=True), ([], 1))
        # (A play asks it all the same.)
        with mock.patch.object(playback, "get_json", return_value={"streams": [stream(), stream(url="https://one.example/p/2")]}):
            self.assertIsNotNone(self.start(["one.example"])[0][2])

    def test_an_ask_done_at_once_doesnt_lock_up(self):
        # (A future already done when its callback is added runs it at once, on this thread.)
        done = Future()
        done.set_result(None)
        with mock.patch.object(playback._play_pool, "submit", return_value=done):
            t = threading.Thread(target=self.start, args=(["one.example"],), daemon=True)
            t.start()
            t.join(2)
        self.assertFalse(t.is_alive())
        self.assertNotIn(playback.answer_key("stream", "acc", "https://one.example/manifest.json", VID), playback._asks)

    def test_a_play_doesnt_wait_behind_a_refresh_that_hasnt_started(self):
        waiting = Future()
        waiting.background = True
        key = playback.answer_key("stream", "acc", "https://one.example/manifest.json", VID)
        playback._asks[key] = waiting
        mine = Future()
        with mock.patch.object(playback._play_pool, "submit", return_value=mine):
            got = self.start(["one.example"])
        self.assertIs(got[0][2], mine)
        self.assertTrue(waiting.cancelled())
        self.assertIs(playback._asks[key], mine)
        mine.set_result(None)

    def test_a_cancelled_background_ask_waits_for_the_plays_own(self):
        old, mine = Future(), Future()
        key = "addon:acc:x:" + VID
        playback._asks[key] = mine
        old.cancel()
        threading.Timer(0.2, mine.set_result, [answer(parsed("https://a/1"))]).start()
        items, left = playback.gather([(0, None, old, key)], time.time() + 2)
        self.assertEqual(([s["url"] for s in items], left), (["https://a/1"], 0))

    def test_an_ask_cancelled_while_waited_for_is_followed(self):
        # (wait() hands back a cancelled future once a worker reaches it: the replacement is waited for.)
        old, mine = Future(), Future()
        key = "addon:acc:y:" + VID
        threading.Timer(0.1, lambda: (playback._asks.__setitem__(key, mine), old.cancel(),
                                      old.set_running_or_notify_cancel())).start()
        threading.Timer(0.3, mine.set_result, [answer(parsed("https://a/1"))]).start()
        items, left = playback.gather([(0, None, old, key)], time.time() + 2)
        self.assertEqual(([s["url"] for s in items], left), (["https://a/1"], 0))

    def test_even_nothing_is_kept_a_while(self):
        # (So a player asking again doesn't ask it again; asked again after a couple of minutes.)
        key = "addon:acc:z:" + VID
        f = Future()
        f.set_result(answer(sure=False))
        playback._done(key, time.time(), f)
        self.assertIsNotNone(playback._kept_answer(key))
        later = time.time() + playback.EMPTY_TTL + 1
        with mock.patch.object(playback.time, "time", return_value=later):
            self.assertIsNone(playback._kept_answer(key))

    def test_a_player_asking_again_is_held_until_one_more_answers(self):
        release = threading.Event()

        def slow(url, **k):
            release.wait(5)
            return {"streams": [stream()]}
        with mock.patch.object(playback, "get_json", side_effect=slow):
            self.start(["one.example", "two.example"])
            threading.Timer(0.3, release.set).start()
            t = time.time()
            playback.wait_for_more(VID, 2, 3)
            self.assertTrue(0.25 <= time.time() - t < 2)
            self.settle()
            t = time.time()
            playback.wait_for_more(VID, 2, 3)
            self.assertLess(time.time() - t, 0.1)

    def test_a_single_verified_stream_isnt_asked_again(self):
        calls = []
        with mock.patch.object(playback, "get_json", side_effect=lambda url, **k: calls.append(url) or {"streams": [stream()]}):
            playback._ask({"name": "A", "url": "https://one.example/s.json", "resource": "stream", "vid": VID,
                           "names": NAMES, "account": "acc", "profile": "p1", "index": 0, "home": "one.example"})
        self.assertEqual(len(calls), 1)

    def test_a_thin_answer_is_asked_once_more(self):
        unnamed = stream(name="HD Server 1")
        answers = iter([{"streams": [unnamed]}, {"streams": [unnamed, stream(url="https://one.example/p/2")]}])
        with mock.patch.object(playback, "get_json", side_effect=lambda url, **k: next(answers)), \
                mock.patch.object(playback, "THIN_RETRY_AFTER_S", 0):
            got = playback._ask({"name": "A", "url": "https://one.example/s.json", "resource": "stream", "vid": VID,
                                 "names": NAMES, "account": "acc", "profile": "p1", "index": 0, "home": "one.example"})
        self.assertEqual(len(got["items"]), 2)


class OneToken(unittest.TestCase):
    """A player asking again keeps its token: the links it has keep their numbers, new ones come after."""

    def test_links_keep_their_numbers(self):
        from nightcap import playlinks
        a = {"url": "https://a/1", "filename": "A.mkv", "addon": "X"}
        b = {"url": "https://b/2", "filename": "B.mkv", "addon": "Y"}
        saved = {}
        with mock.patch.object(playlinks.store, "add_play_links", side_effect=lambda h, acc, dev, links, s: saved.update(row=links)):
            first = playlinks.issue({"id": VID, "streams": [a]}, "acc", "dev", "https://s")
        token = first["linksToken"]
        self.assertEqual(first["streams"][0]["url"], f"https://s/s/{token}/0")
        def change(h, acc, dev, fn):
            saved["row"] = fn(saved["row"])
            return saved["row"], 123
        with mock.patch.object(playlinks.store, "change_play_links", side_effect=change):
            again = playlinks.issue({"id": VID, "streams": [b, a]}, "acc", "dev", "https://s", token=token)
        self.assertEqual(again["linksToken"], token)
        self.assertEqual([s["url"] for s in again["streams"]], [f"https://s/s/{token}/1", f"https://s/s/{token}/0"])
        self.assertEqual(again["linksExpireAt"], 123)
        # (Another device's or an expired token: a new one.)
        with mock.patch.object(playlinks.store, "change_play_links", return_value=None), \
                mock.patch.object(playlinks.store, "add_play_links"):
            self.assertNotEqual(playlinks.issue({"id": VID, "streams": [a]}, "acc", "dev", "https://s", token=token)["linksToken"], token)


if __name__ == "__main__":
    unittest.main()
