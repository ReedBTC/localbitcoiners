#!/usr/bin/env python3
"""Local Bitcoiners boost bot: one show note per boost, no megathread.

Reed's rules (2026-12-05), which replace local_bitcoiners_boosts.py once he
gives the go for the cut-over:

  * The show still posts a note for every boost. It is a top-level note; the
    megathread takes no new replies. Everything already on the boost wall
    stays exactly as it is.
  * "Only include the NIP73 tags if the note isn't already on Nostr." When the
    booster's own note for the payment exists, the show's note goes out with
    no podcast `i`/`k` tags and no payment evidence, so nothing reading the
    show's guid can count the boost twice. When nobody's note exists, the
    show's note carries them and IS the boost on Nostr.
  * Detection is the relays themselves, read on every run, with the
    OnlyBoosts index beside them for what a relay note cannot say (a Fountain
    booster's note states no amount; only the index, which reads the zap
    receipt, knows it).
  * The boost wall gets one record per boost: the show's note as `event` and
    the booster's own note as `donor_event` when one is theirs.

The deciding is the OnlyBoosts boost bot's engine (bots/shared/ob_boostbot,
vendored unedited at the commit in its PIN file; Reed: "use as much of that
code as you can"). What is Local Bitcoiners' own sits around it: the feed
gate and the note text (boost_formatter), the six rules for calling a note
the booster's (donor_notes), the wall (boost_wall) and the three outcomes the
engine's four decisions become here.

  the engine says            this bot does
  skip (a note covers it)    COVERED: publish the show note with no NIP-73 tags
  claim                      TAGGED: publish it with `i`/`k` and the evidence
  untagged                   TAGGED when the only doubt is an estimated amount
                             (CLAIM_ESTIMATED_AMOUNTS), else PLAIN
  hold                       HOLD: nothing yet, asked again next run

and two the engine has no word for:

  SITE     the website already posted this boost's note with the show's key
           (/api/sign-boost). Nothing is published; that note is the card.
  could not tell
           the relays did not answer well enough to rule a note out. HOLD, and
           past LAST_LOOK_RETRY_SEC publish PLAIN: no tags can never count a
           boost twice, and a wrong tag cannot be unpublished.

A boost made during a song (a value time split, Ep. 040 on) names the song
too, in OnlyBoosts' shape (songs.py): the song's guid pair last with no `k`,
and a 🎵 line. The duplicate search looks under the song's feed as well as the
show's, because a note naming both is filed under the song. A covered boost
made during a song is written to state_songs.json for OnlyBoosts' collector,
which credits the song from it.

A dry run (the default) signs nothing, sends nothing and writes none of the
state the live publisher shares: not last_seen.txt, not published_events.json,
not the wall, not the episode id map. It writes previews to bots/dry-run/.
"""
import argparse
import fcntl
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "shared"))
from nostr_utils import (
    load_config, build_zap_splits_for_boost, write_dry_run_event, follow_all,
    with_header_image, STANDALONE_BOOST_IMAGE, npub_to_hex, nsec_to_pubkey_hex,
    sign_event, broadcast_event, get_outbox_relays, NOSTR_RELAYS, ONLYBOOSTS_RELAY,
)
from collector_common import verify_raw_event
import boost_formatter
from boost_formatter import (
    build_note_from_tx, record_published_event, record_donor_note, published_sessions,
    make_cache, persist_cache, build_podcast_guid_tags, build_boost_claim_tags,
    resolve_item_guid, build_rss_item_index, fetch_event, should_retry_later,
    cursor_behind_held, load_refused_hashes, refused_this_run, tx_age_sec,
    WEBSITE_30078_RETRY_SEC, FEED_UNVERIFIED_HOLD_SEC, NO_COMMENT_PLACEHOLDER,
    LB_FEED_GUID, PUBLISHED_EVENTS_FILE, UNROUTED_FILE, EPISODE_ID_MAP_FILE,
)
import lnbits_source
import boost_wall
import donor_notes
import relay_notes
import ob_engine
import songs
from local_bitcoiners_boosts import fetch_transactions, STATE_FILE, CREDENTIALS_FILE

coverage = ob_engine.coverage

# --- Config ---
DRY_RUN = False           # live since the cut-over of 2026-12-05 (Reed's go); `--live` is still needed to publish

HERE         = Path(__file__).resolve().parent
PENDING_FILE = HERE / "boostbot_pending.json"
SONGS_FILE   = HERE / "state_songs.json"      # OnlyBoosts' collector reads it (split_credit)
LOCK_FILE    = HERE / "boostbot.lock"

SHOW_PUBKEY_HEX = boost_wall.SHOW_PUBKEY_HEX
SCOPE = {"guids": [LB_FEED_GUID], "show_pubkey": SHOW_PUBKEY_HEX}


