"""Live TV's list reading (livetv.py), without a database or the network.

Run from nightcap-server/:  env -u DATABASE_URL TMDB_API_KEY=x .venv/bin/python -m unittest tests.test_livetv
The lists here are made up: their addresses are example.invalid, nothing real.
"""

import os
import threading
import time
from datetime import datetime, timezone
import unittest
from unittest import mock

os.environ.setdefault("TMDB_API_KEY", "test")

from nightcap import livetv  # noqa: E402
from nightcap.errors import NotFound  # noqa: E402
from nightcap.livetv import NotAList, clean_name, kind_of, merge, monogram, parse  # noqa: E402

LIST = """﻿#EXTM3U x-tvg-url="https://example.invalid/guide.xml"
#EXTINF:-1 tvg-id="DWNews.de" tvg-logo="https://example.invalid/dw.png" tvg-language="English" group-title="News",DW News (1080p)
https://example.invalid/dw/1080.m3u8
#EXTINF:-1 tvg-id="DWNews.de" group-title="News",DW News (720p) [Geo-blocked]
https://example.invalid/dw/720.m3u8
#EXTINF:-1 tvg-id="DWNews.de@SD" tvg-language="German" group-title="Undefined",DW News HD
#EXTVLCOPT:http-user-agent=Something
https://example.invalid/dw/hd.m3u8
#EXTINF:-1 tvg-country="IN" tvg-language="Hindi;English" group-title="General;News",DD National
https://example.invalid/dd.m3u8
#EXTINF:-1 tvg-country="PK" tvg-language="Urdu" group-title='News',PTV News
https://example.invalid/ptv.m3u8
#EXTINF:-1 tvg-country="UK" group-title="Kids",Channel, With A Comma
https://example.invalid/comma.m3u8
#EXTINF:-1 tvg-country="INT" group-title="Music",Music 24
https://example.invalid/music.m3u8

#EXTINF:-1,No Address Follows
#EXTINF:-1 group-title="Movies",Films Plus
ftp://example.invalid/not-http
#EXTINF:-1,Plain One
#EXTGRP:Sport
https://example.invalid/plain.m3u8
"""


class Reading(unittest.TestCase):
    def setUp(self):
        self.lines = parse(LIST)

    def test_lines(self):
        names = [x["name"] for x in self.lines]
        # The line without an address and the one with an ftp address are left out.
        self.assertEqual(names, ["DW News (1080p)", "DW News (720p) [Geo-blocked]", "DW News HD", "DD National", "PTV News",
                                 "Channel, With A Comma", "Music 24", "Plain One"])

    def test_attributes(self):
        dw, dd, ptv, comma = self.lines[0], self.lines[3], self.lines[4], self.lines[5]
        self.assertEqual(dw["countries"], ["DE"])          # from its tvg-id
        self.assertEqual(dw["languages"], ["en"])
        self.assertEqual(dw["height"], 1080)
        self.assertEqual(dw["logo"], "https://example.invalid/dw.png")
        self.assertTrue(self.lines[1]["limited"])
        self.assertEqual(dd["languages"], ["hi", "en"])
        self.assertEqual(ptv["group"], "News")              # single quotes
        self.assertEqual(comma["countries"], ["GB"])        # UK is GB
        self.assertEqual(self.lines[6]["countries"], ["INT"])
        self.assertEqual(self.lines[7]["group"], "Sport")   # from #EXTGRP

    def test_not_a_list(self):
        with self.assertRaises(NotAList):
            parse("<html>Not found</html>")
        with self.assertRaises(NotAList):
            parse("#EXTM3U\n#EXTINF:-1,Nothing\n")

    def test_most(self):
        old = livetv.L
        try:
            livetv.L = type("L", (), {"max_channels": 2})()
            self.assertEqual(len(parse(LIST)), 2)
        finally:
            livetv.L = old


class Merging(unittest.TestCase):
    def setUp(self):
        self.channels = merge(parse(LIST))
        self.by_name = {c["name"]: c for c in self.channels}

    def test_one_channel_each(self):
        self.assertEqual(sorted(self.by_name), ["Channel, With A Comma", "DD National", "DW News", "Music 24", "PTV News",
                                                "Plain One"])

    def test_streams_best_first(self):
        dw = self.by_name["DW News"]
        # Sharpest first; the geo-blocked one last; the unsaid one counts as 720p.
        self.assertEqual(dw["streams"], ["https://example.invalid/dw/1080.m3u8", "https://example.invalid/dw/hd.m3u8",
                                         "https://example.invalid/dw/720.m3u8"])
        self.assertEqual(dw["languages"], ["en", "de"])
        self.assertEqual(dw["kind"], "news")
        self.assertEqual(dw["mono"], "DW")

    def test_kinds(self):
        self.assertEqual(self.by_name["DD National"]["kind"], "news")   # General says less than News
        self.assertEqual(self.by_name["Plain One"]["kind"], "sports")
        self.assertEqual(self.by_name["Channel, With A Comma"]["kind"], "kids")

    def test_ids_stay(self):
        again = {c["name"]: c["id"] for c in merge(parse(LIST))}
        self.assertEqual(again, {n: c["id"] for n, c in self.by_name.items()})

    def test_no_address_in_cards(self):
        card = livetv._card(self.by_name["DW News"], set())
        self.assertNotIn("example.invalid/dw/", str(card))


