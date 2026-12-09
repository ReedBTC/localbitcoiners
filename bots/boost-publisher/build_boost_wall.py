#!/usr/bin/env python3
"""Rebuild data/boost_wall.json: the old boost mega-thread off the relays,
then one record for every boost in the ledger.

Four jobs, same code path:

  BACKFILL — the ~400 boost-board replies that predate the publisher recording
  its reply ids. Their events are on the relays; their payment context is
  recoverable through a two-hop join described below.

  RECONCILE — the ongoing correctness pass. The publisher can only record
  notes IT publishes, but the website renders every kind-1 in the thread:
  the root, the corrections Reed publishes by hand through mynostr, and replies
  from other people. An append-only file would silently drop all of those, so
  this needs to run on a timer, not just once.

  DONOR NOTES (2026-10-17) — for every record with a payment behind it and no
  donor note yet, settled within the last --donor-days (7), look for the
  booster's own kind-1 (the website receipt chain, then the index) and attach
  it — the late cases the publisher cannot see at publish time.

  THE LEDGER PASS (2026-12, boost-bot branch) — every `kind: boost` row in
  data/sats.csv gets a record, so "is this boost on the page" stops depending
  on a note having been published for it. Reed, 2026-12-05: the 2026-02 to
  2026-05 boosts that never had a card should get first-class ones, and
  nothing is to be published to Nostr for them. In order:

    1. Bare replies. 54 show replies in the thread (2026-03-24 → 2026-07) were
       never joined to their payments: that era published no standalone note,
       so the legacy join below has nothing to hop through. They are paired
       with ledger rows on what the reply itself says (sats, npub, message),
       see join_bare_replies. Without this each of those boosts would get a
       second, ledger-only card beside the one it has.
    2. Every boost row still without a record gets one, ledger-only.
       Hidden payments (boost_wall.hidden_payment_hashes) and refused ones
       (unrouted.csv) are left out.
    3. A row whose published_events record names a show note that is not in
       the thread (a standalone whose reply never went out, the six of
       2026-04-22; after the cut-over, every note the boost bot publishes)
       takes that note as its `event`.
    4. A `nostr backfill (` row's payment_hash IS a Nostr event id. When that
       event is the booster's own kind-1 it becomes the `donor_event`.
    5. The donor rules run over every record that still has no show note, the
       whole span, against the OnlyBoosts index merged with a relay sweep
       (relay_notes). A match turns a ledger-only record into a booster's
       note record; boost_wall.settle_kind fills a blank sender_npub from
       the signer on save.

  A boost the ledger books before the publisher has acted on it shows as a
  ledger-only card until the publisher's record arrives; boost_wall.upsert
  merges the two by payment hash.

The legacy join, for a reply with no recorded reply_id:

  reply ──content+time──> standalone note ──published_events──> payment_hash
       ──data/sats.csv──> sats / episode / app / sender

The content hop works because the reply and the standalone note are the same
text from the same key, published seconds apart; the standalone differs only by
a banner-image line prepended at publish time, which normalization strips. Where
several boosts share identical text (23 of them — a bare "1000 sats" on the same
episode), created_at proximity picks the right pair and each standalone is
consumed once.

Donor ids found for a record the publisher recorded go into
published_events.json, the durable join for those. A booster's note found for
a ledger-only record is NOT durable anywhere but the wall file
(record_donor_note only patches records the publisher made): the pairing is
deterministic and is simply made again on a rebuild.

Read-only against relays and every other local data file. Writes
data/boost_wall.json and (donor ids only) published_events.json, and pushes
only with --push. With --out the result goes to that path instead, nothing
else is written, and --push-as sends that file to the VPS under another name
(the site's preview reads boost_wall_preview.json).
"""

import argparse
import csv
import json
import re
import sys
import time
from collections import Counter
from datetime import datetime
from pathlib import Path

import boost_wall

_BOTS_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_BOTS_ROOT / "shared"))
from collector_common import query_relay, verify_raw_event  # noqa: E402
from nostr_utils import NOSTR_RELAYS, load_config  # noqa: E402
from boost_formatter import (load_published_events, save_published_events,  # noqa: E402
                             load_refused_hashes)
import donor_notes  # noqa: E402
import onlyboosts_coverage as cov  # noqa: E402
import relay_notes  # noqa: E402

CREDENTIALS_FILE = Path.home() / ".config/nostr-bots/credentials.env"
SATS_CSV         = boost_wall.REPO_ROOT / "data" / "sats.csv"

