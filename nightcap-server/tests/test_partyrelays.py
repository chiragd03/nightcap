"""Watch parties' relays and tickets (party.py), without a database or the network: the address rules,
the server's relay row, a household's list and its routes, the check of new relays, tickets as the relay
reads them, and what the profile list says.

Run from nightcap-server/:  .venv/bin/python -m unittest tests.test_partyrelays
The relays here are made up (example.com names, home addresses), nothing real is reached.
"""

import base64
import hashlib
import hmac
import ipaddress
import json
import os
import re
import shutil
import socket
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
from unittest import mock

os.environ.setdefault("TMDB_API_KEY", "test")

from nightcap import accounts, api, cache, config, http, party, profiles  # noqa: E402

# The secret the relay is given (base64url): "server-secret-for-tests-only-0123456789abcdef".
SECRET_TEXT = "c2VydmVyLXNlY3JldC1mb3ItdGVzdHMtb25seS0wMTIzNDU2Nzg5YWJjZGVm"
ROW = {"url": "https://party.example.com", "relay_id": "relay_Ab-9", "key_id": "home1", "secret": SECRET_TEXT,
       "name": "Our relay"}
ACCOUNT = "11111111-2222-3333-4444-555555555555"
OTHER = "99999999-2222-3333-4444-555555555555"
TIMINGS = {"countdownSeconds": 3, "jumpWaitSeconds": 6, "stallWaitSeconds": 20, "behindSeconds": 3, "joinGiveUpSeconds": 45,
           "goodMatchSeconds": 60}


def fresh_row(row):
    """The server's relay row is [row] (None: none), read anew."""
    cache.memory.drop("party-relay")
    return mock.patch.object(party.store, "party_relay", return_value=row)


class Addresses(unittest.TestCase):

    def ok(self, text, url, home=False):
        self.assertEqual(party.address(text), (url, home), text)

    def bad(self, text):
        with self.assertRaises(ValueError, msg=text):
            party.address(text)

    def test_one_form(self):
        self.ok("HTTPS://Party.Example.COM:443/", "https://party.example.com")
        self.ok("  https://party.example.com  ", "https://party.example.com")
        self.ok("https://party.example.com.", "https://party.example.com")
        self.ok("https://party.example.com:8443", "https://party.example.com:8443")
        self.ok("https://party.example.com:08443", "https://party.example.com:8443")
        self.ok("https://XN--BCHER-KVA.example.com", "https://xn--bcher-kva.example.com")
        self.ok("https://nightcap-party.someone.workers.dev", "https://nightcap-party.someone.workers.dev")

    def test_quick_tunnels(self):
        self.ok("https://seven-words-here-now.trycloudflare.com", "https://seven-words-here-now.trycloudflare.com")

    def test_home_addresses_over_http(self):
        self.ok("http://192.168.1.10:8787", "http://192.168.1.10:8787", True)
        self.ok("HTTP://192.168.1.10:80/", "http://192.168.1.10", True)
        self.ok("http://10.0.0.2:8787", "http://10.0.0.2:8787", True)
        self.ok("http://172.16.0.1:1", "http://172.16.0.1:1", True)
        self.ok("http://172.31.255.255:8787", "http://172.31.255.255:8787", True)
        self.ok("http://[FD00:0::0001]:8787", "http://[fd00::1]:8787", True)
        self.ok("http://[fdab:cd::1]", "http://[fdab:cd::1]", True)

    def test_never_this_device_or_shared_or_link_local(self):
        for text in ("http://localhost:8787", "https://localhost", "http://127.0.0.1:8787", "http://127.9.9.9",
                     "http://169.254.169.254", "http://[fe80::1]:8787", "http://100.64.0.1:8787", "http://0.0.0.0:8787",
                     "http://[::1]:8787", "http://[::]:8787", "http://[::ffff:192.168.1.10]:8787", "http://[::ffff:127.0.0.1]",
                     "http://[fc00::1]", "http://172.32.0.1", "http://172.15.255.255", "http://11.0.0.1", "http://8.8.8.8",
                     "http://224.0.0.1", "http://255.255.255.255"):
            self.bad(text)

    def test_names_only_over_https_and_public(self):
        for text in ("http://relay.example.com", "http://nas.lan:8787", "http://nas.local:8787", "https://nas.local",
                     "https://nas.lan", "https://router.home.arpa", "https://relay.internal", "https://relay.localhost",
                     "https://relay", "https://relay.example", "https://relay.test", "https://a.123", "https://0x7f.1",
                     "https://relay.example.com..", "https://a..example.com", "https://-a.example.com", "https://a-.example.com",
                     "https://bücher.example.com", "https://" + "a" * 64 + ".example.com"):
            self.bad(text)

    def test_never_a_number_over_https(self):
        for text in ("https://192.168.1.10", "https://8.8.8.8", "https://[2001:db8::1]", "https://[fd00::1]"):
            self.bad(text)

    def test_nothing_else_in_it(self):
        for text in ("https://user:pw@party.example.com", "https://party.example.com@evil.example.org",
                     "https://user@192.168.1.10", "http://u@192.168.1.10:8787", "https://party.example.com/v1",
                     "https://party.example.com//", "https://party.example.com?", "https://party.example.com/?a=1",
                     "https://party.example.com#", "https://party.example.com/#x", "https://party.example.com:",
                     "https://party.example.com:0", "https://party.example.com:65536", "https://party.example.com:123456",
                     "https://party.example.com:+80", "https://", "https://:8443", "party.example.com", "//party.example.com",
                     "ftp://party.example.com", "wss://party.example.com", "ws://192.168.1.10", "javascript://x.example.com",
                     "https://party .example.com", "https://party\\.example.com", "http://[fd00::1%25eth0]:8787",
                     "http://[fd00::1%eth0]", "http://192.168.001.010", "http://192.168.1", "http://0xc0.168.1.10",
                     "http://192.168.1.10.", "http://[fd00::1", "http://fd00::1:8787", "", None, 5, ["https://a.example.com"]):
            self.bad(text)


SHARED = os.path.join(os.path.dirname(os.path.abspath(__file__)), "party_addresses.json")


