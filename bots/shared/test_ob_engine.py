#!/usr/bin/env python3
"""The vendored OnlyBoosts boost bot engine (ob_boostbot/, loaded by
ob_engine.py) is what its PIN says it is, and the one shim is still needed.

Three things fail silently without this file: a vendored file edited in place
(the next sync would undo the edit, or keep it and hide a real upstream
change), a PIN moved without the files, and a shim left on after OnlyBoosts
merged the rule it stands in for.

The drift check reads the pinned commit from the OnlyBoosts checkout on this
box (~/onlyboosts) and is skipped, loudly, where there is none. No network.

    python3 bots/shared/test_ob_engine.py
"""
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import ob_engine  # noqa: E402
from boost_formatter import NO_COMMENT_PLACEHOLDER  # noqa: E402

cov = ob_engine.coverage
OB_REPO = Path.home() / "onlyboosts"
FAILURES = []


def check(label, cond):
    print(f"  {'ok  ' if cond else 'FAIL'}  {label}")
    if not cond:
        FAILURES.append(label)


print("the vendored files are the pinned commit's")
check("PIN is a full commit id", len(ob_engine.PIN) == 40 and all(c in "0123456789abcdef" for c in ob_engine.PIN))
if (OB_REPO / ".git").exists():
    for name in ob_engine.VENDORED:
        got = subprocess.run(["git", "-C", str(OB_REPO), "show", f"{ob_engine.PIN}:bots/boostbot/{name}"],
                             capture_output=True)
        check(f"{name} is byte-identical to {ob_engine.PIN[:8]}:bots/boostbot/{name}",
              got.returncode == 0 and got.stdout == (HERE / "ob_boostbot" / name).read_bytes())
else:
    print(f"  SKIP  no OnlyBoosts checkout at {OB_REPO}; drift not checked")

print("\nthe shim")
if hasattr(cov, "mention_containment"):
    check("the vendored coverage.py has its own mention containment: delete the shim in ob_engine.py",
          not ob_engine.SHIMMED and "SHIM" not in (HERE / "ob_engine.py").read_text().split('"""', 2)[2])
else:
    check("the pin predates OnlyBoosts' mention containment, and the shim is on", ob_engine.SHIMMED)
    check("an @Name in the payment agrees with a nostr: mention in the note",
          cov.message_agreement("thanks @Rev for the great episode",
                                "thanks nostr:npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqzrqp4f for the great episode"))

print("\nthe engine through the adapter's eyes")
T0 = 1_796_016_800
SHOW = "c330881e28768381dd8bdfd274341dca0c5882c29b8642ea4bc82f7563264592"
scope = {"guids": ["g"], "show_pubkey": SHOW}
info = {"settled_at": "2026-11-30T05:33:20Z", "sender_npub": "npub1alice", "sender_pubkey_hex": "aa" * 32,
        "total_sats": 1000, "amount_verified": True, "message": "", "item_guids": set()}
theirs = {"id": "1" * 64, "ts": T0 + 5, "sats": 1000, "msg": "", "booster": {"pk": "aa" * 32, "npub": "npub1alice"}}
ours = dict(theirs, id="2" * 64, booster={"pk": SHOW, "npub": "npub1show"})
check("settled_ts reads the hub's stamp", cov._ts(info["settled_at"]) == T0)
check("the booster's indexed note covers the payment", cov.decide(info, [theirs], T0 + 4000, scope)[0] == "skip")
check("the show's own indexed note does not", cov.decide(info, [ours], T0 + 4000, scope)[0] == "claim")
check("nothing indexed and young: hold", cov.decide(info, [], T0 + 60, scope)[0] == "hold")
check("the hold is five minutes for a named booster too",
      cov.HOLD_WINDOW_SEC == 300 and cov.HOLD_WINDOW_IDENTIFIED_SEC == 300)
check("index down and old: untagged, never a claim", cov.decide(info, None, T0 + 4000, scope)[0] == "untagged")
check("an estimated amount is never claimed by the engine",
      cov.decide(dict(info, amount_verified=False, sender_npub=None), [], T0 + 4000, scope)[0] == "untagged")
# OnlyBoosts' message rule does not know LB's no-comment sentinel (they did
# not take it, 2026-12-05); while the shim is on, LB's rule answers and folds
# it. Either way the boost bot's engine_info hands the engine "" for it, and
# this is the match that depends on that.
blank = dict(info, sender_npub=None, sender_pubkey_hex=None, message="")
blank_note = dict(theirs, booster={"pk": "bb" * 32, "npub": "npub1bob"})
check("a payment with no message matches a same-size blank note on the sats tier",
      cov.find_match([blank_note], blank, T0, scope)[1] == "sats")
check("OnlyBoosts' own empty-message set has no LB sentinel in it",
      NO_COMMENT_PLACEHOLDER not in cov._NO_MESSAGE)

print()
if FAILURES:
    print(f"{len(FAILURES)} FAILED:")
    for f in FAILURES:
        print(f"  - {f}")
    sys.exit(1)
print("all ok")
