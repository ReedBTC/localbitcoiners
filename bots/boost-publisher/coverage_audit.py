#!/usr/bin/env python3
"""Is every Local Bitcoiners boost on the boost page, and on Nostr exactly once?

Read-only. Signs nothing, publishes nothing, pays nothing — it compares five
views of the same boosts and reports where they disagree:

  the hub       Alby Hub's transaction list — every payment that landed
  the ledger    data/sats.csv — every payment the bots called an LB boost
  the wall      /api/boost-wall — every card the boost page can show
  the relays    kind-1 notes carrying LB's NIP-73 feed tag
  the index     onlyboosts.social/api/v1 — what a global consumer can see

The first three are the bots' own files and are checked first (2026-12-02;
before that the audit never looked at the wall, and three boosts sat missing
from the page for weeks with every run green):

  NO CARD      a boost in the ledger with no card on the wall. The hosts read
               boosts off that page, so this is the one that costs a booster
               their shout-out.
  UNACCOUNTED  a boost-shaped payment in an ingest wallet that is in neither
               the ledger nor the unrouted log: nobody booked it and nobody
               refused it. A website leg whose kind 30078 never turned up
               ends here.
  MISFILED     a ledger row whose payment the classifier has refused on some
               run (its hash is in bots/sats-log/unrouted.csv): another
               show's boost booked as ours.
  UNPLACED     a ledger boost from an app, with no episode and not show-level:
               the shape every misfiled Chad and Reeds row had.
  ORPHAN CARD  a card whose payment has no ledger row: published, then never
               booked (or booked and removed). Two misfiled notes were found
               only this way.

Then the Nostr side, three findings, in the order they matter:

  DOUBLE      one payment, two indexed notes. The failure mode this whole
              project has to avoid: a donor's sats counted twice on a public
              leaderboard. Nothing to fix after the fact except an exclusion,
              so it needs to be caught the day it happens.
  INDEX GAP   a boost note exists on a relay but OnlyBoosts hasn't indexed it
              a day later. Reed's call: we do NOT republish these — a second
              note for a boost already on Nostr is exactly the duplication
              we're avoiding. It's an indexer bug to fix, so it gets flagged.
  UNCOVERED   a boost on the node that reached Nostr not at all. Expected while
              CLAIM_BOOST_TAGS is off (that's the gap the flag closes); it has
              been on since 2026-08-18, so each one is a claim that didn't
              happen and is filed with NO CARD.

Limitation, stated because it shapes the numbers: the relay sweep only counts a
note as a boost note if it carries a `t` topic tag or an `amount` tag. Fountain
notes carry neither (their evidence is a quoted kind-9735 zap receipt, which
resolving would mean a second round of relay fetches), so a Fountain note that
OnlyBoosts missed shows up as UNCOVERED rather than INDEX GAP. Both get
reported; only the bucket differs.

    python3 coverage_audit.py                      # last 3 days, report only
    python3 coverage_audit.py --days 14
    python3 coverage_audit.py --open-issue         # file findings on GitHub
    python3 coverage_audit.py --local              # ledger / wall / hub only

The pure parts are tested offline by test_coverage_audit.py beside this file.
"""

import argparse
import csv
import json
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

_BOTS_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_BOTS_ROOT / "shared"))

import onlyboosts_coverage as cov
from boost_formatter import (FEED_UNVERIFIED_HOLD_SEC, LB_WEBSITE_RE,
                             UNROUTED_FILE, WEBSITE_30078_RETRY_SEC,
                             load_refused_hashes, make_cache)
import boost_wall
from boost_wall import EXCLUDED_EVENT_IDS, WALL_PATH
from collector_common import query_relay
from feeds import LB, is_ingest_tx
from nostr_utils import BOOST_SCAN_RELAYS

SATS_CSV = _BOTS_ROOT.parent / "data/sats.csv"
PUBLISHED_EVENTS = Path(__file__).resolve().parent / "published_events.json"
# What the boost page fetches. The local file is what the bots wrote; a card
# in the file and not at the URL is a push that did not land.
WALL_URL = "https://localbitcoiners.com/api/boost-wall"
BACKFILL_METHOD_PREFIX = "nostr backfill ("

