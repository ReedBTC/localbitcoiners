#!/usr/bin/env python3
"""boost_wall.json — the boost mega-thread as a static file.

The website used to rebuild the whole thread in the browser on every page load
(boosts.html, index.html, stats.html and every /ep### page), which cost a ~5 MB
Primal `thread_view` call plus four relay sockets per visit. This file is that
same corpus, pre-assembled: every kind-1 event in the thread as its raw signed
event, so the site's existing renderNoteCard/verifyEvent path is unchanged and
nothing has to be trusted just because it came from us.

Shape: a JSON array, newest first (by settled_at where known, else the
event's created_at), of

    {
      "event": { ...raw signed kind-1, byte-for-byte as published... },
      "payment_hash": "...", "sats": 2100, "sender_npub": "npub1...",
      "sender_name": "...", "episode_id": "...", "episode_num": "019",
      "episode_title": "...", "app": "Fountain", "source": "fountain_boost",
      "settled_at": "...", "show_level": false, "standalone_id": "...",
      "message": "...",
      "donor_note_id": "...", "donor_match": "npub+message",
      "donor_event": { ...the DONOR's own raw signed kind-1... }
    }

Only `event` is guaranteed. The payment-side fields exist for the boosts this
bot published and could join to a payment; they are ABSENT (not null) on the
thread root, on notes Reed published by hand, and on replies from other people
— all of which the website renders today and so all of which belong here.

The donor fields (2026-10-17, Reed: "use each individual's kind-1 notes in
the feed if they exist, and the LB kind-1 note if there isn't one") carry the
booster's OWN note for the same boost — the OnlyBoosts model. The site shows
`donor_event` when present and `event` otherwise; `"donor_event" in rec` is
the presence test. `donor_note_id` can be present WITHOUT `donor_event` (the
id is known, the raw event could not be fetched yet; the reconcile pass
fills it in), and `donor_event.pubkey` always equals `sender_npub` when both
are present — `set_donor_note` refuses the pair otherwise. `message` is the
ledger's copy of the donor's text (verbatim, Fountain trailer stripped)
for a card whose donor note carries the text inside a Fountain-generated
preamble. See shared/donor_notes.py for how a donor note is found.

`episode_num` is a zero-padded STRING ("019", "001") — that's the shape
`_extract_episode_number` produces and the shape data/sats.csv already carries.
It is not an int, and it's absent rather than 0 when unknown.

Two writers, one shape, both going through this module:
  - local_bitcoiners_boosts.py appends each boost as it publishes (near-real-time)
  - build_boost_wall.py rebuilds from a relay scan (backfill + reconcile)
The appender can only ever know about its own notes, so the reconcile pass is
what keeps manual corrections and third-party replies on the wall.
"""

import json
import sys
from datetime import datetime
from pathlib import Path

_BOTS_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_BOTS_ROOT / "shared"))
from collector_common import push_file_to_vps  # noqa: E402
from donor_notes import set_donor_note, SHOW_PUBKEY_HEX  # noqa: E402,F401

REPO_ROOT    = _BOTS_ROOT.parent
DATA_DIR     = REPO_ROOT / "data"
WALL_FILE    = "boost_wall.json"
WALL_PATH    = DATA_DIR / WALL_FILE
VPS_KEY_FILE = Path.home() / ".ssh" / "relay_mynostr_ed25519"

# The boost mega-thread root. Also in credentials.env as
# LOCAL_BITCOINERS_BOOST_BOARD; hardcoded here as the default so the rebuild
# tool runs without credentials, and overridable from config by callers that
# have them.
BOOST_BOARD_ROOT = "e36cb32dad0e08cfc6f1e2519f4c955a67c2a6bbc2797922626b3078eaaf3fd4"

