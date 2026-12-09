"""Has somebody else's note for this boost already been published?

OB Boostbot publishes only the boosts nobody else did (Reed, 2026-11-22: "the
ones that people don't share"), so "skip" here means publish nothing at all.

Ported from Local Bitcoiners' bots/shared/onlyboosts_coverage.py at 9ed7fc1,
where the reasoning lives in full; LB keeps its own copy (LB-back's call,
2026-11-22). The rule is the same: publish untagged when another note covers
the boost, claim (add the payment evidence) only when nothing does, and hold
when it is too early to tell. Every uncertain path resolves toward not
claiming, because a wrong claim counts a donor's sats twice and cannot be
unpublished.

What differs from LB's copy, and why:

  * Nothing is a module constant. The show's guid, its pubkey and the extra
    guids to search all arrive in `scope`, and reach every query, the last-look
    re-check and the relay sweep included. LB's re-check silently fell back to
    LB's guid and pubkey.
  * A boost made during a song can be filed under the SONG. A donor's app may
    tag its note with the remote item, and the indexer files a note by its
    tags, so a search under the show's guid alone would miss it and we would
    claim a boost already counted. `scope["guids"]` is the show plus the feed
    of the song playing at THIS boost, never every song in the episode: an
    artist's feed takes boosts from all over the network, and a wider search
    is a longer page that can truncate (LB-back's review, 2026-11-22).
  * A truncated answer is an unknown answer. An index page cap or a relay
    limit that is reached raises or vetoes; it is never read as "nothing".
  * Episodes are compared by guid only. LB also compared "Ep N" read out of
    titles; Social Hour titles are not numbered that way, and a number read
    out of a song title would call one boost two.
  * No website receipt short-circuit. That is LB's own site.
  * Our own key IS evidence. OB Boostbot also signs the site's boosts at the
    edge (/api/sign-boost), and that note is the payment's note; LB excluded
    its own key, which here would publish a second note for every site boost
    that pays onlyboosts@getalby.com. The box bot's own notes are kept out of
    the way by its payment-hash state, not by their author: `scope["own_ids"]`
    holds the event ids it published for OTHER payments (state_published.json
    plus this run's), and neither the index nor the relays may offer one as
    the note for a boost being decided. Without it, two listeners' same-size
    boosts to one episode within the match window, either message blank or
    under MIN_MESSAGE_MATCH_CHARS, read as one: the first one's claim matched
    the second on the `sats` tier, in the index or at the last look, and the
    second never got a note (LB-back's probe, 2026-12-05). A site-signed note
    is never in that file, so it still counts.
"""
import json
import re
import urllib.error
import urllib.parse
import urllib.request

from boostagram import settled_ts as _ts

API_URL = "https://onlyboosts.social/api/v1/boosts"
MATCH_WINDOW_SEC = 900                 # ±15 min
MIN_MESSAGE_MATCH_CHARS = 12
_NO_MESSAGE = {"", "undefined"}
# Five minutes either way (Reed, 2026-12-02). Measured that day on the Social
# Hour: of 62 payments to this wallet, the 23 with a donor's own note had it
# signed 34 s after settlement at most, median 6 s. The wait covers our own
# index (the collector's 2-minute tick plus its D1 push), not Nostr; the last
# look at the relays before a claim covers the rest. The 20 min / 1 h this
# replaced were inherited from LB's publisher, sized for a 5-minute collector.
# Under MATCH_WINDOW_SEC, so the bot's own notes also match their payment.
HOLD_WINDOW_SEC = 300
HOLD_WINDOW_IDENTIFIED_SEC = 300
QUERY_PAD_SEC = 1800
# How long a boost whose last look could not be made is asked again before it
# is published untagged (for readers, never counted). A claim is worth an
# outage's wait; a boost left unpublished forever is not.
LAST_LOOK_RETRY_SEC = 3600
RELAY_LIMIT = 500
PAGE_LIMIT = 100
MAX_PAGES = 5
_EVIDENCE_TOPIC_TAGS = {"boost", "boostagram", "value4value"}


class CoverageUnavailable(Exception):
    """Unknown, never 'nobody published one'."""


def _norm_message(s):
    if not s:
        return ""
    s = str(s).replace("\\r", " ").replace("\\n", " ")
    s = " ".join(s.split()).casefold()
    if s in _NO_MESSAGE or len(s) < MIN_MESSAGE_MATCH_CHARS:
        return ""
    return s


