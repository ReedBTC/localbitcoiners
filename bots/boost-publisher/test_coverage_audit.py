#!/usr/bin/env python3
"""Offline checks for coverage_audit.py's ledger / wall / hub findings.

No network, no credentials: the pure functions are fed hand-built rows.

    python3 bots/boost-publisher/test_coverage_audit.py
"""

import sys
from pathlib import Path

_BOTS_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_BOTS_ROOT / "shared"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import coverage_audit as ca  # noqa: E402

NOW = 1_800_000_000
HOUR = 3600
DAY = 86400
CUTOFF = NOW - 7 * DAY


def iso(ts):
    from datetime import datetime, timezone
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def row(ph, age, source="fountain_boost", app="Fountain", ep="039", show=False,
        method="fountain api"):
    ts = NOW - age
    return {"settled_at": iso(ts), "settled_ts": ts, "source": source, "app": app,
            "sender_npub": None, "episode_number": ep or None, "message": "",
            "total_sats": 100, "payment_hash": ph, "show_level": show, "method": method}


def card(ph, age):
    return {"event": {"id": "ev" + ph}, "payment_hash": ph, "settled_at": iso(NOW - age),
            "sats": 100, "app": "Fountain"}


def find(ledger, served, local=None, refused=(), hidden=()):
    return ca.local_findings(ledger, served, served if local is None else local,
                             set(refused), set(hidden), NOW, CUTOFF, 3 * HOUR)


def hashes(items):
    return [(i[0] if isinstance(i, tuple) else i)["payment_hash"] for i in items]


def test_no_card():
    ledger = [row("carded", DAY), row("bare", DAY), row("fresh", HOUR),
              row("old", 30 * DAY), row("hidden", DAY),
              row("backfill", DAY, method="nostr backfill (zap receipt)"),
              row("unserved", DAY)]
    served = [card("carded", DAY)]
    local = served + [card("unserved", DAY)]
    f = find(ledger, served, local, hidden={"hidden"})
    got = {b["payment_hash"]: why for b, why in f["no_card"]}
    assert set(got) == {"bare", "backfill", "unserved"}, got
    assert "backfilled" in got["backfill"]
    assert "does not serve" in got["unserved"]
    # younger than the card age, older than the window, hidden on purpose
    for ph in ("fresh", "old", "hidden", "carded"):
        assert ph not in got
    # a record the site cannot draw is not a card: no note, and nothing that
    # makes it a ledger-only card; a ledger-only record that is whole is one
    whole = {"ledger_only": True, "payment_hash": "bare", "settled_at": iso(NOW - DAY), "sats": 100}
    f = find(ledger, served + [{"payment_hash": "backfill", "settled_at": iso(NOW - DAY)}, whole], local,
             hidden={"hidden"})
    got = {b["payment_hash"]: why for b, why in f["no_card"]}
    assert set(got) == {"backfill", "unserved"}, got
    assert "cannot be drawn" in got["backfill"], got
    # the site unreadable: judge against the local file, where `unserved` has a card
    f = ca.local_findings(ledger, None, local, set(), {"hidden"}, NOW, CUTOFF, 3 * HOUR)
    assert set(hashes(f["no_card"])) == {"bare", "backfill"}


def test_misfiled_and_unplaced():
    ledger = [row("refused-old", 60 * DAY), row("fine", DAY),
              row("noep", DAY, ep="", app="BoostMeBitch", method="rss split 0.33 (fallback)"),
              row("showlevel", DAY, ep="", show=True),
              row("site", DAY, ep="", source="website"),
              row("donation", DAY, ep="", source="lb_donation"),
              row("noep-old", 60 * DAY, ep="")]
    served = [card(b["payment_hash"], DAY) for b in ledger]
    f = find(ledger, served, refused={"refused-old"})
    # a refusal never expires: MISFILED reads the whole ledger
    assert hashes(f["misfiled"]) == ["refused-old"]
    # UNPLACED is windowed, and a show-level, website or donation row is placed
    assert hashes(f["unplaced"]) == ["noep"], hashes(f["unplaced"])
    assert not f["no_card"] and not f["orphans"]


def test_orphan_card():
    ledger = [row("a", DAY)]
    served = [card("a", DAY), card("ghost", DAY), card("ghost-old", 60 * DAY),
              {"event": {"id": "reply-from-a-listener"}}]
    f = find(ledger, served)
    assert [r["payment_hash"] for r in f["orphans"]] == ["ghost"]


def tx(ph, age, desc="", bg=None, app_id=4, type_="incoming", state="settled"):
    return {"type": type_, "state": state, "paymentHash": ph, "description": desc,
            "boostagram": bg, "appId": app_id, "amount": 140000,
            "settledAt": iso(NOW - age)}