# Findings are filed where the fix lives, not where the audit runs.
#
#   INDEX GAP  the note exists on Nostr and OnlyBoosts hasn't indexed it — an
#              indexer problem, so it goes to the OnlyBoosts repo.
#   DOUBLE     two indexed notes for one payment. If one of them is ours this is
#              a publisher bug, and the publisher lives here.
#
# One open issue at a time per class, same convention as bots/bot-alert: a
# stable title means a still-unfixed finding doesn't file a new issue nightly.
# Close it and the next audit re-files with current numbers.
REPO_INDEX = "ReedBTC/onlyboosts"
REPO_BOTS = "ReedBTC/localbitcoiners"
ISSUE_TITLE_GAP = "[coverage] Local Bitcoiners boost notes on Nostr that OnlyBoosts hasn't indexed"
ISSUE_TITLE_DOUBLE = "[coverage] A Local Bitcoiners boost is represented twice on OnlyBoosts"
ISSUE_TITLE_MISSING = "[coverage] A Local Bitcoiners boost is missing from the boost page"
ISSUE_TITLE_MISFILED = "[coverage] Another show's payment is in the Local Bitcoiners ledger or on the wall"
MARKER = "<!-- lb-coverage-audit -->"

BOOST_TOPIC_TAGS = {"boost", "boostagram", "value4value"}


def node_boosts(days=None, path=None):
    """Boosts that settled on the node in the window, newest last. `days=None`
    is the whole ledger."""
    cutoff = time.time() - days * 86400 if days is not None else None
    out = []
    with Path(path or SATS_CSV).open(newline="") as fh:
        for r in csv.DictReader(fh):
            if r.get("kind") != "boost":
                continue
            ts = cov._ts(r.get("settled_at"))
            if ts is None or (cutoff is not None and ts < cutoff):
                continue
            out.append({
                "settled_at":   r["settled_at"],
                "settled_ts":   ts,
                "source":       r.get("source", ""),
                "app":          r.get("app", ""),
                "sender_npub":  r.get("sender_npub") or None,
                # Carried so the matcher can tell two same-size boosts apart by
                # the episode they're for — see _episode_conflict.
                "episode_number": r.get("episode_num") or None,
                # And by what the donor wrote — see message_agreement.
                "message":      r.get("message") or "",
                "total_sats":   int(float(r.get("total_sats") or 0)),
                "payment_hash": r.get("payment_hash", ""),
                "show_level":   (r.get("show_level") or "").lower() == "true",
                "method":       r.get("total_sats_method") or "",
            })
    out.sort(key=lambda b: b["settled_ts"])
    return out


# ── the bots' own files: hub, ledger, wall ───────────────────────────────

def load_wall_records(url=WALL_URL, path=None):
    """(served, local): the wall as the site serves it and as the bots wrote
    it. `served` is None when the URL cannot be read, and the caller then
    judges against the local file and says so."""
    served = None
    try:
        import requests
        resp = requests.get(url, headers={"User-Agent": "lb-coverage-audit/1"}, timeout=30)
        resp.raise_for_status()
        data = resp.json()
        served = data if isinstance(data, list) else None
    except Exception as e:
        print(f"  [warn] {url} unreadable ({e}) — judging cards against the local file")
    try:
        local = json.loads(Path(path or WALL_PATH).read_text())
    except Exception:
        local = []
    return served, local if isinstance(local, list) else []


def hidden_hashes(published, excluded=EXCLUDED_EVENT_IDS):
    """Payments hidden on purpose (boost_wall's exclusion list, by note id or
    by `ph:<payment hash>`): no card is the intended state, not a finding.
    The wall's own rule, so the audit and the ledger pass cannot disagree."""
    return boost_wall.hidden_payment_hashes(published, excluded)


def is_boost_shaped(tx):
    """A settled incoming payment that announces itself as a boost, by the
    three shapes the classifier routes on: a keysend boostagram, an
    `rss::payment::boost` BOLT11 memo, the website's leg memo. Deliberately
    ignorant of which show it is for; that is what the ledger and the
    unrouted log are compared against."""
    if tx.get("type") != "incoming" or tx.get("state") != "settled":
        return False
    desc = (tx.get("description") or "").strip()
    bg = tx.get("boostagram") or {}
    return (bg.get("action") == "boost"
            or desc.startswith("rss::payment::boost")
            or bool(LB_WEBSITE_RE.match(desc)))