# A mention reaches the two sides in different clothes. The signed note has
# `nostr:npub1…`; the payment's copy (a BoostMeBuddy or BoostMeBitch
# boostagram) keeps what the donor saw on screen, "@Business Cat". Lifted
# as it stands from LB's onlyboosts_coverage.py (LB-back, 2026-12-05), where
# an "@Name" boost read as a positive disagreement with the donor's own note
# and was claimed a second time (LB, 2026-10-29).
MENTION_RE = r"nostr:n(?:pub|profile)1[02-9ac-hj-np-z]+"
MAX_MENTIONS = 6
MAX_NAME_WORDS = 5      # a display name as BoostMeBuddy prints it after "@"


def mention_containment(a, b):
    """`a` (the payment's message) appears in `b` (the note) once each "@Name"
    in `a` is allowed to stand for a `nostr:` mention in `b`. Both arguments
    are already normalised (whitespace collapsed, casefolded). The name after
    an "@" is one to five words and the text after the name must follow the
    mention. A changed word right after a name reads as part of the name, so
    this is corroboration beside the other signals, never proof on its own."""
    parts = a.split("@")
    if len(parts) < 2 or len(parts) - 1 > MAX_MENTIONS:
        return False
    pattern = re.escape(parts[0])
    for g in parts[1:]:
        words = g.split(" ")
        rests = []
        for k in range(1, min(len(words), MAX_NAME_WORDS) + 1):
            rest = " ".join(words[k:])
            rests.append(re.escape(" " + rest) if rest else "")
        pattern += MENTION_RE + "(?:" + "|".join(rests) + ")"
    return re.search(pattern, b) is not None


def message_agreement(payment_message, note_text):
    """True / False when both sides carry a usable message, None otherwise.
    The mention form last: an "@Name" in the payment agrees with a `nostr:`
    mention in the note."""
    a, b = _norm_message(payment_message), _norm_message(note_text)
    if not a or not b:
        return None
    return a in b or b in a or mention_containment(a, b)


def _get(url, timeout):
    req = urllib.request.Request(url, headers={
        "Accept": "application/json",
        "User-Agent": "onlyboosts-socialhour (+https://onlyboosts.social)",
    })
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def fetch_indexed(since_ts, guids, timeout=20, get=_get):
    """Every indexed boost under any of `guids` since `since_ts`, de-duplicated."""
    seen, records = set(), []
    try:
        for guid in guids:
            cursor = None
            for _ in range(MAX_PAGES):
                params = {"podcast": guid, "since": str(int(since_ts)), "limit": str(PAGE_LIMIT)}
                if cursor:
                    params["cursor"] = cursor
                data = get(f"{API_URL}?{urllib.parse.urlencode(params)}", timeout)
                batch = data.get("boosts") or []
                for r in batch:
                    if r.get("id") not in seen:
                        seen.add(r.get("id"))
                        records.append(r)
                cursor = data.get("next_cursor")
                if not cursor or not batch:
                    break
            else:
                raise CoverageUnavailable(
                    f"{guid}: more than {MAX_PAGES * PAGE_LIMIT} boosts in the window — truncated")
    except (urllib.error.URLError, TimeoutError, ValueError, OSError) as e:
        raise CoverageUnavailable(str(e)) from e
    return records


def _episode_conflict(record_item_guid, info):
    """True only when the note POSITIVELY names an item this boost was not for.
    `info["item_guids"]` holds the episode and, during a song, the song."""
    mine = info.get("item_guids") or set()
    return bool(record_item_guid and mine and record_item_guid not in mine)


def _sats_far(a, b):
    """Two figures for one payment that cannot be the same boost: both known
    and apart by more than a sat and 3% (the collector's dedupe tolerance)."""
    if a is None or b is None:
        return False
    return abs(a - b) > max(1, 0.03 * max(a, b))


def _reserved_for_another(scope, info, npub, pk, ts):
    """A note signed by a booster whom another payment in this run names,
    inside that payment's match window, belongs to that booster's payments
    only. Without it an anonymous payment with the same message took a named
    booster's note on the `message` tier, and the named one, finding nothing,
    was claimed (LB-back's replay, Ep. 015, 2026-11-09: "#freesamourai").
    `scope["reserved"]` is [{"npub", "pk", "settled"}] for every identified
    boost the run read, held ones included, so it holds across the hold."""
    mine_npub, mine_pk = info.get("sender_npub"), info.get("sender_pubkey_hex")
    try:
        ts = int(ts or 0)
    except (TypeError, ValueError):
        return False
    for r in scope.get("reserved") or ():
        if not ((npub and r.get("npub") == npub) or (pk and r.get("pk") == pk)):
            continue
        if (mine_npub and r.get("npub") == mine_npub) or (mine_pk and r.get("pk") == mine_pk):
            continue                      # the booster's own payment: never barred
        if abs(ts - r["settled"]) <= MATCH_WINDOW_SEC:
            return True
    return False


