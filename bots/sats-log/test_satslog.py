#!/usr/bin/env python3
"""Regression checks for the sats-log side of the feed gate and the value-split
bucket map.

Three things fail silently if missed, and this pins each:

  1. STREAMS ARE GATED. Keysend and Castamatic streams bypass the classifier,
     and until 2026-09-12 a stream on another feed was booked as a Local
     Bitcoiners show-level row — which put Chad and Reeds streamers on the LB
     supporters wall. Now it is dropped (and logged as unrouted), with the one
     deliberate exception of the Ep 009 livestream window.
  2. THE BUCKET MAP COVERS THE FEED. An address in a <podcast:value> block
     that BUCKET_BY_ADDRESS doesn't know is booked as a guest, silently. The
     channel block is all house addresses, so every one of them must be
     mapped. (Network: reads the live feed. Fails loudly if it can't.)
  3. THE WEBSITE REDIRECT MIRROR. WEBSITE_RECIPIENT_OVERRIDES restates the
     widget's LNADDRESS_OVERRIDES so a website row records where its sats
     actually went. The two are compared by reading the widget source; when
     one side has moved and the other hasn't, this is red on whichever side
     is behind. (Skipped with a note when the widget source isn't beside us.)

Run it from anywhere:

    python3 bots/sats-log/test_satslog.py
"""

import re
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "shared"))
sys.path.insert(0, str(HERE))
import local_bitcoiners_satslog as sl  # noqa: E402
import boost_formatter as bf  # noqa: E402

# No payment descriptor in these tests (see test_feed_gate.py for the read itself).
bf.fetch_boost_descriptor = lambda url: None
import feeds  # noqa: E402

FAILURES = []


def check(label, cond):
    print(f"  {'ok  ' if cond else 'FAIL'}  {label}")
    if not cond:
        FAILURES.append(label)


def _tx(ph, settled="2026-09-09T21:00:00Z", app_id=4):
    return {"paymentHash": ph, "settledAt": settled, "amount": 33000,
            "appId": app_id, "boostagram": {"action": "stream"}}


def _rec(feed_title, ph, **kw):
    rec = {
        "source": "keysend_stream", "app": "TestApp", "settled_at": "2026-09-09T21:00:00Z",
        "our_sats": 33, "total_sats": 100, "sender_npub": "", "sender_name": "Sir TJ",
        "feed_title": feed_title, "feed_guid": "", "ep_title": "", "item_guid": "",
        "_tx": _tx(ph),
    }
    rec.update(kw)
    return rec


# ── 1. stream gate ───────────────────────────────────────────────────────────
def test_stream_gate():
    print("stream gate")
    check("sats-log's feed constants are views onto the registry",
          sl.LB_FEED_GUID == feeds.LB.guid and sl.LB_FEED_TITLE == feeds.LB.title.lower())

    ep_meta = {"028": ("fid028", "Ep. 028 title")}
    cr  = _rec("Chad and Reeds Podcast", "a" * 64, ep_title="006. something")
    lb  = _rec("Local Bitcoiners", "b" * 64, ep_title="Velocity | Ep. 028")
    bab = _rec("Bowl After Bowl", "c" * 64, settled_at="2026-05-02T01:00:00Z")
    bab["_tx"] = _tx("c" * 64, settled="2026-05-02T01:00:00Z")
    absent = _rec("", "d" * 64)
    cm = _rec("Chad and Reeds Podcast", "e" * 64, source="castamatic_stream",
              feed_guid="7c6f7875-2b73-491e-b32c-e2c8d6e91d53")

    r = sl.resolve_stream_episode
    check("a Chad and Reeds keysend stream is dropped", r(cr, {}, ep_meta) is None)
    check("a Chad and Reeds Castamatic stream (by guid) is dropped", r(cm, {}, ep_meta) is None)
    check("an LB stream resolves to its episode",
          r(lb, {}, ep_meta) == ("fid028", "028", "Ep. 028 title", False))
    check("a Bowl After Bowl stream inside the Ep 009 window is Ep 009",
          (r(bab, {}, ep_meta) or ("", "", "", True))[1] == "009")
    check("a stream with no feed signal is dropped, not booked show-level",
          r(absent, {}, ep_meta) is None)
    check("stream_feed names the show a dropped stream belongs to",
          sl.stream_feed(cr) == "chad-and-reeds" and sl.stream_feed(lb) == "localbitcoiners"
          and sl.stream_feed(absent) is None)

    real_index = sl.build_rss_item_index
    sl.build_rss_item_index = lambda cache: {}   # offline
    try:
        rows, dropped = sl.build_node_stream_rows([cr, lb, bab, absent, cm], ep_meta)
    finally:
        sl.build_rss_item_index = real_index
    check("build_node_stream_rows keeps only our streams",
          len(rows) == 2 and {r_["episode_num"] for r_ in rows} == {"028", "009"})
    check("…and hands back every dropped record for the unrouted log",
          [d["_tx"]["paymentHash"][0] for d in dropped] == ["a", "d", "e"])
    check("no stream row is booked show-level for another feed any more",
          not any(r_["show_level"] == "true" for r_ in rows))