class Names(unittest.TestCase):
    def test_clean(self):
        self.assertEqual(clean_name("Al Jazeera English (1080p) [Not 24/7]"), "Al Jazeera English")
        self.assertEqual(clean_name("Star Sports 1 HD"), "Star Sports 1")

    def test_monogram(self):
        self.assertEqual(monogram("Al Jazeera English"), "AJE")
        self.assertEqual(monogram("France 24"), "F24")
        self.assertEqual(monogram("NHK World"), "NHK")
        self.assertEqual(monogram("Euronews"), "EUR")

    def test_kind_of(self):
        self.assertEqual(kind_of("Undefined"), "other")
        self.assertEqual(kind_of(None), "other")
        self.assertEqual(kind_of("Films"), "movies")
        self.assertEqual(kind_of("Bollywood Hits"), "bollywood hits")


class Places(unittest.TestCase):
    def test_from(self):
        ch = lambda countries, languages: {"countries": countries, "languages": languages}
        # Countries: one of them (no country counts as international).
        self.assertTrue(livetv._from(ch(["IN"], ["hi"]), ["IN", "PK"], []))
        self.assertFalse(livetv._from(ch(["DE"], ["en"]), ["IN", "INT"], []))
        self.assertTrue(livetv._from(ch([], []), ["IN", "INT"], []))
        # Languages: one of them (or, with "Not said" picked, none said).
        self.assertTrue(livetv._from(ch(["IN"], ["hi", "en"]), ["IN"], ["en"]))
        self.assertFalse(livetv._from(ch(["IN"], ["ta"]), ["IN"], ["hi"]))
        self.assertFalse(livetv._from(ch(["IN"], []), ["IN"], ["hi"]))
        self.assertTrue(livetv._from(ch(["IN"], []), ["IN"], ["hi", "none"]))   # "Not said" picked
        self.assertFalse(livetv._from(ch(["IN"], ["ta"]), ["IN"], ["none"]))
        # Nothing picked: everything.
        self.assertTrue(livetv._from(ch(["DE"], ["de"]), [], []))

    def test_languages_said(self):
        said = {"languages": ["hi"]}
        unsaid = {"languages": []}
        self.assertFalse(livetv.languages_said([]))
        self.assertFalse(livetv.languages_said([said, unsaid]))            # 50%: under 60%
        self.assertTrue(livetv.languages_said([said, said, said, unsaid, unsaid]))   # 60%

    def test_not_said_option(self):
        every = merge(parse(LIST))
        options = livetv._options(every, every)["languages"]
        self.assertEqual(options[-1], {"id": "none", "name": "Not said", "count": 3})

    def test_kinds_counted_after_filters(self):
        every = merge(parse(LIST))
        near = [c for c in livetv._in_countries(every, ["PK"]) if livetv._from(c, [], [])]
        options = livetv._options(every, near)
        self.assertEqual([(k["id"], k["count"]) for k in options["kinds"]], [(near[0]["kind"], 1)])
        self.assertGreater(len(options["countries"]), 1)        # countries still count every channel


OWN = """#EXTM3U
#EXTINF:-1 x-id="m1" x-row="Cricket" x-start="2026-11-05T13:30+05:30" x-end="2026-11-05T22:00+05:30" x-about="2nd ODI",India vs Australia HD
https://example.invalid/c/1.m3u8
#EXTINF:-1 x-id="m2" x-row="Cricket" x-start="2026-11-06T13:30+05:30" x-end="2026-11-06T22:00+05:30",India vs Australia HD
https://example.invalid/c/2.m3u8
#EXTINF:-1 x-id="door" x-row="Home cameras",Front door
https://example.invalid/c/3.m3u8
#EXTINF:-1 x-id="late" x-row="Cricket" x-status="live" x-start="2026-11-01T10:00+05:30" x-end="2026-11-01T12:00+05:30",Running late
https://example.invalid/c/4.m3u8
#EXTINF:-1 x-row="Family",Old one
https://example.invalid/c/5.m3u8
#EXTINF:-1 x-row="Family" x-start="2026-11-05T09:00",No offset
https://example.invalid/c/6.m3u8
"""