def tv_safety(url):
    """The TV's own check of an address from the server (API.md, Watch parties: "What the TV checks"): home,
    or None for one it refuses."""
    m = re.fullmatch(r"(https|http)://(\[[0-9a-f:]+\]|[A-Za-z0-9.-]+)(?::([1-9][0-9]{0,4}))?", url)
    if not m or (m.group(3) and int(m.group(3)) > 65535):
        return None
    scheme, host = m.group(1), m.group(2)
    if scheme == "http":
        if host.startswith("["):
            try:
                ip = ipaddress.IPv6Address(host[1:-1])
            except ValueError:
                return None
            return True if ip in ipaddress.ip_network("fd00::/8") else None
        if not re.fullmatch(r"(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){3}", host):
            return None
        ip = ipaddress.IPv4Address(host)
        return True if any(ip in ipaddress.ip_network(n) for n in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")) else None
    name = host.lower()
    if host.startswith("[") or "." not in name or not re.fullmatch(r"[a-z][a-z0-9-]*", name.rsplit(".", 1)[1]):
        return None
    if name == "localhost" or name.endswith((".localhost", ".local", ".lan")):
        return None
    return False


class SharedAddresses(unittest.TestCase):
    """tests/party_addresses.json: the same cases for the server and the TV's tests."""

    @classmethod
    def setUpClass(cls):
        with open(SHARED, encoding="utf-8") as f:
            cls.cases = json.load(f)

    def test_the_server(self):
        for c in self.cases["accept"]:
            self.assertEqual(party.address(c["url"]), (c["url"], c["home"]), c)
        for c in self.cases["normalise"]:
            self.assertEqual(party.address(c["text"]), (c["url"], c["home"]), c)
        for c in self.cases["refuse"]:
            with self.assertRaises(ValueError, msg=c):
                party.address(c["text"])

    def test_the_tvs_check(self):
        for c in self.cases["accept"]:
            self.assertEqual(tv_safety(c["url"]), c["home"], c)
        for c in self.cases["refuse"]:
            if c["safety"]:
                self.assertIsNone(tv_safety(c["text"]), c)

    def test_enough_of_each(self):
        self.assertGreaterEqual(len(self.cases["accept"]), 10)
        self.assertGreaterEqual(sum(c["safety"] for c in self.cases["refuse"]), 40)


class Names(unittest.TestCase):

    def test_cleaned(self):
        self.assertEqual(party.clean_name("  Sam's‮ relay​ \n here "), "Sam's relay here")
        self.assertEqual(party.clean_name("⁦Group⁩\u0000 relay؜"), "Group relay")
        self.assertEqual(party.clean_name("Ünïcode ✓"), "Ünïcode ✓")


class ServerRelay(unittest.TestCase):

    def relay(self, row, home=False):
        with fresh_row(row), mock.patch.object(party.store, "configured", return_value=True), \
                mock.patch.object(party, "AT_HOME", home):
            return party.server_relay()

    def test_read(self):
        got = self.relay(ROW)
        self.assertEqual({k: got[k] for k in ("url", "name", "home", "relayId", "keyId")},
                         {"url": "https://party.example.com", "name": "Our relay", "home": False, "relayId": "relay_Ab-9",
                          "keyId": "home1"})
        self.assertEqual(got["secret"], b"server-secret-for-tests-only-0123456789abcdef")

    def test_its_address_in_one_form_and_a_name_by_default(self):
        got = self.relay({**ROW, "url": "HTTPS://Party.Example.com:443/", "name": None})
        self.assertEqual((got["url"], got["name"]), ("https://party.example.com", "party.example.com"))
        got = self.relay({**ROW, "name": "‮Our​   relay " + "x" * 40})
        self.assertEqual(got["name"], ("Our relay " + "x" * 40)[:30])

    def test_none_without_a_row_or_a_complete_one(self):
        self.assertIsNone(self.relay(None))
        for change in ({"url": ""}, {"url": "http://relay.example.com"}, {"url": "https://relay.local"},
                       {"relay_id": ""}, {"relay_id": "has space"}, {"relay_id": "x" * 65}, {"key_id": ""},
                       {"key_id": "x" * 33}, {"key_id": "a.b"}, {"secret": ""}, {"secret": None},
                       {"secret": base64.urlsafe_b64encode(b"x" * 31).decode()}, {"secret": "not base64url!"}):
            self.assertIsNone(self.relay({**ROW, **change}), change)

    def test_no_secrets_key_or_database_trouble(self):
        with fresh_row(None) as read, mock.patch.object(party.store, "configured", return_value=True):
            read.side_effect = KeyError("SECRETS_KEY")
            self.assertIsNone(party.server_relay())
            cache.memory.drop("party-relay")
            read.side_effect = RuntimeError("Wrong key or corrupt data " + SECRET_TEXT)
            with self.assertLogs("nightcap.party", "WARNING") as said:
                self.assertIsNone(party.server_relay())
        self.assertNotIn(SECRET_TEXT, "".join(said.output))

    def test_a_secret_encrypted_with_another_key_is_said_once_clearly(self):
        party._said["last"] = None

        class WrongKey(Exception):
            sqlstate = "39000"
        with fresh_row(None) as read, mock.patch.object(party.store, "configured", return_value=True):
            read.side_effect = WrongKey("Wrong key or corrupt data")
            with self.assertLogs("nightcap.party", "WARNING") as said:
                for _ in range(3):
                    cache.memory.drop("party-relay")
                    self.assertIsNone(party.server_relay())
        self.assertEqual(len(said.output), 1)
        self.assertIn("SECRETS_KEY", said.output[0])

    def test_other_database_trouble_is_said_once_too(self):
        party._said["last"] = None
        with fresh_row(None) as read, mock.patch.object(party.store, "configured", return_value=True):
            read.side_effect = ConnectionError("down " + SECRET_TEXT)
            with self.assertLogs("nightcap.party", "WARNING") as said:
                for _ in range(3):
                    cache.memory.drop("party-relay")
                    party.server_relay()
        self.assertEqual(len(said.output), 1)
        self.assertIn("ConnectionError", said.output[0])
        self.assertNotIn(SECRET_TEXT, said.output[0])

    def test_read_again_after_a_few_seconds(self):
        with fresh_row(ROW) as read, mock.patch.object(party.store, "configured", return_value=True):
            party.server_relay()
            party.server_relay()
            self.assertEqual(read.call_count, 1)
            later = time.time() + party.ROW_SECONDS + 0.1
            with mock.patch.object(cache.time, "time", return_value=later):
                party.server_relay()
            self.assertEqual(read.call_count, 2)

    def test_the_secret_is_never_said(self):
        party._said["last"] = None
        with self.assertLogs("nightcap.party", "INFO") as said:
            self.relay(ROW)
            self.relay({**ROW, "relay_id": ""})
            self.relay({**ROW, "secret": SECRET_TEXT[:20]})
        text = "".join(said.output)
        self.assertNotIn(SECRET_TEXT, text)
        self.assertNotIn(SECRET_TEXT[:20], text)

    def test_said_once_a_change(self):
        party._said["last"] = None
        with self.assertLogs("nightcap.party", "INFO") as said:
            for _ in range(3):
                self.relay(ROW)
        self.assertEqual(len(said.output), 1)

    def test_a_home_relay_in_the_cloud_is_warned_of(self):
        party._said["last"] = None
        home = {**ROW, "url": "http://192.168.1.10:8787"}
        with self.assertLogs("nightcap.party", "WARNING") as said:
            got = self.relay(home)
        self.assertTrue(got["home"])
        self.assertIn("home network address", "".join(said.output))
        party._said["last"] = None
        with self.assertNoLogs("nightcap.party", "WARNING"):
            self.relay(home, home=True)

    def test_secret_as_the_relay_reads_it(self):
        raw = b"k" * 32
        text = base64.urlsafe_b64encode(raw).decode()
        self.assertEqual(party.secret_bytes(text), raw)                  # with its "="
        self.assertEqual(party.secret_bytes(text.rstrip("=")), raw)
        self.assertEqual(party.secret_bytes(f"  {text}\n"), raw)
        self.assertIsNone(party.secret_bytes(base64.b64encode(b"\xfb" * 33).decode()))   # + and /: not base64url
        self.assertIsNone(party.secret_bytes(base64.urlsafe_b64encode(b"k" * 31).decode()))
        self.assertIsNone(party.secret_bytes("a" * 45))                   # (45 % 4 == 1: not base64 at all)


def household(saved, account=ACCOUNT):
    return mock.patch.object(party.accounts, "settings_of", side_effect=lambda aid: saved.get(str(aid), {}))


class HouseholdList(unittest.TestCase):

    def setUp(self):
        party._saves.clear()
        self.saved = {}
        host = mock.patch.object(party, "server_relay", return_value={
            "url": "https://party.example.com", "name": "Our relay", "home": False, "relayId": "relay_Ab-9",
            "keyId": "home1", "secret": b"s" * 32})
        host.start()
        self.addCleanup(host.stop)
        p = household(self.saved)
        p.start()
        self.addCleanup(p.stop)
        self.writes = []

        def write(aid, settings):
            self.writes.append((aid, settings))
            self.saved[str(aid)] = {**self.saved.get(str(aid), {}), **{k: v for k, v in settings.items() if v is not None}}
            for k, v in settings.items():
                if v is None:
                    self.saved[str(aid)].pop(k, None)
        p = mock.patch.object(party.store, "update_account_settings", side_effect=write)
        p.start()
        self.addCleanup(p.stop)
        self.probe = mock.patch.object(party, "probe", return_value=None).start()
        self.addCleanup(mock.patch.stopall)

    def save(self, relays, account=ACCOUNT):
        return party.save_relays(account, {"relays": relays})

    def refused(self, relays, index):
        with self.assertRaises(party.BadRelay) as e:
            self.save(relays)
        self.assertEqual(e.exception.index, index)
        self.assertEqual(self.writes, [])
        return str(e.exception)

    def test_saved_in_one_form_with_names(self):
        got = self.save([{"url": "HTTPS://Friend.Example.org/", "name": "  Sam‮'s  "},
                         {"url": "http://192.168.1.20:8787"}])
        self.assertEqual(self.writes, [(ACCOUNT, {"party_relays": [
            {"url": "https://friend.example.org", "name": "Sam's"}, {"url": "http://192.168.1.20:8787", "name": "192.168.1.20:8787"}]})])
        self.assertEqual(got, {"relays": [{"url": "https://friend.example.org", "name": "Sam's", "home": False, "warning": None},
                                          {"url": "http://192.168.1.20:8787", "name": "192.168.1.20:8787", "home": True,
                                           "warning": None}],
                               "host": {"url": "https://party.example.com", "name": "Our relay", "home": False},
                               "warnings": []})

    def test_the_account_cache_is_dropped(self):
        with mock.patch.object(party.accounts, "forget_settings") as forget:
            self.save([{"url": "https://friend.example.org"}])
        forget.assert_called_once_with(ACCOUNT)

    def test_an_empty_list_takes_the_setting_out(self):
        self.save([{"url": "https://friend.example.org"}])
        self.save([])
        self.assertEqual(self.writes[-1], (ACCOUNT, {"party_relays": None}))
        self.assertEqual(party.relays_page(ACCOUNT)["relays"], [])

    def test_at_most_five(self):
        many = [{"url": f"https://r{i}.example.org"} for i in range(6)]
        self.assertIn("5", self.refused(many, None))
        self.save(many[:5])

    def test_no_repeats_the_servers_own_counting(self):
        self.refused([{"url": "https://a.example.org"}, {"url": "HTTPS://A.example.org:443/"}], 1)
        self.refused([{"url": "http://192.168.1.2:8787"}, {"url": "http://192.168.1.2:8787/"}], 1)
        self.assertIn("own", self.refused([{"url": "https://a.example.org"}, {"url": "https://Party.Example.com."}], 1))

    def test_bad_entries_say_which(self):
        self.refused([{"url": "https://a.example.org"}, {"url": "http://nas.local:8787"}], 1)
        self.refused([{"url": "https://a.example.org", "name": "x" * 31}], 0)
        self.refused([{"url": "https://a.example.org", "name": 5}], 0)
        self.refused(["https://a.example.org"], 0)
        self.refused([{"name": "no address"}], 0)
        self.save([{"url": "https://a.example.org", "name": "x" * 30}])

    def test_not_a_list(self):
        for body in ({}, {"relays": "https://a.example.org"}, {"relays": {"url": "https://a.example.org"}}):
            with self.assertRaises(party.BadRelay):
                party.save_relays(ACCOUNT, body)

    def test_only_new_https_ones_are_asked(self):
        self.save([{"url": "https://old.example.org"}])
        self.probe.reset_mock()
        self.save([{"url": "https://old.example.org"}, {"url": "https://new.example.org"}, {"url": "http://10.0.0.9:8787"}])
        self.assertEqual([c.args[0] for c in self.probe.call_args_list], ["https://new.example.org"])

    def test_one_not_answering_is_saved_with_a_warning(self):
        self.probe.side_effect = lambda url, d: "unreachable" if "down" in url else "not_a_relay" if "web" in url else None
        got = self.save([{"url": "https://down.example.org"}, {"url": "https://web.example.org"}, {"url": "https://up.example.org"}])
        self.assertEqual(len(self.saved[ACCOUNT]["party_relays"]), 3)
        self.assertEqual(got["warnings"], [
            {"url": "https://down.example.org", "warning": "unreachable", "message": "Couldn't reach it now"},
            {"url": "https://web.example.org", "warning": "not_a_relay", "message": "It answered, but not as a party relay"}])

    def test_warnings_are_kept_and_asked_again(self):
        self.probe.side_effect = lambda url, d: "unreachable" if "down" in url else "not_public" if "lan" in url else None
        self.save([{"url": "https://down.example.org"}, {"url": "https://lan.example.org"}, {"url": "https://up.example.org"}])
        self.assertEqual(self.saved[ACCOUNT]["party_relays"], [
            {"url": "https://down.example.org", "name": "down.example.org", "warning": "unreachable"},
            {"url": "https://lan.example.org", "name": "lan.example.org", "warning": "not_public"},
            {"url": "https://up.example.org", "name": "up.example.org"}])
        self.assertEqual([r["warning"] for r in party.relays_page(ACCOUNT)["relays"]], ["unreachable", "not_public", None])
        # The next save asks the warned ones again (not the good one); one that answers now loses its warning.
        self.probe.reset_mock()
        self.probe.side_effect = lambda url, d: "not_public" if "lan" in url else None
        got = self.save([{"url": "https://down.example.org"}, {"url": "https://lan.example.org"}, {"url": "https://up.example.org"}])
        self.assertEqual(sorted(c.args[0] for c in self.probe.call_args_list), ["https://down.example.org", "https://lan.example.org"])
        self.assertEqual([r["warning"] for r in got["relays"]], [None, "not_public", None])
        self.assertEqual(got["warnings"], [{"url": "https://lan.example.org", "warning": "not_public",
                                            "message": party.WARNINGS["not_public"]}])
        # (The TVs aren't told: the profile list has no warnings.)
        self.assertNotIn("warning", party.join_relays(ACCOUNT)[0])

    def test_ten_saves_a_minute_per_household(self):
        for _ in range(10):
            self.save([])
        with self.assertRaises(party.TooManySaves):
            self.save([])
        # (Another household isn't held back.)
        self.save([], account=OTHER)
        # A minute later, it may again.
        later = time.monotonic() + 61
        with mock.patch.object(party.time, "monotonic", return_value=later):
            self.save([])

    def test_refused_saves_count_too(self):
        for _ in range(10):
            with self.assertRaises(party.BadRelay):
                self.save([{"url": "http://nas.local"}])
        with self.assertRaises(party.TooManySaves):
            self.save([])

    def test_another_households_list_is_untouched(self):
        self.saved[OTHER] = {"party_relays": [{"url": "https://theirs.example.org", "name": "Theirs"}]}
        self.save([{"url": "https://mine.example.org"}])
        self.assertEqual({aid for aid, _ in self.writes}, {ACCOUNT})
        self.assertEqual(party.relays_page(OTHER)["relays"], [{"url": "https://theirs.example.org", "name": "Theirs", "home": False,
                                                                   "warning": None}])

    def test_read_back_without_what_isnt_allowed_or_repeats(self):
        self.saved[ACCOUNT] = {"party_relays": [
            {"url": "https://a.example.org", "name": "A"}, {"url": "HTTPS://A.example.org/", "name": "A again"},
            {"url": "https://party.example.com", "name": "Server's"}, {"url": "http://nas.local"}, "junk",
            {"url": "http://192.168.1.2:8787", "name": "‮Home"}, {"url": "https://b.example.org"}]}
        self.assertEqual(party.relays_page(ACCOUNT)["relays"], [
            {"url": "https://a.example.org", "name": "A", "home": False, "warning": None},
            {"url": "http://192.168.1.2:8787", "name": "Home", "home": True, "warning": None},
            {"url": "https://b.example.org", "name": "b.example.org", "home": False, "warning": None}])


def deadline(seconds=3):
    return http.Deadline(seconds)


def probe_threads():
    return [t for t in threading.enumerate() if t.name == "party-probe"]


class Probing(unittest.TestCase):

    def test_all_at_once_in_three_seconds_in_all(self):
        def slow(url, deadline):
            time.sleep(2 if "slow" in url else 0.3)
            return None
        with mock.patch.object(party, "probe", side_effect=slow), mock.patch.object(party, "PROBE_SECONDS", 1.0):
            started = time.monotonic()
            got = party.probe_all([f"https://r{i}.example.org" for i in range(4)] + ["https://slow.example.org"])
            took = time.monotonic() - started
        self.assertLess(took, 1.5)
        self.assertEqual(got, {**{f"https://r{i}.example.org": None for i in range(4)}, "https://slow.example.org": "unreachable"})

    def test_a_cap_on_asks_at_once_server_wide(self):
        release = threading.Event()

        def stuck(url, deadline):
            release.wait(5)
            return None
        with mock.patch.object(party, "probe", side_effect=stuck), mock.patch.object(party, "PROBE_SECONDS", 0.3), \
                mock.patch.object(party, "_probes", threading.BoundedSemaphore(2)):
            started = time.monotonic()
            got = party.probe_all(["https://a.example.org", "https://b.example.org", "https://c.example.org"])
            self.assertLess(time.monotonic() - started, 1)
            self.assertEqual(got["https://c.example.org"], "unreachable")
            # (The two stuck ones hold their places till they end; then the places are free again.)
            self.assertEqual(party.probe_all(["https://d.example.org"]), {"https://d.example.org": "unreachable"})
            release.set()
            for t in probe_threads():
                t.join(2)
            with mock.patch.object(party, "probe", return_value=None):
                self.assertEqual(party.probe_all(["https://e.example.org"]), {"https://e.example.org": None})

    def test_a_cap_per_household(self):
        release = threading.Event()
        self.addCleanup(release.set)

        def stuck(url, deadline):
            release.wait(5)
            return None
        with mock.patch.object(party, "probe", side_effect=stuck), mock.patch.object(party, "PROBE_SECONDS", 0.3):
            got = party.probe_all([f"https://r{i}.example.org" for i in range(5)], ACCOUNT)
            self.assertEqual(set(got.values()), {"unreachable"})
            # (Its 5 places are still held: another of its asks isn't made; another household's is.)
            asked = []
            with mock.patch.object(party, "probe", side_effect=lambda url, d: asked.append(url)):
                self.assertEqual(party.probe_all(["https://more.example.org"], ACCOUNT), {"https://more.example.org": "unreachable"})
                self.assertEqual(party.probe_all(["https://theirs.example.org"], OTHER), {"https://theirs.example.org": None})
            self.assertEqual(asked, ["https://theirs.example.org"])
            release.set()
            for t in probe_threads():
                t.join(2)
        self.assertNotIn(ACCOUNT, party._probing)

    def test_no_thread_to_be_had(self):
        with mock.patch.object(party, "_probes", threading.BoundedSemaphore(1)), \
                mock.patch.object(party.threading.Thread, "start", side_effect=RuntimeError("can't start new thread")):
            self.assertEqual(party.probe_all(["https://a.example.org"], ACCOUNT), {"https://a.example.org": "unreachable"})
            self.assertNotIn(ACCOUNT, party._probing)
            # (Its place came back: the one place there is can be taken again.)
            self.assertTrue(party._probes.acquire(blocking=False))

    def test_each_address_only_in_the_time_left(self):
        # A name with many addresses that never answer: tried only until the deadline, not 3 s each.
        tries = []

        spare = socket.socket()
        self.addCleanup(spare.close)

        class Silent:
            def __init__(self, *a, fileno=None):
                # (Also the Deadline's own copy of a socket's number, made with fileno=.)
                self.timeout, self.own = None, fileno

            def fileno(self):
                return spare.fileno()

            def shutdown(self, how):
                pass

            def settimeout(self, t):
                self.timeout = t

            def connect(self, address):
                tries.append(address)
                time.sleep(self.timeout)
                raise socket.timeout("no answer")

            def close(self):
                if self.own is not None:
                    os.close(self.own)
                    self.own = None
        ips = [f"93.184.215.{i}" for i in range(1, 11)]
        with self.addresses(*ips), mock.patch.object(http.socket, "socket", Silent):
            started = time.monotonic()
            self.assertEqual(party.probe("https://relay.example.org", deadline(0.5)), "unreachable")
            took = time.monotonic() - started
        self.assertLess(took, 0.8)
        self.assertEqual(len(tries), 1)

    def addresses(self, *ips):
        return mock.patch.object(http.socket, "getaddrinfo", return_value=[
            (socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)) for ip in ips])

    def test_never_a_private_address_at_home_or_in_the_cloud(self):
        for home in (False, True):
            for ip in ("10.0.0.5", "192.168.1.10", "172.16.0.1", "127.0.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
                       "::1", "fe80::1", "fd00::1", "fec0::1", "::ffff:127.0.0.1", "::ffff:169.254.169.254",
                       "::7f00:1", "::a9fe:a9fe", "64:ff9b::a9fe:a9fe", "64:ff9b::7f00:1", "64:ff9b:1::1", "2002:7f00:1::1"):
                with self.addresses(ip), mock.patch.object(http, "AT_HOME", home), \
                        mock.patch.object(http.socket, "socket") as made:
                    self.assertEqual(party.probe("https://relay.example.org:8443", deadline(1)), "not_public", ip)
                made.assert_not_called()

    def test_public_addresses_disguised_as_ipv6_are_still_public(self):
        self.assertTrue(http.public("64:ff9b::5db8:d70e"))          # 93.184.215.14 through NAT64
        self.assertTrue(http.public("2606:4700::1111"))

    def test_the_usual_rule_refuses_them_too(self):
        for home in (False, True):
            with mock.patch.object(http, "AT_HOME", home):
                for ip in ("::7f00:1", "64:ff9b::a9fe:a9fe", "::ffff:127.0.0.1", "2002:a9fe:a9fe::1"):
                    self.assertFalse(http.allowed(ip, 443), ip)
        with mock.patch.object(http, "AT_HOME", False):
            self.assertFalse(http.allowed("fec0::1", 443))
            self.assertTrue(http.allowed("93.184.215.14", 443))
        with mock.patch.object(http, "AT_HOME", True):
            self.assertTrue(http.allowed("192.168.1.10", 3000))

    def test_connects_only_to_the_checked_address(self):
        # (Looked up once: a private address among them is skipped, the connection made to the public one.)
        spare = socket.socket()
        self.addCleanup(spare.close)
        with self.addresses("127.0.0.1", "93.184.215.14"), mock.patch.object(http.socket, "socket") as made:
            made.return_value.fileno.return_value = spare.fileno()
            made.return_value.connect.side_effect = OSError("no route")
            self.assertEqual(party.probe("https://relay.example.org:8443", deadline(1)), "unreachable")
        made.return_value.connect.assert_called_once_with(("93.184.215.14", 443))

    def test_its_own_port_in_the_cloud_too(self):
        with mock.patch.object(http, "AT_HOME", False):
            self.assertTrue(http.public("93.184.215.14", 8443))
            self.assertFalse(http.allowed("93.184.215.14", 8443))

    def answering(self, status, body):
        class Answer:
            def __init__(self):
                self.status = status

            def read(self, most):
                return body
        conn = mock.MagicMock()
        conn.getresponse.return_value = Answer()
        return mock.patch.object(http, "_PublicHTTPSConnection", return_value=conn), conn

    def probe_with(self, status, body, url="https://relay.example.org:8443"):
        p, conn = self.answering(status, body)
        d = deadline()
        with p as made:
            got = party.probe(url, d)
        return got, made, conn, d

    def test_a_relay(self):
        got, made, conn, d = self.probe_with(200, b'{"proto": 1, "name": "Sam", "relayId": "x"}')
        self.assertIsNone(got)
        made.assert_called_once_with("relay.example.org", 8443, d, http.SSL_CONTEXT)
        self.assertEqual(conn.request.call_args.args[:2], ("GET", "/v1/info"))
        got, made, _, d = self.probe_with(200, b'{"proto": 1}', "https://relay.example.org")
        made.assert_called_once_with("relay.example.org", 443, d, http.SSL_CONTEXT)

    def test_a_redirect_isnt_followed(self):
        for status in (301, 302, 307, 308):
            got, made, conn, _ = self.probe_with(status, b'{"proto": 1}')
            self.assertEqual(got, "not_a_relay")
            self.assertEqual(made.call_count, 1)
            self.assertEqual(conn.request.call_count, 1)

    def test_not_a_relay(self):
        for body in (b'{"proto": 2}', b'{"proto": "1"}', b'[1]', b'not json', b'{}', b'{"proto": true}', b'{"proto": 1.0}',
                     b'{"proto": 1, "x": "' + b"a" * 70000 + b'"}', b"[" * 60000):
            with self.assertNoLogs("nightcap.party", "WARNING"):
                self.assertEqual(self.probe_with(200, body)[0], "not_a_relay", body[:20])
        self.assertEqual(self.probe_with(404, b'{"proto": 1}')[0], "not_a_relay")

    def test_trouble_is_unreachable(self):
        for trouble in (OSError("refused"), socket.timeout(), http.http.client.BadStatusLine("x")):
            conn = mock.MagicMock()
            conn.request.side_effect = trouble
            with mock.patch.object(http, "_PublicHTTPSConnection", return_value=conn):
                self.assertEqual(party.probe("https://relay.example.org", deadline(1)), "unreachable", trouble)

    def test_a_name_leading_to_a_private_address_says_so(self):
        conn = mock.MagicMock()
        conn.request.side_effect = http.Blocked("private")
        with mock.patch.object(http, "_PublicHTTPSConnection", return_value=conn):
            self.assertEqual(party.probe("https://relay.example.org", deadline(1)), "not_public")