def scope_for(song_feed=None):
    """The show, plus the feed of the song playing at this boost: a note that
    names both is filed under the song (the collector keeps the last pair).
    Never every song in the episode: an artist's feed takes boosts from all
    over the network (OnlyBoosts' coverage.py)."""
    if not song_feed:
        return SCOPE
    return dict(SCOPE, guids=[LB_FEED_GUID, song_feed])


def played_feed(info):
    return ((info or {}).get("played") or {}).get("feed_guid")

# The show has put the evidence tags on a boost nobody else published since
# 2026-08-18, with its best figure for the amount (the note's own 💰 line).
# The engine will not claim on an estimate; this keeps the show's practice.
# The engine is still told honestly which amounts are exact, so its sats
# tiers match on exact figures only.
CLAIM_ESTIMATED_AMOUNTS = True

# How long "could not tell" is asked again before the note goes out with no
# NIP-73 tags. OnlyBoosts' figure (their e885c684).
LAST_LOOK_RETRY_SEC = 3600
# A Fountain memo whose comment Fountain has not indexed yet, and a website
# receipt naming a share note no relay returns yet. The publisher's figures.
COMMENT_HOLD_SEC    = 600
SHARE_NOTE_HOLD_SEC = 3600
# The relays are read once per run; a look older than this is taken again
# before a note is tagged on the strength of it.
LOOK_MAX_AGE_SEC = 120
# At most this many notes signed per run (the security review of 2026-12-10,
# item g). The busiest ten minutes on record published 12. The rest of a
# bigger batch is held, keeps the cursor behind it and goes out on the next
# runs; the run that reaches the cap exits 1, so lb-bot-alert opens an issue.
MAX_PUBLISH_PER_RUN = 25

COVERED, TAGGED, PLAIN, HOLD, SITE = "covered", "tagged", "plain", "hold", "site"


def load_json(path, default):
    try:
        return json.loads(Path(path).read_text())
    except FileNotFoundError:
        return default


def save_json(path, obj):
    tmp = Path(str(path) + ".tmp")
    tmp.write_text(json.dumps(obj, indent=1, sort_keys=True, ensure_ascii=False))
    tmp.replace(path)


def save_published(path, events):
    """published_events.json in the publisher's own format (the topboosts bot,
    the wall build and the audit all read it), written whole or not at all."""
    tmp = Path(str(path) + ".tmp")
    tmp.write_text(json.dumps(events, indent=2))
    tmp.replace(path)


def note_decision(events, payment_hash, decision, why):
    """Why the note went out as it did, kept beside its id."""
    if payment_hash in events:
        events[payment_hash].update(decision=decision, why=why)


# --- The boost, in the engine's terms ---

def amount_is_exact(info):
    """True when the boost's total was read, not reconstructed from our leg.
    Every reader that knows the whole amount sets divisor 1.0; a keysend with
    no total in its boostagram does too, with our leg standing in for it."""
    try:
        if float(info.get("divisor") or 0) != 1.0:
            return False
    except (TypeError, ValueError):
        return False
    if info.get("source") == "keysend":
        b = info.get("boostagram") or {}
        return bool(b.get("valueMsatTotal") or b.get("value_msat_total"))
    return True


def engine_info(info, cache=None):
    """A BoostInfo as the vendored engine reads one. The engine knows nothing
    of LB's no-comment sentinel, so it is folded to "" here."""
    message = (info.get("message") or "").strip()
    if message == NO_COMMENT_PLACEHOLDER:
        message = ""
    npub = info.get("sender_npub") or None
    guid = resolve_item_guid(info, cache)
    # During a song a note may name the song instead of the episode; either is
    # this boost's (coverage._episode_conflict).
    song_item = (info.get("played") or {}).get("item_guid")
    return {
        "payment_hash":      info.get("payment_hash"),
        "settled_at":        info.get("settled_at"),
        "sender_npub":       npub,
        "sender_pubkey_hex": (npub_to_hex(npub) if npub else None) or None,
        "total_sats":        info.get("total_sats"),
        "amount_verified":   amount_is_exact(info),
        "message":           message,
        "item_guids":        {g for g in (guid, song_item) if g},
        # donor_notes rule 5: a Fountain boost's note says what the boost said.
        "comment_rule":      donor_notes.needs_comment_check(info),
    }


# --- What is on Nostr ---

