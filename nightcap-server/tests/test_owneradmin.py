"""The server owner's key as a household's admin PIN, without a database.

Run from nightcap-server/:  env -u DATABASE_URL TMDB_API_KEY=x .venv/bin/python -m unittest tests.test_owneradmin
"""

import os
import unittest
from unittest import mock

os.environ.setdefault("TMDB_API_KEY", "test")
os.environ.setdefault("SECRETS_KEY", "test-secret")

from nightcap import adminpin, api, owner  # noqa: E402
from nightcap.errors import Forbidden  # noqa: E402

DEVICE = {"id": "d1", "account_id": "a1"}
ADMIN = {"id": "p1", "account_id": "a1", "is_admin": True}
MEMBER = {"id": "p2", "account_id": "a1", "is_admin": False}


class Request:
    def __init__(self, **headers):
        self.headers = {k.replace("_", "-"): v for k, v in headers.items()}
        self.client = None
        self.state = type("State", (), {})()


def owner_ok(key, who):
    if key != "the-owner-key":
        raise Forbidden("That isn't the owner key")


class OwnerAsAdmin(unittest.TestCase):
    def setUp(self):
        patches = [mock.patch.object(api, "_device", return_value=DEVICE),
                   mock.patch.object(api.store, "profile", side_effect=lambda pid: {"p1": ADMIN, "p2": MEMBER}.get(pid)),
                   mock.patch.object(owner, "check", side_effect=owner_ok),
                   mock.patch.object(api.tries, "address", return_value="1.2.3.4")]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def test_the_owner_key_needs_no_pin_even_before_one_is_set(self):
        with mock.patch.object(adminpin, "require", side_effect=adminpin.PinNeeded()) as require:
            got = api._admin_device(Request(X_Profile="p1", X_Owner_Key="the-owner-key"))
        self.assertEqual(got, DEVICE)
        require.assert_not_called()

    def test_a_wrong_owner_key_is_as_none_the_pin_still_decides(self):
        with mock.patch.object(adminpin, "require") as require:
            api._admin_device(Request(X_Profile="p1", X_Owner_Key="wrong", X_Admin_Session="s"))
        require.assert_called_once_with("d1", "p1", "s")
        with mock.patch.object(adminpin, "require", side_effect=adminpin.PinNeeded()):
            with self.assertRaises(api.Problem):
                api._admin_device(Request(X_Profile="p1", X_Owner_Key="wrong"))

    def test_a_wrong_owner_key_leaves_unlock_working(self):
        with mock.patch.object(adminpin, "unlock", return_value={"session": "s", "expiresIn": 1}) as unlock, \
                mock.patch.object(api, "me", return_value="p1"):
            got = api.admin_unlock(Request(X_Profile="p1", X_Owner_Key="wrong"), api.Pin(pin="1234"), DEVICE)
        self.assertEqual(got.status_code, 200)
        unlock.assert_called_once()

    def test_the_owner_key_only_acts_as_the_admin_profile(self):
        with self.assertRaises(Forbidden):
            api._admin_device(Request(X_Profile="p2", X_Owner_Key="the-owner-key"))

    def test_without_the_owner_key_the_pin_is_asked_as_before(self):
        with mock.patch.object(adminpin, "require") as require:
            api._admin_device(Request(X_Profile="p1", X_Admin_Session="s"))
        require.assert_called_once_with("d1", "p1", "s")

    def test_the_activity_panel_is_unlocked_for_the_owner(self):
        with mock.patch.object(adminpin, "unlocked", return_value=False):
            self.assertTrue(api._unlocked_admin(Request(X_Profile="p1", X_Owner_Key="the-owner-key"), DEVICE))
            self.assertFalse(api._unlocked_admin(Request(X_Profile="p1"), DEVICE))

    def test_the_owner_never_enters_or_sets_the_household_pin(self):
        with mock.patch.object(adminpin, "unlock") as unlock, mock.patch.object(adminpin, "set_pin") as set_pin, \
                mock.patch.object(api, "me", return_value="p1"):
            r = Request(X_Profile="p1", X_Owner_Key="the-owner-key")
            self.assertEqual(api.admin_unlock(r, api.Pin(pin="1234"), DEVICE).status_code, 403)
            self.assertEqual(api.admin_set_pin(r, api.Pin(pin="1234"), DEVICE).status_code, 403)
        unlock.assert_not_called()
        set_pin.assert_not_called()

    def test_admin_status_says_unlocked_for_the_owner(self):
        import json
        with mock.patch.object(adminpin, "status", return_value={"pinSet": False, "unlocked": False}), \
                mock.patch.object(api, "me", return_value="p1"):
            got = json.loads(api.admin_status(Request(X_Profile="p1", X_Owner_Key="the-owner-key"), DEVICE).body)
        self.assertEqual(got, {"pinSet": False, "unlocked": True, "owner": True})


class RemoveUnused(unittest.TestCase):
    def test_too_few_days_is_refused(self):
        from pydantic import ValidationError
        with self.assertRaises(ValidationError):
            api.Unused(days=1)
        self.assertEqual(api.Unused(days=7).days, 7)

    def test_removed_keys_stop_working_at_once(self):
        from nightcap import devices
        with mock.patch.object(devices.store, "remove_unused_devices", return_value=[("Old Mac", "h1"), (None, "h2")]), \
                mock.patch.object(devices, "_forget") as forget:
            self.assertEqual(devices.remove_unused("a1", 30, "d1"), ["Old Mac", None])
        self.assertEqual([c.args[0] for c in forget.call_args_list], ["h1", "h2"])



