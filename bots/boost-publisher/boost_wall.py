#!/usr/bin/env python3
"""boost_wall.json — every boost the show has received, as a static file.

The website used to rebuild the boost mega-thread in the browser on every page
load (boosts.html, index.html, stats.html and every /ep### page), which cost a
~5 MB Primal `thread_view` call plus four relay sockets per visit. This file
replaced that, and since 2026-12 (boost-bot branch) it is no longer "the
thread": it is ONE RECORD PER BOOST, whether or not a note for it exists.

Shape: a JSON array, newest first (by settled_at where known, else the
note's created_at), of records of three kinds:

  1. SHOW NOTE — `event` present: a kind-1 the show key signed (the
     mega-thread reply on everything published before the cut-over, the
     show's standalone note or the site-signed note after it), raw and
     byte-for-byte as published. May also carry the booster's own note
     (`donor_event`), which the site shows in preference.
  2. BOOSTER'S NOTE ONLY — `donor_event` present, no `event`: the show
     never published a note for this boost, the booster did. Needs a
     `sender_npub` equal to the note's signer or the site gives it no card.
  3. LEDGER ONLY — neither: the payment is in data/sats.csv and no note for
     it exists anywhere. Carries `"ledger_only": true`, `payment_hash`,
     `settled_at` and `sats` > 0; the site draws the card from the fields
     and footers it "Not on Nostr". `message` on these is cleaned
     (clean_message: Fountain's trailer and the no-comment sentinel off).

    {
      "event": { ...raw signed kind-1... },            # kind 1 only
      "payment_hash": "...", "sats": 2100, "sender_npub": "npub1...",
      "sender_name": "...", "episode_id": "...", "episode_num": "019",
      "episode_title": "...", "app": "Fountain", "source": "fountain_boost",
      "settled_at": "...", "show_level": false, "standalone_id": "...",
      "message": "...",
      "donor_note_id": "...", "donor_match": "npub+message",
      "donor_event": { ...the DONOR's own raw signed kind-1... },
      "ledger_only": true                              # kind 3 only
    }

A record's identity is its CARD KEY (card_key): `event.id`, else
`donor_event.id`, else `"ph:" + payment_hash`. The file does not carry it;
the site derives the same key by the same rule (LB-web's contract,
2026-12-05). Two consequences:

  - A boost has ONE record. upsert() merges by payment hash, so a ledger-only
    record that later gains a booster's note or a show note becomes that kind
    of record rather than a second card. The key changes when that happens;
    the dict keys load_wall hands out are handles for one run, not ids.
  - EXCLUDED_EVENT_IDS takes a `ph:<payment_hash>` entry as well as an event
    id. The `ph:` form hides the boost whatever kind its record is, and is
    the only form that can hide a kind 2 or 3 record.

THE FILE'S INVARIANT (invariant_problems, enforced by save_wall, 2026-12-05):
no two records share a payment hash and no two records carry the same
booster's note. The site keeps the first card it takes for a payment and
drops the rest, so a second record for a payment is a card that silently
goes missing there; save_wall refuses to write such a file (WallInvariantError,
nothing written) rather than leave the site to pick. A corrected note for a
boost therefore REPLACES that record's `event` in place; it is never a
second record for the same payment.

The payment-side fields are ABSENT (not null) on the thread root, on notes
Reed published by hand, and on replies from other people — all of which the
website renders and so all of which stay here, exactly as they were.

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

Writers, one shape, all going through this module:
  - the publisher (local_bitcoiners_boosts.py until the cut-over,
    local_bitcoiners_boostbot.py after) records each boost as it acts on it
  - build_boost_wall.py reconciles: the relay scan of the old thread, then
    the LEDGER pass, which gives every boost row in data/sats.csv a record
    (the booster's note when one is found, ledger-only otherwise)
The ledger pass is what makes "every boost has a card" a property of the
file rather than of the publisher having run without a hitch.
"""

import csv
import json
import sys
from datetime import datetime
from pathlib import Path