class Look:
    """The show's boost notes around a batch of payments, read once: the
    OnlyBoosts index (None when it could not be read) and every kind 1 the
    relays hold under the show's guid, with each relay's health. The same
    again under the feed of every song playing at a boost of the batch, kept
    apart, so a boost is matched only against its own song's notes."""

    def __init__(self, since, song_feeds=(), fetch_index=None, sweep=None, clock=time.time):
        fetch_index = fetch_index or coverage.fetch_indexed
        sweep = sweep or relay_notes.sweep
        self.since = int(since)
        try:
            self.indexed = fetch_index(self.since - coverage.QUERY_PAD_SEC, SCOPE["guids"])
            self.index_why = f"{len(self.indexed)} boost(s) indexed in the window"
        except coverage.CoverageUnavailable as e:
            self.indexed = None
            self.index_why = f"unreachable ({e})"
        self.events, self.health = sweep(LB_FEED_GUID, self.since - coverage.MATCH_WINDOW_SEC)
        self.relays_ok, self.relays_why = relay_notes.sweep_ok(self.health)
        self.songs = {}        # song feed guid -> (indexed or None, index why, events, ok, why)
        for g in dict.fromkeys(f for f in song_feeds if f):
            try:
                recs = fetch_index(self.since - coverage.QUERY_PAD_SEC, [g])
                iwhy = f"{len(recs)} under the song"
            except coverage.CoverageUnavailable as e:
                recs, iwhy = None, f"unreachable under the song ({e})"
            evs, health = sweep(g, self.since - coverage.MATCH_WINDOW_SEC)
            ok, rwhy = relay_notes.sweep_ok(health)
            self.songs[g] = (recs, iwhy, evs, ok, rwhy)
        self.taken_at = int(clock())
        self.skip = set()      # notes the boost being judged may not take
        self.song = None       # the song feed of the boost being judged

    def view(self, song=None):
        """(indexed, index_why, relays_ok, relays_why) for a boost made during
        `song` (None: the show talking). Under a song the index counts as read
        only if both queries were, and the relays rule a note out only if both
        sweeps can."""
        if not song or song not in self.songs:
            return self.indexed, self.index_why, self.relays_ok, self.relays_why
        recs, iwhy, _, ok, rwhy = self.songs[song]
        indexed = None
        if self.indexed is not None and recs is not None:
            seen = {r.get("id") for r in self.indexed}
            indexed = self.indexed + [r for r in recs if r.get("id") not in seen]
        return (indexed, f"{self.index_why}; {iwhy}", self.relays_ok and ok,
                f"{self.relays_why}; song feed: {rwhy}")

    def all_indexed(self):
        out = list(self.indexed or [])
        seen = {r.get("id") for r in out}
        for recs, *_ in self.songs.values():
            for r in recs or []:
                if r.get("id") not in seen:
                    seen.add(r.get("id"))
                    out.append(r)
        return out if self.indexed is not None else None

    def all_events(self):
        out = dict(self.events)
        for _, _, evs, _, _ in self.songs.values():
            for eid, ev in evs.items():
                out.setdefault(eid, ev)
        return out

    def serve(self, relay, filt):
        """coverage.relay_note_for's query function, answered from the sweep
        (and the song's, for a boost made during one)."""
        lo, hi = filt.get("since", 0), filt.get("until", float("inf"))
        events = dict(self.events)
        if self.song in self.songs:
            for eid, ev in self.songs[self.song][2].items():
                events.setdefault(eid, ev)
        return [ev for eid, ev in events.items()
                if eid not in self.skip and lo <= int(ev.get("created_at") or 0) <= hi]

    def seed(self, cache):
        """The swept events into the formatter cache, so attributing a note
        the index matched needs no second fetch."""
        for eid, ev in self.all_events().items():
            cache["event_by_id"].setdefault(eid, ev)
            cache["event_author"].setdefault(eid, ev.get("pubkey"))


def reserve(boosts, look):
    """{note id: owner} for the notes of this batch that are spoken for before
    any boost is matched: `donor_notes.reserve_notes` over what this look at
    Nostr saw. `boosts` is [(engine info, the receipt's share note id or
    None)]."""
    return donor_notes.reserve_notes(boosts, look.all_indexed(), look.all_events())


barred_for = donor_notes.barred_for


def another_boosts(einfo, note_text):
    """True when a note the engine matched says something else than the boost
    did, on a source whose notes carry the comment (Fountain). The engine's
    npub tier takes any note of the booster's in the window; two boosts two
    minutes apart, one with a comment and one without, were paired crosswise
    (Ep. 031, 2026-10-08, found on the replay)."""
    return bool(einfo.get("comment_rule")) and not donor_notes.comment_agrees(
        einfo.get("message"), note_text)


