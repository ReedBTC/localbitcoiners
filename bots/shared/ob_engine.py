"""The OnlyBoosts boost bot's engine, loaded from the vendored copies.

Reed, 2026-12-05: the Local Bitcoiners boost bot is modelled on the OnlyBoosts
boost bot and uses as much of its code as it can. Three of that bot's modules
are vendored unedited under `ob_boostbot/` at the commit named in
`ob_boostbot/PIN`:

  boostagram   the reader for a boost's payment descriptor (the
               `x-rss-payment` header a boost page answers with) and for a
               keysend's boostagram record
  coverage     the decision "is this boost already on Nostr": the OnlyBoosts
               index, the relay check before a claim, and decide()
  feed         a feed's value blocks and value time splits: which song is
               playing at a position, and each address's share of a boost
               with it playing (songs.py)

They are loaded under the names `ob_boostagram`, `ob_coverage` and `ob_feed`, because
`coverage` is also the name of a PyPI package and neither name should shadow
anything on a bot's path. `coverage.py` does `from boostagram import
settled_ts`, so `boostagram` is registered under that name only while
`coverage.py` executes.

No shim: since the pin moved to OnlyBoosts' merge 708daa57 (2026-12-05) the
engine carries the mention rule itself (`mention_containment`), the last thing
this loader used to patch in. Everything is OnlyBoosts' code as written.
"""
import importlib.util
import sys
from pathlib import Path

_DIR = Path(__file__).resolve().parent / "ob_boostbot"
PIN = (_DIR / "PIN").read_text().split()[0]
VENDORED = ("coverage.py", "boostagram.py", "feed.py")


def _load(filename, alias):
    spec = importlib.util.spec_from_file_location(alias, _DIR / filename)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[alias] = mod
    spec.loader.exec_module(mod)
    return mod


boostagram = _load("boostagram.py", "ob_boostagram")
feed = _load("feed.py", "ob_feed")

_shadowed = sys.modules.get("boostagram")
sys.modules["boostagram"] = boostagram
try:
    coverage = _load("coverage.py", "ob_coverage")
finally:
    if _shadowed is None:
        del sys.modules["boostagram"]
    else:
        sys.modules["boostagram"] = _shadowed
