#!/usr/bin/env python3

import sys
import time
import requests
from pathlib import Path
from datetime import datetime, timezone

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "shared"))
from nostr_utils import (
    load_config, publish_to_nostr, build_zap_splits_for_note,
    write_dry_run_event, follow_all, with_header_image, STANDALONE_BOOST_IMAGE,
    npub_to_hex, nsec_to_pubkey_hex, BOOST_SCAN_RELAYS, NOSTR_RELAYS,
)
from collector_common import query_relay
from boost_formatter import (
    build_note_from_tx, load_published_events, save_published_events,
    record_published_event, record_reply_event, published_sessions,
    make_cache, is_dry_run,
    persist_cache, build_podcast_guid_tags, build_boost_claim_tags,
    resolve_item_guid, build_rss_item_index, fetch_event, record_donor_note,
    should_retry_later, cursor_behind_held, load_refused_hashes, refused_this_run, WEBSITE_30078_RETRY_SEC,
)
import lnbits_source
import boost_wall
import onlyboosts_coverage
import donor_notes

# --- Config ---
CREDENTIALS_FILE = Path.home() / ".config/nostr-bots/credentials.env"
STATE_FILE       = Path(__file__).resolve().parent / "last_seen.txt"

DRY_RUN = False

# Should our standalone note CLAIM a boost nobody else published a Nostr note
# for — i.e. carry the payment-evidence tags (t=boost / amount) that make a
# NIP-73 indexer count it? See onlyboosts_coverage for the whole design.
#
# Shipped False on 2026-08-18 as an eyeball-it-first gate (the decision ran and
# printed on every boost, nothing about the notes changed). Flipped the same
# evening: the first live case (a PodcastGuru keysend, 21:44Z) took the right
# path, and every boost published untagged in the meantime is one that never
# reaches onlyboosts.social. While False, a "hold" verdict is not honoured —
# the note ships at once and the boost is never reconsidered.
CLAIM_BOOST_TAGS = True

def load_last_seen():
    if STATE_FILE.exists():
        return STATE_FILE.read_text().strip()
    return None

def save_last_seen(ts):
    STATE_FILE.write_text(ts)

PAGE_LIMIT = 100
MAX_PAGES  = 60   # 6000 txs — a backstop against an unbounded crawl, not a target

def fetch_transactions(config, cutoff):
    """Fetch transactions newer than `cutoff`, paging back until a page's oldest
    settledAt reaches it.

    This used to be a single un-paginated limit=50 call, which silently lost
    boosts: 50 txs is only ~8h of history at normal volume, and the window's
    floor only ever moves forward. Anything that stalls last_seen for longer
    than the window is deep — a crash loop, an Alby 401, a relay hang — drops
    every boost older than the floor *permanently*, because once the loop
    recovers those txs are no longer in the page it fetches. That's how three
    website boosts from 2026-07-09 were lost: a malformed npub crash-looped this
    bot for 3.5 days (fixed in nostr_utils by e3f698e), a stream burst pushed
    the floor past them within hours, and on recovery it simply resumed live.
    Paging to `cutoff` makes a stall delay notes instead of losing them.

    With no cutoff (no state file yet) there's nothing to page back to, so take
    a single page rather than crawling the node's entire history.
    """
    url     = config["ALBY_HUB_URL"]
    token   = config["ALBY_TOKEN"]
    headers = {"Authorization": f"Bearer {token}"}
    out     = []

    for page in range(MAX_PAGES):
        resp = requests.get(
            f"{url}/api/transactions?limit={PAGE_LIMIT}&offset={page * PAGE_LIMIT}",
            headers=headers, timeout=30,
        )
        resp.raise_for_status()
        data = resp.json()
        txs  = data if isinstance(data, list) else data.get("transactions", [])
        if not txs:
            break
        out.extend(txs)
        if not cutoff:
            break
        # Pending txs carry settledAt=null; they'd otherwise sort as the oldest
        # thing on the page and stop the crawl a page in.
        stamps = [t.get("settledAt") for t in txs if t.get("settledAt")]
        if stamps and min(stamps) <= cutoff:
            break
    else:
        print(f"[warn] hit MAX_PAGES ({MAX_PAGES}) still newer than {cutoff} — "
              f"boosts older than that may be missing from this run")

    if len(out) > PAGE_LIMIT:
        print(f"  [backlog] paged back {len(out)} txs to reach {cutoff}")
    return out