class OwnLists(unittest.TestCase):
    def setUp(self):
        self.lines = parse(OWN, "America/Toronto")
        self.by_name = {c["name"]: c for c in merge(self.lines)}
        self.m1 = next(c for c in merge(self.lines) if c["streams"][0].endswith("/1.m3u8"))

    def test_fields(self):
        x = self.lines[0]["x"]
        self.assertEqual(x["row"], "Cricket")
        self.assertEqual(x["start"], 1793865600)                  # 2026-11-05 08:00 UTC
        # Without an offset: the household's timezone (Toronto, 5 hours behind UTC in November).
        self.assertEqual(self.lines[5]["x"]["start"], 1793887200)

    def test_own_id_keeps_items_apart(self):
        # Two matches of the same name are two (their own ids); the name is kept as written.
        same = [c for c in merge(self.lines) if c["name"] == "India vs Australia HD"]
        self.assertEqual(len(same), 2)
        self.assertEqual(self.m1["about"], "2nd ODI")
        self.assertEqual(self.m1["streams"], ["https://example.invalid/c/1.m3u8"])
        again = [c["id"] for c in merge(parse(OWN.replace("India vs Australia HD", "IND v AUS")))]
        self.assertIn(self.m1["id"], again)                       # renamed: the same id

    def test_states(self):
        before, during, after = 1793865600 - 60, 1793865600 + 60, 1793896200 + 60
        self.assertEqual(livetv.state(self.m1, before), "upcoming")
        self.assertEqual(livetv.state(self.m1, during), "live")
        self.assertEqual(livetv.state(self.m1, after), "ended")
        self.assertEqual(livetv.state(self.by_name["Front door"], during), "24/7")
        self.assertEqual(livetv.state(self.by_name["Running late"], after), "live")   # what it says wins
        self.assertIsNone(livetv.state({"name": "DW News"}, during))                  # an ordinary channel

    def test_row_order(self):
        chs = [c for c in merge(self.lines) if c.get("row") == "Cricket"]
        during = 1793865600 + 60
        # Live ones first (the one running late, then the one just started), then upcoming soonest first.
        self.assertEqual([c["name"] for c in livetv._in_row(chs, during)],
                         ["India vs Australia HD", "Running late", "India vs Australia HD"])
        self.assertEqual(livetv._in_row(chs, during)[0]["id"], self.m1["id"])

    def test_read_with_and_without_the_extension(self):
        # (A made-up extension: items naming "known" in x-how are opened as it says; others naming one aren't kept.)
        class Extension:
            FIELD = "x-how"
            read = staticmethod(lambda text: {"known": {"a": 1}})
            for_play = staticmethod(lambda how: {"extra": how})
        text = OWN.replace('x-id="door"', 'x-how="known" x-id="door"').replace('x-row="Family" x-start', 'x-how="other" x-row="Family" x-start')
        old = livetv.get_text
        try:
            livetv.get_text = lambda *a, **k: text
            with mock.patch.object(livetv, "_extension", return_value=Extension):
                lines, how, found = livetv._read("https://example.invalid/list.m3u")
                self.assertIn({"name": "x-row", "count": 6}, found)
                self.assertEqual(how, {"known": {"a": 1}})
                self.assertNotIn("No offset", [x["name"] for x in lines])      # names one it hasn't
                door = next(c for c in merge(lines) if c["name"] == "Front door")
                self.assertEqual(door["streams"], [{"u": "https://example.invalid/c/3.m3u8", "r": "known"}])
            with mock.patch.object(livetv, "_extension", return_value=None):
                names = [x["name"] for x in livetv._read("https://example.invalid/list.m3u")[0]]
            self.assertIn("Front door", names)          # (without it, the attribute is just an attribute)
        finally:
            livetv.get_text = old

    def test_card(self):
        card = livetv._card(self.m1, set(), 1793865600 + 60)
        self.assertEqual((card["state"], card["startsAt"], card["about"]), ("live", 1793865600000, "2nd ODI"))
        self.assertNotIn("example.invalid/c/", str(card))
        self.assertNotIn("state", livetv._card(merge(parse(LIST))[0], set()))


MAPPED = """#EXTM3U
#EXTINF:-1 match="ind-aus" ch="Willow" when="1793865600000" till="1793896200" sec="Cricket" tvg-logo="https://example.invalid/p.png",India vs Australia
https://example.invalid/w.m3u8
#EXTINF:-1 match="ind-aus" ch="Sky" when="2026-11-05T13:30+05:30" sec="Cricket",India vs Australia
https://example.invalid/s.m3u8
"""


class Mapping(unittest.TestCase):
    def test_roles_for(self):
        m = livetv.roles_for({"row": "SEC", "start": "", "nope": "x"})
        self.assertEqual(m["row"], "sec")            # lower case, like the attributes
        self.assertEqual(m["start"], "x-start")      # empty: the default
        self.assertNotIn("nope", m)

    def test_mapped_fields(self):
        fields = {"row": "sec", "start": "when", "end": "till", "group": "match", "channel": "ch"}
        lines = parse(MAPPED, "UTC", fields)
        x = lines[0]["x"]
        self.assertEqual((x["row"], x["group"], x["channel"]), ("Cricket", "ind-aus", "Willow"))
        self.assertEqual(x["start"], 1793865600)     # epoch ms
        self.assertEqual(x["end"], 1793896200)       # epoch s
        self.assertEqual(lines[1]["x"]["start"], 1793865600)   # ISO
        # Unmapped, the same list has none of its own fields.
        self.assertEqual(parse(MAPPED)[0]["x"], {})

    def test_country_and_language(self):
        text = """#EXTM3U
#EXTINF:-1 nation="PK" lang="Urdu" tvg-country="IN",Mapped Channel
https://example.invalid/m.m3u8
"""
        line = parse(text, "UTC", {"country": "nation", "language": "lang"})[0]
        self.assertEqual((line["countries"], line["languages"]), (["PK"], ["ur"]))
        self.assertEqual(line["x"], {})                  # not its own fields
        line = parse(text)[0]                            # unmapped: tvg-country, tvg-language
        self.assertEqual((line["countries"], line["languages"]), (["IN"], []))

    def test_kind(self):
        text = """#EXTM3U
#EXTINF:-1 group-title="India" genre="News",One
https://example.invalid/1.m3u8
#EXTINF:-1 group-title="Türkiye;USA",Two
https://example.invalid/2.m3u8
#EXTINF:-1,Three
#EXTGRP:Music
https://example.invalid/3.m3u8
"""
        one, two, three = parse(text)                        # defaults: group-title is the category
        self.assertEqual((one["group"], one["countries"], three["group"]), ("India", [], "Music"))
        one, two, three = parse(text, "UTC", {"kind": "genre"})
        self.assertEqual((one["group"], two["group"], three["group"]), ("News", None, None))   # #EXTGRP is group-title's
        self.assertEqual(one["x"], {})
        # One tag, another role: group-title is each channel's country (by name), and there's no category.
        one, two, three = parse(text, "UTC", {"country": "group-title", "kind": livetv.NO_FIELD})
        self.assertEqual((one["countries"], two["countries"]), (["IN"], ["TR", "US"]))
        self.assertEqual((one["group"], three["group"]), (None, None))

    def test_by_country_list(self):
        # A list by country has a channel once per country it's in: still one channel, in both.
        text = """#EXTM3U
#EXTINF:-1 tvg-id="Euro.fr" group-title="France",Euro One
https://example.invalid/e.m3u8
#EXTINF:-1 tvg-id="Euro.fr" group-title="Belgium",Euro One
https://example.invalid/e.m3u8
"""
        chs = merge(parse(text, "UTC", {"country": "group-title", "kind": livetv.NO_FIELD}))
        self.assertEqual([c["countries"] for c in chs], [["FR", "BE"]])
        self.assertEqual(chs[0]["id"], merge(parse(text))[0]["id"])     # the same id as unmapped

    def test_country_names(self):
        from nightcap.livetv_places import country_code
        self.assertEqual([country_code(x) for x in ("in", "UK", "India", "united states", "Côte d'Ivoire",
                                                    "Ivory Coast", "Turkiye", "Nowhere")],
                         ["IN", "GB", "IN", "US", "CI", "CI", "TR", None])

    def test_field_names(self):
        found = {f["name"]: f["count"] for f in livetv.field_names(MAPPED)}
        self.assertEqual((found["match"], found["ch"], found["till"]), (2, 2, 1))
        self.assertNotIn("india vs australia", found)
        self.assertNotIn("example.invalid", str(livetv.field_names(MAPPED)))   # names only, no values