# The publish set plus the relays that actually hold this thread. Measured
# 2026-08-13: fountain 372, ditto 358, nos.lol 204, nostr.mom 156 of 405 unique
# — no single relay has it all, and damus.io currently 503s on connect. Union of
# everything, deduped by event id, is the only way to get a complete wall.
SCAN_RELAYS = list(dict.fromkeys(list(NOSTR_RELAYS) + [
    "wss://relay.fountain.fm",
    "wss://relay.ditto.pub",
    "wss://nos.lol",
    "wss://nostr.mom",
]))

BANNER_PREFIX = "https://i.nostr.build/"


def scan_thread(root_id, relays):
    """Every kind-1 in the thread: the root, plus anything #e-tagging it (which
    includes replies-to-boosts, exactly as the website's own relay path collects
    them). Signature-verified — these come off untrusted relays and the file is
    served to browsers as if we vouched for it."""
    events = {}
    for relay in relays:
        got = query_relay(relay, [
            {"kinds": [1], "#e": [root_id], "limit": 1000},
            {"ids": [root_id]},
        ], max_wall_seconds=45)
        added = 0
        for ev in got:
            eid = ev.get("id")
            if not eid or eid in events:
                continue
            if not verify_raw_event(ev):
                print(f"    [warn] {relay}: dropped {eid[:12]}… — bad signature")
                continue
            events[eid] = ev
            added += 1
        print(f"    {relay.split('/')[2]}: {len(got)} events, {added} new")
    return events


def fetch_events_by_id(ids, relays):
    """Batched, signature-verified id lookup (shared with the donor pass)."""
    return donor_notes.fetch_events_by_ids(ids, relays)


def normalize(content):
    """Reply text vs standalone text: identical but for the banner image line
    the publisher prepends to standalones only (nostr_utils.with_header_image)."""
    c = (content or "").strip()
    if c.startswith(BANNER_PREFIX) and "\n" in c:
        c = c.split("\n", 1)[1]
    return c.strip()


def load_sats_rows(path=None):
    path = Path(path or SATS_CSV)
    if not path.exists():
        print(f"  [warn] {path} missing — records will carry no payment fields")
        return {}
    with path.open() as fh:
        return {r["payment_hash"]: r for r in csv.DictReader(fh) if r.get("payment_hash")}


def join_legacy(thread, published_events, relays):
    """reply_id → payment_hash for replies the publisher never recorded.

    Returns (mapping, standalone_by_ph) — the second so callers can record which
    standalone note each reply pairs with."""
    # Standalone ids whose reply we don't already know.
    known_replies = {rec["reply_id"] for rec in published_events.values()
                     if rec.get("reply_id")}
    pending = {rec["event_id"]: ph for ph, rec in published_events.items()
               if rec.get("event_id") and not rec.get("reply_id")}
    if not pending:
        return {}, {}

    print(f"  fetching {len(pending)} standalone notes for the content join...")
    standalones = fetch_events_by_id(list(pending), relays)
    print(f"    got {len(standalones)}/{len(pending)}")

    # Candidate replies, bucketed by normalized text.
    buckets = {}
    for ev in thread.values():
        if ev["id"] in known_replies:
            continue
        buckets.setdefault(normalize(ev.get("content")), []).append(ev)

    mapping, paired = {}, {}
    used = set()
    # Nearest-in-time wins, so process in an order where the closest pairs are
    # unambiguous first: sort candidates per standalone by |Δcreated_at|.
    for sid, ev in sorted(standalones.items(), key=lambda kv: kv[1].get("created_at", 0)):
        ph = pending[sid]
        cands = [c for c in buckets.get(normalize(ev.get("content")), [])
                 if c["id"] not in used]
        if not cands:
            continue
        best = min(cands, key=lambda c: abs((c.get("created_at") or 0)
                                            - (ev.get("created_at") or 0)))
        used.add(best["id"])
        mapping[best["id"]] = ph
        paired[best["id"]] = sid
    return mapping, paired


# ── the ledger pass ───────────────────────────────────────────────────────────

BOOST_HEAD = "New boost on Local Bitcoiners"
BACKFILL_METHOD = "nostr backfill ("

# The thread's first boost reply. Every boost row settled before it predates
# the show publishing anything, and the site's two "Pre-Nostr" sections that
# used to list those rows are retired (LB-web, boost-wall-records): each of
# them must have a record here or it is on no page at all.
THREAD_FIRST_REPLY = "2026-03-24T02:23:29Z"