class Deadlines(unittest.TestCase):

    def test_a_released_socket_is_never_touched(self):
        a, b = socket.socketpair()
        self.addCleanup(a.close)
        self.addCleanup(b.close)
        d = deadline(5)
        d.hold(a)
        d.release(a)
        d.end()
        a.sendall(b"still open")
        self.assertEqual(b.recv(20), b"still open")

    def test_cut_through_its_own_copy(self):
        # (The fetch closed its socket and the number went to another connection: that one isn't cut.)
        a, b = socket.socketpair()
        self.addCleanup(b.close)
        d = deadline(5)
        d.hold(a)
        a.close()
        c, e = socket.socketpair()
        self.addCleanup(c.close)
        self.addCleanup(e.close)
        d.end()
        c.sendall(b"other")
        self.assertEqual(e.recv(10), b"other")
        self.assertIsNone(d.copy)

    def test_the_copy_is_closed_when_released(self):
        a, b = socket.socketpair()
        self.addCleanup(a.close)
        self.addCleanup(b.close)
        d = deadline(5)
        d.hold(a)
        copy = d.copy.fileno()
        d.release()
        self.assertIsNone(d.copy)
        with self.assertRaises(OSError):
            os.fstat(copy)

    def test_the_held_one_is_cut(self):
        a, b = socket.socketpair()
        self.addCleanup(a.close)
        self.addCleanup(b.close)
        d = deadline(5)
        d.hold(a)
        d.end()
        self.assertIsNone(d.sock)
        self.assertEqual(a.recv(10), b"")
        with self.assertRaises(socket.timeout):
            d.hold(b)