def test_unaccounted():
    web = "LocalBitcoinersEp031"
    page = "rss::payment::boost https://fountain.fm/episode/abc?payment=x"
    assert ca.is_boost_shaped(tx("w", DAY, web))
    assert ca.is_boost_shaped(tx("p", DAY, page))
    assert ca.is_boost_shaped(tx("k", DAY, "hi", bg={"action": "boost"}))
    assert not ca.is_boost_shaped(tx("s", DAY, "", bg={"action": "stream"}))
    assert not ca.is_boost_shaped(tx("z", DAY, "a zap"))
    assert not ca.is_boost_shaped(tx("o", DAY, web, type_="outgoing"))
    assert not ca.is_boost_shaped(tx("u", DAY, web, state="pending"))

    txs = [tx("lost-web", 2 * DAY, web),          # the Ep031 case
           tx("young-web", 5 * HOUR, web),        # still inside the 30078 retry
           tx("booked", 2 * DAY, web),
           tx("refused", 2 * DAY, page),
           tx("lost-page", 2 * DAY, page),
           tx("held-page", 20 * HOUR, page),      # still inside the unverified hold
           tx("other-wallet", 2 * DAY, page, app_id=57),
           tx("stream", 2 * DAY, "", bg={"action": "stream"}),
           tx("ancient", 30 * DAY, web),
           tx("pending", 2 * DAY, web, state="pending") | {"settledAt": None}]
    got = ca.find_unaccounted(txs, {"booked"}, {"refused"}, NOW, CUTOFF)
    assert [t["paymentHash"] for t in got] == ["lost-web", "lost-page"], \
        [t["paymentHash"] for t in got]


def test_hidden_and_report():
    pub = {"h1": {"event_id": "s1", "reply_id": "r1"},
           "h2": {"event_id": "s2"},
           "h3": {"event_id": "s3", "reply_id": "r3"},
           "junk": "not a record"}
    assert ca.hidden_hashes(pub, excluded={"r1", "s2"}) == {"h1", "h2"}
    # a payment hidden by its hash, the form a ledger-only card needs
    assert ca.hidden_hashes(pub, excluded={"r1", "ph:" + "9" * 64}) == {"h1", "9" * 64}
    # every id this review excluded is in the shipped list
    for eid in ("0a9bae72c5f6327bc4dfb18d85f2bc38ab66bf868529da49e3a213f39b40f282",
                "0398b9dd207aa0ba76b7b9d589a984a4490415de7ad871487d1de4b4417c6585",
                "38d95ccf2460e15769bb939c4433a4541ee408dbd88fab5bc22e31f70466a224"):
        assert eid in ca.EXCLUDED_EVENT_IDS

    clean = {"no_card": [], "misfiled": [], "unplaced": [], "orphans": []}
    lines, missing, misfiled = ca.local_report(clean, [], True, True, 7, 3)
    assert not missing and not misfiled and any("✅" in l for l in lines)
    # a hub that could not be read is never a clean result
    lines, missing, misfiled = ca.local_report(clean, [], False, True, 7, 3)
    assert not any("✅" in l for l in lines) and any("NOT CHECKED" in l for l in lines)
    found = dict(clean, no_card=[(row("bare", DAY), "no card")], orphans=[card("ghost", DAY)])
    lines, missing, misfiled = ca.local_report(found, [tx("lost", 2 * DAY, "LocalBitcoinersEp031")],
                                               True, False, 7, 3)
    text = "\n".join(lines)
    assert missing and misfiled
    assert "NO CARD" in text and "UNACCOUNTED" in text and "ORPHAN CARD" in text
    assert "LOCAL wall file" in text

    # the audit reads the same unrouted log the bots write and refuse from
    import boost_formatter as bf
    assert ca.UNROUTED_FILE == bf.UNROUTED_FILE
    src = Path(ca.__file__).read_text()
    assert "ISSUE_TITLE_MISSING, report" in src and "ISSUE_TITLE_MISFILED, report" in src


def test_song_records():
    # A note made during a song is filed under the song's feed. It is ours
    # when the relays hold it under LB's guid; a boost to the song itself is not.
    ours, theirs, known = {"id": "a"}, {"id": "b"}, {"id": "c"}
    got = ca.with_song_records([known], [ours, theirs, known], {"a": {}, "c": {}})
    assert [r["id"] for r in got] == ["c", "a"], got
    assert ca.with_song_records([known], [], {}) == [known]


def main():
    for t in (test_no_card, test_misfiled_and_unplaced, test_orphan_card,
              test_unaccounted, test_hidden_and_report, test_song_records):
        t()
        print(f"ok  {t.__name__}")
    print("all coverage-audit checks passed")


if __name__ == "__main__":
    main()