EVENTS = """#EXTM3U
#EXTINF:-1 x-id="a1" x-event-id="final" x-channel="Main" x-row="Sports",Cup Final
https://example.invalid/a1.m3u8
#EXTINF:-1 x-id="b1" x-row="Sports",Highlights
https://example.invalid/b1.m3u8
#EXTINF:-1 x-id="a2" x-event-id="final" x-channel="Alternate" x-row="Sports",Cup Final
https://example.invalid/a2.m3u8
#EXTINF:-1 x-id="c1" x-event-id="solo" x-row="Sports",Solo Match
https://example.invalid/c1.m3u8
"""


class Grouping(unittest.TestCase):
    def test_one_card_per_event(self):
        chs = merge(parse(EVENTS))
        cards = livetv._grouped(chs, set(), 0)
        self.assertEqual([c["name"] for c in cards], ["Cup Final", "Highlights", "Solo Match"])
        final = cards[0]
        self.assertEqual([m["name"] for m in final["channels"]], ["Main", "Alternate"])
        self.assertEqual(final["id"], final["channels"][0]["id"])         # the card plays its first channel
        self.assertEqual(len({m["id"] for m in final["channels"]}), 2)    # each channel its own item
        self.assertNotIn("channels", cards[2])                            # one item: a plain card
        self.assertNotIn("example.invalid", str(cards))