class Dripping(unittest.TestCase):
    """A relay that answers a byte at a time, never slowly enough for a read's timeout: the ask is cut at
    its deadline all the same, and its thread ends then."""

    def drip(self, first):
        server = socket.socket()
        server.bind(("127.0.0.1", 0))
        server.listen()
        self.addCleanup(server.close)
        stop = threading.Event()
        self.addCleanup(stop.set)

        def serve():
            try:
                c, _ = server.accept()
            except OSError:
                return
            with c:
                c.settimeout(0.5)
                try:
                    c.recv(4096)
                    for b in first():
                        if stop.is_set():
                            return
                        c.send(bytes([b]))
                        time.sleep(0.1)
                except OSError:
                    pass
        threading.Thread(target=serve, daemon=True).start()
        return server.getsockname()[1]

    def ask(self, port):
        with mock.patch.object(http, "public", return_value=True), mock.patch.object(party, "PROBE_SECONDS", 1.0), \
                mock.patch.object(http.socket, "getaddrinfo",
                                  return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port))]):
            started = time.monotonic()
            got = party.probe_all([f"https://relay.example.org:{port}"])
            took = time.monotonic() - started
            end = time.monotonic() + 1
            while probe_threads() and time.monotonic() < end:
                time.sleep(0.05)
        return got, took

    def test_a_handshake_sent_slowly(self):
        # (A TLS record's header saying 16 KB follow, then those a byte at a time.)
        port = self.drip(lambda: b"\x16\x03\x03\x40\x00" + b"\x00" * 16384)
        got, took = self.ask(port)
        self.assertEqual(list(got.values()), ["unreachable"])
        self.assertLess(took, 1.6)
        self.assertEqual(probe_threads(), [])

    @unittest.skipUnless(shutil.which("openssl"), "needs openssl to make a certificate")
    def test_an_answer_sent_slowly(self):
        folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, folder)
        cert, key = os.path.join(folder, "c.pem"), os.path.join(folder, "k.pem")
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1",
                        "-subj", "/CN=relay.example.org", "-addext", "subjectAltName=DNS:relay.example.org"],
                       check=True, capture_output=True)
        server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        server.load_cert_chain(cert, key)
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        self.addCleanup(listener.close)

        def serve():
            try:
                c, _ = listener.accept()
                s = server.wrap_socket(c, server_side=True)
                s.recv(4096)
                for b in b"HTTP/1.1 200 OK\r\nX-Pad: " + b"a" * 1000:
                    s.send(bytes([b]))
                    time.sleep(0.1)
            except OSError:
                pass
        threading.Thread(target=serve, daemon=True).start()
        trusting = ssl.create_default_context(cafile=cert)
        with mock.patch.object(http, "SSL_CONTEXT", trusting):
            got, took = self.ask(listener.getsockname()[1])
        self.assertEqual(list(got.values()), ["unreachable"])
        self.assertLess(took, 1.6)
        self.assertEqual(probe_threads(), [])

    def test_threads_never_hold_a_stopping_server(self):
        with mock.patch.object(party, "probe", side_effect=lambda url, d: time.sleep(0.5)), \
                mock.patch.object(party, "PROBE_SECONDS", 0.1):
            party.probe_all(["https://a.example.org"])
            self.assertTrue(all(t.daemon for t in probe_threads()))