def _record_item(r):
    return ((r.get("episode") or {}).get("guid")) or None


def find_match(records, info, settled, scope, consumed=None):
    """(record, tier) for the indexed note that represents this payment, or
    (None, None). Tiers strongest first: npub, sats+message, message, sats.

    `consumed` lives for one run. A later boost can take a record that belonged
    to an earlier boost held this run; next run the held one may match it again
    and skip too. That is a missed claim, the safe direction (LB-back)."""
    consumed = consumed if consumed is not None else set()
    npub = info.get("sender_npub")
    total_sats = info.get("total_sats") if info.get("amount_verified") else None
    message = info.get("message")
    own = scope.get("show_pubkey")
    own_ids = scope.get("own_ids") or ()

    def _candidates():
        for r in records:
            if r.get("id") in consumed or r.get("id") in own_ids:
                continue
            booster = r.get("booster") or {}
            if own and booster.get("pk") == own:
                continue
            try:
                if abs(int(r.get("ts") or 0) - settled) > MATCH_WINDOW_SEC:
                    continue
            except (TypeError, ValueError):
                continue
            if _episode_conflict(_record_item(r), info):
                continue
            if _reserved_for_another(scope, info, booster.get("npub"), booster.get("pk"), r.get("ts")):
                continue
            yield r, booster, message_agreement(message, r.get("msg"))

    if npub:
        mine = [(r, a) for r, b, a in _candidates() if b.get("npub") == npub]
        for r, agree in mine:
            if agree:
                return r, "npub+message"
        for r, agree in mine:
            # Without agreeing words the figure must not contradict: a
            # booster's 500 with a comment took their own 2,000-sat note with
            # none, and the 2,000 was claimed (LB-back's replay, Ep. 031).
            if agree is False:
                if r.get("sats") == total_sats:
                    return r, "npub"
            elif not _sats_far(r.get("sats"), total_sats):
                return r, "npub"
    if total_sats:
        for r, _, agree in _candidates():
            if r.get("sats") == total_sats and agree:
                return r, "sats+message"
    for r, _, agree in _candidates():
        if agree:
            return r, "message"
    if total_sats:
        for r, _, agree in _candidates():
            if r.get("sats") == total_sats and agree is not False:
                return r, "sats"
    return None, None


def _event_item_guids(ev):
    return {t[1][len("podcast:item:guid:"):] for t in ev.get("tags", [])
            if len(t) >= 2 and t[0] == "i" and t[1].startswith("podcast:item:guid:")}


def _note_sats(ev):
    """Sats a relay note claims: its amount tag, else the first "<n> sats" in
    its text. A note that mentions some other figure parses wrong; the cost is
    a missed veto or match, never a crash (LB-back, 2026-11-22)."""
    for t in ev.get("tags", []):
        if len(t) >= 2 and t[0] == "amount":
            try:
                v = int(t[1])
                if v > 0:
                    return round(v / 1000)
            except ValueError:
                pass
    m = re.search(r"([\d][\d,]{0,15})\s*sats\b", ev.get("content", "") or "", re.IGNORECASE)
    if m:
        try:
            return int(m.group(1).replace(",", ""))
        except ValueError:
            pass
    return None