# Bot notes that should never be on the wall — mirrors EXCLUDED_NOTE_IDS in
# assets/js/boosts-thread.js. Dropped on save so a relay-reconcile (which
# upserts everything in the thread) can't resurrect them. Kept here rather
# than deleted from published_events.json: that file is the dedupe gate, and
# the payment hashes must stay there so the boosts aren't re-published.
EXCLUDED_EVENT_IDS = {
    # 2026-08-19 DNS flap: two Chad & Reed boosts (ep ogeiYJaW9UdBT3d1aXUd)
    # published as LB while the feed gate ran blind.
    "24f53bb20d243b27d5356fa7f40955006511f4abf3ceecb797d1114a9e5bbf12",  # ph 76164cf8 reply
    "9b91a3bb306faae58873e08d86cf8cd11e04f58dee2ed44b7d1a10b12780c22a",  # ph eb26275d reply (0 relays)
    # 2026-08-22: OnlyBoosts test boost on Chad & Reed (ph b7d85935) misfiled
    # as LB — its Tardbox page had no Show row, feed gate saw "absent".
    "edb91c5a52cbc1fee15cd1f931f3c129c4daac7ed44efef5dcb627ffa39f9451",  # ph b7d85935 reply
    "1272b59aae10a44e396257ca0c29177475f6ff4cccf5a5d9099a87c19ee86c17",  # ph b7d85935 standalone
    # 2026-09-10: two Chad and Reeds Podcast boosts paged at truefans.fm
    # published as LB — the BOLT11 path gated fountain.fm / castamatic /
    # tardbox and ran no gate at all on any other host. See
    # KNOWN_BOOST_PAGE_HOSTS in boost_formatter.
    "54485346b694567283d3c9579e547525d2a64fefe57e435f4b1f2caab9302ecf",  # ph a1b27c20 standalone
    "f4ec888b64c4448f1c39f2efe0fd17a885aa86bb80f4802498dc0f559e354d4b",  # ph a1b27c20 reply
    "5c66e1fe528a4231df9634d232d1231ace845a3b67c1407e721309fef7624613",  # ph 88ed6060 standalone
    "569ec88fd2d710091dc55066569da13d2f4f54d9952f796c67a3cd0624e15368",  # ph 88ed6060 reply
    # 2026-12-02 review: seven more Chad and Reeds Podcast boosts published as
    # LB between 2026-07-22 and 2026-10-04. Each one's Castamatic JSON or
    # Tardbox page names the other show today; on the run that published it
    # the page could not be read, the gate saw "absent" and accepted. Closed
    # by the feed_unverified flag on both classifiers plus the durable
    # refusal (shared/boost_formatter.py#load_refused_hashes).
    "03dd5990edf7d7f06e413828b0236d2478554b4f5f3a0e259316b59fc97ac5af",  # ph a2e3abfe standalone
    "0a9bae72c5f6327bc4dfb18d85f2bc38ab66bf868529da49e3a213f39b40f282",  # ph a2e3abfe reply
    "9b6848c14bb390ce94bb85b10b4a3088d707d38303c3089e8d03a92b2733f45b",  # ph 9a549bdd standalone
    "dfdbff566519ce7a63a395bafe58640b8b548603582da84cb5048ca239e9e458",  # ph 9a549bdd reply
    "a99728e55e9548fbd9d79945a3ba4c5e70cec46372f600c77b0b40ad6d501a1f",  # ph cdd18612 standalone
    "31c2b4cbfc43b1c41c09a28e2120570de44e46b1f8ed20908ed14efef1f36eb6",  # ph cdd18612 reply
    "a9c9beeb3e121c35f487a3df0ddd19e52c33c417b61f38a2c2d4ef5fa93a8275",  # ph 2e2e2732 standalone
    "543af09d62b9ccada562f7ea1a8b351b9bf623b1191ecfd018115c407816429c",  # ph 2e2e2732 reply
    "271ea85d63e5aa35084032b8bf87b5d567895b830084c2b48f759408441280c8",  # ph 9630c783 standalone
    "eb56b7d7d6f00d674cbe7c749e73f2f26adb213f8681039d4dbe35e9cbc60de5",  # ph 9630c783 reply
    # These two never reached the ledger, so only the audit's ORPHAN CARD
    # check found them (a card whose payment has no ledger row).
    "b0ad07f5caa891e12534e9e619942735082ce047849e56219e89e280fed41608",  # ph 044757fe standalone
    "38d95ccf2460e15769bb939c4433a4541ee408dbd88fab5bc22e31f70466a224",  # ph 044757fe reply
    "ad998acc3898eff0349c9b5d22c4d26f6ec93b62f62a92846b0b156c4d8afd95",  # ph 33783e29 standalone
    "0398b9dd207aa0ba76b7b9d589a984a4490415de7ad871487d1de4b4417c6585",  # ph 33783e29 reply
}

# Payment-side fields, in the order they're written. Anything falsy is dropped
# rather than serialized as null — a backfilled record simply doesn't have them,
# and `"episode_id" in rec` is a cleaner test for the site than `!== null`.
_META_FIELDS = (
    "payment_hash", "sats", "sender_npub", "sender_name",
    "episode_id", "episode_num", "episode_title", "show_level",
    "app", "source", "settled_at", "standalone_id", "message",
)