def judge(einfo, look, now, consumed, barred=(), song=None):
    """What to do about one boost, from one look at Nostr.

    Returns {"decision", "why", "record", "how", "event"}: `record` is the
    index record that covers it (with the engine's tier in `how`), `event`
    the relay note that does. Never publishes and never fetches.

    `consumed` is the run's set of notes already taken, index record or relay
    note alike (one note covers one payment, wherever it was read from);
    `barred` the notes reserved for somebody else (see reserve); `song` the
    feed of the song playing at the boost (see scope_for)."""
    indexed, index_why, relays_ok, relays_why = look.view(song)
    scope = scope_for(song if song in look.songs else None)
    out = {"decision": None, "why": "", "record": None, "how": None, "event": None}
    settled = coverage._ts(einfo.get("settled_at"))
    if settled is None:
        # The engine files this as a skip; nothing can be matched to it, so
        # the note goes out without tags.
        return dict(out, decision=PLAIN, why="no parseable settledAt, nothing to match a note against")
    consumed = consumed if consumed is not None else set()
    taken = set(consumed) | set(barred)

    while True:
        record = how = None
        if indexed is not None:
            record, how = coverage.find_match(indexed, einfo, settled, scope, set(taken))
        decision, why = coverage.decide(einfo, indexed, now, scope, set(taken))
        if decision == "skip" and record and another_boosts(einfo, record.get("msg")):
            taken.add(record["id"])
            continue
        break
    if decision == "skip":
        if record:
            consumed.add(record["id"])
        return dict(out, decision=COVERED, why=why, record=record, how=how)

    # The relays, whatever the index says and however young the payment is: a
    # note that is found is found.
    look.song = song
    while True:
        look.skip = taken
        ev, rwhy = coverage.relay_note_for(einfo, settled, scope, ["the relay sweep"], look.serve)
        truncated = bool(ev) and ev.get("id") == "truncated"
        if ev and not truncated and another_boosts(einfo, ev.get("content")):
            taken.add(ev["id"])
            continue
        break
    look.skip, look.song = set(), None
    if ev and not truncated:
        consumed.add(ev["id"])
        return dict(out, decision=COVERED, why=rwhy, event=ev)

    if decision == "hold":
        return dict(out, decision=HOLD, why=why)

    # Nobody's note was found. That is only "there is none" when the places a
    # note could be were read. A booster with an npub is found on the relays by
    # signer, so the relays alone settle it; a payment with no npub is matched
    # to a tagless note (Fountain's) through the index's amount only.
    doubt = None
    if truncated:
        doubt = rwhy
    elif not relays_ok:
        doubt = f"the relays could not rule a note out: {relays_why}"
    elif indexed is None and not einfo.get("sender_npub"):
        doubt = f"OnlyBoosts is {index_why} and the payment names no npub to look for on the relays"
    if doubt:
        age = now - settled
        if age < LAST_LOOK_RETRY_SEC:
            return dict(out, decision=HOLD, why=f"{doubt}; asking again ({int(age // 60)} min old)")
        return dict(out, decision=PLAIN,
                    why=f"{doubt}, for {int(age // 60)} min; publishing without NIP-73 tags")

    found_none = f"no note for this boost on the index or the relays ({relays_why})"
    if decision == "claim":
        return dict(out, decision=TAGGED, why=f"{why}; {found_none}")
    # "untagged": the index was down (and the relays settled it), or the
    # amount is an estimate.
    if einfo.get("amount_verified") or CLAIM_ESTIMATED_AMOUNTS:
        return dict(out, decision=TAGGED, why=f"{found_none}; engine: {why}")
    return dict(out, decision=PLAIN, why=f"{found_none}; {why}")


def share_note_verdict(info, cache, age_sec, relays=None):
    """The website receipt's share note, when it names one.

    (None, None)      no share note; the engine decides
    (HOLD, why)       named, and no relay returns it yet
    (SITE, event)     signed by the show's key: it is this boost's show note
    (SITE, None)      unfetchable past the wait; the receipt is trusted, since
                      a second note from the show for one boost cannot be
                      taken back
    (COVERED, event)  the booster's own: a note for the boost is on Nostr
    """
    if (info.get("share_status") or "").strip().lower() != "published" or not info.get("share_note_id"):
        return None, None
    ev = fetch_event(info["share_note_id"], relays or [ONLYBOOSTS_RELAY] + NOSTR_RELAYS, cache=cache)
    if not ev:
        if age_sec < SHARE_NOTE_HOLD_SEC:
            return HOLD, (f"the receipt names share note {info['share_note_id'][:12]}... and no relay "
                          f"returns it yet ({int(age_sec)}s old)")
        return SITE, None
    if not verify_raw_event(ev) or ev.get("id") != info["share_note_id"]:
        return None, None
    if ev.get("pubkey") == SHOW_PUBKEY_HEX:
        return SITE, ev
    tagged = any(len(t) >= 2 and t[0] == "i" and t[1] == f"podcast:guid:{LB_FEED_GUID}"
                 for t in ev.get("tags") or [])
    return (COVERED, ev) if tagged else (None, None)


def note_tags(decision, zap_tags, info, cache):
    """The show note's tags. NIP-73 identity and payment evidence go on
    together or not at all: Reed's rule is one switch."""
    tags = list(zap_tags or [])
    if decision == TAGGED:
        guid_tags = build_podcast_guid_tags(info, cache)
        # ⚠️ THE SONG'S PAIR GOES LAST, WITH NO `k`, AND ONLY AFTER THE
        # EPISODE'S: OnlyBoosts' split_credit places a note naming exactly two
        # items and credits the song and the show by the window's percentage.
        if any(t[0] == "i" and t[1].startswith("podcast:item:guid:") for t in guid_tags):
            guid_tags += songs.song_tags(info)
        tags += guid_tags + build_boost_claim_tags(info)
    return tags


