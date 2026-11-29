"""The household's sources and keys: its stream add-ons (any number, in its order: an AIOStreams of its
own is one of them, with any keys in its own setup), subtitle add-ons, and its AI (whose, the model, the key, an address for an OpenAI-compatible
service of its own, and the price when Nightcap doesn't know it). Kept encrypted (store.secrets); only ever shown masked;
each can be tested before or after it's saved.

An add-on is named by an id made from its address, so one can be removed without the page ever
seeing the address itself.
"""

import hashlib
import logging
from urllib.parse import urlparse

from . import ai, cache, store
from .config import AT_HOME, MODEL, S
from .http import get_json

log = logging.getLogger(__name__)

# Where each kind of add-on is kept in the secrets.
LISTS = {"stream": "stream_urls", "subtitle": "subtitle_urls"}
MAX_ADDONS = S.household.max_addons
# After a saved add-on's address: its manifest asks to be called only as a last resort (a plugin, a
# separate service). Read from the manifest once and kept here, so its service, costly and asleep most of
# the time, isn't woken just to be asked again.
LAST_RESORT = "#nightcap-last-resort"
# How long a test waits for an add-on: one that's asked for by name (not yet saved, or a last resort, whose
# service is usually asleep and takes 10 to 15 s to wake) gets longer than the ones tested all at once.
TEST_S = S.advanced.timeouts.addon_test_seconds
TEST_SLEEPING_S = S.advanced.timeouts.addon_test_sleeping_seconds


def _id(url):
    # (Without the last-resort mark: an add-on's id can't change when the mark is added to it.)
    return hashlib.sha256(url.removesuffix(LAST_RESORT).encode()).hexdigest()[:12]


def addon_id(url):
    """An add-on's id: made from its address (without the last-resort mark), the same whatever its order."""
    return _id(url)


def mask_url(url):
    """https://host/…a1b2 (the add-on's address carries its keys in the path)."""
    p = urlparse(url)
    tail = p.path.removesuffix("/manifest.json").rstrip("/")[-4:]
    return f"{p.scheme}://{p.hostname}/…{tail}" if tail else f"{p.scheme}://{p.hostname}/"


def mask_key(key):
    return "••••" + key[-4:]


def _addon(url):
    """As the Sources and keys page shows it. It's said when it's a last resort: the page doesn't test those by
    itself, which would wake their service for nothing."""
    return {"id": _id(url), "address": mask_url(url), **({"lastResort": True} if url.endswith(LAST_RESORT) else {})}


def overview(account_id):
    """What the Sources and keys page shows: everything masked, and which add-ons failed lately."""
    s = store.secrets(account_id)
    return {
        "streamAddons": [_addon(u) for u in s["stream_urls"]],
        "subtitleAddons": [_addon(u) for u in s["subtitle_urls"]],
        "ai": _ai(s) if s["ai_api_key"] else None,
        "providers": [{"id": k, "name": v, "needsBaseUrl": k == "other", "needsModel": True,
                       "defaultModel": MODEL if k == "anthropic" else None} for k, v in ai.PROVIDERS.items()],
        "failedLately": [{"addon": f["addon"], "kind": f["kind"], "times": f["n"], "last": f["last"].isoformat()}
                         for f in store.recent_failures(account_id)],
    }


def _ai(s):
    """The household's AI as the page shows it. [price]: what Nightcap counts it at (US dollars per million
    tokens, input and output; [0, 0] free), null when it isn't known: then its calls are made, their
    cost isn't counted and the monthly limit isn't applied."""
    price = ai.price_of({"provider": s["ai_provider"], "model": s["ai_model"], "price": s["ai_price"]})
    return {"provider": s["ai_provider"], "providerName": ai.PROVIDERS.get(s["ai_provider"], s["ai_provider"]),
            "key": mask_key(s["ai_api_key"]), "model": s["ai_model"],
            "baseUrl": mask_url(s["ai_base_url"]) if s["ai_base_url"] else None,
            "price": list(price) if price is not None else None}


def check_url(url):
    """An add-on's address as given, checked (ValueError otherwise)."""
    url = (url or "").strip()
    p = urlparse(url)
    if p.scheme not in ("http", "https") or not p.hostname or len(url) > 2000:
        raise ValueError("That isn't an add-on address (it starts with https://)")
    if not p.path.endswith("/manifest.json"):
        raise ValueError("An add-on's address ends with /manifest.json")
    return url


