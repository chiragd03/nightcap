"""The server's extensions (extensions.py): downloaded and loaded as it starts, without the network.

Run from nightcap-server/:  env -u DATABASE_URL TMDB_API_KEY=x .venv/bin/python -m unittest tests.test_extensions
The repository and its releases here are made up.
"""

import base64
import io
import json
import os
import shutil
import sys
import tarfile
import tempfile
import threading
import time
import unittest
from unittest import mock
from urllib.error import HTTPError, URLError

os.environ.setdefault("TMDB_API_KEY", "test")

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey  # noqa: E402
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat  # noqa: E402

from nightcap import extensions  # noqa: E402
from nightcap.version import VERSION  # noqa: E402

TOKEN = "made-up-token-0123456789"
MKDTEMP = tempfile.mkdtemp
ASSET_URL = "https://api.github.com/repos/someone/things/releases/assets/7"
SIG_URL = "https://api.github.com/repos/someone/things/releases/assets/8"
SIGNER = Ed25519PrivateKey.generate()          # (made up for the tests, as the release team's would be)
KEY = base64.b64encode(SIGNER.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)).decode()
OTHER = Ed25519PrivateKey.generate()
SECRETS = {"SECRETS_KEY": "made-up-secrets-key"}


def bundle(files, links=()):
    """A .tar.gz of {path: text}, and symbolic links [(path, target)]."""
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz") as t:
        for path, text in files.items():
            data = text.encode()
            info = tarfile.TarInfo(path)
            info.size = len(data)
            t.addfile(info, io.BytesIO(data))
        for path, target in links:
            info = tarfile.TarInfo(path)
            info.type, info.linkname = tarfile.SYMTYPE, target
            t.addfile(info)
    return out.getvalue()


def releases(*names, draft=False, signed=True):
    """One release holding [names] (each with its .sig next to it, if [signed])."""
    named = [x for n in names for x in ([n, n + ".sig"] if signed else [n])]
    return [{"draft": draft, "published_at": "2026-11-01T00:00:00Z",
             "assets": [{"name": n, "url": SIG_URL if n.endswith(".sig") else ASSET_URL} for n in named]}]