def claim_tags(decision, why, info, cache, donor_out=None):
    """Payment-evidence tags for this boost, or [] — and say which, either way.

    Printed on every boost rather than only on a claim: the log is how we know
    the match logic is right before CLAIM_BOOST_TAGS is ever flipped on, and
    afterwards it is the record of why a given note does or doesn't count.

    `donor_out`: when the last-look check vetoes the claim because a donor
    note turned up (indexed since the batch query, or on a relay the index
    has not seen), that note is the boost's donor note and is handed back
    here for the wall.
    """
    if decision != "claim":
        print(f"  [claim] no — {why}")
        return []
    if not CLAIM_BOOST_TAGS:
        print(f"  [claim] WOULD claim ({why}) — CLAIM_BOOST_TAGS is off, publishing untagged")
        return []

    # Last look before an irreversible publish: re-query the index (minutes have
    # passed since the batch query) and sweep the relays for a note nobody
    # indexed. Either one means somebody else's note already represents this
    # boost, and ours must not.
    # The episode is what separates two same-size boosts from one donor, so
    # resolve it before the check rather than leaving the field empty.
    veto = {}
    ok, verdict = onlyboosts_coverage.verify_before_claim(
        {**info,
         "sender_pubkey_hex": npub_to_hex(info.get("sender_npub") or ""),
         "item_guid": resolve_item_guid(info, cache)},
        int(time.time()), relays=BOOST_SCAN_RELAYS, query_relay=query_relay,
        match_out=veto)
    if not ok:
        print(f"  [claim] no — {verdict}")
        if donor_out is not None and not donor_out:
            d = None
            if veto.get("event"):
                d = donor_notes.donor_from_event(veto["event"], info, "relay")
            elif veto.get("record"):
                d = donor_notes.donor_from_index_record(veto["record"], info, veto.get("how"), cache=cache)
            if d:
                donor_out.update(d)
                print(f"  [donor] the veto note is the donor's own ({d['donor_note_id'][:12]}..., {d['donor_match']})")
        return []
    print(f"  [claim] yes — {why}; {verdict}")
    return build_boost_claim_tags(info)