class PlayAnswerTest(unittest.TestCase):
    """A channel's play answer: the streams' own addresses; only the extension's behind playback links."""

    def answer(self, found, extension=None):
        ch = {"id": "c1", "name": "DW News"}
        issued = lambda a, *_: {**a, "linksExpireAt": 1, "streams": [{**s, "url": "https://me/s/t/0"} for s in a["streams"]]}
        with mock.patch.object(livetv, "_fresh_before_play"), \
                mock.patch.object(livetv, "_channel", return_value=ch), \
                mock.patch.object(livetv, "state", return_value="live"), \
                mock.patch.object(livetv, "_streams", return_value=found), \
                mock.patch.object(livetv, "_card", return_value={"id": "c1"}), \
                mock.patch.object(livetv, "me", return_value="p1"), \
                mock.patch.object(livetv.store, "livetv_favourites", return_value=set()), \
                mock.patch.object(livetv, "_extension", return_value=extension), \
                mock.patch.object(livetv.playlinks, "issue", side_effect=issued) as issue:
            return livetv.play("a1", "c1", "d1", "https://me"), issue

    def test_own_addresses(self):
        got, issue = self.answer([("https://example.invalid/dw/1080.m3u8", None), ("https://example.invalid/dw.ts", None)])
        self.assertEqual([s["url"] for s in got["streams"]], ["https://example.invalid/dw/1080.m3u8", "https://example.invalid/dw.ts"])
        self.assertEqual([s["hls"] for s in got["streams"]], [True, False])
        self.assertNotIn("linksExpireAt", got)
        issue.assert_not_called()

    def test_extension_streams_keep_their_place(self):
        ext = mock.Mock(for_play=lambda how: {"recipe": {"r": how}})
        got, issue = self.answer([("https://example.invalid/a.m3u8", None), ("https://example.invalid/b", "x"),
                                  ("https://example.invalid/c.m3u8", None)], ext)
        self.assertEqual([s["url"] for s in got["streams"]],
                         ["https://example.invalid/a.m3u8", "https://me/s/t/0", "https://example.invalid/c.m3u8"])
        self.assertEqual(got["streams"][1]["recipe"], {"r": "x"})
        self.assertEqual(got["linksExpireAt"], 1)
        issue.assert_called_once()
        # (Asked to last a match day: 10 hours as the running time, not sent on.)
        self.assertEqual(issue.call_args[0][0]["runtimeMs"], livetv.LIVE_LINK_HOURS * 3600_000)
        self.assertNotIn("runtimeMs", got)

    def test_only_extension_streams_while_not_loaded(self):
        with mock.patch.object(livetv.extensions, "expected", return_value=True):
            with self.assertRaises(livetv.NotReady):
                self.answer([("https://example.invalid/b", "x")], None)
            got, _ = self.answer([("https://example.invalid/a.m3u8", None), ("https://example.invalid/b", "x")], None)
        self.assertEqual([s["url"] for s in got["streams"]], ["https://example.invalid/a.m3u8"])
        with mock.patch.object(livetv.extensions, "expected", return_value=False):
            got, _ = self.answer([("https://example.invalid/b", "x")], None)       # (as ever: none to play)
        self.assertEqual(got["streams"], [])

    def test_every_extension_stream_failing_is_a_try_again(self):
        def broken(how):
            raise RuntimeError("made up")
        ext = mock.Mock(for_play=broken)
        with mock.patch.object(livetv.log, "warning"):
            with self.assertRaises(livetv.Unavailable) as raised:
                self.answer([("https://example.invalid/b", "x"), ("https://example.invalid/c", "y")], ext)
            self.assertEqual(raised.exception.reason, "cannot_open")
            self.assertEqual(str(raised.exception), "This channel can't be opened now. Trying again in a minute.")
            self.assertNotIsInstance(raised.exception, livetv.NotReady)
            # (With a plain stream too: that one plays.)
            got, _ = self.answer([("https://example.invalid/a.m3u8", None), ("https://example.invalid/b", "x")], ext)
        self.assertEqual([s["url"] for s in got["streams"]], ["https://example.invalid/a.m3u8"])

    def test_an_extension_stream_that_fails_is_left_out(self):
        def for_play(how):
            if how == "bad":
                raise RuntimeError("made up")
            return None if how == "none" else {"recipe": {"r": how}}
        ext = mock.Mock(for_play=for_play)
        with mock.patch.object(livetv.log, "warning") as warning:
            got, issue = self.answer([("https://example.invalid/a.m3u8", None), ("https://example.invalid/b", "bad"),
                                      ("https://example.invalid/n", "none"), ("https://example.invalid/c", "x")], ext)
        self.assertEqual([s["url"] for s in got["streams"]], ["https://example.invalid/a.m3u8", "https://me/s/t/0"])
        self.assertEqual(got["streams"][1]["recipe"], {"r": "x"})
        self.assertEqual(warning.call_count, 2)