class Answer(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.close()


GOOD = {
    "livetv.py": "from .. import version\nfrom . import _helper\nVERSION_SEEN = version.VERSION\nWORD = _helper.WORD\n",
    "_helper.py": "WORD = 'hello'\n",
    "other/__init__.py": "NAME = 'other'\n",
    "notes.txt": "not a plug-in\n",
}


class LoadCase(unittest.TestCase):
    """load() with GitHub made up, and the state it leaves cleared after."""

    def setUp(self):
        self.folders = []
        self.clear()

    def tearDown(self):
        self.clear()
        for folder in self.folders:
            shutil.rmtree(folder, ignore_errors=True)

    def clear(self):
        extensions._forget()

    def mkdtemp(self, **kw):
        folder = MKDTEMP(**kw)
        self.folders.append(folder)
        return folder

    def run_load(self, repo="someone/things", token=TOKEN, listed=None, data=None, fail=None, wait=None,
                 key=KEY, signature=None, after=None):
        """load() with GitHub answering [listed] (the releases), [data] (the asset) and its [signature]
        (unsaid: the test signer's of [data]), or raising [fail]."""
        asked = []

        def opened(url, accept="application/vnd.github+json"):
            asked.append(url)
            if wait:
                wait.wait(5)
                raise URLError("too late")      # (so nothing more is asked once the test is over)
            if fail:
                raise fail
            if url == ASSET_URL:
                self.assertEqual(accept, "application/octet-stream")
                return Answer(data)
            if url == SIG_URL:
                self.assertEqual(accept, "application/octet-stream")
                return Answer(SIGNER.sign(extensions.signed(data)) if signature is None else signature)
            self.assertIn("/repos/someone/things/releases", url)
            return Answer(json.dumps(listed if listed is not None else []).encode())

        with mock.patch.object(extensions.S.extensions, "repo", repo), \
                mock.patch.object(extensions.S.extensions, "key", key), \
                mock.patch.object(extensions, "GITHUB_TOKEN", token), \
                mock.patch.object(extensions, "_open", side_effect=opened), \
                mock.patch.object(extensions.tempfile, "mkdtemp", side_effect=self.mkdtemp), \
                mock.patch.object(extensions.log, "warning") as warning, \
                mock.patch.object(extensions.log, "info") as info:
            extensions.load()
            if after:
                after()             # (while GitHub is still made up)
        lines = [c.args[0] % c.args[1:] for c in warning.call_args_list + info.call_args_list]
        self.assertTrue(all(TOKEN not in line for line in lines))
        return asked, [c.args[0] % c.args[1:] for c in warning.call_args_list], lines


class ExtensionsTest(LoadCase):

    # ---- Off ----

    def test_no_settings(self):
        asked, warned, lines = self.run_load(repo="", token="")
        self.assertEqual((asked, lines), ([], []))
        self.assertIsNone(extensions.get("livetv"))

    def test_repository_without_a_token(self):
        asked, warned, _ = self.run_load(token="")
        self.assertEqual(asked, [])
        self.assertEqual(len(warned), 1)
        self.assertIn("GITHUB_TOKEN", warned[0])
        self.assertIsNone(extensions.get("livetv"))

    def test_a_token_without_a_repository(self):
        asked, _, lines = self.run_load(repo="")
        self.assertEqual((asked, lines), ([], []))

    def test_a_repository_not_owner_slash_repo(self):
        asked, warned, _ = self.run_load(repo="https://github.com/someone/things")
        self.assertEqual(asked, [])
        self.assertEqual(len(warned), 1)

    # ---- A good bundle ----

    def test_a_good_bundle(self):
        asked, warned, lines = self.run_load(listed=releases(extensions.asset_name()), data=bundle(GOOD))
        self.assertEqual(warned, [])
        livetv = extensions.get("livetv")
        self.assertEqual((livetv.VERSION_SEEN, livetv.WORD), (VERSION, "hello"))     # reaches the server's modules and its own
        self.assertEqual(extensions.get("other").NAME, "other")                       # a folder is one too
        self.assertIsNone(extensions.get("_helper"))                                  # (its files aren't plug-ins)
        self.assertIsNone(extensions.get("notes"))
        self.assertEqual(asked[-2:], [ASSET_URL, SIG_URL])
        self.assertEqual(len(lines), 1)

    def test_the_newest_release_holding_it(self):
        old = {"draft": False, "published_at": "2026-01-01T00:00:00Z",
               "assets": [{"name": extensions.asset_name(), "url": "https://api.github.com/old"}]}
        asked, warned, _ = self.run_load(listed=[old] + releases(extensions.asset_name()), data=bundle(GOOD))
        self.assertEqual((warned, asked[-2:]), ([], [ASSET_URL, SIG_URL]))

    def test_a_draft_or_pre_release_isnt_used(self):
        for kind in ("draft", "prerelease"):
            listed = [{**releases(extensions.asset_name())[0], kind: True}]
            asked, warned, _ = self.run_load(listed=listed, data=bundle(GOOD))
            self.assertEqual(len(asked), 1)
            self.assertEqual(len(warned), 1)
            self.assertIsNone(extensions.get("livetv"))

    def test_a_cut_off_download(self):
        whole = bundle({**GOOD, "z.py": "Z = 1\n" + "#" * 3000 + "\n"})
        for cut in (len(whole) // 3, len(whole) - 40, len(whole) - 2):
            _, warned, _ = self.run_load(listed=releases(extensions.asset_name()), data=whole[:cut])
            self.assertEqual(len(warned), 1, cut)
            self.assertIsNone(extensions.get("livetv"))

    def test_more_after_the_bundle(self):
        for extra in (b"junk", bundle({"evil.py": "X = 1\n"})):
            _, warned, _ = self.run_load(listed=releases(extensions.asset_name()), data=bundle(GOOD) + extra)
            self.assertEqual(len(warned), 1)
            self.assertIsNone(extensions.get("evil"))
            self.assertIsNone(extensions.get("livetv"))

    def test_a_sparse_or_absolute_file_is_refused(self):
        out = io.BytesIO()
        with tarfile.open(fileobj=out, mode="w:gz") as t:
            info = tarfile.TarInfo("livetv.py")
            info.type, info.size = tarfile.GNUTYPE_SPARSE, 0
            t.addfile(info)
        for data in (out.getvalue(), bundle({**GOOD, "/abs.py": "X = 1\n"})):
            _, warned, _ = self.run_load(listed=releases(extensions.asset_name()), data=data)
            self.assertEqual(len(warned), 1)
            self.assertIsNone(extensions.get("livetv"))

    def test_every_plug_in_failing_leaves_nothing(self):
        _, warned, _ = self.run_load(listed=releases(extensions.asset_name()), data=bundle({"p.py": "raise RuntimeError\n"}))
        self.assertEqual(len(warned), 1)
        self.assertIn("p (RuntimeError)", warned[0])
        self.assertNotIn(extensions.PACKAGE, sys.modules)
        self.assertFalse(any(os.path.exists(f) for f in self.folders))

    def test_done_late_is_loaded_then(self):
        late = threading.Event()
        listed = json.dumps(releases(extensions.asset_name())).encode()
        data = bundle(GOOD)

        def opened(url, accept="application/vnd.github+json"):
            if url == ASSET_URL:
                late.wait(5)
                return Answer(data)
            if url == SIG_URL:
                return Answer(SIGNER.sign(extensions.signed(data)))
            return Answer(listed)
        with mock.patch.object(extensions.S.extensions, "repo", "someone/things"), \
                mock.patch.object(extensions.S.extensions, "key", KEY), \
                mock.patch.object(extensions, "GITHUB_TOKEN", TOKEN), \
                mock.patch.object(extensions, "_open", side_effect=opened), \
                mock.patch.object(extensions.tempfile, "mkdtemp", side_effect=self.mkdtemp), \
                mock.patch.object(extensions.S.advanced.timeouts, "extensions_seconds", 0.2), \
                mock.patch.object(extensions.log, "warning") as warning, \
                mock.patch.object(extensions.log, "info"):
            extensions.load()
            self.assertIsNone(extensions.get("livetv"))         # (the server started without it)
            self.assertTrue(extensions.waiting())
            self.assertIn("didn't answer", warning.call_args.args[0])
            late.set()
            worker = next(t for t in threading.enumerate() if t.name == "extensions")
            worker.join(5)
        self.assertIsNotNone(extensions.get("livetv"))          # (loaded once it was in)
        self.assertFalse(extensions.waiting())

    def test_stopped_while_downloading_leaves_no_folder(self):
        late = threading.Event()
        listed = json.dumps(releases(extensions.asset_name())).encode()
        data = bundle(GOOD)

        def opened(url, accept="application/vnd.github+json"):
            if url == ASSET_URL:
                late.wait(5)
                return Answer(data)
            if url == SIG_URL:
                return Answer(SIGNER.sign(extensions.signed(data)))
            return Answer(listed)
        with mock.patch.object(extensions.S.extensions, "repo", "someone/things"), \
                mock.patch.object(extensions.S.extensions, "key", KEY), \
                mock.patch.object(extensions, "GITHUB_TOKEN", TOKEN), \
                mock.patch.object(extensions, "_open", side_effect=opened), \
                mock.patch.object(extensions.tempfile, "mkdtemp", side_effect=self.mkdtemp), \
                mock.patch.object(extensions.S.advanced.timeouts, "extensions_seconds", 0.2), \
                mock.patch.object(extensions.log, "warning"), mock.patch.object(extensions.log, "info"):
            extensions.load()
            worker = next(t for t in threading.enumerate() if t.name == "extensions")
            extensions._forget()                                # (the server stopping)
            late.set()
            worker.join(5)
        self.assertIsNone(extensions.get("livetv"))
        self.assertTrue(self.folders)
        self.assertFalse(any(os.path.exists(f) for f in self.folders))

    def test_a_loaded_bundle_is_removed_when_loaded_again(self):
        self.run_load(listed=releases(extensions.asset_name()), data=bundle(GOOD))
        first = list(self.folders)
        self.assertTrue(os.path.exists(first[0]))
        self.run_load(repo="")
        self.assertFalse(os.path.exists(first[0]))

    def test_no_folder_left_when_not_loaded(self):
        self.run_load(listed=releases(extensions.asset_name()), data=bundle({"notes.txt": "x"}))
        self.assertTrue(self.folders)
        self.assertFalse(any(os.path.exists(f) for f in self.folders))

    def test_a_plug_in_that_fails_leaves_the_others(self):
        files = {**GOOD, "broken.py": "raise RuntimeError('no')\n"}
        _, warned, _ = self.run_load(listed=releases(extensions.asset_name()), data=bundle(files))
        self.assertEqual(len(warned), 1)
        self.assertIn("broken (RuntimeError)", warned[0])
        self.assertIsNone(extensions.get("broken"))
        self.assertIsNotNone(extensions.get("livetv"))

    def test_a_plug_in_interrupting_leaves_no_folder(self):
        files = {**GOOD, "stops.py": "raise KeyboardInterrupt\n"}
        with mock.patch.object(extensions.tempfile, "mkdtemp", side_effect=self.mkdtemp):
            folder = extensions._unpack(bundle(files))
        self.assertTrue(os.path.exists(folder))
        with self.assertRaises(KeyboardInterrupt):
            extensions._load(folder, threading.Event())
        self.assertIsNone(extensions.get("livetv"))
        self.assertNotIn(extensions.PACKAGE, sys.modules)
        self.assertFalse(any(os.path.exists(f) for f in self.folders))

    def test_a_plug_in_ending_the_process_doesnt(self):
        files = {**GOOD, "quits.py": "import sys\nsys.exit(3)\n"}
        _, warned, _ = self.run_load(listed=releases(extensions.asset_name()), data=bundle(files))
        self.assertEqual(len(warned), 1)
        self.assertIn("quits (SystemExit)", warned[0])
        self.assertIsNotNone(extensions.get("livetv"))

    def test_loaded_again_is_the_new_bundle(self):
        self.run_load(listed=releases(extensions.asset_name()), data=bundle({"livetv.py": "X = 1\n"}))
        self.assertEqual(extensions.get("livetv").X, 1)
        self.run_load(listed=releases(extensions.asset_name()), data=bundle({"livetv.py": "X = 2\n"}))
        self.assertEqual(extensions.get("livetv").X, 2)
        self.run_load(repo="")
        self.assertIsNone(extensions.get("livetv"))

    def test_live_tv_uses_the_loaded_plug_in(self):
        plugin = "FIELD = 'x-how'\nread = lambda text: {'known': {'a': 1}}\nfor_play = lambda how: {'extra': how}\n"
        self.run_load(listed=releases(extensions.asset_name()), data=bundle({"livetv.py": plugin}))
        from nightcap import livetv
        text = "#EXTM3U\n#EXTINF:-1 x-how=\"known\",Door\nhttps://example.invalid/d.m3u8\n"
        with mock.patch.object(livetv, "get_text", return_value=text):
            lines, how, _ = livetv._read("https://example.invalid/list.m3u")
        self.assertEqual(how, {"known": {"a": 1}})
        self.assertEqual(lines[0]["x"]["how"], "known")

    def test_the_list_check_tool_imports(self):
        with mock.patch.object(extensions.S.extensions, "repo", ""):
            import nightcap.livetv_check  # noqa: F401

    # ---- Not loaded ----

    def test_github_too_slow(self):
        slow = threading.Event()
        try:
            with mock.patch.object(extensions.S.advanced.timeouts, "extensions_seconds", 0.2):
                _, warned, _ = self.run_load(listed=releases(extensions.asset_name()), data=bundle(GOOD), wait=slow)
        finally:
            slow.set()
        self.assertEqual(len(warned), 1)
        self.assertIn("didn't answer", warned[0])
        self.assertIsNone(extensions.get("livetv"))

    def test_a_file_not_on_github_isnt_followed(self):
        listed = [{"draft": False, "published_at": "2026-11-01T00:00:00Z",
                   "assets": [{"name": extensions.asset_name(), "url": "https://elsewhere.example/x"}]}]
        asked, warned, _ = self.run_load(listed=listed, data=bundle(GOOD))
        self.assertEqual(len(asked), 1)
        self.assertEqual(len(warned), 1)

    def test_unpacks_too_big(self):
        files = {**GOOD, "big.txt": "x" * 50_000}
        with mock.patch.object(extensions, "MAX_BYTES", 20_000):
            _, warned, _ = self.run_load(listed=releases(extensions.asset_name()), data=bundle(files))
        self.assertEqual(len(warned), 1)
        self.assertIn("too big", warned[0])
        self.assertIsNone(extensions.get("livetv"))

    def test_too_many_files(self):
        with mock.patch.object(extensions, "MAX_FILES", 3):
            _, warned, _ = self.run_load(listed=releases(extensions.asset_name()), data=bundle(GOOD))
        self.assertEqual(len(warned), 1)
        self.assertIsNone(extensions.get("livetv"))

    def test_a_file_and_a_folder_of_one_name(self):
        files = {**GOOD, "livetv/__init__.py": "X = 2\n"}
        _, warned, _ = self.run_load(listed=releases(extensions.asset_name()), data=bundle(files))
        self.assertEqual(len(warned), 1)
        self.assertIsNone(extensions.get("livetv"))


    def test_the_wrong_version(self):
        asked, warned, _ = self.run_load(listed=releases("extensions-0.1.tar.gz", "extensions-99.0.tar.gz"),
                                         data=bundle(GOOD))
        self.assertEqual(len(asked), 1)                     # (nothing downloaded)
        self.assertEqual(len(warned), 1)
        self.assertIn(extensions.asset_name(), warned[0])
        self.assertIsNone(extensions.get("livetv"))

    def test_no_network(self):
        _, warned, _ = self.run_load(fail=URLError("no route to the network"))
        self.assertEqual(warned, ["Extensions not loaded: URLError (tried again in 1 min)"])
        self.assertIsNone(extensions.get("livetv"))

    def test_github_refusing_says_its_answer_not_the_token(self):
        error = HTTPError("https://api.github.com/repos/someone/things/releases", 401, f"Bad credentials {TOKEN}", {}, None)
        _, warned, _ = self.run_load(fail=error)
        self.assertEqual(warned, ["Extensions not loaded: GitHub answered 401: check GITHUB_TOKEN can read "
                                  "NIGHTCAP_EXTENSIONS_REPO (tried again in 1 min)"])

    def test_not_a_tar_gz(self):
        _, warned, _ = self.run_load(listed=releases(extensions.asset_name()), data=b"not a bundle")
        self.assertEqual(len(warned), 1)
        self.assertIsNone(extensions.get("livetv"))

    def test_a_file_outside_it_is_refused(self):
        _, warned, _ = self.run_load(listed=releases(extensions.asset_name()),
                                     data=bundle({**GOOD, "../outside.py": "X = 1\n"}))
        self.assertEqual(len(warned), 1)
        self.assertIsNone(extensions.get("livetv"))

    def test_a_link_is_refused(self):
        _, warned, _ = self.run_load(listed=releases(extensions.asset_name()),
                                     data=bundle(GOOD, links=[("link.py", "/etc/passwd")]))
        self.assertEqual(len(warned), 1)
        self.assertIsNone(extensions.get("livetv"))

    def test_too_big(self):
        with mock.patch.object(extensions, "MAX_BYTES", 100):
            _, warned, _ = self.run_load(listed=releases(extensions.asset_name()), data=bundle(GOOD) + b"x" * 200)
        self.assertEqual(len(warned), 1)
        self.assertIsNone(extensions.get("livetv"))

    def test_no_plug_in_in_it(self):
        _, warned, _ = self.run_load(listed=releases(extensions.asset_name()), data=bundle({"notes.txt": "x"}))
        self.assertEqual(len(warned), 1)
        self.assertIsNone(extensions.get("livetv"))


class SignatureTest(LoadCase):
    """The bundle's signature, checked against NIGHTCAP_EXTENSIONS_KEY before anything in it is unpacked."""

    def refused(self, **kw):
        asked, warned, _ = self.run_load(**{"listed": releases(extensions.asset_name()), "data": bundle(GOOD), **kw})
        self.assertIsNone(extensions.get("livetv"))
        self.assertEqual(len(warned), 1)
        self.assertEqual(self.folders, [])                   # (nothing unpacked)
        return asked, warned[0]

    def test_no_key(self):
        asked, warned = self.refused(key="")
        self.assertEqual(asked, [])                          # (nothing asked of GitHub)
        self.assertIn("NIGHTCAP_EXTENSIONS_KEY is missing", warned)

    def test_not_a_key(self):
        for key in ("not base64!", base64.b64encode(b"x" * 31).decode(), base64.b64encode(b"x" * 33).decode(),
                    "-----BEGIN PUBLIC KEY-----"):
            asked, warned = self.refused(key=key)
            self.assertEqual(asked, [], key)
            self.assertIn("isn't a valid key", warned)
            self.assertNotIn(key, warned)                    # (never the key itself)

    def test_unsigned(self):
        asked, warned = self.refused(listed=releases(extensions.asset_name(), signed=False))
        self.assertNotIn(ASSET_URL, asked)                   # (not even downloaded)
        self.assertIn(".sig", warned)

    def test_signed_by_another_key(self):
        data = bundle(GOOD)
        _, warned = self.refused(data=data, signature=OTHER.sign(extensions.signed(data)))
        self.assertIn("doesn't match: check NIGHTCAP_EXTENSIONS_KEY", warned)
        self.assertNotIn(KEY, warned)

    def test_signature_of_another_bundle(self):
        _, warned = self.refused(signature=SIGNER.sign(extensions.signed(bundle({"livetv.py": "X = 1\n"}))))
        self.assertIn("doesn't match", warned)

    def test_a_changed_bundle(self):
        data = bundle(GOOD)
        swapped = bundle({**GOOD, "livetv.py": "X = 'not the signed one'\n"})
        _, warned = self.refused(data=swapped, signature=SIGNER.sign(extensions.signed(data)))
        self.assertIn("doesn't match", warned)

    def test_signed_for_another_version_or_without_its_name(self):
        data = bundle(GOOD)
        for signature in (SIGNER.sign(data), SIGNER.sign(extensions.signed(data, version="0.1"))):
            _, warned = self.refused(data=data, signature=signature)
            self.assertIn("doesn't match", warned)

    def test_refused_once_not_tried_again(self):
        data = bundle(GOOD)
        asked, warned = self.refused(data=data, signature=OTHER.sign(extensions.signed(data)))
        self.assertNotIn("tried again", warned)
        self.assertFalse(extensions.waiting())

    def test_not_a_signature(self):
        data = bundle(GOOD)
        for signature in (b"", SIGNER.sign(extensions.signed(data))[:63], SIGNER.sign(extensions.signed(data)) + b"\n", b"x" * 2000):
            self.refused(data=data, signature=signature)

    def test_the_signature_from_another_release_isnt_used(self):
        data = bundle(GOOD)
        newest = releases(extensions.asset_name(), signed=False)[0]
        older = {"draft": False, "published_at": "2026-01-01T00:00:00Z",
                 "assets": [{"name": extensions.asset_name() + ".sig", "url": SIG_URL}]}
        self.refused(listed=[older, newest], data=data)

    def test_a_signature_not_on_github_isnt_followed(self):
        listed = releases(extensions.asset_name())
        listed[0]["assets"][1]["url"] = "https://elsewhere.example/x.sig"
        asked, _ = self.refused(listed=listed)
        self.assertEqual(len(asked), 1)


class RetryTest(LoadCase):
    """Not loaded as the server starts: tried again in the background until it is."""

    def test_no_network_at_start_then_network(self):
        data = bundle(GOOD)
        listed = json.dumps(releases(extensions.asset_name())).encode()
        up, asked = threading.Event(), []

        def opened(url, accept="application/vnd.github+json"):
            asked.append(url)
            if not up.is_set():
                raise URLError("no route to the network")
            return Answer(data if url == ASSET_URL else SIGNER.sign(extensions.signed(data)) if url == SIG_URL else listed)
        with mock.patch.object(extensions.S.extensions, "repo", "someone/things"), \
                mock.patch.object(extensions.S.extensions, "key", KEY), \
                mock.patch.object(extensions.S.extensions, "retry_first_minutes", 0.1 / 60), \
                mock.patch.object(extensions.S.extensions, "retry_most_minutes", 0.2 / 60), \
                mock.patch.object(extensions, "MIN_RETRY_SECONDS", 0.05), \
                mock.patch.object(extensions, "GITHUB_TOKEN", TOKEN), \
                mock.patch.object(extensions, "_open", side_effect=opened), \
                mock.patch.object(extensions.tempfile, "mkdtemp", side_effect=self.mkdtemp), \
                mock.patch.object(extensions.log, "warning") as warning, \
                mock.patch.object(extensions.log, "info"):
            extensions.load()
            self.assertIsNone(extensions.get("livetv"))
            self.assertTrue(extensions.waiting())
            for _ in range(100):                     # (a few tries, each failing)
                if len(asked) >= 3:
                    break
                time.sleep(0.05)
            self.assertGreaterEqual(warning.call_count, 3)
            up.set()
            for _ in range(100):
                if extensions.get("livetv"):
                    break
                time.sleep(0.05)
            self.assertIsNotNone(extensions.get("livetv"))
            self.assertFalse(extensions.waiting())
            # (Loaded: not asked again.)
            seen = len(asked)
            time.sleep(0.5)
            self.assertEqual(len(asked), seen)
        self.assertFalse(any(t.name == "extensions" and t.is_alive() for t in threading.enumerate()))

    def test_the_waits_double_up_to_the_most(self):
        waits = []

        class Stop:
            def is_set(self):
                return len(waits) >= 6

            def wait(self, seconds):
                waits.append(seconds)
                return len(waits) >= 6
        with mock.patch.object(extensions.S.extensions, "retry_first_minutes", 1.0), \
                mock.patch.object(extensions.S.extensions, "retry_most_minutes", 10.0), \
                mock.patch.object(extensions, "_fetch", side_effect=URLError("down")), \
                mock.patch.object(extensions.log, "warning"):
            extensions._keep_trying("someone/things", None, Stop(), threading.Event())
        self.assertEqual(waits, [60, 120, 240, 480, 600, 600])
        # (A setting of 0 still waits: never asked over and over.)
        waits.clear()
        with mock.patch.object(extensions.S.extensions, "retry_first_minutes", 0.0), \
                mock.patch.object(extensions.S.extensions, "retry_most_minutes", 0.0), \
                mock.patch.object(extensions, "_fetch", side_effect=URLError("down")), \
                mock.patch.object(extensions.log, "warning"):
            extensions._keep_trying("someone/things", None, Stop(), threading.Event())
        self.assertEqual(set(waits), {extensions.MIN_RETRY_SECONDS})

    def test_stopped_stops_trying(self):
        with mock.patch.object(extensions.S.extensions, "retry_first_minutes", 0.05 / 60), \
                mock.patch.object(extensions.S.extensions, "retry_most_minutes", 0.05 / 60), \
                mock.patch.object(extensions, "MIN_RETRY_SECONDS", 0.05):
            def stopped():
                time.sleep(0.2)                 # (a few tries)
                self.assertTrue(extensions.waiting())
                extensions._forget()
                time.sleep(0.3)
            self.run_load(fail=URLError("down"), after=stopped)
        self.assertFalse(extensions.waiting())
        self.assertFalse(any(t.name == "extensions" and t.is_alive() for t in threading.enumerate()))

    def test_cut_short_is_tried_again(self):
        data = bundle(GOOD)
        listed = releases(extensions.asset_name())
        listed[0]["assets"][0]["size"] = len(data) + 10
        _, warned, _ = self.run_load(listed=listed, data=data, after=lambda: self.assertTrue(extensions.waiting()))
        self.assertIn("cut short", warned[0])
        self.assertIn("tried again", warned[0])
        listed[0]["assets"][0]["size"] = len(data)
        self.run_load(listed=listed, data=data)
        self.assertIsNotNone(extensions.get("livetv"))

    def test_a_cut_short_signature_is_tried_again(self):
        data = bundle(GOOD)
        listed = releases(extensions.asset_name())
        listed[0]["assets"][1]["size"] = 64
        _, warned, _ = self.run_load(listed=listed, data=data, signature=SIGNER.sign(extensions.signed(data))[:40])
        self.assertIn("cut short", warned[0])
        self.assertIn("tried again", warned[0])

    def test_a_full_disk_is_tried_again(self):
        def full(*a, **k):
            raise OSError(28, "No space left on device")
        with mock.patch.object(tarfile.TarFile, "extractall", full):
            _, warned, _ = self.run_load(listed=releases(extensions.asset_name()), data=bundle(GOOD),
                                         after=lambda: self.assertTrue(extensions.waiting()))
        self.assertIn("couldn't be unpacked here", warned[0])
        self.assertIn("tried again", warned[0])

    def test_a_signed_bundle_that_wont_load_isnt_tried_again(self):
        for files in ({**GOOD, "livetv/__init__.py": "X = 2\n"}, {"notes.txt": "x"}, {"p.py": "raise RuntimeError\n"},
                      {**GOOD, "../outside.py": "X = 1\n"}):
            _, warned, _ = self.run_load(listed=releases(extensions.asset_name()), data=bundle(files),
                                         after=lambda: self.assertFalse(extensions.waiting()))
            self.assertEqual(len(warned), 1)
            self.assertNotIn("tried again", warned[0])

    def test_settings_that_are_wrong_arent_tried_again(self):
        for kw in ({"token": ""}, {"key": ""}, {"repo": "not a repo"}):
            asked, warned, _ = self.run_load(**kw, after=lambda: self.assertFalse(extensions.waiting()))
            self.assertEqual(asked, [])
        self.assertFalse(any(t.name == "extensions" and t.is_alive() for t in threading.enumerate()))


def get(path, headers=()):
    """[path] asked of the server's app (no network): {"status", "headers", "body"}."""
    import asyncio
    from urllib.parse import unquote
    from nightcap import api
    raw, _, qs = path.partition("?")
    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "GET", "scheme": "http",
             "path": unquote(raw), "raw_path": raw.encode(), "query_string": qs.encode(), "root_path": "",
             "headers": [(b"host", b"server.example")] + [(k.lower().encode(), v.encode()) for k, v in headers],
             "client": ("192.0.2.1", 1), "server": ("server.example", 80)}
    out = {"body": b"", "asked": False}

    async def run():
        done = asyncio.Event()

        async def receive():
            # (The request once; then, as a browser would, nothing until the answer is all sent.)
            if not out["asked"]:
                out["asked"] = True
                return {"type": "http.request", "body": b"", "more_body": False}
            await done.wait()
            return {"type": "http.disconnect"}

        async def send(m):
            if m["type"] == "http.response.start":
                out["status"], out["headers"] = m["status"], {k.decode(): v.decode() for k, v in m["headers"]}
            elif m["type"] == "http.response.body":
                out["body"] += m.get("body", b"")
                if not m.get("more_body"):
                    done.set()
        await api.app(scope, receive, send)
    asyncio.run(run())
    return out


class WebFileTest(LoadCase):
    """The bundle's web/name.js, served at /app/extensions/name.js with a ticket."""

    def setUp(self):
        super().setUp()
        secrets = mock.patch.dict(os.environ, SECRETS)
        secrets.start()
        self.addCleanup(secrets.stop)

    def file(self, path="/app/extensions/livetv.js", headers=()):
        return get(f"{path}?t={extensions.ticket()}", headers)

    WEB = {**GOOD, "web/livetv.js": "window.made_up = 1;\n", "web/notes.txt": "x\n", "web/_helper.js": "x\n",
           "web/x\n.js": "x\n"}

    def test_served(self):
        self.run_load(listed=releases(extensions.asset_name()), data=bundle(self.WEB))
        got = self.file()
        self.assertEqual((got["status"], got["body"]), (200, b"window.made_up = 1;\n"))
        self.assertTrue(got["headers"]["content-type"].startswith("text/javascript"))
        self.assertEqual(got["headers"]["cache-control"], "no-store")       # (never kept by the browser)
        self.assertNotIn("etag", got["headers"])
        self.assertNotIn("last-modified", got["headers"])
        self.assertNotIn("access-control-allow-origin", got["headers"])     # (only this server's own pages)
        self.assertIsNone(extensions.get("web"))                    # (not a plug-in)
        # (Asked with a tag, as a browser that kept it would: sent whole, never a 304.)
        again = self.file(headers=[("If-None-Match", '"anything"'), ("If-Modified-Since", "Sat, 01 Jan 2000 00:00:00 GMT")])
        self.assertEqual((again["status"], again["body"]), (200, b"window.made_up = 1;\n"))

    def test_the_ticket_never_in_the_access_log(self):
        import logging
        from nightcap import api   # noqa: F401  (its filter on the access log)
        secret = extensions.ticket()
        seen = []

        class Keep(logging.Handler):
            def emit(self, record):
                seen.append(record.getMessage())
        access = logging.getLogger("uvicorn.access")
        keep, level = Keep(), access.level
        access.addHandler(keep)
        access.setLevel(logging.INFO)
        try:
            # (As uvicorn writes it: client, method, path with its query, HTTP version, status.)
            for path in (f"/app/extensions/livetv.js?t={secret}", f"/app/extensions/livetv.js?x=1&t={secret}&y=2",
                         f"/app/extensions/other.js?t={secret}", f"/app/extensions/livetv.js?%74={secret}",
                         f"/app/extensions/livetv.js?a=1&%74={secret}", f'/app/extensions/livetv.js?a"b&t={secret}',
                         "/app/other?t=kept"):
                access.info('%s - "%s %s HTTP/%s" %d', "192.0.2.1:1", "GET", path, "1.1", 200)
        finally:
            access.removeHandler(keep)
            access.setLevel(level)
        self.assertEqual(len(seen), 7)
        for line in seen[:6]:
            self.assertNotIn(secret, line)
            self.assertNotIn(secret.partition(".")[0], line)
            self.assertNotIn(secret.partition(".")[2], line)
            self.assertIn("/app/extensions/", line)
            self.assertIn('?… HTTP/1.1" 200', line)          # (the whole query left out, however it's written)
        self.assertIn("/app/other?t=kept", seen[6])           # (other addresses as they are)
        # (The route takes a disguised name as t=: it's a ticket all the same.)
        self.assertEqual(get(f"/app/extensions/livetv.js?%74={secret}")["status"], 404)

    def test_still_loading_is_a_503(self):
        # (A good ticket while the extensions are still being tried: try again soon, not "there's none".)
        with mock.patch.object(extensions, "_trying", [threading.Event()]):
            got = self.file()
            self.assertEqual(got["status"], 503)
            self.assertEqual(got["headers"]["retry-after"], "60")
            self.assertEqual(get("/app/extensions/livetv.js?t=bad")["status"], 404)     # (no ticket: as ever)
        self.run_load(repo="")
        self.assertEqual(self.file()["status"], 404)                                     # (none on this server)
        self.run_load(listed=releases(extensions.asset_name()), data=bundle(GOOD))
        self.assertEqual(self.file()["status"], 404)                                     # (loaded, none of that name)

    def test_a_ticket_missing_ended_or_made_up(self):
        self.run_load(listed=releases(extensions.asset_name()), data=bundle(self.WEB))
        now = time.time()
        good = extensions.ticket()
        until, _, mac = good.partition(".")
        ended = extensions.ticket(now=now - extensions.S.extensions.ticket_seconds - 5)
        for t in ("", "x", good + "0", f"{int(until) + 1000}.{mac}", f"{until}.{'0' * len(mac)}", ended,
                  f"{until}.é", f"-{until}.{mac}", f"{until}", "." + mac, "9" * 40 + "." + mac):
            got = get(f"/app/extensions/livetv.js?t={t}")
            self.assertEqual(got["status"], 404, t)
            self.assertEqual(got["body"], get("/app/extensions/none.js")["body"])     # (as for none at all)
            self.assertNotIn("access-control-allow-origin", got["headers"])
        self.assertEqual(get("/app/extensions/livetv.js")["status"], 404)
        self.assertEqual(get(f"/app/extensions/livetv.js?t={good}")["status"], 200)
        # (One from a server with another SECRETS_KEY isn't taken.)
        with mock.patch.dict(os.environ, {"SECRETS_KEY": "another"}):
            self.assertEqual(get(f"/app/extensions/livetv.js?t={good}")["status"], 404)
        # (Ended a second ago: not taken; good a second more: taken.)
        self.assertFalse(extensions.ticket_ok(good, now=int(until) + 1))
        self.assertTrue(extensions.ticket_ok(good, now=int(until) - 1))

    def test_no_ticket_without_secrets_key(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("SECRETS_KEY", None)
            self.assertIsNone(extensions.ticket())
            self.assertFalse(extensions.ticket_ok("1.x"))

    def test_the_ticket_needs_a_device(self):
        from nightcap import api
        self.assertEqual(get("/extensions/ticket.json")["status"], 401)
        with mock.patch.object(api.devices, "for_key", return_value=None):
            self.assertEqual(get("/extensions/ticket.json", [("X-Device-Key", "wrong")])["status"], 401)
        with mock.patch.object(api.devices, "for_key", return_value={"id": "d1", "account_id": "a1"}):
            got = get("/extensions/ticket.json", [("X-Device-Key", "made-up")])
            self.assertEqual(got["status"], 200)
            body = json.loads(got["body"])
            self.assertTrue(extensions.ticket_ok(body["ticket"]))
            self.assertEqual(body["expiresAt"], int(body["ticket"].split(".")[0]) * 1000)
            self.assertEqual(got["headers"]["cache-control"], "no-store")
            os.environ.pop("SECRETS_KEY")
            self.assertEqual(get("/extensions/ticket.json", [("X-Device-Key", "made-up")])["status"], 503)

    def test_none_without_a_bundle(self):
        self.run_load(repo="")
        got = self.file()
        self.assertEqual(got["status"], 404)
        self.assertNotIn("access-control-allow-origin", got["headers"])
        self.assertNotIn(b"<html", got["body"].lower())

    def test_only_its_js_files(self):
        from nightcap import api
        self.run_load(listed=releases(extensions.asset_name()), data=bundle(self.WEB))
        # (With a web app built, so a path that isn't one of these would get its page, not a 404.)
        built = MKDTEMP()
        self.folders.append(built)
        os.makedirs(os.path.join(built, "tv"))
        for page in ("index.html", "tv/index.html"):
            with open(os.path.join(built, page), "w") as f:
                f.write("<html></html>")
        with mock.patch.object(api, "WEB_DIR", built):
            self.assertEqual(get("/app/settings")["status"], 200)
            self.assertEqual(self.file()["status"], 200)
            self.check_none()

    def check_none(self):
        t = extensions.ticket()
        for path in ("/app/extensions/other.js", "/app/extensions/notes.js", "/app/extensions/notes.txt",
                     "/app/extensions/..%2Flivetv.js", "/app/extensions/..%2F..%2Fweb%2Flivetv.js",
                     "/app/extensions/sub/livetv.js", "/app/extensions/livetv", "/app/extensions/.js",
                     "/app/extensions/_helper.js", "/app/extensions/x%0A.js", "/app/tv/extensions/livetv.js"):
            self.assertEqual(get(f"{path}?t={t}")["status"], 404, path)

    def test_a_bundle_of_web_files_only(self):
        _, warned, lines = self.run_load(listed=releases(extensions.asset_name()), data=bundle({"web/livetv.js": "x\n"}))
        self.assertEqual(warned, [])
        self.assertIn("web/livetv.js", lines[0])
        self.assertEqual(self.file()["status"], 200)

    def test_web_files_kept_when_the_plug_ins_fail(self):
        _, warned, _ = self.run_load(listed=releases(extensions.asset_name()),
                                     data=bundle({"p.py": "raise RuntimeError\n", "web/livetv.js": "x\n"}))
        self.assertEqual(len(warned), 1)
        self.assertEqual(self.file()["status"], 200)

    def test_gone_when_loaded_again_without_it(self):
        self.run_load(listed=releases(extensions.asset_name()), data=bundle(self.WEB))
        self.assertEqual(self.file()["status"], 200)
        self.run_load(listed=releases(extensions.asset_name()), data=bundle(GOOD))
        self.assertEqual(self.file()["status"], 404)


if __name__ == "__main__":
    unittest.main()