# Replies no rule can pair, reply id → payment hash, verified by eye. The
# first is one Reed published by hand for a payment: the text was edited
# ("[originally boosted July 9th, 2026]") and it went out eight days after the
# payment.
MANUAL_REPLY_PAYMENTS = {
    "6d62806da708ceb14dd11830f062e8ef022451c7a9cbef8ce071fe0cd00295a1":
        "be2b6f93a214a39cd2c3b479a1449a2b39d1afddf6d4844c206e9e34d8887dff",
    # Two 100-sat Ep. 007 boosts of 2026-04-21, eleven minutes apart, whose
    # comments share their first 69 characters (the same nostr:npub mention),
    # past the 60 that reply_message_agrees compares. Nearest in time then
    # paired the 17:34 reply with the 17:37 payment, four minutes after it,
    # and each card carried the other's note. Read against the comments from
    # the payments themselves ("when you boost, you can paste in" is the
    # 17:26 boost's), 2026-12-05.
    "d9c41fc832e242e0eac91830dacc860c714cec35beaacd91ca11ed4816b96acc":
        "e5112ac30cf8116ea921d1294ed8b0b7a65cf8b0b3d94204a41bc366ec37e01e",
    "0322632696f8ace466c0687e8b21db5ecae20002f0d38bf5019cc3a346d9b90a":
        "434925d71b22fec3f74737e0427d74c645b083c743edcb329db219b0b1b89aed",
}

_REPLY_SATS_RE = re.compile(r"💰\s*([\d,]+)\s*sats")
_REPLY_NPUB_RE = re.compile(r"👤\s*nostr:(npub1[0-9a-z]{58})")
_REPLY_MSG_END = ("\n🎙", "\n🔗", "\n#LocalBitcoiners")
_NO_MESSAGE = {"", "*no comment with boost*", "undefined"}

# How long after the payment a reply may have gone out and still be paired on
# sats + npub + message all agreeing. The bot ran late more than once: on
# 2026-04-16 00:02 it replied to three payments of 20:33, 20:39 and 23:50.
STRICT_WINDOW_SEC = 3 * 86400
# The same with no message on either side, where only sats and npub speak.
STRICT_WINDOW_NO_MSG_SEC = 6 * 3600
# npub plus ONE of sats / message (the reply's amount was a divisor estimate,
# or its text was cut differently).
RELAXED_WINDOW_SEC = 1800
# A reply is published after the payment settles; allow a little clock skew.
REPLY_EARLY_SEC = 600
RELAXED_MIN_MESSAGE_CHARS = 12


def _iso_ts(s):
    try:
        return int(datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp())
    except Exception:
        return None


def parse_boost_reply(content):
    """What one of the show's boost replies says about its payment:
    {"sats", "npub", "message"}, or None when the note is not a boost reply."""
    c = content or ""
    if BOOST_HEAD not in c.split("\n", 1)[0]:
        return None
    m = _REPLY_SATS_RE.search(c)
    if not m:
        return None
    npub = _REPLY_NPUB_RE.search(c)
    message = ""
    i = c.find("💬")
    if i >= 0:
        rest = c[i + 1:]
        ends = [e for e in (rest.find(x) for x in _REPLY_MSG_END) if e >= 0]
        message = rest[:min(ends)] if ends else rest
    return {"sats": int(m.group(1).replace(",", "")),
            "npub": npub.group(1) if npub else None,
            "message": message.strip()}


def _fold(s):
    t = str(s or "").replace("\\r\\n", " ").replace("\\n", " ").replace("\\r", " ")
    t = " ".join(t.split()).casefold().strip('"').strip()
    return "" if t in _NO_MESSAGE else t


def reply_message_agrees(reply_message, ledger_message, min_chars=1):
    """The reply's 💬 text against the ledger's message. The early replies cut
    the text at 100 characters inside quotes and newer ones strip Fountain's
    trailer, so agreement is a shared prefix as long as the shorter side
    (capped at 60). Both empty agrees when min_chars allows it."""
    a = _fold(reply_message)
    b = _fold(ledger_message)
    if not a and not b:
        return min_chars <= 0
    n = min(len(a), len(b), 60)
    return n >= max(1, min_chars) and a[:n] == b[:n]