class FakeConnection:
    """Answers _add_device's queries from a script, and keeps what was asked."""
    def __init__(self, answers):
        self.answers, self.asked = answers, []

    def execute(self, sql, params=()):
        self.asked.append(" ".join(sql.split()))
        found = next((v for k, v in self.answers.items() if k in self.asked[-1]), None)
        return mock.Mock(fetchone=mock.Mock(return_value=found))


# (A household at its most devices, as the settings have it.)
FULL = api.S.household.max_devices


class AddDevice(unittest.TestCase):
    def add(self, answers, install="ih", make_room=True):
        from nightcap import store
        c = FakeConnection(answers)
        return store._add_device(c, "a1", "new-key", "Owner visit", "browser", install, None, make_room), c.asked

    def test_an_entry_is_never_taken_over_by_its_name(self):
        (device, gone, made), asked = self.add({"count(*)": {"n": 0}, "INSERT INTO devices": {"id": "d9"}})
        self.assertEqual((device, gone, made), ("d9", [], None))
        self.assertFalse(any("name IS NOT DISTINCT FROM" in a for a in asked))

    def test_the_same_install_gets_its_entry_back(self):
        (device, gone, made), _ = self.add({"install_hash = %s AND kind": {"id": "d1", "key_hash": "old"}})
        self.assertEqual((device, gone, made), ("d1", ["old"], None))

    def test_a_full_household_makes_room_from_a_long_unused_browser(self):
        (device, gone, made), asked = self.add({"count(*)": {"n": FULL}, "DELETE FROM devices": {"key_hash": "stale", "name": "x"},
                                                "INSERT INTO devices": {"id": "d9"}})
        self.assertEqual((device, gone, made), ("d9", ["stale"], "x"))
        delete = next(a for a in asked if a.startswith("DELETE FROM devices"))
        self.assertIn("d.kind = 'browser'", delete)
        self.assertIn("i.for_device = d.id", delete)

    def test_a_full_household_with_no_unused_browser_is_refused(self):
        from nightcap import store
        with self.assertRaises(store.TooManyDevices):
            self.add({"count(*)": {"n": FULL}})

    def test_joining_without_an_invite_never_removes_anyone(self):
        from nightcap import store
        with self.assertRaises(store.TooManyDevices):
            _, asked = self.add({"count(*)": {"n": FULL}, "DELETE FROM devices": {"key_hash": "stale", "name": "x"}},
                                make_room=False)
        c = FakeConnection({"count(*)": {"n": FULL}, "DELETE FROM devices": {"key_hash": "stale", "name": "x"}})
        with self.assertRaises(store.TooManyDevices):
            store._add_device(c, "a1", "k", "n", "browser", "ih", None, False)
        self.assertFalse(any(a.startswith("DELETE") for a in c.asked))



def asgi_get(path, headers):
    """GET [path] from the server's app, as a browser would (no network): (status, headers, JSON)."""
    import asyncio
    import json
    sent = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        sent.append(message)

    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "GET", "scheme": "http",
             "path": path, "raw_path": path.encode(), "query_string": b"", "root_path": "",
             "headers": [(k.lower().encode(), v.encode()) for k, v in headers.items()],
             "client": ("1.2.3.4", 1), "server": ("test", 80)}
    asyncio.run(api.app(scope, receive, send))
    start = next(m for m in sent if m["type"] == "http.response.start")
    body = b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
    return start["status"], {k.decode().lower(): v.decode() for k, v in start["headers"]}, json.loads(body or b"null")


class OwnerKeyRefused(unittest.TestCase):
    """A household route given a wrong owner key says so on its answer (X-Owner-Key: refused)."""

    def get(self, key):
        with mock.patch.object(api, "_device", return_value=DEVICE), \
                mock.patch.object(api.store, "profile", return_value=ADMIN), \
                mock.patch.object(owner, "check", side_effect=owner_ok), \
                mock.patch.object(adminpin, "status", return_value={"pinSet": True, "unlocked": False}):
            headers = {"X-Device-Key": "k", "X-Profile": "p1", **({"X-Owner-Key": key} if key else {})}
            return asgi_get("/household/admin.json", headers)

    def test_a_wrong_key_is_said_to_be_refused(self):
        status, headers, body = self.get("wrong")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("x-owner-key"), "refused")
        self.assertFalse(body["unlocked"])

    def test_the_right_key_or_none_says_nothing(self):
        self.assertIsNone(self.get("the-owner-key")[1].get("x-owner-key"))
        self.assertIsNone(self.get(None)[1].get("x-owner-key"))


class WhichHousehold(unittest.TestCase):
    def test_profiles_say_which_household(self):
        with mock.patch.object(api, "_device", return_value=DEVICE), \
                mock.patch.object(api.store, "profile", return_value=None), \
                mock.patch.object(api.store, "account", return_value={"id": "a1", "name": "The Smiths"}), \
                mock.patch.object(api.profiles, "profile_list", return_value={"profiles": [], "me": None}):
            _, _, body = asgi_get("/launcher/profiles.json", {"X-Device-Key": "k"})
        self.assertEqual(body["household"], {"id": "a1", "name": "The Smiths"})

    def test_join_says_which_browser_made_room(self):
        from nightcap import devices
        with mock.patch.object(devices, "_join", return_value=({"id": "a1", "name": "Home"}, ["old"], "Chrome on Mac")), \
                mock.patch.object(devices, "_forget") as forget:
            household, _ = devices.join(code="c", kind="browser", install="12345678")
        self.assertEqual(household, {"id": "a1", "name": "Home", "madeRoom": "Chrome on Mac"})
        forget.assert_called_once_with("old")


if __name__ == "__main__":
    unittest.main()