def check_key(provider, key):
    if provider not in ai.PROVIDERS:
        raise ValueError("Unknown AI provider")
    key = (key or "").strip()
    # (A service of the household's own may want no key at all: anything typed will do for it.)
    shortest = 1 if provider == "other" else 20
    if not shortest <= len(key) <= 300 or any(c.isspace() for c in key):
        raise ValueError("That doesn't look like an API key")
    return key


def check_model(model):
    model = (model or "").strip()
    if not model or len(model) > 200 or any(c.isspace() for c in model):
        raise ValueError("Choose the AI model (its id, like gpt-5-mini)")
    return model


def check_base_url(url):
    """An OpenAI-compatible service's address as given (https://host/v1), checked (ValueError otherwise).
    In the cloud only https (and, when it's fetched, only public addresses on ports 80 and 443: see
    http.py); at home http too, and the home network's own addresses."""
    url = (url or "").strip().rstrip("/")
    p = urlparse(url)
    schemes = ("http", "https") if AT_HOME else ("https",)
    if p.scheme not in schemes or not p.hostname or p.username or p.password or len(url) > 500:
        raise ValueError("That isn't an AI address (it starts with https://)")
    return url


def check_price(price):
    """[input, output] US dollars per million tokens ([0, 0]: free), or None."""
    if price is None:
        return None
    if (not isinstance(price, (list, tuple)) or len(price) != 2
            or not all(isinstance(v, (int, float)) and not isinstance(v, bool) and 0 <= v <= 1000 for v in price)):
        raise ValueError("A price is two numbers: US dollars per million tokens in, and out")
    return [float(price[0]), float(price[1])]


def ai_settings(provider, key, model, base_url=None, price=None):
    """The AI's settings as ai.settings() gives them, each checked."""
    if provider not in ai.PROVIDERS:
        raise ValueError("Unknown AI provider")
    return {"provider": provider, "key": check_key(provider, key), "model": check_model(model),
            "base_url": check_base_url(base_url) if provider == "other" else None, "price": check_price(price)}


def _changed(account_id):
    """Sources changed: the add-on list is loaded again, and no source list found with the old ones is used."""
    cache.drop(f"addons:{account_id}")
    cache.memory.drop_prefix(f"addon:{account_id}:")
    cache.memory.drop_prefix(f"addonsubs:{account_id}:")
    cache.drop_prefix(f"ready:{account_id}:")


def _save(account_id, change):
    """A change of the household's sources: only what changed saved."""
    s = store.secrets(account_id)
    before = {k: (list(v) if isinstance(v, list) else v) for k, v in s.items()}
    change(s)
    store.save_secrets(account_id, s, only={k for k in s if s[k] != before.get(k)})
    _changed(account_id)


def add_addon(account_id, kind, url):
    url = check_url(url)

    def change(s):
        found = s[LISTS[kind]]
        if url in found or url + LAST_RESORT in found:
            raise ValueError("That add-on is already there")
        if len(found) >= MAX_ADDONS:
            raise ValueError(f"At most {MAX_ADDONS} of these")
        found.append(url)
    _save(account_id, change)
    return _addon(url)


def remember_last_resort(account_id, url):
    """A stream add-on's manifest has asked to be called only as a last resort: kept with its address."""
    def change(s):
        s["stream_urls"] = [u + LAST_RESORT if u == url else u for u in s["stream_urls"]]
    _save(account_id, change)


def remove_addon(account_id, kind, addon_id):
    def change(s):
        before = s[LISTS[kind]]
        s[LISTS[kind]] = [u for u in before if _id(u) != addon_id]
        if len(s[LISTS[kind]]) == len(before):
            raise LookupError("No such add-on")
    _save(account_id, change)