_BOTS_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_BOTS_ROOT / "shared"))
from collector_common import push_file_to_vps  # noqa: E402
from donor_notes import set_donor_note, SHOW_PUBKEY_HEX  # noqa: E402,F401
from boost_formatter import strip_fountain_trailer, NO_COMMENT_PLACEHOLDER  # noqa: E402
from nostr_utils import hex_to_npub  # noqa: E402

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
#
# Two forms. An EVENT ID hides the record whose show note or standalone it is
# (and, through hidden_payment_hashes, keeps the ledger pass from giving the
# same payment a ledger-only card instead). `ph:<payment_hash>` hides the
# boost whatever its record looks like; it is the only way to hide a record
# with no show note (a booster's-note-only or ledger-only card).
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
    # 2026-12-08: HeyCitizen's Castamatic boost of Chad and Reeds' "016. vibing
    # it into the site". The JSON names no feed and the title has no "Ep. N",
    # so it sat out the 24 h unverified hold and was accepted. Closed by the
    # item guid check in _classify_castamatic_boost.
    "5121f7753a9462e90a0f79e78dfa8c6f417b4f05d4c689d208579cce057eff4a",  # ph 00230fbe standalone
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

# A boost made during a song (songs.py): the song the note names, for the
# card's "During <title> by <artist>" line (LB-web, 2026-12-09). The guids
# and the title come from the bot at publish (songs.song_meta) or the build's
# backfill (song_from_ledger). `song_sats` / `show_sats` are written by the
# bot when it posts (songs.song_split, OnlyBoosts' rounding) and reconciled
# with the ledger, which books by the same rule (fill_song_sats, on bot runs
# and the daily build, so a hand correction reaches the card); both only when
# a song share is booked: a song named for readers alone carries neither, and
# the card prints no division.
SONG_FIELDS = ("song_item_guid", "song_feed_guid", "song_title", "song_artist")
SONG_SPLIT_FIELDS = ("song_sats", "show_sats")


LEDGER_ONLY = "ledger_only"
PH_PREFIX   = "ph:"


def card_key(rec):
    """A record's identity: its show note, else the booster's note, else the
    payment. The site derives the same key by the same rule; never written."""
    ev = (rec or {}).get("event") or {}
    if ev.get("id"):
        return ev["id"]
    dev = (rec or {}).get("donor_event") or {}
    if dev.get("id"):
        return dev["id"]
    ph = (rec or {}).get("payment_hash")
    return PH_PREFIX + ph if ph else None


def record_kind(rec):
    """"show" | "donor" | "ledger" — the three kinds in the module docstring."""
    if (rec.get("event") or {}).get("id"):
        return "show"
    if (rec.get("donor_event") or {}).get("id"):
        return "donor"
    return "ledger"


def is_excluded(rec, excluded=None):
    excluded = EXCLUDED_EVENT_IDS if excluded is None else excluded
    ph = rec.get("payment_hash")
    return bool(
        (rec.get("event") or {}).get("id") in excluded
        or (rec.get("standalone_id") and rec["standalone_id"] in excluded)
        or (ph and PH_PREFIX + ph in excluded))


def hidden_payment_hashes(published_events, excluded=None):
    """Payments hidden on purpose: `ph:` entries, plus every payment whose
    published note or reply is on the exclusion list. The ledger pass must not
    hand these a ledger-only card, and the audit does not call them missing."""
    excluded = EXCLUDED_EVENT_IDS if excluded is None else excluded
    out = {x[len(PH_PREFIX):] for x in excluded if x.startswith(PH_PREFIX)}
    for ph, rec in (published_events or {}).items():
        if isinstance(rec, dict) and ({rec.get("event_id"), rec.get("reply_id")} & set(excluded)):
            out.add(ph)
    return out


def clean_message(s):
    """The ledger's `message` as a ledger-only card prints it: Fountain's
    trailer and the no-comment sentinel removed (donor_notes.donor_text's
    rules, without its casefold). Newlines stay in the ledger's convention,
    the two characters `\n`."""
    if not s:
        return ""
    t = str(s).replace("\\r\\n", "\n").replace("\\r", "\n").replace("\\n", "\n")
    t = (strip_fountain_trailer(t) or "").strip()
    if t.casefold() in {NO_COMMENT_PLACEHOLDER.casefold(), "undefined"}:
        return ""
    return t.replace("\n", "\\n")


def load_wall(path=None):
    """Existing records as a dict keyed by card key. Missing/corrupt file → {}."""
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
        key = card_key(rec)
        if key:
            out[key] = rec
    return out