class ExtensionGuardTest(unittest.TestCase):
    """An extension that's incomplete or fails, or extensions set up but not loaded yet: never a list
    kept with less in it, and never an error past the one stream or list."""

    TEXT = '#EXTM3U\n#EXTINF:-1 x-how="known",Door\nhttps://example.invalid/d.m3u8\n#EXTINF:-1,Plain\nhttps://example.invalid/p.m3u8\n'

    def setUp(self):
        livetv._incomplete.clear()

    URL = "https://example.invalid/list.m3u"

    def keep(self, extension, expected=False, had=None, waiting=False):
        """_read_and_keep with [extension] as the server's, extensions set up or not ([expected]), and
        the list's kept copy with the extension's items or without ([had]; None: none kept):
        (raised, saved, failed noted, read)."""
        kept = {"v": 2, "streams": {}, "how": {"known": {}}} if had else {"c1": ["https://example.invalid/p.m3u8"]}
        rows = [] if had is None else [{"list_id": livetv._list_id(self.URL), "streams": livetv._pack(kept)}]
        with mock.patch.object(livetv.extensions, "get", return_value=extension), \
                mock.patch.object(livetv.extensions, "expected", return_value=expected), \
                mock.patch.object(livetv.extensions, "waiting", return_value=waiting), \
                mock.patch.object(livetv.store, "livetv_streams", return_value=rows), \
                mock.patch.object(livetv, "get_text", return_value=self.TEXT) as read, \
                mock.patch.object(livetv, "_account_settings", return_value={}), \
                mock.patch.object(livetv.store, "save_livetv_list") as save, \
                mock.patch.object(livetv.store, "livetv_list_failed") as failed, \
                mock.patch.object(livetv, "forget"):
            try:
                livetv._read_and_keep("a1", self.URL)
                raised = None
            except (ValueError, livetv.NotReady) as e:
                raised = e
        return raised, save, failed, read

    def test_incomplete(self):
        for missing in ("FIELD", "read", "for_play"):
            livetv._incomplete.clear()
            ext = mock.Mock(spec=[x for x in ("FIELD", "read", "for_play") if x != missing])
            if missing != "FIELD":
                ext.FIELD = "x-how"
            with mock.patch.object(livetv.extensions, "get", return_value=ext), \
                    mock.patch.object(livetv.log, "warning") as warning:
                self.assertIsNone(livetv._extension())
                self.assertIsNone(livetv._extension())
            self.assertEqual(warning.call_count, 1, missing)           # (said once)
        ext = mock.Mock(FIELD=5, read=lambda t: {}, for_play=lambda h: {})
        with mock.patch.object(livetv.extensions, "get", return_value=ext), mock.patch.object(livetv.log, "warning"):
            self.assertIsNone(livetv._extension())
        whole = mock.Mock(FIELD="x-how", read=lambda t: {}, for_play=lambda h: {})
        with mock.patch.object(livetv.extensions, "get", return_value=whole):
            self.assertIs(livetv._extension(), whole)

    def test_a_read_that_fails_keeps_the_last_copy(self):
        def broken(text):
            raise KeyError("made up")
        for read in (broken, lambda text: None, lambda text: ["known"]):
            ext = mock.Mock(FIELD="x-how", read=read, for_play=lambda h: {})
            with mock.patch.object(livetv.log, "warning") as warning:
                raised, save, failed, _ = self.keep(ext)
            self.assertIsInstance(raised, ValueError)
            save.assert_not_called()
            failed.assert_called_once()                     # (Settings says it couldn't be read)
            self.assertEqual(warning.call_count, 1)
            self.assertNotIn("example.invalid", str(warning.call_args))

    def test_a_good_extension_is_used(self):
        ext = mock.Mock(FIELD="x-how", read=lambda t: {"known": {"a": 1}}, for_play=lambda h: {})
        raised, save, failed, _ = self.keep(ext)
        self.assertIsNone(raised)
        save.assert_called_once()
        failed.assert_not_called()

    def test_not_loaded_keeps_a_copy_with_its_items(self):
        incomplete = mock.Mock(spec=["FIELD"], FIELD="x-how")
        for ext in (None, incomplete):               # (not loaded, or loaded but incomplete)
            for had in (True, None):                 # (a copy with its items, or never read)
                for waiting in (True, False):
                    with mock.patch.object(livetv.log, "warning"):
                        raised, save, failed, read = self.keep(ext, expected=True, had=had, waiting=waiting)
                    self.assertIsInstance(raised, livetv.NotReady)
                    self.assertIn("starting" if waiting else "log", str(raised))
                    save.assert_not_called()
                    failed.assert_not_called()       # (not the list's fault)
                    read.assert_not_called()

    def test_not_loaded_reads_a_list_without_its_items(self):
        # (Kept with none of its items: nothing to lose, read as ever.)
        raised, save, failed, read = self.keep(None, expected=True, had=False)
        self.assertIsNone(raised)
        save.assert_called_once()

    def test_not_ready_is_a_503(self):
        import asyncio
        from nightcap import api
        self.assertFalse(issubclass(livetv.NotReady, ValueError))     # (not a 400)
        import json
        got = asyncio.run(api.on_unavailable(None, livetv.NotReady("not now")))
        self.assertEqual(got.status_code, 503)
        self.assertEqual(got.headers["retry-after"], "60")
        self.assertEqual(json.loads(got.body), {"error": "not now"})
        # (Each kind says which it is, for the apps to tell them apart.)
        for waiting, reason in ((True, "starting"), (False, "not_loaded")):
            with mock.patch.object(livetv.extensions, "waiting", return_value=waiting):
                body = json.loads(asyncio.run(api.on_unavailable(None, livetv._not_ready())).body)
            self.assertEqual(body["reason"], reason)

    def test_settings_changed_while_not_ready_arent_saved(self):
        url = self.URL
        kept = {"livetv_urls": [{"url": url}]}
        with mock.patch.object(livetv.store, "secrets", return_value=kept), \
                mock.patch.object(livetv.store, "save_secrets") as saved, \
                mock.patch.object(livetv.store, "livetv_streams", return_value=[]), \
                mock.patch.object(livetv.extensions, "get", return_value=None), \
                mock.patch.object(livetv.extensions, "expected", return_value=True), \
                mock.patch.object(livetv.extensions, "waiting", return_value=True):
            with self.assertRaises(livetv.NotReady):
                livetv.set_list_settings("a1", livetv._list_id(url), fields={"kind": "x-kind"})
            saved.assert_not_called()
            # (How often it's read, with the mapping as it was: saved, nothing read.)
            livetv.set_list_settings("a1", livetv._list_id(url), refresh_minutes=livetv.L.refresh_choices_minutes[0])
            saved.assert_called_once()

    def test_a_read_that_cant_be_kept_keeps_the_last_copy(self):
        ext = mock.Mock(FIELD="x-how", read=lambda t: {"known": object()}, for_play=lambda h: {})
        with mock.patch.object(livetv.log, "warning"):
            raised, save, failed, _ = self.keep(ext)
        self.assertIsInstance(raised, ValueError)
        save.assert_not_called()

    def test_no_extensions_set_up_is_as_before(self):
        # (No repository set: read and kept as ever, whatever was kept; the kept copy isn't even looked at.)
        for had in (True, False, None):
            raised, save, failed, read = self.keep(None, expected=False, had=had)
            self.assertIsNone(raised)
            save.assert_called_once()
        with mock.patch.object(livetv.store, "livetv_streams", side_effect=AssertionError("looked at")):
            with mock.patch.object(livetv.extensions, "expected", return_value=False), \
                    mock.patch.object(livetv, "get_text", return_value=self.TEXT), \
                    mock.patch.object(livetv, "_account_settings", return_value={}), \
                    mock.patch.object(livetv.store, "save_livetv_list"), mock.patch.object(livetv, "forget"):
                livetv._read_and_keep("a1", self.URL)
        with mock.patch.object(livetv.extensions.S.extensions, "repo", ""):
            self.assertFalse(livetv.extensions.expected())
        with mock.patch.object(livetv.extensions.S.extensions, "repo", "someone/things"):
            self.assertTrue(livetv.extensions.expected())

    def test_channels_skips_a_never_read_list_while_waiting(self):
        with mock.patch.object(livetv, "_sweep"), \
                mock.patch.object(livetv.store, "livetv_lists", return_value=[]), \
                mock.patch.object(livetv, "_lists", return_value=[{"url": "https://example.invalid/list.m3u"}]), \
                mock.patch.object(livetv.extensions, "get", return_value=None), \
                mock.patch.object(livetv.extensions, "expected", return_value=True), \
                mock.patch.object(livetv.extensions, "waiting", return_value=True), \
                mock.patch.object(livetv.store, "livetv_streams", return_value=[]), \
                mock.patch.object(livetv, "get_text") as read, \
                mock.patch.object(livetv.store, "save_livetv_list") as save:
            livetv._memory.clear()
            self.assertEqual(livetv.channels("a1"), [])
            # (Looked at again within a minute, not kept for the usual while.)
            self.assertLessEqual(livetv._memory["a1"][2], time.time() + 61)
            livetv._memory.clear()
        read.assert_not_called()
        save.assert_not_called()