# The relay's own check of a ticket (nightcap-party/relay/tickets.ts checkTicket), as Python.
KEY_ID, RELAY_ID, HEX32 = r"[A-Za-z0-9_-]{1,32}", r"[A-Za-z0-9_-]{1,64}", r"[0-9a-f]{32}"
EXPIRY, SIG = r"[1-9]\d{0,15}", r"[A-Za-z0-9_-]{43}"
LIFE_MS, LEEWAY_MS = 5 * 60 * 1000, 60 * 1000


def relay_checks(header, keys, relay_id, now):
    m = re.fullmatch(r"Bearer ([!-~]{1,400})", header or "", re.I)
    text = m.group(1) if m else ""
    parts = text.split(".")
    if len(parts) != 7:
        return "ticket"
    v, key_id, rid, expiry, account_hash, nonce, sig = parts
    if v != "v1" or not all(re.fullmatch(r, x) for r, x in ((KEY_ID, key_id), (RELAY_ID, rid), (EXPIRY, expiry),
                                                            (HEX32, account_hash), (HEX32, nonce), (SIG, sig))):
        return "ticket"
    key = keys.get(key_id)
    if rid != relay_id or key is None:
        return "ticket"
    signed = text[:text.rindex(".")].encode()
    want = hmac.new(key, signed, hashlib.sha256).digest()
    if not hmac.compare_digest(want, base64.urlsafe_b64decode(sig + "=")):
        return "ticket"
    at = int(expiry)
    if at > now + LIFE_MS + LEEWAY_MS or at < now - LEEWAY_MS:
        return "ticket_time"
    return {"keyId": key_id, "relayId": rid, "expiry": at, "accountHash": account_hash, "nonce": nonce}


RELAY = {"url": "https://party.example.com", "name": "Our relay", "home": False, "relayId": "relay_Ab-9", "keyId": "home1",
         "secret": party.secret_bytes(SECRET_TEXT)}
# Made by the relay's own makeTicket (node, tickets.ts) once, from RELAY's key, at 1767225600000 - 5 min,
# for account hash 0123…cdef with nonce fedc…3210.
FROM_THE_RELAY = ("v1.home1.relay_Ab-9.1767225600000.0123456789abcdef0123456789abcdef.fedcba9876543210fedcba9876543210."
                  "XA3iC7QnFESJf9iKeYrRz-1rj484HSvRCN01ojpUdhk")