def build_record(event, info=None, standalone_id=None, donor=None, song=None):
    """One wall record. `info` is a BoostInfo (or a data/sats.csv row — the field
    names overlap by design); omit it for events with no payment behind them.
    `event` is the show's note, or None for a boost the show published nothing
    for (the record is then the booster's note or the ledger alone).
    `donor` is a donor_notes.DonorNote-shaped dict (donor_event / donor_note_id /
    donor_match), applied through set_donor_note so its guards run.
    `song` is songs.song_meta's dict for a boost whose note names a song."""
    rec = {"event": event} if event else {}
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
    for k in SONG_FIELDS:
        if (song or {}).get(k):
            rec[k] = song[k]
    if (song or {}).get("song_item_guid") and all(isinstance(song.get(k), int) for k in SONG_SPLIT_FIELDS):
        for k in SONG_SPLIT_FIELDS:
            rec[k] = song[k]
    return rec


def fill_song_sats(wall, rows):
    """Set `song_sats` and `show_sats` on every record that names a song, from
    the ledger row of its payment (`rows`: payment hash -> data/sats.csv row):
    the ledger's song_sats and its total_sats less them, so the card's two
    figures always add up to the ledger's total. A row that booked no song
    share (song_sats 0 or blank) clears them. A record whose payment the
    ledger has not booked yet is left alone. Returns how many changed."""
    changed = 0
    for rec in wall.values():
        if not rec.get("song_item_guid") or not rec.get("payment_hash"):
            continue
        row = rows.get(rec["payment_hash"])
        if not row:
            continue
        try:
            song, total = int(row.get("song_sats") or 0), int(row.get("total_sats") or 0)
        except (TypeError, ValueError):
            continue
        want = {"song_sats": song, "show_sats": total - song} if 0 < song <= total else {}
        have = {k: rec[k] for k in SONG_SPLIT_FIELDS if k in rec}
        if want != have:
            for k in SONG_SPLIT_FIELDS:
                rec.pop(k, None)
            rec.update(want)
            changed += 1
    return changed


def settle_kind(rec):
    """Bring a record's kind markers in line with what it holds. Idempotent;
    save_wall runs it on every record, so a writer never has to.

      ledger  `ledger_only: true`, and the message cleaned for print.
      donor   no flag; a blank `sender_npub` is filled from the note's signer
              (the site refuses a booster's-note-only card without one). Only
              set_donor_note puts a donor_event on a record and it refuses a
              signer that contradicts a named npub, so this never overwrites.
      show    no flag, nothing else touched: these records are as they were.
    """
    kind = record_kind(rec)
    if kind == "ledger":
        rec[LEDGER_ONLY] = True
        if rec.get("message"):
            cleaned = clean_message(rec["message"])
            if cleaned:
                rec["message"] = cleaned
            else:
                rec.pop("message", None)
    else:
        rec.pop(LEDGER_ONLY, None)
        if kind == "donor" and not rec.get("sender_npub"):
            rec["sender_npub"] = hex_to_npub(rec["donor_event"]["pubkey"])
            rec.pop("sender_name", None)
    return rec


def renderable_problem(rec):
    """Why the site would give this record no card, or None. The contract's
    floor for each kind; coverage_audit reports anything this returns."""
    kind = record_kind(rec)
    if kind == "show":
        return None
    if not rec.get("payment_hash"):
        return "no show note and no payment_hash"
    if not rec.get("settled_at"):
        return "no show note and no settled_at"
    if kind == "donor":
        if not rec.get("sender_npub"):
            return "booster's note with no sender_npub"
        if rec["sender_npub"] != hex_to_npub(rec["donor_event"].get("pubkey") or ""):
            return "booster's note signed by someone other than sender_npub"
        return None
    if rec.get(LEDGER_ONLY) is not True:
        return "no note and no ledger_only flag"
    if not isinstance(rec.get("sats"), int) or rec["sats"] <= 0:
        return "ledger-only record without sats"
    return None


def _settled_ts(rec):
    s = rec.get("settled_at")
    if not s:
        return None
    try:
        return int(datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp())
    except Exception:
        return None


def find_payment(wall, payment_hash):
    """(key, record) of the record that holds this payment, or (None, None)."""
    if payment_hash:
        for key, rec in wall.items():
            if rec.get("payment_hash") == payment_hash:
                return key, rec
    return None, None