# ── 2. the unrouted writer ───────────────────────────────────────────────────
def test_write_unrouted():
    print("unrouted.csv writer")
    real_path = sl.UNROUTED_CSV
    with tempfile.TemporaryDirectory() as d:
        sl.UNROUTED_CSV = Path(d) / "unrouted.csv"
        try:
            a = bf.record_unrouted({}, _tx("a" * 64, app_id=57), "wallet", "not an ingest wallet")
            b = bf.record_unrouted({}, _tx("b" * 64, settled="2026-09-10T00:00:00Z"), "keysend",
                                   "feed verdict other",
                                   feed_meta={"title": "Chad and Reeds Podcast"})
            check("first write records both", sl.write_unrouted([a, b]) == (2, 2))
            check("a second run with the same records adds nothing",
                  sl.write_unrouted([a, b]) == (0, 2))
            c = bf.record_unrouted({}, _tx("c" * 64), "bolt11", "no page URL")
            check("a new hash is appended", sl.write_unrouted([c, a]) == (1, 3))
            text = sl.UNROUTED_CSV.read_text(encoding="utf-8")
            lines = text.splitlines()
            check("header is the documented column set",
                  lines[0] == ",".join(bf.UNROUTED_COLUMNS))
            check("newest first", lines[1].startswith("2026-09-10T00:00:00Z," + "b" * 64))
            check("the record names the feed it belongs to",
                  ",chad-and-reeds,Chad and Reeds Podcast," in lines[1])
            check("a record with no hash is ignored, not written",
                  sl.write_unrouted([dict(a, payment_hash="")]) == (0, 3))
        finally:
            sl.UNROUTED_CSV = real_path


# ── 3. bucket map covers the channel block (network) ─────────────────────────
def test_channel_block_bucket_map():
    print("bucket map vs the live channel value block")
    blocks = sl.load_rss_value_blocks()
    chan = (blocks or {}).get("__channel__") or []
    check("the feed's channel value block was read", bool(chan))
    missing = [r["address"] for r in chan
               if r["address"].lower() not in sl.BUCKET_BY_ADDRESS]
    check(f"every channel-block address is in BUCKET_BY_ADDRESS "
          f"(block: {[r['address'] for r in chan]})", chan and not missing)
    check("the show's V4V wallet is mapped to the V4V column",
          sl.BUCKET_BY_ADDRESS.get("lb_v4v@getalby.com") == "aquafox_sats"
          and sl.BUCKET_BY_ADDRESS.get("aquafox30@primal.net") == "aquafox_sats")
    check("the V4V wallet is NOT one of our divisor addresses "
          "(it is the second leg of a boost we already ingest)",
          "lb_v4v@getalby.com" not in bf.OUR_VALUE_ADDRESSES)


# ── 4. the website redirect mirror ───────────────────────────────────────────
def _js_override_sources(js, const):
    """Source addresses (the keys) of one `export const <const> = { … }` map in
    recipientOverrides.js, or None when the map isn't there."""
    m = re.search(rf"export const {const} = \{{(.*?)\n\}}", js, re.S)
    if not m:
        return None
    return set(re.findall(r"^\s{2}'([^']+@[^']+)':", m.group(1), re.M))