# OnlyBoosts' relay (Reed, 2026-12-13, through OB-back: every boost his sites
# and bots publish goes there too). Its kind 1 is boosts only: a NIP-73 `i` tag
# plus a boost signal, which a TAGGED note carries (t=boost and an `amount` from
# the claim tags). A PLAIN or COVERED note has no `i` tag and the relay would
# refuse it (Reed does not want untagged notes there), so it is asked only for
# a note that can land there. A refusal there is a relay's own answer, not a
# send failure: it counts no acceptance and is not retried, and the hold needs
# every relay to refuse. The sweep reads it too (relay_notes.EXTRA_RELAYS).
BOOST_RELAY = ONLYBOOSTS_RELAY


def publish_relays(event, outbox=get_outbox_relays):
    """Where the show note goes: BOOST_RELAY first when the signed note
    carries an `i` tag, then broadcast_event's own default (the show's kind
    10002 outbox, then NOSTR_RELAYS). None, that default, otherwise. Read off
    the signed event, so a resend of a pending note asks the same relays."""
    if not any(t and t[0] == "i" for t in event.get("tags") or []):
        return None
    return list(dict.fromkeys([BOOST_RELAY] + outbox(event["pubkey"]) + NOSTR_RELAYS))


def song_verdict(decision, why, info):
    """A tagged note during a song names the song only when the money showed
    the song was paid. Unverified, the note goes out PLAIN: a wrong credit
    cannot be unpublished, and an untagged note is counted by nobody."""
    if decision == TAGGED and info.get("song") and not info.get("song_verified"):
        return PLAIN, f"{why}; during a song, unverified ({info.get('song_why')}): publishing without NIP-73 tags"
    return decision, why