def relay_note_for(info, settled, scope, relays, query_relay):
    """A boost note for this payment already on the relays, or (None, None)."""
    filt = {"kinds": [1], "#i": [f"podcast:guid:{g}" for g in scope["guids"]],
            "since": int(settled - MATCH_WINDOW_SEC),
            "until": int(settled + MATCH_WINDOW_SEC), "limit": RELAY_LIMIT}
    npub_hex = info.get("sender_pubkey_hex")
    total_sats = info.get("total_sats") if info.get("amount_verified") else None
    message = info.get("message")
    mine = info.get("item_guids") or set()
    own = scope.get("show_pubkey")
    own_ids = scope.get("own_ids") or ()
    for relay in relays:
        try:
            events = query_relay(relay, filt) or []
        except Exception:
            continue                      # a dead relay is not evidence of absence
        if len(events) >= RELAY_LIMIT:
            # The note we are looking for may be past the limit.
            return {"id": "truncated"}, f"{relay} returned its limit of {RELAY_LIMIT}; cannot rule a note out"
        for ev in events:
            if (own and ev.get("pubkey") == own) or ev.get("id") in own_ids:
                continue
            if _reserved_for_another(scope, info, None, ev.get("pubkey"), ev.get("created_at")):
                continue
            items = _event_item_guids(ev)
            if items and mine and not (items & mine):
                continue
            ev_sats = _note_sats(ev)
            agree = message_agreement(message, ev.get("content"))
            sats_agree = total_sats is not None and ev_sats == total_sats
            if npub_hex and ev.get("pubkey") == npub_hex:
                if agree:
                    return ev, f"{relay} has a note from the donor with this message ({ev['id'][:12]}...)"
                if agree is False and not sats_agree:
                    continue
                if ev_sats is None or total_sats is None or sats_agree:
                    return ev, f"{relay} has a note from the donor ({ev['id'][:12]}...)"
                continue
            has_evidence = (
                any(t[0] == "t" and len(t) >= 2 and t[1] in _EVIDENCE_TOPIC_TAGS
                    for t in ev.get("tags", []) if t)
                or any(t[0] == "amount" for t in ev.get("tags", []) if t))
            if not has_evidence:
                continue
            if agree:
                return ev, f"{relay} has a boost note carrying this message ({ev['id'][:12]}...)"
            if sats_agree and agree is not False:
                return ev, f"{relay} has a {total_sats}-sat boost note ({ev['id'][:12]}...)"
    return None, None


def verify_before_claim(info, scope, relays=None, query_relay=None, fetch=fetch_indexed):
    """The last look before an irreversible claim. (ok, why): True to claim,
    False when a note covers the boost, None when the look could not be made
    (the index unreachable, a relay at its limit). None is "could not tell",
    never "somebody covered it": the caller asks again later rather than
    filing the boost as covered (LB-back, 2026-12-05)."""
    settled = _ts(info.get("settled_at"))
    if settled is None:
        return False, "no parseable settledAt"
    try:
        fresh = fetch(settled - QUERY_PAD_SEC, scope["guids"])
    except CoverageUnavailable as e:
        return None, f"OnlyBoosts unreachable on re-check ({e})"
    match, how = find_match(fresh, info, settled, scope)
    if match:
        info["covered_by"] = match["id"]
        return False, f"indexed since the batch query (matched on {how}, {match['id'][:12]}...)"
    if relays and query_relay:
        ev, why = relay_note_for(info, settled, scope, relays, query_relay)
        if ev and ev.get("id") == "truncated":
            return None, why
        if ev:
            info["covered_by"] = ev["id"]
            return False, f"a note for this boost is on Nostr but not indexed — {why}"
    return True, "no note for this boost on the index or the relays"


def decide(info, records, now_ts, scope, consumed=None):
    """(decision, reason). `records` None means the API was down.

      skip      another note covers this boost: publish nothing
      hold      too early to tell: publish nothing yet, ask again next run
      claim     nobody covered it and the amount is verified: publish WITH the
                payment evidence (t tags, amount), so the index counts it
      untagged  nobody covered it but the amount is unverified: publish the
                note for readers, without evidence, so no index counts it
    """
    settled = _ts(info.get("settled_at"))
    if settled is None:
        return "skip", "no parseable settledAt"
    age = now_ts - settled
    hold_window = HOLD_WINDOW_IDENTIFIED_SEC if info.get("sender_npub") else HOLD_WINDOW_SEC
    if records is None:
        if age < hold_window:
            return "hold", "OnlyBoosts API unreachable — retrying next tick"
        return "untagged", "OnlyBoosts API unreachable past the hold window — never claimed blind"
    match, how = find_match(records, info, settled, scope, consumed)
    if match:
        if consumed is not None:
            consumed.add(match["id"])
        info["covered_by"] = match["id"]      # the song record (state_songs.json) needs it
        who = ((match.get("client_app") or {}).get("id") or match.get("client") or "unknown client")
        return "skip", f"already indexed via {who} (matched on {how}, {match['id'][:12]}...)"
    if age < hold_window:
        return "hold", (f"not indexed yet, {int(age / 60)} min old — waiting up to "
                        f"{int(hold_window / 60)} min for the donor's note")
    if not info.get("amount_verified"):
        # A claim publishes an amount tag; one we could not verify is not ours
        # to publish into an index.
        return "untagged", f"no note after {int(age // 60)} min, amount not verified"
    return "claim", f"no note indexed after {int(age // 60)} min"
