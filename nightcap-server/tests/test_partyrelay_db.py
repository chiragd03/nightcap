"""The server's party relay as the owner's page saves it, on a real database: saved from a connection code
(the secret encrypted with this server's SECRETS_KEY and read back), saved again over it, and turned off.

Run from nightcap-server/ with a throwaway database in DATABASE_URL and SECRETS_KEY (never a real one: it
replaces the party_relay row):  .venv/bin/python -m unittest tests.test_partyrelay_db
"""

import base64
import json
import os
import unittest
from unittest import mock

os.environ.setdefault("TMDB_API_KEY", "test")

SECRET = "c2VydmVyLXNlY3JldC1mb3ItdGVzdHMtb25seS0wMTIzNDU2Nzg5YWJjZGVm"


def code(**o):
    from nightcap import party
    o = {"url": "https://party.example.com", "relayId": "relay_Ab-9", "keyId": "home1", "secret": SECRET, "name": "Our relay", **o}
    return party.CODE_PREFIX + base64.urlsafe_b64encode(json.dumps(o).encode()).decode().rstrip("=")


@unittest.skipUnless(os.environ.get("DATABASE_URL") and os.environ.get("SECRETS_KEY"), "needs a throwaway database")
class OwnersRelay(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        from nightcap import cache, party, schema, store
        schema.apply()
        cls.store, cls.party, cls.cache = store, party, cache

    def setUp(self):
        self.store.q("DELETE FROM party_relay")
        self.party._saves.clear()
        self.cache.memory.drop("party-relay")
        self.addCleanup(lambda: self.store.q("DELETE FROM party_relay"))

    def save(self, text):
        with mock.patch.object(self.party, "_info", return_value=(None, "relay_Ab-9", "ok")):
            return self.party.save_server_relay(text)

    def test_saved_read_back_saved_again_and_turned_off(self):
        page = self.save(code())
        self.assertEqual(page["relay"], {"url": "https://party.example.com", "name": "Our relay", "home": False,
                                         "relayId": "relay_Ab-9", "keyId": "home1"})
        got = self.party.server_relay()
        self.assertEqual(got["secret"], self.party.secret_bytes(SECRET))
        # (The secret is kept encrypted, never as given.)
        raw = self.store.q("SELECT secret FROM party_relay", one=True)["secret"]
        self.assertNotIn(SECRET.encode(), bytes(raw))
        page = self.save(code(url="http://192.168.1.10:8787", name=""))
        self.assertEqual((page["relay"]["url"], page["relay"]["name"]), ("http://192.168.1.10:8787", "192.168.1.10:8787"))
        self.assertEqual(self.store.q("SELECT count(*) AS n FROM party_relay", one=True)["n"], 1)
        self.assertEqual(self.party.delete_server_relay(), {"relay": None, "note": None})
        self.assertIsNone(self.store.q("SELECT 1 AS x FROM party_relay", one=True))

    def test_a_secret_from_another_key_isnt_read(self):
        self.save(code())
        with mock.patch.dict(os.environ, {"SECRETS_KEY": os.environ["SECRETS_KEY"] + "-other"}):
            self.cache.memory.drop("party-relay")
            self.assertIsNone(self.party.server_relay())
        self.cache.memory.drop("party-relay")
        self.assertIsNotNone(self.party.server_relay())


if __name__ == "__main__":
    unittest.main()