def unaccounted_age_sec(tx):
    """How long the bots may legitimately still be holding a payment: the
    publisher and the ledger retry a website leg with no kind 30078 for
    WEBSITE_30078_RETRY_SEC and hold an unverified boost for
    FEED_UNVERIFIED_HOLD_SEC. An hour on top for the timers."""
    desc = (tx.get("description") or "").strip()
    hold = WEBSITE_30078_RETRY_SEC if LB_WEBSITE_RE.match(desc) else FEED_UNVERIFIED_HOLD_SEC
    return hold + 3600


def find_unaccounted(txs, ledger_hashes, refused, now, cutoff):
    """Boost-shaped payments in an ingest wallet that nobody booked and
    nobody refused."""
    out = []
    for tx in txs:
        if not is_boost_shaped(tx) or not is_ingest_tx(tx, LB):
            continue
        ts = cov._ts(tx.get("settledAt"))
        if ts is None or ts < cutoff or now - ts < unaccounted_age_sec(tx):
            continue
        ph = tx.get("paymentHash") or ""
        if ph in ledger_hashes or ph in refused:
            continue
        out.append(tx)
    out.sort(key=lambda t: t.get("settledAt") or "")
    return out


def local_findings(ledger, served, local, refused, hidden, now, cutoff, card_age_sec):
    """The four checks that need only the bots' own files. `ledger` is every
    boost row (node_boosts(None)); the windowed checks cut at `cutoff`,
    MISFILED reads the whole ledger because a refusal never expires."""
    judged = served if served is not None else local
    # A record is a card only when the site can draw it. Since the wall holds
    # one record per boost (show note, booster's note alone, or ledger alone),
    # a record the contract's floor rejects is a boost the hosts cannot see.
    undrawable = {r["payment_hash"]: boost_wall.renderable_problem(r)
                  for r in judged if r.get("payment_hash") and boost_wall.renderable_problem(r)}
    card_hashes = {r.get("payment_hash") for r in judged
                   if r.get("payment_hash") and r["payment_hash"] not in undrawable}
    local_hashes = {r.get("payment_hash") for r in local if r.get("payment_hash")}
    ledger_hashes = {b["payment_hash"] for b in ledger}

    no_card, misfiled, unplaced = [], [], []
    for b in ledger:
        ph = b["payment_hash"]
        if ph in refused:
            misfiled.append(b)
        if b["settled_ts"] < cutoff:
            continue
        backfill = b["method"].startswith(BACKFILL_METHOD_PREFIX)
        if (b["source"] not in ("website", "lb_donation") and not backfill
                and not b["episode_number"] and not b["show_level"]):
            unplaced.append(b)
        if (ph not in card_hashes and ph not in hidden
                and now - b["settled_ts"] > card_age_sec):
            if ph in undrawable:
                why = f"its wall record cannot be drawn: {undrawable[ph]}"
            elif backfill:
                why = "backfilled row, no show note was ever published"
            elif served is not None and ph in local_hashes:
                why = "card is in the local wall file, the site does not serve it"
            else:
                why = "no card"
            no_card.append((b, why))

    orphans = []
    for r in judged:
        ph = r.get("payment_hash")
        ts = cov._ts(r.get("settled_at"))
        if ph and ts is not None and ts >= cutoff and ph not in ledger_hashes:
            orphans.append(r)
    return {"no_card": no_card, "misfiled": misfiled,
            "unplaced": unplaced, "orphans": orphans}