def test_website_override_mirror():
    print("website redirect mirror (widget ↔ sats-log)")
    js_path = HERE.parent.parent / "login-widget" / "src" / "lib" / "recipientOverrides.js"
    if not js_path.exists():
        print(f"  skip  widget source not found at {js_path}")
        return
    js = js_path.read_text(encoding="utf-8")
    site_global = _js_override_sources(js, "LNADDRESS_OVERRIDES")
    check("the widget's global LNADDRESS_OVERRIDES map was read", site_global is not None)
    bot_global = set(sl.WEBSITE_RECIPIENT_OVERRIDES)
    check(f"global redirect sources agree (site {sorted(site_global or [])}, "
          f"bot {sorted(bot_global)})", site_global == bot_global)
    for ep, per_ep in sl.EPISODE_RECIPIENT_OVERRIDES.items():
        block = re.search(rf"^\s{{2}}{int(ep)}: \{{(.*?)^\s{{2}}\}}", js, re.S | re.M)
        check(f"Ep{ep} per-episode redirect exists on the site", block is not None)
        for src_addr, dst_addr in per_ep.items():
            check(f"Ep{ep}: {src_addr} -> {dst_addr} on both sides",
                  block is not None and src_addr in block.group(1) and dst_addr in block.group(1))


def test_hub_guard():
    """An incomplete Alby Hub walk aborts the run before anything is written.
    Node-stream rows are rebuilt from the walk every run, so a 401 used to
    write them as 0 and push that to the site (2026-06-02, 2026-11-22/23)."""
    print("hub guard")
    saved = (sl.fetch_page, sl.lnbits_source.build_comment_map, sl.persist_cache)
    sl.lnbits_source.build_comment_map = lambda config: {}
    sl.persist_cache = lambda cache: None
    state = {"last_processed": "2026-11-01T00:00:00Z"}
    page = [_tx("aa" * 32, settled="2026-11-02T00:00:00Z")]
    try:
        def unauthorized(config, limit, offset):
            raise RuntimeError("401 Client Error: Unauthorized")
        sl.fetch_page = unauthorized
        *_, stats = sl.run_sats({}, dict(state), set())
        check("a failed first page sets hub_error", bool(stats["hub_error"]))

        def fail_second(config, limit, offset):
            if offset:
                raise RuntimeError("timed out")
            return page, 1000
        sl.fetch_page = fail_second
        *_, stats = sl.run_sats({}, dict(state), set())
        check("a failed later page sets hub_error", bool(stats["hub_error"]))

        sl.fetch_page = lambda config, limit, offset: ([], 1000)
        *_, stats = sl.run_sats({}, dict(state), set())
        check("an empty page short of totalCount sets hub_error", bool(stats["hub_error"]))

        sl.fetch_page = lambda config, limit, offset: (page, 1)
        *_, stats = sl.run_sats({}, dict(state), set())
        check("a complete walk leaves hub_error None", stats["hub_error"] is None)

        sl.fetch_page = lambda config, limit, offset: ([], 0)
        *_, stats = sl.run_sats({}, dict(state), set())
        check("an empty hub (totalCount 0) is complete", stats["hub_error"] is None)

        # main() must exit non-zero before the first write.
        writes = []
        saved_main = {n: getattr(sl, n) for n in (
            "load_config", "load_state", "load_existing_rows", "save_state",
            "write_csv_full", "write_sats_json", "push_data_to_vps", "git_autopush")}
        sl.load_config = lambda path: {}
        sl.load_state = lambda: dict(state)
        sl.load_existing_rows = lambda: []
        for n in ("save_state", "write_csv_full", "write_sats_json",
                  "push_data_to_vps", "git_autopush"):
            setattr(sl, n, lambda *a, _n=n, **k: writes.append(_n))
        sl.fetch_page = unauthorized
        code = None
        try:
            sl.main()
        except SystemExit as e:
            code = e.code
        finally:
            for n, f in saved_main.items():
                setattr(sl, n, f)
        check("main() exits 1 on an incomplete walk", code == 1)
        check("main() writes and pushes nothing on an incomplete walk", writes == [])
    finally:
        sl.fetch_page, sl.lnbits_source.build_comment_map, sl.persist_cache = saved


