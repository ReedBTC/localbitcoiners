"""The show's boost notes, read straight off the relays.

Reed, 2026-12-05: detection should lean on "just checking all the Nostr
relays". Until then the publisher asked the OnlyBoosts index whether somebody
had already published a note for a payment, and looked at the relays only as
a last check before a claim. This module turns that around: one sweep per run
for every kind-1 that carries the show's podcast guid, each relay's answer
kept apart from whether it answered at all, and the result handed to the
matchers as records of the same shape the index returns. The index becomes a
second opinion (merge_records), never a requirement.

Why a second query function. collector_common.query_relay returns a list and
nothing else: a refused connection, a relay that never sends EOSE and a relay
with no notes are the same empty list. That is fine for a collector that will
ask again in an hour. It is wrong for a decision that cannot be undone ("no
note exists, so the show's note carries the NIP-73 tags and the amount"), so
query_relay_health reports which of the three it was and sweep_ok turns the
per-relay answers into "may this run rule a note out?".

Nothing here publishes.
"""

import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import websocket

sys.path.insert(0, str(Path(__file__).resolve().parent))
import onlyboosts_coverage as cov  # noqa: E402
from collector_common import verify_raw_event  # noqa: E402
from nostr_utils import hex_to_npub, ONLYBOOSTS_RELAY  # noqa: E402

# A relay page. Asked for explicitly so "the relay returned exactly its
# limit" is recognisable; a full page is followed by an older one.
PAGE_LIMIT = 500
MAX_PAGES = 12

# relay.fountain.fm holds about nine in ten Fountain boost notes and most of
# them live nowhere else (bots/boost-relay-landscape.md), so a sweep it did
# not answer cannot rule a Fountain booster's note out.
REQUIRED_RELAYS = ("wss://relay.fountain.fm",)
MIN_ANSWERING_FRACTION = 0.5
# Asked by every default sweep, and never counted by sweep_ok: a note found
# there counts as any found note does, while the relay being down (one relay on
# a one-core VPS, new on 2026-12-13) can never fail the sweep. OB-back's advice,
# 2026-12-13; it mirrors the OnlyBoosts index, so it rarely holds a note the
# other relays lack.
EXTRA_RELAYS = (ONLYBOOSTS_RELAY,)

OK = "ok"


def _why(e):
    # websocket-client appends the whole response header block to a refused
    # handshake's message; the status line is the part worth printing.
    return str(e).split(" -+-+-")[0][:80]


def query_relay_health(relay, filt, timeout=10, max_wall_seconds=30):
    """(events, status). status is "ok" only when the relay sent EOSE for the
    subscription; anything else ("error: …", "closed: …", "no EOSE in 30s") is
    an unknown answer, whatever events arrived before it."""
    got, status = [], None
    deadline = time.monotonic() + max_wall_seconds
    try:
        ws = websocket.create_connection(relay, timeout=timeout)
    except Exception as e:
        return got, f"error: {_why(e)}"
    try:
        ws.send(json.dumps(["REQ", "rn", filt]))
        while status is None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                status = f"no EOSE in {max_wall_seconds}s"
                break
            ws.settimeout(max(0.1, min(timeout, remaining)))
            try:
                msg = json.loads(ws.recv())
            except websocket.WebSocketTimeoutException:
                status = f"no EOSE in {max_wall_seconds}s"
                break
            if not isinstance(msg, list) or not msg:
                continue
            if msg[0] == "EVENT" and len(msg) >= 3:
                got.append(msg[2])
            elif msg[0] == "EOSE":
                status = OK
            elif msg[0] == "CLOSED":
                status = f"closed: {str(msg[2] if len(msg) > 2 else '')[:80]}"
    except Exception as e:
        status = f"error: {_why(e)}"
    finally:
        try:
            ws.close()
        except Exception:
            pass
    return got, status


def _sweep_one(relay, guid, since, until, query):
    """Every kind-1 on one relay tagged with the show's guid in the window,
    paged backwards while pages come back full. (events, status)."""
    events, upper = {}, until
    for _ in range(MAX_PAGES):
        filt = {"kinds": [1], "#i": [f"podcast:guid:{guid}"], "limit": PAGE_LIMIT}
        if since is not None:
            filt["since"] = int(since)
        if upper is not None:
            filt["until"] = int(upper)
        got, status = query(relay, filt)
        if status != OK:
            return events, status
        new = [e for e in got if isinstance(e, dict) and e.get("id") and e["id"] not in events]
        for e in new:
            events[e["id"]] = e
        if len(got) < PAGE_LIMIT or not new:
            return events, OK
        upper = min(int(e.get("created_at") or 0) for e in got)
    return events, f"more than {MAX_PAGES * PAGE_LIMIT} notes in the window — truncated"