def hub_transactions(since_ts):
    """The hub's transactions back to `since_ts`, or None when the hub cannot
    be read (the caller reports the check as not run; it is never a clean
    result). Imports the publisher for its paged fetch."""
    try:
        import local_bitcoiners_boosts as pub
        config = pub.load_config(pub.CREDENTIALS_FILE)
        since = datetime.fromtimestamp(since_ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        return pub.fetch_transactions(config, since)
    except Exception as e:
        print(f"  [warn] Alby Hub unreadable ({type(e).__name__}: {e}) — UNACCOUNTED not checked")
        return None


def relay_boost_notes(since_ts):
    """kind-1 notes on the boost-dense relays carrying LB's feed tag AND payment
    evidence, unioned by event id across relays."""
    filt = {"kinds": [1], "#i": [f"podcast:guid:{cov.LB_FEED_GUID}"],
            "since": int(since_ts), "limit": 500}
    seen = {}
    for relay in BOOST_SCAN_RELAYS:
        try:
            for ev in query_relay(relay, filt) or []:
                tags = ev.get("tags", [])
                has_topic = any(t[0] == "t" and len(t) >= 2 and t[1] in BOOST_TOPIC_TAGS
                                for t in tags)
                has_amount = any(t[0] == "amount" and len(t) >= 2 for t in tags)
                if has_topic or has_amount:
                    seen[ev["id"]] = ev
        except Exception as e:
            print(f"  [warn] {relay}: {e}")
    return seen


def fmt_boost(b):
    return (f"{b['settled_at'][:16]}  {b['source']:<15} {b['app']:<20} "
            f"{b['total_sats']:>8,} sats  {'npub' if b['sender_npub'] else 'anon'}")


def local_report(found, unaccounted, hub_ok, served_ok, days, card_age_hours):
    """(lines, missing, misfiled): the report lines for the bots' own files
    and whether each issue class has anything in it."""
    lines = [f"Ledger, wall and hub: last {days} day(s), cards judged after "
             f"{card_age_hours:g}h" + ("" if served_ok else "  (LOCAL wall file; the site's copy was unreadable)")]
    if found["no_card"]:
        lines.append(f"NO CARD — {len(found['no_card'])} ledger boost(s) with no card on the boost page:")
        for b, why in found["no_card"]:
            ep = f"Ep{b['episode_number']}" if b["episode_number"] else ("show" if b["show_level"] else "no episode")
            lines.append(f"  {fmt_boost(b)}  {ep:<10} {b['payment_hash'][:12]}  {why}")
    if unaccounted:
        lines.append(f"UNACCOUNTED — {len(unaccounted)} boost-shaped payment(s) neither booked nor refused:")
        for tx in unaccounted:
            lines.append(f"  {(tx.get('settledAt') or '')[:16]}  {int(tx.get('amount') or 0) // 1000:>8,} sats (our leg)  "
                         f"{(tx.get('paymentHash') or '')[:12]}  {(tx.get('description') or '')[:60]!r}")
    if not hub_ok:
        lines.append("UNACCOUNTED — NOT CHECKED, the hub could not be read.")
    if found["misfiled"]:
        lines.append(f"MISFILED — {len(found['misfiled'])} ledger row(s) the classifier has refused (any date):")
        for b in found["misfiled"]:
            lines.append(f"  {fmt_boost(b)}  {b['payment_hash'][:12]}")
    if found["unplaced"]:
        lines.append(f"UNPLACED — {len(found['unplaced'])} app boost(s) with no episode and not show-level:")
        for b in found["unplaced"]:
            lines.append(f"  {fmt_boost(b)}  {b['payment_hash'][:12]}  {b['method']}")
    if found["orphans"]:
        lines.append(f"ORPHAN CARD — {len(found['orphans'])} card(s) whose payment has no ledger row:")
        for r in found["orphans"]:
            lines.append(f"  {(r.get('settled_at') or '')[:16]}  {r.get('app') or '?':<20} {r.get('sats') or 0:>8,} sats  "
                         f"{r['payment_hash'][:12]}  note {(r.get('event') or {}).get('id', '')[:12]}")
    missing = bool(found["no_card"] or unaccounted)
    misfiled = bool(found["misfiled"] or found["unplaced"] or found["orphans"])
    if not (missing or misfiled) and hub_ok:
        lines.append("Every booked boost has a card and every boost-shaped payment is accounted for. ✅")
    lines.append("")
    return lines, missing, misfiled


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=3)
    # A boost younger than this is still in flight: the donor's client may not
    # have published yet, and OnlyBoosts indexes on a 5-minute cycle.
    ap.add_argument("--min-age-hours", type=float, default=24)
    # A card normally lands within the publisher's ten minutes, or within the
    # hour when it holds for the donor's own note. Three hours is past both.
    ap.add_argument("--card-age-hours", type=float, default=3)
    ap.add_argument("--local", action="store_true",
                    help="ledger, wall and hub only; skip the relay sweep and OnlyBoosts")
    ap.add_argument("--open-issue", action="store_true")
    ap.add_argument("--dry-issue", action="store_true",
                    help="print what would be filed, file nothing")
    ap.add_argument("--repo-index", default=REPO_INDEX,
                    help="repo for notes OnlyBoosts hasn't indexed")
    ap.add_argument("--repo-bots", default=REPO_BOTS,
                    help="repo for everything the bots own")
    args = ap.parse_args()
    filing = args.open_issue or args.dry_issue
    now = time.time()
    cutoff = now - args.days * 86400

    # ── the bots' own files first: they need no relay and no index ──────
    ledger = node_boosts(None)
    served, local = load_wall_records()
    refused = load_refused_hashes(UNROUTED_FILE)
    try:
        published = json.loads(PUBLISHED_EVENTS.read_text())
    except Exception:
        published = {}
    found = local_findings(ledger, served, local, refused, hidden_hashes(published),
                           now, cutoff, args.card_age_hours * 3600)
    txs = hub_transactions(cutoff)
    unaccounted = (find_unaccounted(txs, {b["payment_hash"] for b in ledger}, refused, now, cutoff)
                   if txs is not None else [])
    lines, missing, misfiled = local_report(found, unaccounted, txs is not None,
                                            served is not None, args.days, args.card_age_hours)

    # ── then Nostr: the relays and the index ────────────────────────────
    rc = 0
    doubles, index_gaps, uncovered = [], [], []
    boosts = [b for b in ledger if b["settled_ts"] >= cutoff]
    if args.local:
        pass
    elif not boosts:
        lines.append("No boosts in window.")
    else:
        since = boosts[0]["settled_ts"] - cov.QUERY_PAD_SEC
        try:
            indexed = cov.fetch_indexed(since)
            # A note made during a song names the song last and is filed
            # under the song's feed, so the show's query misses it.
            song_records = [r for g in song_feeds() for r in cov.fetch_indexed(since, podcast_guid=g)]
        except cov.CoverageUnavailable as e:
            # The local findings above are still printed and filed; the exit
            # code says the Nostr half did not run.
            lines.append(f"[error] OnlyBoosts API unreachable: {e} — Nostr coverage NOT checked")
            indexed, rc = None, 1
        if indexed is not None:
            doubles, index_gaps, uncovered = nostr_findings(boosts, indexed, now, args, lines, song_records)

    report = "\n".join(lines)
    print(report)

    if filing:
        if index_gaps:
            file_issue(args.repo_index, ISSUE_TITLE_GAP, report, args.dry_issue)
        if doubles:
            file_issue(args.repo_bots, ISSUE_TITLE_DOUBLE, report, args.dry_issue)
        if missing or uncovered:
            file_issue(args.repo_bots, ISSUE_TITLE_MISSING, report, args.dry_issue)
        if misfiled:
            file_issue(args.repo_bots, ISSUE_TITLE_MISFILED, report, args.dry_issue)
    return rc