def test_reconcile_episode_ids():
    """Stand-in episode ids become the real Fountain id once the map knows the
    episode, and nothing else moves."""
    print("episode id reconcile")
    idmap = {"038": "HNqXnzeY6eLR0cIFPkuz", "001": "PyYiZvwjQw13umitWd3D"}
    def row(eid, num, kind="boost", show="false"):
        return {"episode_id": eid, "episode_num": num, "kind": kind, "show_level": show}
    rows = [row("lb_website_038", "038"), row("keysend_038", "038"), row("", "038"),
            row("lb_website_039", "039"), row("SomeOtherRealId", "038"),
            row("lb_website_038", "038", kind="stream"), row("", "038", show="true"),
            row("", ""), row("lb_donation_x", "")]
    n = sl.reconcile_episode_ids(rows, idmap)
    check("three stand-ins swapped", n == 3)
    check("lb_website_038 → real id", rows[0]["episode_id"] == "HNqXnzeY6eLR0cIFPkuz")
    check("keysend_038 → real id", rows[1]["episode_id"] == "HNqXnzeY6eLR0cIFPkuz")
    check("blank id with a number → real id", rows[2]["episode_id"] == "HNqXnzeY6eLR0cIFPkuz")
    check("an episode the map lacks stays a stand-in", rows[3]["episode_id"] == "lb_website_039")
    check("a real id is never replaced", rows[4]["episode_id"] == "SomeOtherRealId")
    check("stream rows untouched", rows[5]["episode_id"] == "lb_website_038")
    check("show-level rows untouched", rows[6]["episode_id"] == "")
    check("no number, no change", rows[7]["episode_id"] == "" and rows[8]["episode_id"] == "lb_donation_x")
    check("idempotent", sl.reconcile_episode_ids(rows, idmap) == 0)