def main():
    config            = load_config(CREDENTIALS_FILE)
    last_seen         = load_last_seen()
    nsec              = config.get("NSEC_LOCAL_BITCOINERS")
    show_pubkey       = nsec_to_pubkey_hex(nsec) if nsec else None
    boost_board       = config.get("LOCAL_BITCOINERS_BOOST_BOARD")
    published_events  = load_published_events()
    cache             = make_cache()
    wall              = boost_wall.load_wall()
    wall_refused      = False
    wall_dirty        = False

    print(f"Polling Alby Hub... (last seen: {last_seen or 'none — processing all'})\n")

    try:
        transactions = fetch_transactions(config, last_seen)
    except Exception as e:
        print(f"[error] Could not reach Alby Hub: {e}")
        return

    # Address boosts (website legs + Fountain) received at reed@localbitcoiners.com
    # carry their identifying comment only in lnbits, not on the node-level tx.
    # Patch the description back from lnbits before classifying, so build_note_from_tx
    # sees "LocalBitcoinersEpNNN" / "rss::payment::boost …" instead of the pay-link
    # memo. Fails safe: unreachable lnbits → {} → no enrichment, never a crash.
    lnbits_comments = lnbits_source.build_comment_map(config)
    lnbits_source.enrich_txs(transactions, lnbits_comments)

    # Pre-filter by settledAt before classifying — keeps stale txs out of the
    # classifier's network lookups (kind 30078 / Fountain comments). Source
    # detection is now the classifier's job inside build_note_from_tx.
    candidates = []
    already    = 0
    for tx in transactions:
        if tx.get("type") != "incoming" or tx.get("state") != "settled":
            continue
        if last_seen and tx.get("settledAt", "") <= last_seen:
            continue
        # published_events is the dedupe gate, not just a record for topboosts.
        # last_seen alone can't be one: it's a single high-water mark, so it only
        # answers "is this newer than the last boost we published", which breaks
        # the moment it moves backwards or lags — a rewind to recover a backlog
        # would republish every boost above it. Keying on payment_hash makes a
        # re-fetch idempotent, so paging back over already-published txs (which
        # fetch_transactions now does by design) is a no-op instead of a
        # duplicate storm.
        if tx.get("paymentHash") in published_events:
            already += 1
            continue
        candidates.append(tx)

    if already:
        print(f"  [dedupe] skipped {already} tx(s) already in published_events\n")

    if not candidates:
        print("No new transactions to consider.")
        return

    candidates.sort(key=lambda t: t.get("settledAt", ""))

    # Pre-flight: the classifier's feed gate and episode lookups all hang off
    # the LB RSS. If it can't be fetched the box's network is degraded (DNS
    # flap, 2026-08-19: two Chad & Reed boosts were published as LB because
    # RSS + fountain.fm were both unreachable and the gate accepts on
    # uncertainty). Publishing is irreversible, so don't classify blind —
    # leave last_seen where it is and let the next tick retry.
    build_rss_item_index(cache)
    if cache.get("rss_index_failed"):
        print("[abort] LB RSS unreachable — network degraded; publishing nothing "
              "this run (will retry next poll)")
        return

    # Which of these boosts already have somebody else's note on Nostr? One API
    # call for the whole batch, paged back past the oldest candidate. `None`
    # means we couldn't tell (outage) — decide() then holds rather than
    # claiming, so an OnlyBoosts hiccup can never produce a duplicate.
    oldest_ts = onlyboosts_coverage._ts(candidates[0].get("settledAt", ""))
    try:
        indexed = onlyboosts_coverage.fetch_indexed(
            (oldest_ts or int(time.time())) - onlyboosts_coverage.QUERY_PAD_SEC)
        print(f"  [coverage] OnlyBoosts has {len(indexed)} LB boost(s) indexed in this window\n")
    except onlyboosts_coverage.CoverageUnavailable as e:
        indexed = None
        print(f"  [coverage] OnlyBoosts API unreachable ({e}) — no boost will be claimed this run\n")
    claimed_matches = set()   # indexed ids already spoken for by an earlier boost

    npubs_to_follow = []  # batched after the loop into a single kind-3 update

    newest_ts  = last_seen
    seen_ts    = []   # every settledAt newest_ts advanced to this run
    held_ts    = []   # settledAt of payments left for the next poll (see [retry])
    boost_count = 0

    # Payments a past run of either bot positively refused (another show,
    # another wallet). Never asked about again: asking the newest one again on
    # every poll is how a single failed page read could turn "another show"
    # into "could not tell". See load_refused_hashes.
    refused = load_refused_hashes()

    for tx in candidates:
        tx_hash = tx.get("paymentHash", "") or ""
        if tx_hash and tx_hash in refused:
            newest_ts = tx.get("settledAt", newest_ts)
            seen_ts.append(newest_ts)
            continue
        result = build_note_from_tx(tx, cache=cache)
        if not result:
            # Not a boost (or it's a stream — streams belong to weekly-recap).
            # Don't advance newest_ts here; we want last_seen to track the most
            # recent *boost* we've processed, mirroring the prior behavior.
            #
            # One case is not "not a boost": the classifier could not finish
            # (a website leg whose kind 30078 no relay returns yet). The rest
            # of the batch still publishes, and last_seen is kept behind this
            # payment so the next poll asks again; published_events is the
            # dedupe, so the stretch walked twice publishes nothing twice.
            if should_retry_later(cache, tx.get("paymentHash", ""),
                                  tx.get("settledAt", ""), WEBSITE_30078_RETRY_SEC):
                held_ts.append(tx.get("settledAt", ""))
                print(f"[retry] {tx.get('paymentHash', '')[:12]}... — "
                      f"{cache['retry_later'][tx.get('paymentHash', '')]}; "
                      f"last_seen stays behind it and the next poll asks again")
            elif refused_this_run(cache, tx_hash):
                # A refusal is final, so last_seen moves past it as it does
                # past a published boost.
                newest_ts = tx.get("settledAt", newest_ts)
                seen_ts.append(newest_ts)
            continue

        info = result["info"]

        # A website boost settles one leg per recipient, and since 2026-09 two
        # of those legs can land on this hub (the host leg and the lb_v4v
        # sub-wallet). The wallet gate in classify_lb_tx keeps the second leg
        # out of this loop; this is the backstop for the day that gate is
        # loosened — every leg shares the parent's boost_session, and one
        # session gets one note. The sibling is recorded under its own hash,
        # pointing at the note already published, so it is never retried.
        sess = info.get("boost_session")
        if sess:
            parent = published_sessions(published_events).get(sess)
            if parent:
                ph = info.get("payment_hash", "")
                print(f"[dedupe] {ph[:12]}... is another leg of boost_session "
                      f"{sess[:12]}... (note already published for leg {parent[:12]}...) "
                      f"— recorded, not published")
                if not is_dry_run(DRY_RUN, info["source"]):
                    record_published_event(published_events, ph,
                                           published_events[parent]["event_id"],
                                           tx.get("settledAt", "") or "",
                                           boost_session=sess, sibling_of=parent)
                    save_published_events(published_events)
                continue

        # A keysend boost with no Fountain episode id publishes like any other
        # (2026-12-03). It used to be skipped here as a livestream boost "for a
        # backfill script", which never existed: the next published boost moved
        # last_seen past it and it was gone, with one journal line to show for
        # it (Reed's own Ep. 015 boost and a 333-sat BoostMeBitch boost on
        # 2026-12-02). The feed gate has already said the boost is ours, and
        # since the Podhome feed carries no Fountain ids, "no id" is the normal
        # state of a new episode until its first Fountain boost: the note takes
        # its 🎙️ title from the boostagram and its 🔗 from the episode number.
        if info["source"] == "keysend" and not info.get("episode_id"):
            ph = info.get("payment_hash", "")
            print(f"  [info] keysend boost {ph[:12]}... has no Fountain episode id — "
                  f"publishing with what the boostagram carries "
                  f"({info.get('episode_title') or '<no title>'})")

        # Defer a fresh fountain_boost whose donor comment isn't on Fountain
        # yet. The classifier sets fountain_comment_pending when the donor left
        # a BOLT11 memo but lookup_fountain_sender found no matching Fountain
        # comment this poll — almost always a propagation race: the comment was
        # posted seconds before our poll and Fountain's API hadn't indexed it.
        # Without the comment we have no sender npub and only the (often
        # truncated) BOLT11 memo.
        #
        # last_seen is a single high-water-mark, so we can't advance past a
        # newer boost while leaving this one behind for retry — and a deferred
        # boost re-published next run would duplicate (dedup is last_seen, not
        # published_events). So we BREAK: this boost and everything after it in
        # the batch wait for the next poll (~10 min), which re-runs them in
        # settledAt order once Fountain has had time to index.
        #
        # Bounded by tx age: once the boost is >10 min old the classifier's
        # condition still flags it, but we stop deferring and let it publish
        # with whatever we have, so a comment that never appears can't block
        # the queue forever.
        if info["source"] == "fountain_boost" and info.get("fountain_comment_pending"):
            settled_iso = tx.get("settledAt", "") or ""
            try:
                age_sec = (datetime.now(timezone.utc)
                           - datetime.fromisoformat(settled_iso.replace("Z", "+00:00"))
                          ).total_seconds()
            except Exception:
                age_sec = 99999  # unparseable → don't defer
            if age_sec < 600:
                ph = info.get("payment_hash", "")
                print(f"[defer] fountain_boost {ph[:12]}... — donor comment not on "
                      f"Fountain yet ({int(age_sec)}s old). Holding this boost and the "
                      f"rest of this batch for the next poll.")
                break

        # Defer a Fountain boost whose episode isn't in the LB RSS AND whose
        # fountain.fm page couldn't be read to confirm the show. The classifier
        # accepts on uncertainty and a misfiled note is irreversible, so BREAK
        # and retry next poll, by which time the page answers 'lb' or 'other'
        # (sats-log holds its row the same day, see hold_reason there; it
        # booked at once until 2026-12-03). Bounded at 24h so a page that
        # never loads (deleted episode) can't block the queue forever; past
        # that it publishes with the [review] line still in the log.
        # A Castamatic item the LB feed does not list (yet) waits with no
        # deadline here; the classifier refuses it once it is a day old.
        if info.get("item_unplaced"):
            ph = info.get("payment_hash", "")
            print(f"[defer] Castamatic boost {ph[:12]}... — episode not in the LB feed yet. "
                  f"Holding this boost and the rest of this batch for the next poll.")
            break

        if info["source"] == "fountain_boost" and info.get("feed_unverified"):
            settled_iso = tx.get("settledAt", "") or ""
            try:
                age_sec = (datetime.now(timezone.utc)
                           - datetime.fromisoformat(settled_iso.replace("Z", "+00:00"))
                          ).total_seconds()
            except Exception:
                age_sec = 99999999
            if age_sec < 86400:
                ph = info.get("payment_hash", "")
                print(f"[defer] {info.get('app_name') or 'Fountain'} boost {ph[:12]}... — not a "
                      f"known LB episode and its page did not confirm the show "
                      f"({int(age_sec)}s old). "
                      f"Holding this boost and the rest of this batch for the next poll.")
                break

        # ob-boost-flow (2026-08-25): the website can now sign the donor's
        # share note WITH THE SHOW KEY ITSELF (/api/sign-boost) — same text and
        # tags as our standalone note, published by the donor's browser minutes
        # before we poll. Publishing our own standalone next to it would put
        # the same boost on the show npub twice (~3 min apart — the exact
        # duplicate pairs seen 2026-08-24/25). The receipt's
        # share_status=published can't distinguish that from a donor-signed
        # note (the pre-existing flow, where our untagged standalone should
        # still publish), so resolve the share note's AUTHOR on the relays.
        # The donor's OWN note for this boost, when one exists — what the
        # boost wall shows in place of ours since 2026-10-17 (donor_notes.py).
        # Filled by whichever path finds it: the receipt's share note below
        # (donor-signed), decide()'s index match, or claim_tags' veto.
        donor = {}
        site_signed_note_id = None
        if ((info.get("share_status") or "").strip().lower() == "published"
                and info.get("share_note_id") and show_pubkey):
            share_ev = fetch_event(info["share_note_id"], NOSTR_RELAYS, cache=cache)
            author = (share_ev or {}).get("pubkey") or None
            if author == show_pubkey:
                site_signed_note_id = info["share_note_id"]
                print(f"  [site-signed] share note {site_signed_note_id[:12]}... was "
                      f"signed by the show key — it IS the standalone; ours is skipped")
            elif author is None:
                # No relay returned the note. Almost always propagation lag or
                # a relay flap, so defer (break — last_seen is a single
                # high-water mark, see the defers above) and retry next poll.
                # Bounded at 1h: past that, treat the receipt's word as good
                # enough and skip our standalone anyway — a possible duplicate
                # from the show npub is irreversible, while a skipped untagged
                # standalone still leaves the boost fully represented (donor's
                # note + our board reply + the wall).
                settled_iso = tx.get("settledAt", "") or ""
                try:
                    age_sec = (datetime.now(timezone.utc)
                               - datetime.fromisoformat(settled_iso.replace("Z", "+00:00"))
                              ).total_seconds()
                except Exception:
                    age_sec = 99999999
                if age_sec < 3600:
                    ph = info.get("payment_hash", "")
                    print(f"[defer] website boost {ph[:12]}... — receipt says a share "
                          f"note was published ({info['share_note_id'][:12]}...) but no "
                          f"relay returns it yet ({int(age_sec)}s old); can't tell if "
                          f"it's site-signed. Holding this boost and the rest of this "
                          f"batch for the next poll.")
                    break
                site_signed_note_id = info["share_note_id"]
                print(f"  [warn] share note {info['share_note_id'][:12]}... unfetchable "
                      f"for over an hour — trusting the receipt and skipping our "
                      f"standalone (reply still publishes) to rule out a show-npub duplicate")
            else:
                # Donor-signed: the pre-existing flow, our untagged standalone
                # still publishes — and this IS the donor's note for the wall.
                d = donor_notes.donor_from_event(share_ev, info, "receipt")
                if d:
                    donor.update(d)
                    print(f"  [donor] share note {d['donor_note_id'][:12]}... is the donor's own")
                else:
                    print(f"  [donor] share note {info['share_note_id'][:12]}... is not by the "
                          f"ledger's npub — not shown as the donor's note")

        # Claim decision. "skip" → publish the note exactly as we always have.
        # "claim" → add the payment-evidence tags to the STANDALONE note only.
        # "hold" → publish nothing yet; the donor's own note may still land.
        matched = {}
        decision, why = onlyboosts_coverage.decide(
            info, indexed, int(time.time()), claimed_matches, match_out=matched)
        if decision == "skip" and matched.get("record") and not donor:
            d = donor_notes.donor_from_index_record(
                matched["record"], info, matched.get("how"), cache=cache, records=indexed)
            if d:
                donor.update(d)
                print(f"  [donor] indexed note {d['donor_note_id'][:12]}... is the donor's own "
                      f"({d['donor_match']}{'' if d.get('donor_event') else ', event not fetched yet'})")
            else:
                print(f"  [donor] indexed note {matched['record']['id'][:12]}... is not "
                      f"attributable as the donor's own ({matched.get('how')})")
        if decision == "hold":
            ph = info.get("payment_hash", "")
            if CLAIM_BOOST_TAGS:
                print(f"[hold] {ph[:12]}... {info['total_sats']:,} sats — {why}. "
                      f"Holding this boost and the rest of this batch for the next poll.")
                break
            print(f"[would hold] {ph[:12]}... — {why} (CLAIM_BOOST_TAGS off; publishing as usual)")

        boost_count += 1
        note             = result["note_text"]
        npub             = result["sender_npub"]
        payment_hash     = result["payment_hash"]
        settled_at       = tx.get("settledAt", "")
        sender_display   = f"nostr:{npub}" if npub else None
        effective_dryrun = is_dry_run(DRY_RUN, info["source"])

        if npub:
            # Auto-follow only Fountain senders historically; the website-boost
            # sender tag also resolves to a real npub the user has chosen to
            # attach, so it's reasonable to follow them too. Anonymous (no npub)
            # boosts have nothing to follow.
            npubs_to_follow.append(npub)

        print("─" * 50)
        print(note)
        print(f"  [source: {info['source']} | hash: {payment_hash[:16]}...]")
        print(f"  [sender: {sender_display or 'anonymous'}]")
        if effective_dryrun and not DRY_RUN:
            print("  [website-dry-run gate active — this note will not publish]")
        print()

        if nsec and not effective_dryrun and site_signed_note_id:
            # The site-signed note IS this boost's standalone — same text,
            # same guid/claim tags, same author — so record it under the
            # payment hash (the dedupe gate + what topboosts embeds) and
            # publish only the board reply, which the site's flow doesn't post.
            standalone_id = site_signed_note_id
            record_published_event(published_events, payment_hash, standalone_id, settled_at,
                                       boost_session=info.get("boost_session"))
            if donor:
                record_donor_note(published_events, payment_hash, donor["donor_note_id"],
                                  donor["donor_match"], donor.get("donor_pubkey"))
            save_published_events(published_events)

            if boost_board:
                print("  Publishing reply to boost board (standalone is the site-signed note)...")
                zap_tags = build_zap_splits_for_note(note, nsec)
                reply_ev = publish_to_nostr(note, nsec, reply_to_event_id=boost_board,
                                            extra_tags=zap_tags, return_event=True)
                if reply_ev:
                    record_reply_event(published_events, payment_hash, reply_ev["id"])
                    save_published_events(published_events)
                    boost_wall.upsert(wall, boost_wall.build_record(
                        reply_ev, info=info, standalone_id=standalone_id, donor=donor or None))
                    wall_dirty = True
        elif nsec and not effective_dryrun:
            print("  Building zap splits...")
            zap_tags = build_zap_splits_for_note(note, nsec)
            if zap_tags:
                print(f"  Zap split: {len(zap_tags)} recipients")

            # NIP-73 podcast GUID tags (feed always, episode item GUID when
            # known) — on the STANDALONE note ONLY. The boost-board reply is
            # identical text from the same npub, so tagging it too would make
            # a GUID-aware client surface every boost twice; the reply stays
            # discoverable through the thread instead. The claim tags below are
            # subject to the same rule for the same reason, and more sharply:
            # they are what makes an indexer COUNT the note, so a tagged reply
            # would double the sats credited to the boost.
            # Passing the cache lets build_podcast_guid_tags resolve an episode
            # guid for sources that only know an episode NUMBER (Fountain,
            # Tardbox) — a strictly better tag, but a change to a published note,
            # so it rides the same gate as the claim rather than landing on its
            # own. Flag off → byte-identical to what this bot published before.
            all_tags = zap_tags + build_podcast_guid_tags(info, cache if CLAIM_BOOST_TAGS else None)
            all_tags += claim_tags(decision, why, info, cache, donor_out=donor)

            print("  Publishing standalone note...")
            # Banner image on the STANDALONE note only; the board reply below
            # stays plain text (it's the same text from the same npub, and the
            # megathread/website render it without the header).
            standalone_id = publish_to_nostr(with_header_image(note, STANDALONE_BOOST_IMAGE), nsec, extra_tags=all_tags)
            if not standalone_id:
                # The publish raised before any relay was tried (no outbox, a
                # signing error). Nothing went out and nothing is recorded, so
                # stop here with last_seen behind this boost; advancing past it
                # would drop it for good.
                print(f"[retry] {payment_hash[:12]}... — the standalone note was not "
                      f"published; holding this boost and the rest of this batch "
                      f"for the next poll.")
                break
            if standalone_id:
                record_published_event(published_events, payment_hash, standalone_id, settled_at,
                                       boost_session=info.get("boost_session"))
                if donor:
                    record_donor_note(published_events, payment_hash, donor["donor_note_id"],
                                      donor["donor_match"], donor.get("donor_pubkey"))
                # Persist per-boost, not once at the end of the run. The note is
                # already irreversibly on the relays by this line, so the record
                # of it has to survive anything that happens to the rest of the
                # batch: an exception on a later boost would otherwise roll back
                # both this record and last_seen, and republish this note as a
                # duplicate on the next tick.
                save_published_events(published_events)

            if boost_board:
                print("  Publishing reply to boost board...")
                # The REPLY (not the standalone note) is what the website's
                # mega-thread renders, so this is the event boost_wall.json
                # carries — hence return_event=True.
                reply_ev = publish_to_nostr(note, nsec, reply_to_event_id=boost_board,
                                            extra_tags=zap_tags, return_event=True)
                if reply_ev:
                    record_reply_event(published_events, payment_hash, reply_ev["id"])
                    save_published_events(published_events)
                    boost_wall.upsert(wall, boost_wall.build_record(
                        reply_ev, info=info, standalone_id=standalone_id, donor=donor or None))
                    wall_dirty = True
        elif effective_dryrun and nsec:
            print("  Building zap splits...")
            zap_tags = build_zap_splits_for_note(note, nsec)
            suffix   = payment_hash[:12] or None
            if site_signed_note_id:
                standalone_id = site_signed_note_id
                print(f"  [dry-run] standalone skipped — site-signed note "
                      f"{site_signed_note_id[:12]}... already is the standalone")
            else:
                all_tags = (zap_tags
                            + build_podcast_guid_tags(info, cache if CLAIM_BOOST_TAGS else None)
                            + claim_tags(decision, why, info, cache, donor_out=donor))
                path, standalone_id = write_dry_run_event(
                    with_header_image(note, STANDALONE_BOOST_IMAGE), nsec, prefix="boosts", extra_tags=all_tags, suffix=suffix,
                )
                print(f"  [dry-run] standalone → {path}")
            if donor:
                print(f"  [dry-run] wall record would carry donor note "
                      f"{donor['donor_note_id'][:12]}... ({donor['donor_match']})")
            # Deliberately NOT recording standalone_id to published_events in
            # dry-run: the preview id wouldn't exist on real relays, and
            # persisting it would corrupt future production runs.
            if boost_board:
                # Reply omits the NIP-73 guid tags — see the live path above.
                path, _ = write_dry_run_event(
                    note, nsec, prefix="boosts-reply",
                    extra_tags=zap_tags, reply_to_event_id=boost_board, suffix=suffix,
                )
                print(f"  [dry-run] boost-board reply → {path}")
        else:
            print("  [warn] No NSEC_LOCAL_BITCOINERS in config — skipping publish")

        newest_ts = tx.get("settledAt", newest_ts)
        seen_ts.append(newest_ts)

    if boost_count == 0:
        print("No new boosts found.")

    newest_ts = cursor_behind_held(newest_ts, seen_ts, held_ts, last_seen)
    if newest_ts and newest_ts != last_seen:
        save_last_seen(newest_ts)
        print(f"\nState updated → {newest_ts}")

    if not DRY_RUN:
        save_published_events(published_events)

    persist_cache(cache)

    # What this run refused. sats-log keeps the durable copy (unrouted.csv);
    # here it is so a "where did that boost go?" question can be answered from
    # the publisher's own journal.
    unrouted = cache.get("unrouted") or []
    if unrouted:
        print(f"\n─── Unrouted this run (not ours; sats-log records these) ───")
        for u in unrouted:
            print(f"  {u['settled_at']} {u['payment_hash'][:12]}... {u['our_sats']:,} sats  "
                  f"{u['path']:13s} {(u['feed'] or u['feed_title'] or '?'):24s} {u['reason']}")

    # Boost wall: one write + one push per run, not per boost. The file is the
    # whole thread (~500 KB), so a batch of 5 boosts shouldn't mean 5 rsyncs.
    # A push failure is logged inside push_file_to_vps, never fatal — the local
    # file is still correct and the next run (or a reconcile) re-pushes it.
    if wall_dirty and not DRY_RUN:
        print(f"\n─── Boost wall ───")
        try:
            count, size, pe_dirty = boost_wall.save_wall_settled(wall, published_events)
        except boost_wall.WallInvariantError as e:
            # The file stays as it was; the daily build rebuilds this run's
            # records from published_events.json.
            wall_refused = True
            print(f"  [error] {e}")
        else:
            if pe_dirty:
                save_published_events(published_events)
            print(f"  wrote {count} records ({size / 1024:.0f} KB) → data/{boost_wall.WALL_FILE}")
            boost_wall.push_wall(config)

    # Auto-follow any senders we identified this run who we're not already following.
    if nsec and npubs_to_follow:
        print(f"\n─── Follow-list update ───")
        print(f"  Senders this run: {len(npubs_to_follow)} ({len(set(npubs_to_follow))} unique)")
        follow_all(npubs_to_follow, nsec, dry_run=DRY_RUN)

    if wall_refused:
        sys.exit(1)     # raises the unit's OnFailure alert

if __name__ == "__main__":
    main()