def song_feeds():
    """Every song feed a value time split in the show's feed names (Ep. 040
    on), or [] when the feed cannot be read."""
    import songs
    feed = songs.show_feed(make_cache())
    out = []
    for item in (feed or {}).get("items", {}).values():
        for g in songs.feedmod.song_guids(item):
            if g not in out:
                out.append(g)
    return out


def with_song_records(indexed, song_records, notes):
    """The index's LB boosts plus the records filed under a song whose note
    also names the show (it is among `notes`, the relays' notes under LB's
    guid). Everything else under the song's feed is somebody boosting the song
    itself and is none of ours."""
    have = {r.get("id") for r in indexed}
    extra = []
    for r in song_records or ():
        if r.get("id") in notes and r.get("id") not in have:
            have.add(r.get("id"))
            extra.append(r)
    return list(indexed) + extra


def nostr_findings(boosts, indexed, now, args, lines, song_records=()):
    """The original three: DOUBLE, INDEX GAP, UNCOVERED. Appends its report
    to `lines`."""
    since = boosts[0]["settled_ts"] - cov.QUERY_PAD_SEC
    notes = relay_boost_notes(since)
    indexed = with_song_records(indexed, song_records, notes)
    indexed_ids = {r["id"] for r in indexed}

    old_enough = [b for b in boosts if now - b["settled_ts"] > args.min_age_hours * 3600]

    # Assign notes to payments one-for-one before judging either side. Counting
    # "how many indexed notes could be this boost" independently per boost reads
    # two same-size boosts minutes apart (537 sats at 10:50 and 10:53, each with
    # its own note) as two doubles, because each boost sees both notes. A greedy
    # assignment — strongest signal first, each note consumed once — leaves
    # exactly the real leftovers on both sides:
    #   unmatched payment → UNCOVERED, no note represents it
    #   unmatched note    → DOUBLE, a second note for a payment already covered
    consumed = set()
    uncovered = []
    for b in old_enough:
        match, _ = cov.find_match(indexed, b, b["settled_ts"], consumed)
        if match:
            consumed.add(match["id"])
        else:
            uncovered.append(b)

    doubles = []
    for r in indexed:
        if r["id"] in consumed:
            continue
        # A leftover note only doubles a payment if it looks like one we already
        # covered. Leftovers that match nothing are boosts whose Lightning legs
        # never reached our node — someone else's split, not our problem.
        for b in old_enough:
            if r in cov.all_matches(indexed, b, b["settled_ts"]):
                doubles.append((b, r))
                break

    index_gaps = [ev for ev in notes.values()
                  if ev["id"] not in indexed_ids
                  and now - ev.get("created_at", 0) > args.min_age_hours * 3600]

    lines += [
        f"Nostr: last {args.days} day(s), boosts older than {args.min_age_hours}h",
        f"Node boosts: {len(boosts)} ({len(old_enough)} settled long enough to judge)",
        f"Indexed by OnlyBoosts: {len(indexed)}   Boost notes seen on relays: {len(notes)}",
        "",
    ]
    if doubles:
        lines.append(f"DOUBLE — {len(doubles)} extra indexed note(s) for a payment already covered:")
        for b, m in doubles:
            who = (m.get("client_app") or {}).get("id") or m.get("client") or "?"
            when = datetime.fromtimestamp(m["ts"], timezone.utc).strftime("%F %H:%M")
            lines.append(f"  {fmt_boost(b)}")
            lines.append(f"      extra: {m['id'][:16]}  {m.get('sats')} sats  via {who}  at {when}")
        lines.append("")
    if index_gaps:
        lines.append(f"INDEX GAP — {len(index_gaps)} boost note(s) on relays that OnlyBoosts hasn't indexed:")
        for ev in sorted(index_gaps, key=lambda e: e.get("created_at", 0)):
            when = datetime.fromtimestamp(ev["created_at"], timezone.utc).strftime("%F %H:%M")
            lines.append(f"  {when}  {ev['id'][:16]}  by {ev['pubkey'][:12]}...")
        lines.append("")
    if uncovered:
        lines.append(f"UNCOVERED — {len(uncovered)} boost(s) that never reached Nostr:")
        for b in uncovered:
            lines.append(f"  {fmt_boost(b)}")
        lines.append("")
    if not (doubles or index_gaps or uncovered):
        lines.append("Every boost in the window is represented exactly once. ✅")
    return doubles, index_gaps, uncovered