def upsert(wall, rec):
    """Add or merge, returning the key the record now sits under.

    By card key first: a reconcile scan sees an event but not its payment, so
    payment fields an earlier writer established are preserved. Then by
    payment hash, so a boost has one record: a show note arriving for a
    payment that so far had only a booster's note or a ledger row joins that
    record (and re-keys it) instead of becoming a second card, and a ledger
    row arriving for a payment that already has a card changes nothing but
    the fields it brings. Two records that both carry a show note are never
    merged, whatever their hashes say: which of two published notes is the
    boost's is not this function's to guess, and save_wall refuses the pair
    (invariant_problems), so it surfaces instead of costing a card."""
    key = card_key(rec)
    if not key:
        return None
    old_key = key if key in wall else None
    if old_key is None and rec.get("payment_hash"):
        k, existing = find_payment(wall, rec["payment_hash"])
        if existing is not None and not (rec.get("event") and existing.get("event")):
            old_key = k
    if old_key is None:
        wall[key] = rec
        return key
    merged = dict(wall.pop(old_key))
    if rec.get("event"):
        merged["event"] = rec["event"]
    for k in _META_FIELDS + DONOR_FIELDS + SONG_FIELDS + SONG_SPLIT_FIELDS:
        if k in rec:
            merged[k] = rec[k]
    new_key = card_key(merged)
    wall[new_key] = merged
    return new_key


# How sure each way of pairing a note with a payment is, surest first. The
# receipt names its note outright; the rest are resemblances, in the order
# donor_notes ranks them.
_MATCH_RANK = {"receipt": 0, "session": 0, "npub+message": 1, "npub": 2,
               "sats+message": 3, "sats+app": 4, "message": 5}


def one_note_per_record(wall, rows=None):
    """A booster's note sits on one record. Where two records carry the same
    note, the surer pairing keeps it (then the payment nearest the note in
    time) and the other record goes back to what it has without one: its show
    note, or the ledger alone. Returns [(payment hash that lost the note, note
    id, payment hash that kept it)], for the caller to forget the pairing in
    published_events.json as well, or the next donor pass puts it back.

    The publisher matched payment by payment with no memory of the run
    before, so a second boost by one person minutes after their first took
    the first one's note, and a keysend with no npub took a Fountain boost's
    note on the message alone (three such pairs on the wall, 2026-12-05).

    `rows` is the ledger by payment hash: a record left with no show note
    gets its `sender_npub` back from there, since settle_kind may have filled
    a blank one from the note it no longer holds."""
    holders = {}
    for key, rec in wall.items():
        nid = rec.get("donor_note_id") or (rec.get("donor_event") or {}).get("id")
        if nid:
            holders.setdefault(nid, []).append(key)

    def rank(key):
        rec = wall[key]
        note_ts = (rec.get("donor_event") or {}).get("created_at")
        settled = _settled_ts(rec)
        gap = abs(settled - note_ts) if settled is not None and note_ts else float("inf")
        return (_MATCH_RANK.get(rec.get("donor_match"), 9), gap, key)

    dropped = []
    for nid, keys in holders.items():
        if len(keys) < 2:
            continue
        keep = min(keys, key=rank)
        for key in keys:
            if key == keep:
                continue
            rec = wall.pop(key)
            for f in DONOR_FIELDS:
                rec.pop(f, None)
            if not rec.get("event") and rows is not None:
                npub = (rows.get(rec.get("payment_hash")) or {}).get("sender_npub")
                if npub:
                    rec["sender_npub"] = npub
                else:
                    rec.pop("sender_npub", None)
            wall[card_key(rec) or key] = rec
            dropped.append((rec.get("payment_hash"), nid, wall[keep].get("payment_hash")))
    return dropped


def sort_key(rec):
    """Newest first by the PAYMENT's settled_at, falling back to the show
    note's created_at for the records with no payment behind them. Not the
    donor note's created_at: measured over 441 matches on 2026-10-17 it runs
    from 13 min before settlement to 15 min after (median +2 s), so ordering
    on it would shuffle neighbours. Card-key tiebreak keeps the output
    byte-stable."""
    ev = rec.get("event") or {}
    ts = _settled_ts(rec)
    if ts is None:
        ts = ev.get("created_at") or 0
    return (-ts, card_key(rec) or "")


class WallInvariantError(ValueError):
    """save_wall was asked to write a file that breaks the wall's invariant."""


def _note_ids(rec):
    return {x for x in (rec.get("donor_note_id"), (rec.get("donor_event") or {}).get("id")) if x}