def sweep(guid, since, until=None, relays=None, query=query_relay_health):
    """(events_by_id, health) over `relays` (default: donor_notes.DONOR_RELAYS).
    Events are signature-verified and tagged with the show's guid; `health`
    maps each relay to "ok" or the reason its answer is not one."""
    if relays is None:
        from donor_notes import DONOR_RELAYS
        relays = list(DONOR_RELAYS) + [r for r in EXTRA_RELAYS if r not in DONOR_RELAYS]
    relays = list(relays)
    want = f"podcast:guid:{guid}"
    with ThreadPoolExecutor(max_workers=max(1, len(relays))) as pool:
        results = list(pool.map(lambda r: _sweep_one(r, guid, since, until, query), relays))
    events, health = {}, {}
    for relay, (got, status) in zip(relays, results):
        health[relay] = status
        for eid, ev in got.items():
            if eid in events or ev.get("kind") != 1:
                continue
            if not any(len(t) >= 2 and t[0] == "i" and t[1] == want for t in ev.get("tags") or []):
                continue          # a relay that ignores the tag filter
            if verify_raw_event(ev):
                events[eid] = ev
    return events, health


def sweep_ok(health, required=REQUIRED_RELAYS, min_fraction=MIN_ANSWERING_FRACTION,
             extra=EXTRA_RELAYS):
    """(True, summary) when the sweep can rule a note OUT: every required
    relay answered and at least half the set did. A note that was FOUND counts
    whatever the health; only absence needs this. The `extra` relays are left
    out of the count either way."""
    health = {r: s for r, s in health.items() if r not in extra}
    if not health:
        return False, "no relays asked"
    answered = [r for r, s in health.items() if s == OK]
    down = {r: s for r, s in health.items() if s != OK}
    summary = f"{len(answered)}/{len(health)} relays answered"
    if down:
        summary += " (" + "; ".join(f"{r.split('/')[2]}: {s}" for r, s in down.items()) + ")"
    for r in required:
        if r in health and health[r] != OK:
            return False, f"{r.split('/')[2]} did not answer — {summary}"
    if len(answered) < len(health) * min_fraction:
        return False, f"too few relays answered — {summary}"
    return True, summary


def _item_guid(ev):
    for t in ev.get("tags") or []:
        if len(t) >= 2 and t[0] == "i" and t[1].startswith("podcast:item:guid:"):
            return t[1][len("podcast:item:guid:"):]
    return None


def _client(ev):
    return next((t[1] for t in ev.get("tags") or [] if len(t) >= 2 and t[0] == "client"), None)


def index_record(ev):
    """A relay event in the OnlyBoosts index's record shape, the fields the
    matchers read: id, ts, sats, msg, booster{pk, npub}, episode{guid},
    client_app{id}. `sats` is the note's own claim (amount tag, else the
    first "<n> sats" in its text) and is None for a note that states none: a
    Fountain booster's note is the comment alone, and only the index, which
    reads the zap receipt, knows its amount. The raw event rides along under
    `_event` so a match needs no second fetch."""
    client = _client(ev)
    return {
        "id":      ev.get("id"),
        "ts":      int(ev.get("created_at") or 0),
        "sats":    cov._note_sats(ev),
        "src":     "relay",
        "msg":     ev.get("content") or "",
        "client":  client,
        "client_app": {"id": client, "via": None},
        "booster": {"pk": ev.get("pubkey"), "npub": hex_to_npub(ev.get("pubkey") or "")},
        "episode": {"guid": _item_guid(ev)},
        "_event":  ev,
    }


def merge_records(index_records, events):
    """Index records plus a record for every relay event the index does not
    have. The index's copy wins where both exist (it knows the amount and the
    app); the raw event is attached to it."""
    out, seen = [], set()
    for r in index_records or []:
        rid = r.get("id")
        if rid in seen:
            continue
        seen.add(rid)
        if rid in (events or {}):
            r = dict(r, _event=events[rid])
        out.append(r)
    for eid, ev in (events or {}).items():
        if eid not in seen:
            seen.add(eid)
            out.append(index_record(ev))
    return out


def seed_event_cache(cache, records):
    """Put the raw events the sweep already holds into a formatter cache, so
    donor_notes.donor_from_index_record's fetch_event answers from memory."""
    for r in records or []:
        ev = r.get("_event")
        if ev and ev.get("id"):
            cache["event_by_id"].setdefault(ev["id"], ev)
            cache["event_author"].setdefault(ev["id"], ev.get("pubkey"))
    return cache