def _run(cmd):
    p = subprocess.run(cmd, capture_output=True, text=True)
    return p.returncode, p.stdout, p.stderr


def file_issue(repo, title, report, dry=False):
    body = (f"{MARKER}\nOpened automatically by `bots/boost-publisher/coverage_audit.py`\n"
            f"on the Local Bitcoiners bot box. Close it once the finding is resolved —\n"
            f"a still-open issue with this title suppresses the next report.\n\n"
            f"Full audit output, including findings filed under another title:\n\n"
            f"```\n{report}\n```\n")
    if dry:
        print(f"\n[audit] DRY — would file in {repo}:\n  title: {title}\n{body}")
        return

    rc, out, _ = _run(["gh", "issue", "list", "--repo", repo, "--state", "open",
                       "--search", title, "--json", "number,title"])
    if rc == 0:
        try:
            for it in json.loads(out or "[]"):
                if it.get("title") == title:
                    print(f"[audit] {repo} issue #{it['number']} is already open — not filing another")
                    return
        except ValueError:
            pass
    rc, out, err = _run(["gh", "issue", "create", "--repo", repo,
                         "--title", title, "--body", body])
    print(f"[audit] opened {out.strip()}" if rc == 0
          else f"[audit] gh issue create failed for {repo}: {(err or out).strip()}")


if __name__ == "__main__":
    sys.exit(main())