def invariant_problems(records):
    """What breaks the file's invariant, as a list of sentences; empty when
    it holds. `records` is a wall dict or any iterable of records.

      - no two records share a payment hash
      - no two records carry the same booster's note (by `donor_event.id`
        or `donor_note_id`, so a known-not-fetched id counts)

    The site settles such pairs by the order it takes cards in, and whichever
    record loses is a boost with no card (LB-web and the Coordinator,
    2026-12-05). Today's writers cannot produce the first through upsert
    except with two show notes for one payment, and one_note_per_record
    undoes the second; this is the check that neither assumption has to be
    trusted."""
    recs = list(records.values()) if isinstance(records, dict) else list(records)
    by_hash, by_note = {}, {}
    for rec in recs:
        key = card_key(rec) or "?"
        if rec.get("payment_hash"):
            by_hash.setdefault(rec["payment_hash"], []).append(key)
        for nid in _note_ids(rec):
            by_note.setdefault(nid, []).append(key)
    out = []
    for ph, keys in by_hash.items():
        if len(keys) > 1:
            out.append(f"payment {ph[:12]}… is on {len(keys)} records: "
                       + ", ".join(k[:15] + "…" for k in keys))
    for nid, keys in by_note.items():
        if len(keys) > 1:
            out.append(f"booster's note {nid[:12]}… is on {len(keys)} records: "
                       + ", ".join(k[:15] + "…" for k in keys))
    return out


def records_to_write(wall):
    """The records save_wall would write, in its order: kinds settled, hidden
    ones dropped, newest first. Keys are recomputed from the records: a
    record that changed kind during the run is written under what it is now,
    once."""
    by_key = {}
    for rec in wall.values():
        settle_kind(rec)
        key = card_key(rec)
        if key and not is_excluded(rec):
            by_key[key] = rec
    return sorted(by_key.values(), key=sort_key)


def save_wall(wall, path=None):
    """Write newest-first (see sort_key) so the output is byte-stable across
    runs (an unstable sort would make every push a full-file diff for no
    reason). Raises WallInvariantError, with the file untouched, when the
    records break the invariant; every writer saves through here, so the
    file on disk and on the VPS never does."""
    records = records_to_write(wall)
    problems = invariant_problems(records)
    if problems:
        raise WallInvariantError("boost wall not written: " + "; ".join(problems))
    p = Path(path or WALL_PATH)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(records, separators=(",", ":"), ensure_ascii=False))
    return len(records), p.stat().st_size


def forget_dropped_pairings(dropped, published_events):
    """one_note_per_record's other half: the pairings it undid, forgotten in
    published_events too (or the next donor pass reads the note id back and
    attaches it again). Prints each; returns whether anything changed."""
    dirty = False
    for ph, nid, kept in dropped:
        print(f"  booster's note {nid[:12]}… was on two records; {(kept or '?')[:12]}… keeps it, "
              f"{(ph or '?')[:12]}… goes back to its own")
        pe = (published_events or {}).get(ph)
        if isinstance(pe, dict) and pe.get("donor_note_id") == nid:
            for k in ("donor_note_id", "donor_match", "donor_pubkey"):
                pe.pop(k, None)
            dirty = True
    return dirty


def ledger_rows(path=None):
    """data/sats.csv by payment hash; None when it cannot be read, which
    one_note_per_record takes as "leave sender_npub alone"."""
    try:
        with Path(path or DATA_DIR / "sats.csv").open(newline="") as fh:
            return {r["payment_hash"]: r for r in csv.DictReader(fh) if r.get("payment_hash")}
    except OSError:
        return None


def save_wall_settled(wall, published_events=None, path=None, rows=None):
    """save_wall for a writer that adds records as boosts arrive (the
    publisher, the boost bot). Such a writer pairs a note with one payment at
    a time, so it can hand a booster's note to a second record; that is
    settled here the way the daily build settles it (one_note_per_record,
    with the ledger for a record left without a note) before the file is
    written. A payment on two records has no rule to settle it and still
    raises WallInvariantError, the file untouched.

    Returns (count, size, pe_dirty); pe_dirty means published_events lost a
    pairing and the caller saves it."""
    pe_dirty = False
    if invariant_problems(records_to_write(wall)):
        rows = rows if rows is not None else ledger_rows()
        pe_dirty = forget_dropped_pairings(one_note_per_record(wall, rows), published_events)
    count, size = save_wall(wall, path)
    return count, size, pe_dirty


def push_wall(config, path=None):
    return push_file_to_vps(config, Path(path or WALL_PATH), WALL_FILE, VPS_KEY_FILE)