class FreshBeforePlayTest(unittest.TestCase):
    """A play first reads a list read again often (its addresses may have expired) that has the channel
    and is due, waited for a while at most."""

    def setUp(self):
        livetv._reading.clear()

    def run_it(self, rows, has, entries=None, errors=(), read=None):
        entries = entries or [{"url": "https://a.invalid/1.m3u", "refresh_minutes": 15},
                              {"url": "https://a.invalid/2.m3u", "refresh_minutes": 15}]
        lids = [livetv._list_id(e["url"]) for e in entries]
        rows = [{"list_id": lids[i], "read_at": at, "error": "down" if i in errors else None} for i, at in rows.items()]
        done = []
        with mock.patch.object(livetv, "_lists", return_value=entries), \
                mock.patch.object(livetv.store, "livetv_lists", return_value=rows), \
                mock.patch.object(livetv, "_lists_with", return_value={lids[i] for i in has}), \
                mock.patch.object(livetv, "_read_and_keep", side_effect=read or (lambda a, url, **k: done.append(url))):
            livetv._fresh_before_play("a1", "c1")
            for _ in range(50):
                if not livetv._reading:
                    break
                time.sleep(0.01)
        return [next(i for i, e in enumerate(entries) if e["url"] == u) for u in done]

    def ago(self, minutes):
        return datetime.fromtimestamp(time.time() - minutes * 60, timezone.utc)

    def test_a_due_list_with_the_channel_is_read_first(self):
        self.assertEqual(self.run_it({0: self.ago(20), 1: self.ago(20)}, has={0}), [0])

    def test_fresh_lists_are_left(self):
        self.assertEqual(self.run_it({0: self.ago(5), 1: self.ago(5)}, has={0, 1}), [])

    def test_a_list_read_daily_isnt_waited_for(self):
        entries = [{"url": "https://a.invalid/1.m3u"}]
        self.assertEqual(self.run_it({0: self.ago(25 * 60)}, has={0}, entries=entries), [])

    def test_a_list_whose_last_read_failed_isnt_waited_for(self):
        self.assertEqual(self.run_it({0: self.ago(20), 1: self.ago(20)}, has={0, 1}, errors={0}), [1])

    def test_waited_for_at_most_a_while(self):
        slow = threading.Event()
        with mock.patch.object(livetv.L, "read_before_play_seconds", 0.2):
            started = time.monotonic()
            self.run_it({0: self.ago(20)}, has={0}, entries=[{"url": "https://a.invalid/1.m3u", "refresh_minutes": 15}],
                        read=lambda *a, **k: slow.wait(2))
            took = time.monotonic() - started
        slow.set()
        self.assertLess(took, 1.5)

    def test_a_read_that_fails_plays_the_last_copy(self):
        def fail(*a, **k):
            raise ValueError("down")
        self.run_it({0: self.ago(20)}, has={0}, entries=[{"url": "https://a.invalid/1.m3u", "refresh_minutes": 15}], read=fail)
        self.assertEqual(livetv._reading, {})

    def test_a_read_going_on_is_waited_for_not_done_twice(self):
        entry = {"url": "https://a.invalid/1.m3u", "refresh_minutes": 15}
        lid = livetv._list_id(entry["url"])
        self.assertTrue(livetv._start_reading(lid))
        threading.Timer(0.2, livetv._done_reading, [lid]).start()
        started = time.monotonic()
        self.assertEqual(self.run_it({0: self.ago(20)}, has={0}, entries=[entry]), [])
        self.assertGreaterEqual(time.monotonic() - started, 0.15)