class Tickets(unittest.TestCase):

    def test_the_same_as_the_relays_own(self):
        with mock.patch.object(party, "account_hash", return_value="0123456789abcdef0123456789abcdef"), \
                mock.patch.object(party.secrets, "token_hex", return_value="fedcba9876543210fedcba9876543210"):
            made = party.make_ticket(RELAY, ACCOUNT, now_ms=1767225600000 - 5 * 60 * 1000)
        self.assertEqual(made, {"ticket": FROM_THE_RELAY, "expiresAt": 1767225600000})

    def test_the_relay_takes_it(self):
        now = int(time.time() * 1000)
        made = party.make_ticket(RELAY, ACCOUNT)
        got = relay_checks(f"Bearer {made['ticket']}", {"home1": RELAY["secret"]}, "relay_Ab-9", now)
        self.assertEqual(got["accountHash"], party.account_hash(ACCOUNT))
        self.assertEqual(got["expiry"], made["expiresAt"])
        self.assertAlmostEqual(made["expiresAt"], now + 5 * 60 * 1000, delta=2000)
        # Still good at the last minute, then too late.
        self.assertIsInstance(relay_checks(f"Bearer {made['ticket']}", {"home1": RELAY["secret"]}, "relay_Ab-9",
                                           made["expiresAt"] + LEEWAY_MS), dict)
        self.assertEqual(relay_checks(f"Bearer {made['ticket']}", {"home1": RELAY["secret"]}, "relay_Ab-9",
                                      made["expiresAt"] + LEEWAY_MS + 1), "ticket_time")

    def test_refused_by_another_relay_key_or_change(self):
        made = party.make_ticket(RELAY, ACCOUNT)["ticket"]
        now = int(time.time() * 1000)
        self.assertEqual(relay_checks(f"Bearer {made}", {"home1": RELAY["secret"]}, "other-relay", now), "ticket")
        self.assertEqual(relay_checks(f"Bearer {made}", {"home1": b"o" * 32}, "relay_Ab-9", now), "ticket")
        self.assertEqual(relay_checks(f"Bearer {made}", {"home2": RELAY["secret"]}, "relay_Ab-9", now), "ticket")
        parts = made.split(".")
        parts[4] = party.account_hash(OTHER)
        self.assertEqual(relay_checks("Bearer " + ".".join(parts), {"home1": RELAY["secret"]}, "relay_Ab-9", now), "ticket")

    def test_its_parts(self):
        made = party.make_ticket(RELAY, ACCOUNT)["ticket"]
        v, key_id, rid, expiry, account_hash, nonce, sig = made.split(".")
        self.assertEqual((v, key_id, rid), ("v1", "home1", "relay_Ab-9"))
        self.assertRegex(account_hash, f"^{HEX32}$")
        self.assertRegex(nonce, f"^{HEX32}$")
        self.assertRegex(sig, f"^{SIG}$")
        self.assertNotEqual(nonce, party.make_ticket(RELAY, ACCOUNT)["ticket"].split(".")[5])
        # The account's hash: the same each time, not its id, another account's another.
        self.assertEqual(account_hash, party.account_hash(ACCOUNT))
        self.assertNotIn(ACCOUNT.replace("-", "")[:8], account_hash)
        self.assertNotEqual(account_hash, party.account_hash(OTHER))
        self.assertEqual(party.account_hash(ACCOUNT), hashlib.sha256(f"nightcap-party-account:{ACCOUNT}".encode()).hexdigest()[:32])

    def test_with_the_relay_its_for(self):
        with mock.patch.object(party, "server_relay", return_value=RELAY):
            made = party.ticket(ACCOUNT)
        self.assertEqual(made["relay"], {"url": "https://party.example.com", "name": "Our relay", "home": False,
                                         "relayId": "relay_Ab-9"})
        self.assertEqual(made["ticket"].split(".")[2], made["relay"]["relayId"])

    def test_the_relay_from_the_same_reading(self):
        # (Read once for both: a row changing meanwhile can't give a ticket for one relay and the address of another.)
        other = {**RELAY, "url": "https://new-words.trycloudflare.com", "relayId": "other"}
        with mock.patch.object(party, "server_relay", side_effect=[RELAY, other]) as read:
            made = party.ticket(ACCOUNT)
        self.assertEqual(read.call_count, 1)
        self.assertEqual((made["relay"]["url"], made["ticket"].split(".")[2]), ("https://party.example.com", "relay_Ab-9"))

    def test_none_without_the_servers_relay(self):
        with mock.patch.object(party, "server_relay", return_value=None):
            self.assertIsNone(party.ticket(ACCOUNT))

    def test_the_route(self):
        with mock.patch.object(api.accounts, "account_id", return_value=ACCOUNT), \
                mock.patch.object(party, "server_relay", return_value=None):
            r = api.party_ticket()
        self.assertEqual((r.status_code, r.body), (503, b'{"error":"not_setup"}'))
        with mock.patch.object(api.accounts, "account_id", return_value=ACCOUNT), \
                mock.patch.object(party, "server_relay", return_value=RELAY):
            r = api.party_ticket()
        self.assertEqual(r.status_code, 200)
        self.assertNotIn(SECRET_TEXT.encode(), r.body)
        self.assertNotIn(RELAY["secret"], r.body)
        self.assertIn(b'"ticket":"v1.home1.relay_Ab-9.', r.body)


class Routes(unittest.TestCase):

    def route(self, path, method):
        return next(r for r in api.app.routes if getattr(r, "path", None) == path and method in r.methods)

    def test_any_profile_of_the_household(self):
        for path, method in (("/launcher/party/relays", "GET"), ("/launcher/party/relays", "PUT"),
                             ("/launcher/party/ticket", "POST")):
            deps = [d.dependency for d in self.route(path, method).dependencies]
            self.assertIn(api.for_profile, deps, path)
            self.assertNotIn(api.for_admin, deps, path)

    def test_not_through_the_admins_account_settings(self):
        with self.assertRaises(ValueError):
            accounts.check_settings({"party_relays": [{"url": "https://a.example.org"}]})

    def test_put_answers(self):
        party._saves.clear()
        with mock.patch.object(api.accounts, "account_id", return_value=ACCOUNT), \
                mock.patch.object(party, "server_relay", return_value=None), household({}):
            r = api.save_party_relays({"relays": [{"url": "https://a.example.org"}, {"url": "http://nas.local"}]})
            self.assertEqual((r.status_code, r.body), (400, b'{"error":"http is only for a home network address '
                                                            b'(like http://192.168.1.10:8787); use https otherwise","index":1}'))
            with mock.patch.object(party, "_count_save", side_effect=party.TooManySaves):
                r = api.save_party_relays({"relays": []})
            self.assertEqual((r.status_code, r.headers["Retry-After"]), (429, "60"))

    def test_a_body_that_isnt_an_object_has_an_index_too(self):
        r = api.save_party_relays(api.Problem("bad request: not JSON", 400))
        self.assertEqual((r.status_code, r.body), (400, b'{"error":"bad request: not JSON","index":null}'))

    def test_get_answers(self):
        with mock.patch.object(api.accounts, "account_id", return_value=ACCOUNT), \
                mock.patch.object(party, "server_relay", return_value=RELAY), \
                household({ACCOUNT: {"party_relays": [{"url": "http://192.168.1.2:8787", "name": "Home"}]}}):
            r = api.party_relays()
        self.assertEqual(r.body, b'{"relays":[{"url":"http://192.168.1.2:8787","name":"Home","home":true,"warning":null}],'
                                 b'"host":{"url":"https://party.example.com","name":"Our relay","home":false}}')


class ProfileList(unittest.TestCase):

    def party(self, host, saved):
        with mock.patch.object(party, "server_relay", return_value=host), household(saved), \
                mock.patch.object(profiles.store, "profiles", return_value=[]):
            return profiles.profile_list(ACCOUNT)["party"]

    def test_host_and_join(self):
        got = self.party(RELAY, {ACCOUNT: {"party_relays": [
            {"url": "https://friend.example.org", "name": "Sam"}, {"url": "https://party.example.com", "name": "dup"},
            {"url": "https://Friend.example.org/", "name": "dup"}, {"url": "http://192.168.1.2:8787", "name": "Home"}]}})
        self.assertEqual(got, {"host": {"url": "https://party.example.com", "name": "Our relay", "home": False, "relayId": "relay_Ab-9"},
                               "join": [{"url": "https://friend.example.org", "name": "Sam", "home": False},
                                        {"url": "http://192.168.1.2:8787", "name": "Home", "home": True}], **TIMINGS})

    def test_timings_always(self):
        self.assertEqual(self.party(None, {}), {"host": None, "join": [], **TIMINGS})
        with mock.patch.object(party.S.party, "countdown_seconds", 5):
            self.assertEqual(self.party(None, {})["countdownSeconds"], 5)

    def test_by_the_accounts_own_settings(self):
        got = self.party(None, {ACCOUNT: {"party_relays": [{"url": "https://mine.example.org"}]},
                                OTHER: {"party_relays": [{"url": "https://theirs.example.org"}]}})
        self.assertEqual([r["url"] for r in got["join"]], ["https://mine.example.org"])

    def test_read_through_the_accounts_cache(self):
        with mock.patch.object(accounts, "cached", side_effect=lambda key, fn, ttl: {}) as kept, \
                mock.patch.object(party, "server_relay", return_value=None):
            party.party_settings(ACCOUNT)
        self.assertEqual(kept.call_args.args[0], f"account:{ACCOUNT}")