def song_fields(info, cache):
    """The wall record's song fields: the song the note names (song_meta) and,
    when a song share is booked, the split (song_split). Nothing for a boost
    that names no song."""
    meta = songs.song_meta(info.get("song"), cache)
    return dict(meta, **songs.song_split(info)) if meta else {}


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--live", action="store_true",
                    help="sign and publish (also needs DRY_RUN = False in the file)")
    ap.add_argument("--since", default=None, metavar="ISO",
                    help="dry run only: start from this settledAt instead of last_seen.txt")
    ap.add_argument("--replay", action="store_true",
                    help="dry run only, with --since: decide again for payments the publisher "
                         "has already posted, to preview what this bot would have done")
    ap.add_argument("--from-checkout", default=None, metavar="DIR",
                    help="dry run only: read last_seen.txt, published_events.json, unrouted.csv "
                         "and the episode id map from another checkout (a worktree has none)")
    ap.add_argument("--report", default=None, metavar="PATH",
                    help="write one line per boost and its decision here (JSON)")
    ap.add_argument("--no-zaps", action="store_true",
                    help="dry run only: skip the zap-split lookups (a faster preview; the "
                         "previews then lack their zap tags)")
    args = ap.parse_args()
    dry = DRY_RUN or not args.live
    if not dry and (args.since or args.replay or args.from_checkout or args.no_zaps):
        ap.error("--since, --replay, --from-checkout and --no-zaps are for dry runs")
    if args.replay and not args.since:
        ap.error("--replay needs --since")

    lock = open(LOCK_FILE, "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("Another run holds the lock; leaving it to finish.")
        return 0

    config = load_config(CREDENTIALS_FILE)
    nsec = config.get("NSEC_LOCAL_BITCOINERS")
    if not nsec:
        print("[error] No NSEC_LOCAL_BITCOINERS in config")
        return 1
    if nsec_to_pubkey_hex(nsec) != SHOW_PUBKEY_HEX:
        print("[error] NSEC_LOCAL_BITCOINERS is not the show's key; refusing to run")
        return 1

    state_file, pe_file, unrouted_file = STATE_FILE, PUBLISHED_EVENTS_FILE, UNROUTED_FILE
    cache = make_cache()
    if args.from_checkout:
        src = Path(args.from_checkout) / "bots"
        state_file    = src / "boost-publisher" / STATE_FILE.name
        pe_file       = src / "boost-publisher" / PUBLISHED_EVENTS_FILE.name
        unrouted_file = src / "sats-log" / UNROUTED_FILE.name
        ids = src / "shared" / EPISODE_ID_MAP_FILE.name
        for f in (state_file, pe_file, unrouted_file):
            if not f.exists():
                ap.error(f"{f} not found")
        cache["episode_id_map"] = load_json(ids, {})

    last_seen = args.since or (state_file.read_text().strip() if state_file.exists() else None)
    published_events = load_json(pe_file, {})
    pending = {} if dry else load_json(PENDING_FILE, {})
    wall = {} if dry else boost_wall.load_wall()
    wall_was_empty = not wall
    wall_refused = False
    wall_dirty = False

    print(f"{'DRY RUN' if dry else 'LIVE'}: polling Alby Hub (last seen: {last_seen or 'none'})\n")
    try:
        transactions = fetch_transactions(config, last_seen)
    except Exception as e:
        print(f"[error] Could not reach Alby Hub: {e}")
        if "401" in str(e):
            print("        (the hub comes back locked after an LND restart, and its token can rotate)")
        return 1
    lnbits_source.enrich_txs(transactions, lnbits_source.build_comment_map(config))

    candidates, already = [], 0
    for tx in transactions:
        if tx.get("type") != "incoming" or tx.get("state") != "settled":
            continue
        if last_seen and tx.get("settledAt", "") <= last_seen:
            continue
        if tx.get("paymentHash") in published_events and not args.replay:
            already += 1
            continue
        candidates.append(tx)
    if already:
        print(f"  [dedupe] {already} payment(s) already in published_events\n")
    if not candidates:
        print("No new transactions to consider.")
        return 0
    candidates.sort(key=lambda t: t.get("settledAt", ""))

    # The feed gate and every episode lookup hang off the show's RSS. When it
    # cannot be read the box's network is degraded, and classifying blind is
    # how two Chad and Reeds boosts were published as ours on 2026-08-19.
    build_rss_item_index(cache)
    if cache.get("rss_index_failed"):
        print("[abort] LB RSS unreachable; publishing nothing this run")
        return 0

    refused = load_refused_hashes(unrouted_file)
    sessions = {} if args.replay else published_sessions(published_events)
    consumed = set()          # notes an earlier boost of this run took
    owners = {}               # notes spoken for before matching (see reserve)
    look = None
    newest_ts, seen_ts, held_ts = last_seen, [], []
    follow, report = [], []
    counts = {}
    signed_this_run, capped = 0, False

    def passed(tx):
        nonlocal newest_ts
        newest_ts = tx.get("settledAt", newest_ts)
        seen_ts.append(newest_ts)

    def held(tx, ph, why):
        held_ts.append(tx.get("settledAt", ""))
        print(f"[hold] {ph[:12]}... {why}")

    # First every payment is read, then every boost is decided: which notes
    # are spoken for (reserve) is only known once the whole batch is, boosts
    # that will be held this run included.
    boosts = []
    for tx in candidates:
        ph = tx.get("paymentHash", "") or ""
        settled_at = tx.get("settledAt", "") or ""
        if ph and ph in refused:
            boosts.append((tx, None))
            continue
        result = build_note_from_tx(tx, cache=cache)
        if result:
            info = songs.place(result["info"], cache, tx)
            if info.get("song"):
                info["song_line"] = songs.song_line(info, config, cache)
                result["note_text"] = boost_formatter.format_note_from_info(info)
        if not result:
            if should_retry_later(cache, ph, settled_at, WEBSITE_30078_RETRY_SEC):
                held(tx, ph, cache["retry_later"][ph])
            elif refused_this_run(cache, ph):
                boosts.append((tx, None))
            # Anything else is not a boost (a stream, a donation, another
            # wallet's payment): the cursor tracks boosts and stays put.
            continue
        boosts.append((tx, result))

    for tx, result in boosts:
        ph = tx.get("paymentHash", "") or ""
        settled_at = tx.get("settledAt", "") or ""
        if result is None:          # refused, by a past run or by this one
            passed(tx)
            continue
        info, note = result["info"], result["note_text"]
        age = tx_age_sec(settled_at)
        row = {"payment_hash": ph, "settled_at": settled_at, "source": info["source"],
               "app": info.get("app_name"), "sats": info.get("total_sats"),
               "sender_npub": info.get("sender_npub"), "sender_name": info.get("sender_name"),
               "episode_number": info.get("episode_number"), "amount_method": info.get("amount_method")}
        if info.get("played"):
            row.update(song=(info.get("song") or {}).get("item_guid"), song_verified=info.get("song_verified"),
                       song_why=info.get("song_why"))

        def done(decision, why, **more):
            counts[decision] = counts.get(decision, 0) + 1
            report.append(dict(row, decision=decision, why=why, **more))

        # One website boost can settle two legs on this hub. Every leg shares
        # the boost_session, and one session gets one note.
        sess = info.get("boost_session")
        parent = sessions.get(sess) if sess else None
        if parent and parent != ph:
            print(f"[dedupe] {ph[:12]}... is another leg of boost_session {sess[:12]}... "
                  f"(leg {parent[:12]}... has the note)")
            if not dry:
                record_published_event(published_events, ph, published_events[parent]["event_id"],
                                       settled_at, boost_session=sess, sibling_of=parent)
                save_published(pe_file, published_events)
            passed(tx)
            continue

        covering = None           # the note that covers the boost, for state_songs.json
        if ph in pending:
            # Signed and sent before, and no relay was heard to accept it. The
            # same event goes out again; nothing is decided twice.
            decision, why = pending[ph]["decision"], pending[ph]["why"]
            event, donor = pending[ph]["event"], pending[ph].get("donor") or {}
            print(f"[resend] {ph[:12]}... the note signed at {event['created_at']} ({decision})")
        else:
            event, donor = None, {}
            if info["source"] == "fountain_boost" and info.get("fountain_comment_pending") and age < COMMENT_HOLD_SEC:
                held(tx, ph, f"the booster's comment is not on Fountain yet ({int(age)}s old)")
                done(HOLD, "comment not on Fountain yet")
                continue
            if info.get("item_unplaced"):
                # No deadline here; the classifier refuses it at a day old.
                held(tx, ph, f"episode {info.get('item_guid')} not in the LB feed yet ({int(age)}s old)")
                done(HOLD, "episode not in the LB feed yet")
                continue
            if info["source"] == "fountain_boost" and info.get("feed_unverified") and age < FEED_UNVERIFIED_HOLD_SEC:
                held(tx, ph, f"not a known LB episode and nothing confirmed the show ({int(age)}s old)")
                done(HOLD, "feed not verified")
                continue

            decision, share = share_note_verdict(info, cache, age)
            if decision == HOLD:
                held(tx, ph, share)
                done(HOLD, share)
                continue
            if decision == SITE:
                event = share
                why = ("the website posted this boost's note with the show's key"
                       if share else
                       f"share note {info['share_note_id'][:12]}... unfetchable for over an hour; "
                       f"trusting the receipt rather than risk a second show note")
            elif decision == COVERED:
                why = f"the receipt's share note {share['id'][:12]}... is on Nostr"
                covering = share["id"]
                consumed.add(share["id"])
                donor = donor_notes.donor_from_event(share, info, "receipt") or {}
            else:
                if look is None or (time.time() - look.taken_at) > LOOK_MAX_AGE_SEC:
                    oldest = coverage._ts(candidates[0].get("settledAt", "")) or int(time.time())
                    look = Look(oldest, [played_feed(r["info"]) for _, r in boosts if r])
                    look.seed(cache)
                    owners = reserve([(engine_info(r["info"], cache), r["info"].get("share_note_id"))
                                      for _, r in boosts if r], look)
                    print(f"  [look] OnlyBoosts: {look.index_why}; relays: {len(look.events)} note(s), "
                          f"{look.relays_why}")
                    for g, (_, iwhy, evs, _, rwhy) in look.songs.items():
                        print(f"  [look] song feed {g[:8]}...: {iwhy}; relays: {len(evs)} note(s), {rwhy}")
                    print()
                einfo = engine_info(info, cache)
                v = judge(einfo, look, int(time.time()), consumed, barred_for(owners, einfo),
                          song=played_feed(info))
                decision, why = song_verdict(v["decision"], v["why"], info)
                covering = (v["record"] or v["event"] or {}).get("id")
                if v["record"]:
                    donor = donor_notes.donor_from_index_record(
                        v["record"], info, v["how"], cache=cache, records=look.all_indexed()) or {}
                elif v["event"]:
                    donor = donor_notes.donor_from_event(v["event"], info, "relay") or {}
                if decision == HOLD:
                    held(tx, ph, why)
                    done(HOLD, why)
                    continue

        print("─" * 50)
        print(note)
        print(f"  [{decision}] {ph[:12]}... {info['source']}: {why}")
        if donor:
            print(f"  [donor] {donor['donor_note_id'][:12]}... is the booster's own ({donor['donor_match']}"
                  f"{'' if donor.get('donor_event') else ', event not fetched yet'})")
        if info.get("played"):
            print(f"  [song] {info.get('song_why') or 'no song named'}")
        if info.get("sender_npub"):
            follow.append(info["sender_npub"])

        # Another note covers a boost made during a song (Fountain's names the
        # episode alone): OnlyBoosts' collector credits the song from this file.
        rec = songs.song_record(info, covering, cache) if decision == COVERED else None
        if rec:
            print(f"  [song] {covering[:12]}... credited to song {rec['track_item'][:12]}... ({rec['pct']:g}%)"
                  f"{' (dry run: state_songs.json not written)' if dry else ''}")
            if not dry:
                recorded = load_json(SONGS_FILE, {})
                recorded[covering] = rec
                save_json(SONGS_FILE, recorded)

        if decision == SITE:
            if not dry:
                record_published_event(published_events, ph, info["share_note_id"], settled_at,
                                       boost_session=sess)
                note_decision(published_events, ph, decision, why)
                save_published(pe_file, published_events)
                boost_wall.upsert(wall, boost_wall.build_record(
                    event, info=info, standalone_id=info["share_note_id"],
                    song=song_fields(info, cache)))
                wall_dirty = True
            done(SITE, why, note_id=info["share_note_id"])
            if sess:
                sessions[sess] = ph
            passed(tx)
            print()
            continue

        if event is None and not dry and signed_this_run >= MAX_PUBLISH_PER_RUN:
            capped = True
            held(tx, ph, f"{MAX_PUBLISH_PER_RUN} notes signed this run already; the next run publishes it")
            done(HOLD, "publish cap reached")
            continue
        if event is None:
            signed_this_run += 1
            zap_tags = [] if (dry and args.no_zaps) else build_zap_splits_for_boost(
                info.get("sender_npub"), info.get("guests"), nsec)
            tags = note_tags(decision, zap_tags, info, cache)
            text = with_header_image(note, STANDALONE_BOOST_IMAGE)
            if dry:
                path, eid = write_dry_run_event(text, nsec, prefix="boostbot", extra_tags=tags,
                                                suffix=ph[:12] or None)
                print(f"  [dry-run] {decision} → {path}\n")
                done(decision, why, preview=str(path), nip73=decision == TAGGED,
                     donor_note_id=donor.get("donor_note_id"), donor_match=donor.get("donor_match"))
                if sess:
                    sessions[sess] = ph
                passed(tx)
                continue
            event = sign_event(text, nsec, tags=tags)
            # Stored before any relay is asked. From here the note may be on
            # Nostr, so a crash or a silent relay set must lead to this same
            # event again, never to a second one.
            pending[ph] = {"event": event, "decision": decision, "why": why, "donor": donor}
            save_json(PENDING_FILE, pending)

        print(f"  Publishing ({decision})...")
        accepted, _ = broadcast_event(event, relays=publish_relays(event))
        if not accepted:
            held(tx, ph, "no relay accepted the note; the same event is sent again next run")
            done(HOLD, "no relay accepted the note")
            continue
        record_published_event(published_events, ph, event["id"], settled_at, boost_session=sess)
        note_decision(published_events, ph, decision, why)
        if donor.get("donor_note_id"):
            record_donor_note(published_events, ph, donor["donor_note_id"],
                              donor["donor_match"], donor.get("donor_pubkey"))
        save_published(pe_file, published_events)
        pending.pop(ph, None)
        save_json(PENDING_FILE, pending)
        boost_wall.upsert(wall, boost_wall.build_record(
            event, info=info, standalone_id=event["id"], donor=donor or None,
            song=song_fields(info, cache)))
        wall_dirty = True
        done(decision, why, note_id=event["id"], nip73=decision == TAGGED,
             donor_note_id=donor.get("donor_note_id"), donor_match=donor.get("donor_match"))
        if sess:
            sessions[sess] = ph
        passed(tx)
        print()

    if not report:
        print("No new boosts found.")
    newest_ts = cursor_behind_held(newest_ts, seen_ts, held_ts, last_seen)
    if not dry:
        if newest_ts and newest_ts != last_seen:
            state_file.write_text(newest_ts)
            print(f"\nState updated → {newest_ts}")
        persist_cache(cache)
    else:
        print(f"\n[dry-run] last_seen would move to {newest_ts}; nothing was written but previews")

    unrouted = cache.get("unrouted") or []
    if unrouted:
        print("\n─── Refused this run (another show or wallet; sats-log keeps the record) ───")
        for u in unrouted:
            print(f"  {u['settled_at']} {u['payment_hash'][:12]}... {u['our_sats']:,} sats  "
                  f"{u['path']:13s} {(u['feed'] or u['feed_title'] or '?'):24s} {u['reason']}")

    # The song's share comes from the ledger, which books a boost a few minutes
    # after this bot sees it: filled on the first run that finds the row.
    if not dry and wall and boost_wall.fill_song_sats(wall, boost_wall.ledger_rows() or {}):
        wall_dirty = True

    if wall_dirty and not dry:
        if wall_was_empty and boost_wall.WALL_PATH.exists():
            # load_wall answers {} for a file it could not read. Saving now
            # would replace the whole wall with this run's boosts.
            print("\n[warn] the wall file could not be read; not writing it. The daily build "
                  "restores the records from published_events.json.")
        else:
            print("\n─── Boost wall ───")
            try:
                count, size, pe_dirty = boost_wall.save_wall_settled(wall, published_events)
            except boost_wall.WallInvariantError as e:
                # One record per payment is the file's invariant and the site
                # depends on it. The file stays as it was; this run's notes are
                # in published_events.json, which the daily build reads.
                wall_refused = True
                print(f"  [error] {e}")
            else:
                if pe_dirty:
                    save_published(pe_file, published_events)
                print(f"  wrote {count} records ({size / 1024:.0f} KB)")
                boost_wall.push_wall(config)

    if report:
        print("\n─── This run ───")
        print("  " + ", ".join(f"{n} {d}" for d, n in sorted(counts.items())))
    if args.report:
        save_json(args.report, report)
        print(f"  report → {args.report}")

    stale = [p for p in pending if p not in {r["payment_hash"] for r in report}]
    if stale and not dry:
        print(f"\n[warn] {len(stale)} signed note(s) are waiting on a payment this run did not see: "
              + ", ".join(p[:12] for p in stale))

    if follow and not dry:
        print(f"\n─── Follow-list update ───\n  {len(set(follow))} sender(s) this run")
        follow_all(follow, nsec, dry_run=False)
    if capped:
        print(f"\n[warn] the publish cap ({MAX_PUBLISH_PER_RUN}) was reached; the rest are held for the next run")
    return 1 if (wall_refused or capped) else 0     # non-zero raises the unit's OnFailure alert


if __name__ == "__main__":
    sys.exit(main())