def join_bare_replies(replies, rows):
    """Pair the show's boost replies that have no payment with ledger rows that
    have no card. `replies`: events; `rows`: {payment_hash: row}, the candidates
    only. Returns (pairs {reply id: (payment_hash, how)}, unpaired [event]).

    Strict first (sats, npub and message all agree; a reply that names no npub
    agrees with any), nearest in time winning over the whole set, then relaxed
    (the npub and one of the other two, inside half an hour). The hand map
    goes before both. One more strict case: the row whose message IS the
    reply. Three rows of 2026-04-21 took Fountain's copy of the show's own
    reply for the booster's comment (and the show for the booster), so the
    ledger text begins with the reply's and nothing else about them agrees
    (the rows were corrected by hand on 2026-12-05; the case stays for a
    ledger restored from before that). A reply that pairs with nothing stays
    as it is: several are second copies of a boost that already has its
    card."""
    pairs, used = {}, set()
    parsed = {}
    for ev in replies:
        ph = MANUAL_REPLY_PAYMENTS.get(ev["id"])
        if ph and ph in rows and ph not in used:
            pairs[ev["id"]] = (ph, "by hand")
            used.add(ph)
            continue
        p = parse_boost_reply(ev.get("content"))
        if p:
            parsed[ev["id"]] = (ev, p)

    row_ts = {ph: _iso_ts(r.get("settled_at")) for ph, r in rows.items()}

    def _sats(r):
        try:
            return int(float(r.get("total_sats") or 0))
        except (TypeError, ValueError):
            return 0

    def _run(test, how):
        cands = []
        for eid, (ev, p) in parsed.items():
            if eid in pairs:
                continue
            for ph, r in rows.items():
                if ph in used or row_ts[ph] is None:
                    continue
                dt = (ev.get("created_at") or 0) - row_ts[ph]
                if dt >= -REPLY_EARLY_SEC and test(p, r, dt, ev):
                    cands.append((abs(dt), eid, ph))
        for _, eid, ph in sorted(cands):
            if eid in pairs or ph in used:
                continue
            pairs[eid] = (ph, how)
            used.add(ph)

    def echoed(ev, r):
        a, b = _fold(ev.get("content")), _fold(r.get("message"))
        n = min(len(a), len(b), 120)
        return n >= 60 and BOOST_HEAD.casefold() in b[:60] and a[:n] == b[:n]

    def strict(p, r, dt, ev):
        if p["sats"] != _sats(r):
            return False
        if dt <= RELAXED_WINDOW_SEC and echoed(ev, r):
            return True
        if p["npub"] and p["npub"] != (r.get("sender_npub") or ""):
            return False
        has_msg = bool(_fold(p["message"]) or _fold(r.get("message")))
        if dt > (STRICT_WINDOW_SEC if has_msg else STRICT_WINDOW_NO_MSG_SEC):
            return False
        return reply_message_agrees(p["message"], r.get("message"), min_chars=0)

    def relaxed(p, r, dt, ev):
        if dt > RELAXED_WINDOW_SEC or not p["npub"] or p["npub"] != (r.get("sender_npub") or ""):
            return False
        return (p["sats"] == _sats(r)
                or reply_message_agrees(p["message"], r.get("message"),
                                        min_chars=RELAXED_MIN_MESSAGE_CHARS))

    _run(strict, "sats+npub+message")
    _run(relaxed, "npub+one")
    unpaired = [ev for ev, _ in parsed.values() if ev["id"] not in pairs]
    return pairs, unpaired


_SONG_PCT_RE = re.compile(r"\+song\(([0-9.]+)\)")


def backfill_song_fields(wall, sats_rows, cache=None):
    """Give a record the song fields its ledger row says it has: a row whose
    split_source ends `+song(P)` booked P% to a song, and the song is the
    episode's value time split of that percentage, when exactly one split of
    the episode has it. The bot writes the fields at publish; this is for the
    records that predate them (Ep. 040's first song boosts, 2026-12-09) or
    that the ledger pass made. Returns how many records took them."""
    import songs
    from boost_formatter import make_cache
    cache = cache if cache is not None else make_cache()
    feed = None
    added = 0
    for rec in wall.values():
        if rec.get("song_item_guid") or not rec.get("payment_hash"):
            continue
        row = sats_rows.get(rec["payment_hash"]) or {}
        m = _SONG_PCT_RE.search(row.get("split_source") or "")
        if not m:
            continue
        if feed is None:
            feed = songs.show_feed(cache) or {}
        pct = float(m.group(1))
        num = (row.get("episode_num") or "").zfill(3)
        items = [it for it in (feed.get("items") or {}).values()
                 if num and f"Ep. {num}" in (it.get("title") or "")]
        splits = [sp for it in items for sp in it.get("splits") or [] if abs(sp["remote_pct"] - pct) < 0.01]
        uniq = {(sp["feed_guid"], sp["item_guid"]): sp for sp in splits if sp.get("item_guid")}
        if len(uniq) != 1:
            print(f"  [warn] {rec['payment_hash'][:12]}… booked {pct:g}% to a song; "
                  f"{len(uniq)} splits of Ep. {num} match, so the record names none")
            continue
        rec.update(songs.song_meta(next(iter(uniq.values())), cache))
        added += 1
    return added


def boost_rows_of(sats_rows):
    return {ph: r for ph, r in sats_rows.items() if r.get("kind") == "boost"}