class Elsewhere(unittest.TestCase):

    def test_moving_households_covers_every_table(self):
        from nightcap import moving
        with open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "db", "schema.sql")) as f:
            tables = set(re.findall(r"CREATE TABLE IF NOT EXISTS (\w+)", f.read())) - {"schema_applied"}
        known = {t for t, _ in moving.HOUSEHOLD} | set(moving.BY_PROFILE) | set(moving.SHARED) | set(moving.OTHER)
        self.assertEqual(tables - known, set())
        self.assertIn("party_relay", moving.OTHER)

    def test_the_admins_account_settings_leave_the_relays_out(self):
        settings = {"timezone": "America/Toronto", "party_relays": [{"url": "https://a.example.org", "name": "A"}]}
        admin = {"id": "p1", "name": "Admin", "avatar": "a", "is_admin": True, "settings": {}}
        with mock.patch.object(profiles.store, "profile", return_value=admin), mock.patch.object(profiles, "me", return_value="p1"), \
                mock.patch.object(profiles.accounts, "settings", return_value=settings), \
                mock.patch.object(profiles.accounts, "location", return_value=None), \
                mock.patch.object(profiles, "ai_available", return_value=False), \
                mock.patch.object(profiles, "settings_still", return_value=None), \
                mock.patch.object(profiles, "home_settings", return_value={}), \
                mock.patch.object(profiles, "widget_settings", return_value={}):
            account = profiles.profile_page()["account"]
        self.assertEqual(account, {"timezone": "America/Toronto"})
        # (So it can go back as it is.)
        accounts.check_settings(account)


class NoSettings(unittest.TestCase):

    def test_the_relay_isnt_a_setting_any_more(self):
        values = config.load("")
        self.assertNotIn("party_relay", values["server"])
        self.assertNotIn("party_lookup", values["server"])
        self.assertFalse([e for e in config.ENVIRONMENT if e.startswith("PARTY")])

    def test_an_old_file_says_where_it_went(self):
        with tempfile.NamedTemporaryFile("w", suffix=".toml", delete=False) as f:
            f.write('[server]\nparty_relay = "https://party.example.com"\n')
        self.addCleanup(os.unlink, f.name)
        with self.assertRaises(config.BadSetting) as e:
            config.load(f.name)
        self.assertIn("owner's page", str(e.exception))

    def test_an_old_environment_variable_is_warned_of(self):
        with mock.patch.dict(os.environ, {"PARTY_RELAY": "https://party.example.com"}), \
                self.assertLogs("nightcap.config", "WARNING") as said:
            config._check()
        self.assertIn("PARTY_RELAY is set but no longer read", "".join(said.output))




class PlaybackLinkCors(unittest.TestCase):
    """A friend's web app from another household may ask the host's server about its playback links."""

    def call(self, method, path, headers=()):
        import asyncio
        sent = []

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(m):
            sent.append(m)

        scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method,
                 "scheme": "http", "path": path, "raw_path": path.encode(), "query_string": b"", "root_path": "",
                 "headers": [(k.lower().encode(), v.encode()) for k, v in headers],
                 "client": ("127.0.0.1", 1), "server": ("testserver", 80)}
        asyncio.run(api.app(scope, receive, send))
        start = next(m for m in sent if m["type"] == "http.response.start")
        return start["status"], {k.decode().lower(): v.decode() for k, v in start["headers"]}

    def test_preflight(self):
        status, h = self.call("OPTIONS", "/s/abcdefghijklmnop/0", [("Origin", "https://other.example"),
                                                                    ("Access-Control-Request-Method", "GET")])
        self.assertEqual(status, 204)
        self.assertEqual((h["access-control-allow-origin"], h["access-control-allow-methods"],
                          h["access-control-allow-headers"], h["access-control-max-age"]),
                         ("*", "GET, HEAD, OPTIONS", "X-Where, Range", "600"))
        self.assertNotIn("access-control-allow-credentials", h)

    def test_every_answer(self):
        cases = ((playlinks_where(("https://cdn.example/a.m3u8", True)), [("X-Where", "1")], 200),
                 (playlinks_where(("https://cdn.example/a.m3u8", True)), [], 302),
                 (mock.patch.object(api.playlinks, "where", side_effect=api.playlinks.Expired), [], 410),
                 (mock.patch.object(api.playlinks, "where", side_effect=api.playlinks.Unavailable), [], 502),
                 (mock.patch.object(api.playlinks, "where", side_effect=RuntimeError("boom")), [], 500))
        for patch, headers, want in cases:
            with patch, self.assertLogs("nightcap.api", "ERROR") if want == 500 else _nothing():
                status, h = self.call("GET", "/s/abcdefghijklmnop/0", headers)
            self.assertEqual((status, h.get("access-control-allow-origin")), (want, "*"))

    def test_only_the_playback_links(self):
        status, h = self.call("OPTIONS", "/launcher/party/ticket")
        self.assertNotIn("access-control-allow-origin", h)
        self.assertIn("connect-src 'self' blob: https: http: wss: ws:", h["content-security-policy"])


def playlinks_where(answer):
    return mock.patch.object(api.playlinks, "where", return_value=answer)


class _nothing:
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def relay_code(o):
    """A connection code for [o] (as the setup would make it)."""
    return party.CODE_PREFIX + base64.urlsafe_b64encode(json.dumps(o).encode()).decode().rstrip("=")


CODE = {"url": "https://party.example.com", "relayId": "relay_Ab-9", "keyId": "home1", "secret": SECRET_TEXT, "name": "Our relay"}


def relay_answers(info, check):
    """public_json as a relay answers: [info] for /v1/info, [check] (or raised, if an exception) for /v1/check."""
    def answer(host, port, path, deadline, **k):
        got = info if path == "/v1/info" else check
        if isinstance(got, BaseException):
            raise got
        return got
    return answer


