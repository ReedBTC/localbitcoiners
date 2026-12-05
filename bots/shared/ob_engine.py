"""The OnlyBoosts boost bot's engine, loaded from the vendored copies.

Reed, 2026-12-05: the Local Bitcoiners boost bot is modelled on the OnlyBoosts
boost bot and uses as much of its code as it can. Two of that bot's modules
are vendored unedited under `ob_boostbot/` at the commit named in
`ob_boostbot/PIN`:

  boostagram   the reader for a boost's payment descriptor (the
               `x-rss-payment` header a boost page answers with) and for a
               keysend's boostagram record
  coverage     the decision "is this boost already on Nostr": the OnlyBoosts
               index, the relay check before a claim, and decide()

They are loaded under the names `ob_boostagram` and `ob_coverage`, because
`coverage` is also the name of a PyPI package and neither name should shadow
anything on a bot's path. `coverage.py` does `from boostagram import
settled_ts`, so `boostagram` is registered under that name only while
`coverage.py` executes.

ONE SHIM, marked below. Everything else is OnlyBoosts' code as written.
"""
import importlib.util
import sys
from pathlib import Path

import onlyboosts_coverage as _lb_coverage

_DIR = Path(__file__).resolve().parent / "ob_boostbot"
PIN = (_DIR / "PIN").read_text().split()[0]
VENDORED = ("coverage.py", "boostagram.py")


def _load(filename, alias):
    spec = importlib.util.spec_from_file_location(alias, _DIR / filename)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[alias] = mod
    spec.loader.exec_module(mod)
    return mod


boostagram = _load("boostagram.py", "ob_boostagram")

_shadowed = sys.modules.get("boostagram")
sys.modules["boostagram"] = boostagram
try:
    coverage = _load("coverage.py", "ob_coverage")
finally:
    if _shadowed is None:
        del sys.modules["boostagram"]
    else:
        sys.modules["boostagram"] = _shadowed

# --- SHIM (remove when the pin moves past OnlyBoosts' merge of 32a09cf1) ----
# At the pin, coverage.message_agreement has no mention containment: a payment
# message that says "@Name" does not agree with a note that says
# "nostr:npub1…" for the same person, and the bot would post a second, tagged
# note beside the booster's own. Local Bitcoiners has carried that rule since
# 2026-10-29 (donor notes rule 6); OnlyBoosts took it on branch
# boostbot-own-notes (32a09cf1). Until that is merged and the pin moves, the
# vendored module calls ours. test_ob_engine.py fails once the vendored
# coverage.py has a mention_containment of its own, which is the cue to delete
# these lines.
SHIMMED = not hasattr(coverage, "mention_containment")
if SHIMMED:
    coverage.message_agreement = _lb_coverage.message_agreement
# --- END SHIM ---------------------------------------------------------------
