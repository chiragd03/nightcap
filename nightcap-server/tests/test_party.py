"""Watch parties on the server: a source's size is marked exact only when it's the file's own byte count
(TVs match files by it), and the party timings' settings. (The relays and tickets: test_partyrelays.)

Run from nightcap-server/:  .venv/bin/python -m unittest tests.test_party
"""

import os
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("TMDB_API_KEY", "test")

from nightcap import config, playback  # noqa: E402

URL = "https://debrid.example/file"


def parsed(**s):
    return playback.parse_stream("Add-on", {"url": URL, **s}, 0)


class ExactSize(unittest.TestCase):

    def test_the_files_own_byte_count(self):
        s = parsed(behaviorHints={"videoSize": 4_212_345_678, "filename": "Film.2010.1080p.mkv"})
        self.assertEqual((s["size"], s["sizeExact"]), (4_212_345_678, True))

    def test_read_off_a_label_isnt(self):
        s = parsed(title="Film.2010.1080p.mkv 4.2 GB")
        self.assertEqual((s["size"], s["sizeExact"]), (4_200_000_000, False))

    def test_none_isnt(self):
        self.assertFalse(parsed(title="Film.mkv")["sizeExact"])

    def test_aiostreams_size_alone_isnt(self):
        s = parsed(streamData={"size": 4_200_000_000, "type": "http"})
        self.assertEqual((s["size"], s["sizeExact"]), (4_200_000_000, False))

    def test_aiostreams_agreeing_with_the_file_is(self):
        s = parsed(behaviorHints={"videoSize": 4_212_345_678}, streamData={"size": 4_212_345_678})
        self.assertTrue(s["sizeExact"])

    def test_aiostreams_disagreeing_isnt(self):
        s = parsed(behaviorHints={"videoSize": 4_212_345_678}, streamData={"size": 4_200_000_000})
        self.assertEqual((s["size"], s["sizeExact"]), (4_200_000_000, False))

    def test_a_size_that_isnt_a_whole_number_isnt(self):
        self.assertFalse(parsed(behaviorHints={"videoSize": "4212345678"})["sizeExact"])
        self.assertFalse(parsed(behaviorHints={"videoSize": True})["sizeExact"])
        self.assertTrue(parsed(behaviorHints={"videoSize": 4212345678.0})["sizeExact"])

    def test_a_round_label_like_size_isnt_even_as_videosize(self):
        # (AIOStreams passes a size it read off "4.2 GB" as videoSize and streamData.size alike.)
        for size in (4_200_000_000, 4_509_715_660, 734_003_200, 1_500_000_000):
            s = parsed(behaviorHints={"videoSize": size}, streamData={"size": size})
            self.assertFalse(s["sizeExact"], size)

    def test_a_plugin_source_never_is(self):
        s = playback.plugin_stream("My plugin", {"url": URL, "behaviorHints": {"videoSize": 4_212_345_678}}, 1000)
        self.assertFalse(s["sizeExact"])


class PartyTable(unittest.TestCase):

    def own(self, text):
        with tempfile.NamedTemporaryFile("w", suffix=".toml", delete=False) as f:
            f.write(text)
        self.addCleanup(os.unlink, f.name)
        return config.load(f.name)

    def test_defaults(self):
        self.assertEqual(config.load("")["party"], {"countdown_seconds": 3, "jump_wait_seconds": 6, "stall_wait_seconds": 20,
                                                   "behind_seconds": 3, "join_give_up_seconds": 45,
                                                   "good_match_seconds": 60})

    def test_a_file_of_ones_own_changes_one(self):
        party = self.own("[party]\ncountdown_seconds = 5\n")["party"]
        self.assertEqual((party["countdown_seconds"], party["stall_wait_seconds"]), (5, 20))

    def test_wrong_kind_or_name_stops_the_server(self):
        for text in ("[party]\ncountdown_seconds = 2.5\n", "[party]\nbehind_seconds = \"3\"\n", "[party]\nwait = 3\n"):
            with self.assertRaises(config.BadSetting, msg=text):
                self.own(text)

    def test_out_of_range_stops_the_server(self):
        for name, value in (("countdown_seconds", 1), ("countdown_seconds", 11), ("jump_wait_seconds", 3), ("jump_wait_seconds", 21),
                            ("stall_wait_seconds", 4), ("stall_wait_seconds", 61), ("behind_seconds", 1), ("behind_seconds", 31),
                            ("join_give_up_seconds", 14), ("join_give_up_seconds", 121)):
            with mock.patch.object(config.S.party, name, value), self.assertRaises(config.BadSetting, msg=f"{name}={value}"):
                config._check()
        config._check()

    def test_the_ends_of_each_range_are_fine(self):
        for name, (least, most) in config.PARTY_SECONDS.items():
            for value in (least, most):
                with mock.patch.object(config.S.party, name, value):
                    config._check()


if __name__ == "__main__":
    unittest.main()