def add_ledger_records(wall, boost_rows, skip):
    """A ledger-only record for every boost row with no record. Returns
    (added [payment_hash], left_out [(payment_hash, why)])."""
    have = {r.get("payment_hash") for r in wall.values() if r.get("payment_hash")}
    added, left_out = [], []
    for ph, row in boost_rows.items():
        if ph in have:
            continue
        if ph in skip:
            left_out.append((ph, skip[ph]))
            continue
        rec = boost_wall.build_record(None, info=row)
        if not rec.get("sats") or not rec.get("settled_at"):
            left_out.append((ph, "row has no sats or no settled_at"))
            continue
        boost_wall.upsert(wall, rec)
        added.append(ph)
    return added, left_out


def _noteless(wall):
    return {ph: rec for ph, rec in ((r.get("payment_hash"), r) for r in wall.values())
            if ph and boost_wall.record_kind(rec) == "ledger"}


def attach_unthreaded_show_notes(wall, published_events, relays):
    """Step 3: the show note published_events names, for records with no note.
    Only a signature-verified kind-1 from the show key is taken."""
    want = {}
    for ph, rec in _noteless(wall).items():
        eid = (published_events.get(ph) or {}).get("event_id")
        if eid and eid not in boost_wall.EXCLUDED_EVENT_IDS:
            want[eid] = rec
    if not want:
        return 0
    events = fetch_events_by_id(list(want), relays)
    n = 0
    for eid, rec in want.items():
        ev = events.get(eid)
        if ev and ev.get("kind") == 1 and ev.get("pubkey") == boost_wall.SHOW_PUBKEY_HEX:
            boost_wall.upsert(wall, {"event": ev, "payment_hash": rec["payment_hash"]})
            n += 1
        else:
            print(f"    [warn] show note {eid[:12]}… for {rec['payment_hash'][:12]}… "
                  f"not returned by the relays; the record stays ledger-only this run")
    return n


def attach_backfill_notes(wall, boost_rows, relays):
    """Step 4: a `nostr backfill (` row is keyed by a Nostr event id. Where
    that event is the booster's own note (not the zap receipt some of them
    name), it is the donor note, through the same checks as any other."""
    want = {ph: rec for ph, rec in _noteless(wall).items()
            if str((boost_rows.get(ph) or {}).get("total_sats_method") or "").startswith(BACKFILL_METHOD)}
    if not want:
        return 0, []
    events = donor_notes.fetch_events_by_ids(list(want), relays)
    n, missed = 0, []
    for ph, rec in want.items():
        ev = events.get(ph)
        d = donor_notes.donor_from_event(ev, donor_notes.row_info(boost_rows[ph]), "backfill") if ev else None
        if d and boost_wall.set_donor_note(rec, **{k: d.get(k) for k in boost_wall.DONOR_FIELDS}):
            n += 1
        else:
            why = donor_notes.verified_donor_event(ev, donor_notes.row_info(boost_rows[ph]))[1] if ev else "not on the relays asked"
            missed.append((ph, why))
    return n, missed


def whole_index():
    """Every LB boost the OnlyBoosts index holds, or None when it cannot be
    read whole (fetch_indexed stops at MAX_PAGES and says so by raising)."""
    pages = cov.MAX_PAGES
    cov.MAX_PAGES = 100
    try:
        return cov.fetch_indexed(0)
    except cov.CoverageUnavailable as e:
        print(f"  [warn] OnlyBoosts unreachable ({e}) — the relay sweep alone this run")
        return None
    finally:
        cov.MAX_PAGES = pages