# The donor's own note, in the order they're written. Same absence rule.
DONOR_FIELDS = ("donor_note_id", "donor_match", "donor_event")


def load_wall(path=None):
    """Existing records as a dict keyed by event id. Missing/corrupt file → {}."""
    p = Path(path or WALL_PATH)
    if not p.exists():
        return {}
    try:
        records = json.loads(p.read_text())
    except Exception as e:
        print(f"  [warn] {p.name} unreadable ({e}) — starting from empty")
        return {}
    out = {}
    for rec in records if isinstance(records, list) else []:
        ev = rec.get("event") or {}
        if ev.get("id"):
            out[ev["id"]] = rec
    return out


def build_record(event, info=None, standalone_id=None, donor=None):
    """One wall record. `info` is a BoostInfo (or a data/sats.csv row — the field
    names overlap by design); omit it for events with no payment behind them.
    `donor` is a donor_notes.DonorNote-shaped dict (donor_event / donor_note_id /
    donor_match), applied through set_donor_note so its guards run."""
    rec = {"event": event}
    if info:
        meta = {
            "payment_hash":  info.get("payment_hash"),
            "sats":          info.get("total_sats"),
            "sender_npub":   info.get("sender_npub"),
            "sender_name":   info.get("sender_name"),
            "episode_id":    info.get("episode_id"),
            # BoostInfo says episode_number, sats.csv says episode_num; the
            # file speaks sats.csv's name since that's the website's vocabulary.
            "episode_num":   info.get("episode_num") or info.get("episode_number"),
            "episode_title": info.get("episode_title"),
            "show_level":    info.get("show_level"),
            "app":           info.get("app_name") or info.get("app"),
            "source":        info.get("source"),
            "settled_at":    info.get("settled_at"),
            "message":       info.get("message"),
        }
        meta["standalone_id"] = standalone_id
        for k in _META_FIELDS:
            v = meta.get(k)
            # show_level is a real False for most boosts — keep it; drop only
            # the unknowns (None / "" / a 0-sat placeholder).
            if k == "show_level":
                if isinstance(v, bool):
                    rec[k] = v
                elif isinstance(v, str) and v:
                    rec[k] = v.lower() == "true"
            elif v not in (None, "", []):
                rec[k] = int(float(v)) if k == "sats" else v
    if donor:
        set_donor_note(rec, **{k: donor.get(k) for k in DONOR_FIELDS})
    return rec


def _settled_ts(rec):
    s = rec.get("settled_at")
    if not s:
        return None
    try:
        return int(datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp())
    except Exception:
        return None


def upsert(wall, rec):
    """Add or replace by event id, preserving payment fields an earlier writer
    already established — a reconcile scan sees the event but not the payment,
    so it must not blank out what the publisher recorded live."""
    ev = rec.get("event") or {}
    eid = ev.get("id")
    if not eid:
        return
    existing = wall.get(eid)
    if existing:
        merged = dict(existing)
        merged["event"] = ev
        for k in _META_FIELDS + DONOR_FIELDS:
            if k in rec:
                merged[k] = rec[k]
        wall[eid] = merged
    else:
        wall[eid] = rec


def sort_key(rec):
    """Newest first by the PAYMENT's settled_at, falling back to the show
    note's created_at for the records with no payment behind them. Not the
    donor note's created_at: measured over 441 matches on 2026-10-17 it runs
    from 13 min before settlement to 15 min after (median +2 s), so ordering
    on it would shuffle neighbours. Id tiebreak keeps the output byte-stable."""
    ev = rec.get("event") or {}
    ts = _settled_ts(rec)
    if ts is None:
        ts = ev.get("created_at") or 0
    return (-ts, ev.get("id") or "")


def save_wall(wall, path=None):
    """Write newest-first (see sort_key) so the output is byte-stable across
    runs (an unstable sort would make every push a full-file diff for no
    reason)."""
    p = Path(path or WALL_PATH)
    p.parent.mkdir(parents=True, exist_ok=True)
    records = sorted(
        (r for eid, r in wall.items() if eid not in EXCLUDED_EVENT_IDS),
        key=sort_key,
    )
    p.write_text(json.dumps(records, separators=(",", ":"), ensure_ascii=False))
    return len(records), p.stat().st_size


def push_wall(config, path=None):
    return push_file_to_vps(config, Path(path or WALL_PATH), WALL_FILE, VPS_KEY_FILE)