class OwnerRelay(unittest.TestCase):
    """The server's relay, set on the owner's page from the relay's connection code."""

    def setUp(self):
        party._saves.clear()
        self.addCleanup(party._saves.clear)
        keyed = mock.patch.dict(os.environ, {"SECRETS_KEY": "a-test-key"})
        keyed.start()
        self.addCleanup(keyed.stop)

    def test_no_secrets_key_said_before_anything(self):
        with mock.patch.dict(os.environ, {"SECRETS_KEY": ""}), mock.patch.object(party, "_info") as asked:
            with self.assertRaises(KeyError):
                party.save_server_relay(relay_code(CODE))
        asked.assert_not_called()

    def test_no_place_to_ask_in_is_busy_not_unreachable(self):
        with mock.patch.object(party, "_take_place", return_value=False):
            self.assertEqual(party._info("https://party.example.com", "t"), ("busy", None, None))
            with self.assertRaises(party.BadRelay) as e:
                party.save_server_relay(relay_code(CODE))
        self.assertIn("checking other relays", str(e.exception))

    def test_its_place_comes_back(self):
        with mock.patch.object(party.http, "public_json", side_effect=relay_answers((200, {"proto": 1, "relayId": "r"}), (200, {"ok": True}))):
            for _ in range(party.MOST_PROBES_EACH + 2):
                self.assertEqual(party._info("https://party.example.com", "t"), (None, "r", "ok"))
        self.assertNotIn(party.OWNER, party._probing)

    def test_a_code_read(self):
        r = party.read_code(relay_code(CODE))
        self.assertEqual(r, {"url": "https://party.example.com", "home": False, "relayId": "relay_Ab-9", "keyId": "home1",
                             "secret": SECRET_TEXT, "name": "Our relay"})
        # (Pasted across lines, with spaces, or with padding.)
        code = relay_code({**CODE, "url": "http://192.168.1.10:8787", "name": None})
        self.assertEqual(party.read_code("  " + code[:30] + "\n" + code[30:] + " ")["url"], "http://192.168.1.10:8787")
        self.assertTrue(party.read_code(code + "==")["home"])
        self.assertEqual(party.read_code(relay_code({k: v for k, v in CODE.items() if k != "name"}))["name"], "")

    def test_a_code_refused_saying_why(self):
        def why(code):
            with self.assertRaises(party.BadRelay) as e:
                party.read_code(code)
            return str(e.exception)
        self.assertIn("starts with nightcap-relay:v1:", why("https://party.example.com"))
        self.assertIn("starts with nightcap-relay:v1:", why(None))
        self.assertIn("damaged", why(party.CODE_PREFIX))
        self.assertIn("damaged", why(party.CODE_PREFIX + "!!!!"))
        self.assertIn("damaged", why(relay_code(CODE)[:-3]))
        self.assertIn("damaged", why(party.CODE_PREFIX + base64.urlsafe_b64encode(b"[1, 2]").decode()))
        self.assertIn("damaged", why(party.CODE_PREFIX + "A" * (party.MOST_CODE + 4)))
        self.assertIn("Its address", why(relay_code({**CODE, "url": "http://party.example.com"})))
        self.assertIn("Its address", why(relay_code({**CODE, "url": None})))
        self.assertIn("relay id", why(relay_code({**CODE, "relayId": "has space"})))
        self.assertIn("relay id", why(relay_code({**CODE, "relayId": 5})))
        self.assertIn("key id", why(relay_code({**CODE, "keyId": "k" * 33})))
        self.assertIn("secret", why(relay_code({**CODE, "secret": "c2hvcnQ"})))
        self.assertIn("name", why(relay_code({**CODE, "name": ["x"]})))

    def test_an_https_relay_is_asked_first(self):
        with mock.patch.object(party, "_info", return_value=(None, "relay_Ab-9", "ok")) as asked, \
                mock.patch.object(party.store, "save_party_relay") as saved, fresh_row(ROW), \
                mock.patch.object(party.store, "configured", return_value=True):
            page = party.save_server_relay(relay_code(CODE))
        url, ticket = asked.call_args.args
        self.assertEqual(url, "https://party.example.com")
        # (A ticket for the code's relay and key, signed with the code's secret.)
        body, _, sig = ticket.rpartition(".")
        self.assertTrue(body.startswith("v1.home1.relay_Ab-9."))
        want = base64.urlsafe_b64encode(hmac.new(party.secret_bytes(SECRET_TEXT), body.encode(), hashlib.sha256).digest()).rstrip(b"=").decode()
        self.assertEqual(sig, want)
        saved.assert_called_once_with("https://party.example.com", "relay_Ab-9", "home1", SECRET_TEXT, "Our relay")
        self.assertEqual(page, {"relay": {"url": "https://party.example.com", "name": "Our relay", "home": False,
                                          "relayId": "relay_Ab-9", "keyId": "home1"}, "note": None})
        self.assertNotIn(SECRET_TEXT, json.dumps(page))

    def test_an_https_relay_that_isnt_the_codes_isnt_saved(self):
        for answer, words in (((None, "another", "ok"), "another relay id"), ((None, None, "ok"), "another relay id"),
                              (("unreachable", None, None), "Couldn't reach https://party.example.com"),
                              (("not_public", None, None), "private network address"),
                              (("not_a_relay", None, None), "not as a Nightcap party relay"),
                              ((None, "relay_Ab-9", "ticket"), "doesn't know this code's key"),
                              ((None, "relay_Ab-9", "ticket_time"), "clocks"),
                              ((None, "relay_Ab-9", "not_setup"), "no keys set up"),
                              ((None, "relay_Ab-9", "unreachable"), "up to date")):
            party._saves.clear()
            with mock.patch.object(party, "_info", return_value=answer), mock.patch.object(party.store, "save_party_relay") as saved:
                with self.assertRaises(party.BadRelay) as e:
                    party.save_server_relay(relay_code(CODE))
            self.assertIn(words, str(e.exception))
            saved.assert_not_called()

    def test_a_home_relay_is_saved_unasked_with_a_note(self):
        home = {**CODE, "url": "http://192.168.1.10:8787", "name": ""}
        with mock.patch.object(party, "_info") as asked, mock.patch.object(party.store, "save_party_relay") as saved, \
                mock.patch.object(party, "AT_HOME", False), fresh_row({**ROW, "url": "http://192.168.1.10:8787", "name": None}), \
                mock.patch.object(party.store, "configured", return_value=True):
            page = party.save_server_relay(relay_code(home))
        asked.assert_not_called()
        saved.assert_called_once_with("http://192.168.1.10:8787", "relay_Ab-9", "home1", SECRET_TEXT, None)
        self.assertTrue(page["relay"]["home"])
        self.assertIn("runs in the cloud", page["note"])

    def test_ten_saves_a_minute(self):
        with mock.patch.object(party, "_info", return_value=("unreachable", None, None)):
            for _ in range(party.SAVES_A_MINUTE):
                with self.assertRaises(party.BadRelay):
                    party.save_server_relay(relay_code(CODE))
            with self.assertRaises(party.TooManySaves):
                party.save_server_relay(relay_code(CODE))

    def test_none_and_turned_off(self):
        with fresh_row(None):
            self.assertEqual(party.owner_page(), {"relay": None, "note": None})
        with mock.patch.object(party.store, "delete_party_relay") as gone, fresh_row(None):
            self.assertEqual(party.delete_server_relay(), {"relay": None, "note": None})
        gone.assert_called_once_with()

    def test_asking_the_relay(self):
        ok = (200, {"ok": True})
        for got, want in (((200, {"proto": 1, "relayId": "r1", "name": "x"}), (None, "r1", "ok")),
                          ((200, {"proto": 1}), (None, None, "ok")), ((200, {"proto": "1", "relayId": "r1"}), ("not_a_relay", None, None)),
                          ((404, None), ("not_a_relay", None, None))):
            with mock.patch.object(party.http, "public_json", side_effect=relay_answers(got, ok)) as asked:
                self.assertEqual(party._info("https://party.example.com:8443", "tkt"), want)
            self.assertEqual(asked.call_args_list[0].args[:3], ("party.example.com", 8443, "/v1/info"))
        # (Its check: the ticket sent, and what the relay said of it.)
        info = (200, {"proto": 1, "relayId": "r1"})
        for got, want in ((ok, "ok"), ((401, {"error": "ticket"}), "ticket"), ((401, {"error": "ticket_time"}), "ticket_time"),
                          ((503, {"error": "not_setup"}), "not_setup"), ((404, {"error": "not_found"}), "unreachable"),
                          ((200, {"ok": "yes"}), "unreachable"), ((429, None), "unreachable"), (OSError("cut"), "unreachable")):
            with mock.patch.object(party.http, "public_json", side_effect=relay_answers(info, got)) as asked:
                self.assertEqual(party._info("https://party.example.com", "tkt"), (None, "r1", want))
            check = asked.call_args_list[1]
            self.assertEqual(check.args[2], "/v1/check")
            self.assertEqual(check.kwargs["headers"], {"Authorization": "Bearer tkt"})
            self.assertTrue(check.kwargs["any_status"])
        for raised, want in ((party.http.Blocked("no"), "not_public"), (OSError("down"), "unreachable"), (RuntimeError("?"), "unreachable")):
            with mock.patch.object(party.http, "public_json", side_effect=raised), self.assertLogs("nightcap.party", "WARNING") \
                    if isinstance(raised, RuntimeError) else _nothing():
                self.assertEqual(party._info("https://party.example.com", "tkt"), (want, None, None))

    def test_asking_the_relay_is_cut_in_time(self):
        release = threading.Event()
        self.addCleanup(release.set)
        with mock.patch.object(party.http, "public_json", side_effect=lambda *a, **k: release.wait(5)), \
                mock.patch.object(party, "PROBE_SECONDS", 0.3):
            started = time.monotonic()
            self.assertEqual(party._info("https://party.example.com", "t"), ("unreachable", None, None))
            self.assertLess(time.monotonic() - started, 1)
        release.set()
        for t in probe_threads():
            t.join(2)

    def test_owner_routes(self):
        for path, method in (("/server/party/relay.json", "GET"), ("/server/party/relay", "POST"), ("/server/party/relay/delete", "POST")):
            route = next(r for r in api.app.routes if getattr(r, "path", None) == path and method in r.methods)
            self.assertIn(api.for_owner, [d.dependency for d in route.dependencies], path)

    def test_owner_route_answers(self):
        with mock.patch.object(party, "save_server_relay", side_effect=party.BadRelay("nope")):
            r = api.owner_save_party_relay(api.RelayCode(code="x"))
        self.assertEqual((r.status_code, r.body), (400, b'{"error":"nope"}'))
        with mock.patch.object(party, "save_server_relay", side_effect=party.TooManySaves):
            self.assertEqual(api.owner_save_party_relay(api.RelayCode(code="x")).status_code, 429)
        with mock.patch.object(party, "save_server_relay", side_effect=KeyError("SECRETS_KEY")):
            self.assertEqual(api.owner_save_party_relay(api.RelayCode(code="x")).status_code, 503)


if __name__ == "__main__":
    unittest.main()