def ledger_report(wall, boost_rows, skip):
    """What a person should look at after the ledger pass, as plain data."""
    by_ph = {r["payment_hash"]: r for r in wall.values() if r.get("payment_hash")}
    kinds = Counter(boost_wall.record_kind(r) for r in wall.values())
    missing, unrenderable, ledger_cards = [], [], []
    for ph, row in sorted(boost_rows.items(), key=lambda kv: kv[1].get("settled_at") or ""):
        if ph in skip:
            continue
        rec = by_ph.get(ph)
        if rec is None:
            missing.append(ph)
            continue
        boost_wall.settle_kind(rec)
        problem = boost_wall.renderable_problem(rec)
        if problem:
            unrenderable.append((ph, problem))
        if boost_wall.record_kind(rec) == "ledger":
            ledger_cards.append({
                "payment_hash": ph, "settled_at": rec.get("settled_at"), "sats": rec.get("sats"),
                "source": rec.get("source"), "app": rec.get("app"),
                "episode_num": rec.get("episode_num"),
                "sender": rec.get("sender_npub") or rec.get("sender_name") or "",
                "message": (rec.get("message") or "")[:120],
                "method": row.get("total_sats_method"),
            })
    early = [ph for ph, row in boost_rows.items()
             if (row.get("settled_at") or "") < THREAD_FIRST_REPLY and ph not in skip]
    return {
        "records": len(wall), "kinds": dict(kinds), "boost_rows": len(boost_rows),
        "skipped": {ph: why for ph, why in skip.items() if ph in boost_rows},
        "rows_without_record": missing, "unrenderable": unrenderable,
        "before_thread": {"rows": len(early),
                          "with_record": sum(1 for ph in early if ph in by_ph)},
        "ledger_only": ledger_cards,
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--push", action="store_true",
                    help="rsync the rebuilt file to the VPS (default: write locally only)")
    ap.add_argument("--dry-run", action="store_true",
                    help="report what would change, write nothing")
    ap.add_argument("--no-legacy-join", action="store_true",
                    help="skip the content join; unrecorded replies get their event only")
    ap.add_argument("--root", default=None, help="thread root id (default: the boost board)")
    ap.add_argument("--donor-days", type=int, default=7,
                    help="look for donor notes on boosts settled this many days back (0 = skip)")
    ap.add_argument("--no-ledger", action="store_true",
                    help="skip the ledger pass: the thread and the windowed donor pass only")
    ap.add_argument("--no-scan", action="store_true",
                    help="skip the relay scan of the thread and work from the events the "
                         "wall file already holds (tests, and a preview while relays are down)")
    ap.add_argument("--wall", default=None, help="wall file to start from (default: data/boost_wall.json)")
    ap.add_argument("--out", default=None,
                    help="write the result here instead; published_events.json is not touched")
    ap.add_argument("--push-as", default=None, metavar="NAME",
                    help="with --out: send that file to the VPS under NAME (never boost_wall.json)")
    ap.add_argument("--report", default=None, help="write the ledger pass's review list here (JSON)")
    ap.add_argument("--from-checkout", default=None, metavar="DIR",
                    help="read the wall, the ledger, published_events.json and unrouted.csv from "
                         "another checkout of this repo (a worktree has none of them); needs "
                         "--out or --dry-run, since nothing may be written back")
    args = ap.parse_args()
    if args.push_as and (not args.out or args.push_as == boost_wall.WALL_FILE):
        ap.error("--push-as needs --out and a name other than the live file's")
    if args.out and args.push:
        ap.error("--out writes a side file; --push sends the live one. Use --push-as.")
    sats_csv = pe_file = unrouted = None
    if args.from_checkout:
        if not (args.out or args.dry_run):
            ap.error("--from-checkout reads another checkout's files; pass --out or --dry-run")
        src = Path(args.from_checkout)
        sats_csv = src / "data" / "sats.csv"
        pe_file  = src / "bots" / "boost-publisher" / "published_events.json"
        unrouted = src / "bots" / "sats-log" / "unrouted.csv"
        args.wall = args.wall or str(src / "data" / boost_wall.WALL_FILE)
        for f in (sats_csv, pe_file, unrouted, Path(args.wall)):
            if not f.exists():
                ap.error(f"{f} not found")

    config = load_config(CREDENTIALS_FILE) if CREDENTIALS_FILE.exists() else {}
    root_id = args.root or config.get("LOCAL_BITCOINERS_BOOST_BOARD") or boost_wall.BOOST_BOARD_ROOT

    wall = boost_wall.load_wall(args.wall)
    before = len(wall)

    # The events the wall already holds are part of the thread whatever the
    # relays return today. A scan on a day two relays are down comes back a
    # hundred events short, and a reply missing from the joins below would
    # leave its boost looking card-less: the ledger pass would then give it a
    # second card.
    held = {r["event"]["id"]: r["event"] for r in wall.values() if r.get("event")}
    if args.no_scan:
        thread = held
        print(f"--no-scan: working from the {len(thread)} events already in the wall file\n")
    else:
        print(f"Scanning boost thread {root_id[:12]}… across {len(SCAN_RELAYS)} relays\n")
        scanned = scan_thread(root_id, SCAN_RELAYS)
        print(f"\n  {len(scanned)} unique signature-verified events\n")
        if not scanned:
            print("[error] relay scan returned nothing — refusing to overwrite the wall")
            return 1
        thread = {**held, **scanned}
        print(f"  {len(thread)} with the events the wall file already holds\n")

    published_events = json.loads(pe_file.read_text()) if pe_file else load_published_events()
    sats_rows        = load_sats_rows(sats_csv)
    boost_rows       = boost_rows_of(sats_rows)

    ph_by_reply = {rec["reply_id"]: ph for ph, rec in published_events.items()
                   if rec.get("reply_id")}
    std_by_reply = {rec["reply_id"]: rec["event_id"] for ph, rec in published_events.items()
                    if rec.get("reply_id") and rec.get("event_id")}
    print(f"  {len(ph_by_reply)} replies already recorded by the publisher")

    if not args.no_legacy_join and not args.no_scan:
        legacy, paired = join_legacy(thread, published_events, SCAN_RELAYS)
        print(f"  {len(legacy)} more joined by content+time\n")
        ph_by_reply.update(legacy)
        std_by_reply.update(paired)

    # A reply the wall already pairs with a payment keeps that pairing.
    for rec in wall.values():
        ev = rec.get("event") or {}
        if ev.get("id") and rec.get("payment_hash"):
            ph_by_reply.setdefault(ev["id"], rec["payment_hash"])

    # Hidden on purpose, or refused as another show's: never a ledger card.
    skip = {ph: "hidden (EXCLUDED_EVENT_IDS)"
            for ph in boost_wall.hidden_payment_hashes(published_events)}
    for ph in load_refused_hashes(unrouted):
        skip.setdefault(ph, "refused (unrouted.csv)")

    bare_pairs, bare_unpaired = {}, []
    if not args.no_ledger:
        carded = set(ph_by_reply.values())
        replies = [ev for ev in thread.values()
                   if ev.get("pubkey") == boost_wall.SHOW_PUBKEY_HEX
                   and ev["id"] not in ph_by_reply and ev["id"] != root_id]
        candidates = {ph: r for ph, r in boost_rows.items() if ph not in carded and ph not in skip}
        bare_pairs, bare_unpaired = join_bare_replies(replies, candidates)
        how = Counter(h for _, h in bare_pairs.values())
        print(f"  {len(bare_pairs)} bare show replies joined to their ledger rows "
              f"({', '.join(f'{n} {h}' for h, n in how.items()) or 'none'}); "
              f"{len(bare_unpaired)} boost replies left as they are")
        for eid, (ph, _) in bare_pairs.items():
            ph_by_reply[eid] = ph
            std = (published_events.get(ph) or {}).get("event_id")
            if std and std not in boost_wall.EXCLUDED_EVENT_IDS:
                std_by_reply.setdefault(eid, std)

    enriched = 0
    for eid, ev in thread.items():
        ph  = ph_by_reply.get(eid)
        row = sats_rows.get(ph) if ph else None
        if row:
            enriched += 1
        elif ph:
            # Known payment, no sats.csv row (a boost newer than the last
            # sats-log run). Keep the hash so a later rebuild can fill it in.
            row = {"payment_hash": ph}
        boost_wall.upsert(wall, boost_wall.build_record(
            ev, info=row, standalone_id=std_by_reply.get(eid)))

    bare = len(thread) - enriched
    print(f"  {enriched} records with payment context, {bare} event-only "
          f"(root, manual corrections, third-party replies)")
    print(f"  wall: {before} → {len(wall)} records")

    pe_dirty = False
    index = None

    # Before any pass that looks for notes: a pairing forgotten here must be
    # forgotten in published_events too, or the donor pass below reads the
    # note id back from there and attaches it again.
    if boost_wall.forget_dropped_pairings(
            boost_wall.one_note_per_record(wall, sats_rows), published_events):
        pe_dirty = True
    if args.donor_days > 0:
        print(f"\nDonor notes — boosts settled in the last {args.donor_days} days")
        since_ts = int(time.time()) - args.donor_days * 86400
        try:
            index = cov.fetch_indexed(since_ts - cov.QUERY_PAD_SEC)
            print(f"  OnlyBoosts has {len(index)} LB boosts indexed in the window")
        except cov.CoverageUnavailable as e:
            index = None
            print(f"  [warn] OnlyBoosts unreachable ({e}) — index matching skipped this run")
        stats = donor_notes.attach_donor_notes(
            wall, published_events, sats_rows, index,
            set_donor_note=boost_wall.set_donor_note, since_ts=since_ts)
        donor_notes.print_stats(stats)
        pe_dirty = pe_dirty or sum(stats["attached"].values()) > 0

    report = None
    if not args.no_ledger:
        print("\nLedger pass — a record for every boost row")
        added, left_out = add_ledger_records(wall, boost_rows, skip)
        print(f"  {len(added)} boost rows had no record; {len(left_out)} left out on purpose")
        for ph, why in left_out:
            print(f"    left out {ph[:12]}… — {why}")
        n = attach_unthreaded_show_notes(wall, published_events, SCAN_RELAYS)
        print(f"  {n} took the show note published_events names")
        n, missed = attach_backfill_notes(wall, boost_rows, donor_notes.DONOR_RELAYS)
        print(f"  {n} backfill rows took the booster's note they are keyed by")
        for ph, why in missed:
            print(f"    backfill {ph[:12]}… stays ledger-only — {why}")

        noteless = _noteless(wall)
        if noteless:
            oldest = min(filter(None, (_iso_ts(r.get("settled_at")) for r in noteless.values())))
            events, health = relay_notes.sweep(cov.LB_FEED_GUID, since=oldest - cov.QUERY_PAD_SEC)
            ok, summary = relay_notes.sweep_ok(health)
            print(f"  relay sweep: {len(events)} notes carry the show's guid; {summary}")
            if not ok:
                print("  [warn] the sweep is not complete; a booster's note it missed is "
                      "picked up on a later run")
            records = relay_notes.merge_records(whole_index(), events)
            print(f"  {len(records)} notes to match against (index and relays merged)")
            stats = donor_notes.attach_donor_notes(
                wall, published_events, sats_rows, records,
                set_donor_note=boost_wall.set_donor_note, since_ts=None,
                only=lambda rec: boost_wall.record_kind(rec) == "ledger")
            donor_notes.print_stats(stats)
        report = ledger_report(wall, boost_rows, skip)
        report["bare_replies_joined"] = {eid: {"payment_hash": ph, "how": how}
                                         for eid, (ph, how) in bare_pairs.items()}
        report["bare_replies_unpaired"] = [
            {"id": ev["id"], "created_at": ev.get("created_at"),
             "says": parse_boost_reply(ev.get("content"))} for ev in bare_unpaired]
        k = report["kinds"]
        print(f"\n  records: {k.get('show', 0)} with a show note, {k.get('donor', 0)} with the "
              f"booster's note alone, {k.get('ledger', 0)} ledger-only")
        bt = report["before_thread"]
        print(f"  boosts before the thread began ({THREAD_FIRST_REPLY}): "
              f"{bt['with_record']} of {bt['rows']} have a record")
        if report["rows_without_record"] or report["unrenderable"]:
            print(f"  [error] {len(report['rows_without_record'])} boost rows have no record, "
                  f"{len(report['unrenderable'])} have one the site cannot draw")
            for ph, why in report["unrenderable"]:
                print(f"    {ph[:12]}… — {why}")
        if args.report:
            Path(args.report).write_text(json.dumps(report, indent=1, ensure_ascii=False))
            print(f"  review list → {args.report}")

    # Song boosts: the song's guids and title on records the bot wrote before
    # the fields existed (or the ledger pass made), and the song's share from
    # the ledger on every record that names a song.
    print("\nSong pass — the song a boost was made during")
    n = backfill_song_fields(wall, sats_rows)
    print(f"  {n} records took the song their ledger row booked")
    n = boost_wall.fill_song_sats(wall, sats_rows)
    print(f"  {n} records took the song's share from the ledger")

    # The file's invariant, before anything is written, pushed or recorded:
    # one record per payment, a booster's note on one record. The note half
    # is settled once more first (the donor passes ran since the first time);
    # a payment on two records has no rule to settle it and stops the build.
    if boost_wall.forget_dropped_pairings(
            boost_wall.one_note_per_record(wall, sats_rows), published_events):
        pe_dirty = True
    problems = boost_wall.invariant_problems(boost_wall.records_to_write(wall))
    if problems:
        print("\n[error] the wall breaks its invariant; nothing written, nothing pushed:")
        for line in problems:
            print(f"    {line}")
        return 1

    if args.dry_run:
        print("\n[dry-run] nothing written")
        return 0

    if args.out:
        count, size = boost_wall.save_wall(wall, args.out)
        print(f"\n  wrote {count} records ({size / 1024:.0f} KB) → {args.out}")
        print("  (a side file: published_events.json untouched, the live wall untouched)")
        if args.push_as:
            boost_wall.push_file_to_vps(config, Path(args.out), args.push_as, boost_wall.VPS_KEY_FILE)
        return 0

    count, size = boost_wall.save_wall(wall, args.wall)
    print(f"\n  wrote {count} records ({size / 1024:.0f} KB) → {args.wall or 'data/' + boost_wall.WALL_FILE}")
    if pe_dirty:
        save_published_events(published_events)
        print("  recorded the new donor note ids in published_events.json")
    if args.push:
        boost_wall.push_wall(config, args.wall)
    else:
        print("  (not pushed — pass --push to send it to the VPS)")
    return 0

if __name__ == "__main__":
    sys.exit(main())