def test_hold_unsettled_boosts():
    """A boost the classifier could not settle waits for a later run. The
    ledger keeps every row it has booked and never re-checks one, so booking a
    `feed_unverified` Fountain boost at once (the old behaviour) put eighteen
    Chad and Reeds boosts in this ledger; and a website leg whose kind 30078
    was not on the relays yet was walked past for good."""
    print("held boosts")
    from datetime import datetime, timedelta, timezone
    now = datetime.now(timezone.utc)

    def stamp(hours_ago):
        return (now - timedelta(hours=hours_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")

    check("unverified and fresh → held",
          bool(sl.hold_reason({"feed_unverified": True, "episode_id": "X"}, stamp(1))))
    check("unverified past the day → booked",
          sl.hold_reason({"feed_unverified": True}, stamp(25)) is None)
    check("verified → booked", sl.hold_reason({"feed_unverified": False}, stamp(1)) is None)
    check("an unreadable stamp is never held",
          sl.hold_reason({"feed_unverified": True}, "") is None)

    def tx(ph, hours_ago):
        return {"type": "incoming", "state": "settled", "appId": 4, "amount": 100_000,
                "paymentHash": ph * 32, "settledAt": stamp(hours_ago),
                "description": "x"}
    A, B, C, D, E = (tx("aa", 5), tx("bb", 4), tx("cc", 3), tx("dd", 2), tx("ee", 30))
    verdicts = {}
    calls = []      # payments the classifier was asked about and did not refuse

    def classify(t, cache=None):
        v = verdicts.get(t["paymentHash"][:2], "boost")
        if v == "no30078":
            bf.mark_retry_later(cache, t["paymentHash"], "website leg with no kind 30078")
            return None
        if v == "none":
            return None
        if v == "other":
            bf.record_unrouted(cache, t, "bolt11", "Fountain episode X belongs to another show")
            return None
        calls.append(t["paymentHash"][:2])
        return {"source": "fountain_boost", "payment_hash": t["paymentHash"],
                "feed_unverified": v == "unverified", "episode_id": "X"}

    saved = (sl.fetch_page, sl.lnbits_source.build_comment_map, sl.persist_cache,
             sl.classify_lb_tx, sl.info_to_row)
    sl.lnbits_source.build_comment_map = lambda config: {}
    sl.persist_cache = lambda cache: None
    sl.classify_lb_tx = classify
    sl.info_to_row = lambda info: {"payment_hash": info["payment_hash"]}
    prior = stamp(40)

    def run(page, known=(), refused=None, cursor=None):
        sl.fetch_page = lambda config, limit, offset: (page, len(page))
        rows, _, _, cursor, stats = sl.run_sats(
            {}, {"last_processed": cursor or prior}, set(known),
            refused=set() if refused is None else refused)
        return [r["payment_hash"][:2] for r in rows], cursor, stats

    try:
        page = [D, C, B, A]                       # Alby pages newest first
        verdicts.clear()
        rows, cursor, stats = run(page)
        check("nothing held → every row, cursor at the newest",
              sorted(rows) == ["aa", "bb", "cc", "dd"] and cursor == D["settledAt"]
              and stats["held"] == 0)

        verdicts.update(cc="unverified")
        rows, cursor, stats = run(page)
        check("an unverified boost is not booked", "cc" not in rows and stats["held"] == 1)
        check("…the boosts around it still are", sorted(rows) == ["aa", "bb", "dd"])
        check("…and the cursor stops at the last boost before it", cursor == B["settledAt"])

        # The next run starts from that cursor with dd already in the file.
        verdicts.clear()
        sl.fetch_page = lambda config, limit, offset: (page, len(page))
        rows, _, _, cursor2, _ = sl.run_sats({}, {"last_processed": cursor},
                                             {D["paymentHash"]}, refused=set())
        check("next run, page readable: the held boost is booked, once, and nothing twice",
              [r["payment_hash"][:2] for r in rows] == ["cc"] and cursor2 == D["settledAt"])

        verdicts.clear(); verdicts.update(aa="unverified")
        rows, cursor, _ = run(page)
        check("held first in the batch → the cursor does not move", cursor == prior)

        verdicts.clear(); verdicts.update(ee="unverified")
        rows, cursor, stats = run([D, E])
        check("unverified for over a day → booked, nothing held",
              sorted(rows) == ["dd", "ee"] and stats["held"] == 0)

        verdicts.clear(); verdicts.update(bb="no30078")
        rows, cursor, stats = run(page)
        check("a website leg with no 30078 is held, not counted as a non-boost",
              stats["held"] == 1 and stats["skipped_unclassified"] == 0
              and cursor == A["settledAt"])

        verdicts.clear(); verdicts.update(bb="none")
        rows, cursor, stats = run(page)
        check("an ordinary payment is still walked past",
              stats["held"] == 0 and stats["skipped_unclassified"] == 1
              and cursor == D["settledAt"])

        # A refusal is final. The newest payment, refused, used to be asked
        # about on every run until a newer boost arrived; the one run on which
        # its page could not be read booked it (eight Chad and Reeds Fountain
        # boosts, each already in unrouted.csv when it was booked).
        verdicts.clear(); verdicts.update(dd="other")
        rows, cursor, stats = run(page)
        check("a refused payment is not booked", sorted(rows) == ["aa", "bb", "cc"])
        check("…and the cursor moves past it", cursor == D["settledAt"])
        check("…with its record for unrouted.csv",
              [r["payment_hash"] for r in stats["unrouted"]] == [D["paymentHash"]])

        # The lottery itself: the cursor is still behind the refused payment
        # (the pre-fix state on disk) and this time the page read fails.
        verdicts.clear(); verdicts.update(dd="unverified"); calls.clear()
        rows, cursor, stats = run([D, E], known={E["paymentHash"]},
                                  refused={D["paymentHash"]})
        check("on file as refused → never classified again",
              "dd" not in calls and rows == [] and stats["held"] == 0
              and stats["skipped_refused"] == 1)
        check("…and the cursor moves past it", cursor == D["settledAt"])

        old_refusal = tx("ff", 30)                 # past the 24 h hold
        verdicts.clear(); verdicts.update(ff="unverified"); calls.clear()
        rows, cursor, stats = run([old_refusal], refused={old_refusal["paymentHash"]})
        check("…however old: the hold running out does not book it", rows == [] and not calls)

        check("unrouted.csv is the file both bots read",
              bf.UNROUTED_FILE.resolve() == sl.UNROUTED_CSV.resolve())
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "unrouted.csv"
            check("no log yet → nothing refused", bf.load_refused_hashes(f) == set())
            f.write_text("settled_at,payment_hash,reason\n2026-11-02T02:47:09Z,abc,x\n,,blank\n")
            check("the log's hashes are read", bf.load_refused_hashes(f) == {"abc"})
    finally:
        (sl.fetch_page, sl.lnbits_source.build_comment_map, sl.persist_cache,
         sl.classify_lb_tx, sl.info_to_row) = saved


def test_song_column():
    """A boost made during a song books the song's share in song_sats and the
    show's columns share the rest; no row written before the column is
    re-split because its song_sats is blank."""
    print("song_sats: the song's share of a boost made during a song")
    blocks = {"040": [{"address": "reed@getalby.com", "weight": 33},
                      {"address": "revhodl@minibits.cash", "weight": 33},
                      {"address": "lb_v4v@getalby.com", "weight": 34}]}
    base = {"settled_at": "2026-12-09T21:00:00Z", "source": "website", "kind": "boost",
            "episode_num": "040", "show_level": "false", "total_sats": 1000}
    song = dict(base, payment_hash="a" * 64, _song_pct=97.0)
    plain = dict(base, payment_hash="b" * 64)
    sl.apply_value_splits([song, plain], blocks, [], {})
    check("97% of the boost is the song's", song["song_sats"] == 970)
    check("the show's three share the 3% at 33/33/34",
          (song["reed_sats"], song["rev_sats"], song["aquafox_sats"]) == (10, 10, 10))
    check("the six columns sum to total_sats", sum(song[c] for c in sl.SPLIT_COLUMNS) == 1000)
    check("the label says so", song["split_source"] == "rss(episode_040)+song(97)")
    check("the transient key never reaches the CSV", "_song_pct" not in song)
    check("a boost while the show talks: song_sats 0", plain["song_sats"] == 0 and plain["reed_sats"] == 330)
    old = dict(base, payment_hash="c" * 64, reed_sats="330", rev_sats="330", aquafox_sats="340",
               guests_sats="0", fountain_sats="0", song_sats="", split_source="rss(episode_040)")
    snap = sl.snapshot_existing_splits([old])
    check("a row from before the column keeps its snapshot", ("hash", "c" * 64) in snap)
    row = dict(base, payment_hash="c" * 64)
    sl.apply_value_splits([row], {"040": blocks["040"][:1]}, [], snap)
    check("and is carried forward, not re-split at today's feed",
          row["reed_sats"] == 330 and row["song_sats"] == 0 and row["split_source"] == "rss(episode_040)")
    check("zap rows carry song_sats 0", '"song_sats":         0' in Path(sl.__file__).read_text())
    check("song_sats is in the CSV and read as a number in the JSON",
          "song_sats" in sl.CSV_COLUMNS and sl._coerce_json_value("song_sats", "970") == 970)

    chad = dict(base, payment_hash="d" * 64, total_sats=333, _song_pct=97.0)
    sl.apply_value_splits([chad], blocks, [], {})
    check("OnlyBoosts' rounding: 333 at 97% is 323 to the song, 10 to the show (it was 324 / 9)",
          chad["song_sats"] == 323 and sum(chad[c] for c in sl.SPLIT_COLUMNS) == 333)
    check("the show's 10 shared 33/33/34", sorted((chad["reed_sats"], chad["rev_sats"], chad["aquafox_sats"])) == [3, 3, 4])
    tiny = dict(base, payment_hash="e" * 64, total_sats=1, _song_pct=97.0)
    sl.apply_value_splits([tiny], blocks, [], {})
    check("a 1-sat boost at 97%: the song's sat, the show nothing",
          tiny["song_sats"] == 1 and sum(tiny[c] for c in sl.SPLIT_COLUMNS) == 1)

    played = {"remote_pct": 97.0, "feed_guid": "f", "item_guid": "s"}
    check("another app: a verified song counts",
          sl.ledger_song_pct({"source": "keysend", "song": played, "song_verified": True}) == 97.0)
    check("another app: an unverified song books as the show's",
          sl.ledger_song_pct({"source": "keysend", "song": played, "song_verified": False}) is None)
    web = {"source": "website", "site_song_intent": {"pct": 97.0}, "played": played}
    check("website: the receipt names it", sl.ledger_song_pct(dict(web, site_receipts=True, song_verified=True)) == 97.0)
    check("website: the receipt names no song (its leg failed)",
          sl.ledger_song_pct(dict(web, site_receipts=True, song_verified=False)) is None)
    check("website: no receipt ever came, the pick stands", sl.ledger_song_pct(dict(web, site_receipts=False)) == 97.0)
    check("website: the episode picked", sl.ledger_song_pct({"source": "website", "played": None}) is None)
    from datetime import datetime, timedelta, timezone
    young = "2026-12-09T21:00:00Z"
    t0 = datetime(2026, 12, 9, 21, 0, 0, tzinfo=timezone.utc)
    check("website song with no receipt is held while young",
          sl.hold_reason(dict(web, site_receipts=False), young, now=t0 + timedelta(minutes=1)) is not None)
    check("and booked once the hour is up",
          sl.hold_reason(dict(web, site_receipts=False), young, now=t0 + timedelta(minutes=70)) is None)


def main():
    for t in (test_stream_gate, test_write_unrouted, test_channel_block_bucket_map,
              test_website_override_mirror, test_hub_guard,
              test_reconcile_episode_ids, test_hold_unsettled_boosts, test_song_column):
        t()
        print()
    if FAILURES:
        print(f"{len(FAILURES)} FAILURE(S):")
        for f in FAILURES:
            print(f"  - {f}")
        return 1
    print("all sats-log checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