def set_ai(account_id, provider, key, model=None, base_url=None, price=None):
    """The household's AI: whose (ai.PROVIDERS), the key, the model, the address ("other" only) and the
    price the household gives (needed only when Nightcap doesn't know it). Key None with a model keeps
    the saved key (the same provider's, and its address); key None without one removes the AI."""
    if key is None and model is None:
        _save(account_id, lambda s: s.update(ai_api_key=None, ai_provider=None, ai_model=None, ai_base_url=None, ai_price=None))
        return
    if key is None:
        key, base_url = _saved_key(account_id, provider, base_url)
    settings = ai_settings(provider, key, model, base_url, price)
    if provider == "openrouter" and settings["price"] is None:
        # (Its price as OpenRouter lists it, asked once now: what each call may cost is checked against the
        # limit before OpenRouter says what it did cost.)
        found = ai.openrouter_price(settings["key"], settings["model"])
        settings["price"] = list(found) if found else None
    _save(account_id, lambda s: s.update(ai_api_key=settings["key"], ai_provider=provider, ai_model=settings["model"],
                                         ai_base_url=settings["base_url"], ai_price=settings["price"]))


def _saved_key(account_id, provider, base_url=None):
    """The saved AI key and address, when they're [provider]'s (ValueError otherwise). The saved key goes
    only to its saved address: [base_url], when given, must be that one (another needs the key again)."""
    saved = store.secrets(account_id)
    if not saved["ai_api_key"] or saved["ai_provider"] != provider:
        raise ValueError(f"Enter the key for {ai.PROVIDERS.get(provider, 'that AI')}")
    if provider == "other" and base_url and check_base_url(base_url) != saved["ai_base_url"]:
        raise ValueError("Enter the key again to use another address")
    return saved["ai_api_key"], saved["ai_base_url"]


def with_saved_key(account_id, provider, model, base_url=None):
    """The AI's settings for [model] with the saved key of [provider] (and its saved address): to test
    a model before it's saved. The saved price goes with it when it's the saved model."""
    key, saved_url = _saved_key(account_id, provider, base_url)
    saved = store.secrets(account_id)
    price = saved["ai_price"] if model == saved["ai_model"] else None
    return ai_settings(provider, key, model, saved_url, price)


def test_addon(url, timeout=TEST_S):
    """{"ok", "name"?, "lastResort"?, "error"?}: whether the add-on answers with a manifest."""
    try:
        m = get_json(url.removesuffix(LAST_RESORT), retries=0, timeout=timeout)
    except Exception:
        # The same words whatever went wrong, so the answer can't map which hosts and ports exist.
        return {"ok": False, "error": "Couldn't reach that add-on"}
    if not isinstance(m, dict) or not m.get("resources"):
        return {"ok": False, "error": "That address answered, but not like an add-on"}
    return {"ok": True, "name": m.get("name"), "version": m.get("version"),
            **({"lastResort": True} if (m.get("nightcap") or {}).get("lastResort") else {})}


def test_key(settings, profile):
    """{"ok", "error"?}: whether the AI ([settings] as ai_settings gives them) answers with its model. One
    small real answer, charged to [profile]."""
    ok, why = ai.key_works(settings, profile)
    return {"ok": True} if ok else {"ok": False, "error": why}


def ai_models(account_id, provider, key=None, base_url=None):
    """The models the key can use (see ai.models): the one given, else the saved one (the same provider's)."""
    if provider not in ai.PROVIDERS:
        raise ValueError("Unknown AI provider")
    if key is None:
        key, base_url = _saved_key(account_id, provider, base_url)
    return ai.models({"provider": provider, "key": check_key(provider, key), "model": None, "price": None,
                      "base_url": check_base_url(base_url) if provider == "other" else None})


def test_saved(account_id, what, addon_id=None, profile=None):
    """Tests one saved source: "ai" (its call charged to [profile]), or a "stream"/"subtitle" add-on by its id."""
    s = store.secrets(account_id)
    if what == "ai":
        if not s["ai_api_key"]:
            raise LookupError("No AI key is set")
        if not s["ai_model"]:
            raise LookupError("Choose the AI model first")
        return test_key(ai.settings(account_id), profile)
    url = next((u for u in s[LISTS[what]] if _id(u) == addon_id), None)
    if not url:
        raise LookupError("No such add-on")
    marked = url.endswith(LAST_RESORT)
    result = test_addon(url, TEST_SLEEPING_S if marked else TEST_S)
    # (A test that finds out first saves the wake-ups a first play would otherwise have to.)
    if what == "stream" and result.get("lastResort") and not marked:
        remember_last_resort(account_id, url)
    return result