class PlayAfterListChangedTest(unittest.TestCase):
    """Channels kept in memory older than the lists: the play looks once more at the lists as they are."""

    def test_memory_older_than_the_lists(self):
        ch = {"id": "c1", "name": "DW News"}
        streams = iter([[], [("https://example.invalid/dw.m3u8", None)]])
        with mock.patch.object(livetv, "_fresh_before_play"), \
                mock.patch.object(livetv, "_channel", return_value=ch) as channel, \
                mock.patch.object(livetv, "_streams", side_effect=lambda *a: next(streams)), \
                mock.patch.object(livetv, "forget") as forget, \
                mock.patch.object(livetv, "state", return_value=None), \
                mock.patch.object(livetv, "_card", return_value={"id": "c1"}), \
                mock.patch.object(livetv, "me", return_value="p1"), \
                mock.patch.object(livetv.store, "livetv_favourites", return_value=set()):
            got = livetv.play("a1", "c1", "d1", "https://me")
        forget.assert_called_once_with("a1")
        self.assertEqual(channel.call_count, 3)      # (once to refuse one not on, once after the lists, once more)
        self.assertEqual([s["url"] for s in got["streams"]], ["https://example.invalid/dw.m3u8"])

    def test_a_preview_doesnt_read_first(self):
        with mock.patch.object(livetv, "_fresh_before_play") as fresh, \
                mock.patch.object(livetv, "_channel", return_value={"id": "c1", "name": "x"}), \
                mock.patch.object(livetv, "_streams", return_value=[("https://example.invalid/x.m3u8", None)]), \
                mock.patch.object(livetv, "state", return_value=None), \
                mock.patch.object(livetv, "_card", return_value={"id": "c1"}), \
                mock.patch.object(livetv, "me", return_value="p1"), \
                mock.patch.object(livetv.store, "livetv_favourites", return_value=set()):
            livetv.play("a1", "c1", "d1", "https://me", fresh=False)
            fresh.assert_not_called()
            livetv.play("a1", "c1", "d1", "https://me")
            fresh.assert_called_once()

    def test_gone_after_the_lists_changed(self):
        with mock.patch.object(livetv, "_fresh_before_play"), \
                mock.patch.object(livetv, "_channel", side_effect=[{"id": "c1", "name": "x"}, {"id": "c1", "name": "x"}, NotFound("No such channel")]), \
                mock.patch.object(livetv, "_streams", return_value=[]), \
                mock.patch.object(livetv, "forget"):
            with self.assertRaises(NotFound):
                livetv.play("a1", "c1", "d1", "https://me")


class MemoryDueTest(unittest.TestCase):
    """The household's channels in memory are looked at again once one of its lists is due."""

    def setUp(self):
        livetv._memory.clear()

    def test_due_list_looked_at_again(self):
        entry = {"url": "https://a.invalid/1.m3u", "refresh_minutes": 15}
        lid = livetv._list_id(entry["url"])
        at = datetime.fromtimestamp(time.time() - 14 * 60, timezone.utc)
        row = {"list_id": lid, "read_at": at, "cards": livetv._pack([])}
        with mock.patch.object(livetv, "_lists", return_value=[entry]), \
                mock.patch.object(livetv.store, "livetv_lists", return_value=[row]) as lists, \
                mock.patch.object(livetv, "_read_later") as later:
            livetv.channels("a1")
            livetv.channels("a1")
            self.assertEqual(lists.call_count, 1)           # (kept: not due yet)
            future = time.time() + 2 * 60
            with mock.patch.object(livetv.time, "time", return_value=future):
                livetv.channels("a1")
            self.assertEqual(lists.call_count, 2)
            later.assert_called_once()
        livetv._memory.clear()


class OwnItemsApartTest(unittest.TestCase):
    """An item with a row or times of its own isn't merged with a plain channel of the same name."""

    def test_plain_channels_keep_their_ids(self):
        import hashlib
        ch = livetv.merge(livetv.parse("#EXTM3U\n#EXTINF:-1 tvg-country=\"IN\" x-status=\"24/7\",DD News\nhttps://a.invalid/d.m3u8\n"))[0]
        self.assertEqual(ch["id"], hashlib.sha256("ddnews|IN".encode()).hexdigest()[:12])

    def test_an_items_id_stays_as_its_times_change(self):
        a = livetv.merge(livetv.parse("#EXTM3U\n#EXTINF:-1 x-row=\"Cricket\",A vs B\nhttps://a.invalid/m.m3u8\n"))[0]
        b = livetv.merge(livetv.parse("#EXTM3U\n#EXTINF:-1 x-row=\"Cricket\" x-status=\"live\" x-end=\"99999999999\",A vs B\nhttps://a.invalid/m.m3u8\n"))[0]
        self.assertEqual(a["id"], b["id"])

    def test_match_and_channel_of_one_name(self):
        text = ("#EXTM3U\n#EXTINF:-1 tvg-country=\"IN\",Star Sports 1\nhttps://a.invalid/plain.m3u8\n"
                "#EXTINF:-1 tvg-country=\"IN\" x-row=\"Cricket\" x-end=\"1000\",Star Sports 1\nhttps://a.invalid/match.m3u8\n")
        chs = livetv.merge(livetv.parse(text))
        self.assertEqual(len(chs), 2)
        plain = next(c for c in chs if not c.get("row"))
        self.assertIsNone(livetv.state(plain))
        self.assertEqual(plain["streams"], ["https://a.invalid/plain.m3u8"])
        match = next(c for c in chs if c.get("row"))
        self.assertEqual(livetv.state(match), livetv.ENDED)

    def test_across_lists(self):
        a = livetv.merge(livetv.parse("#EXTM3U\n#EXTINF:-1 tvg-country=\"IN\",Star Sports 1\nhttps://a.invalid/p.m3u8\n"))
        b = livetv.merge(livetv.parse("#EXTM3U\n#EXTINF:-1 tvg-country=\"IN\" x-row=\"Cricket\" x-end=\"1000\",Star Sports 1\nhttps://a.invalid/m.m3u8\n"))
        every = livetv._combine([a, b])
        self.assertEqual(len(every), 2)
        self.assertEqual(sum(livetv.state(c) == livetv.ENDED for c in every), 1)


if __name__ == "__main__":
    unittest.main()
