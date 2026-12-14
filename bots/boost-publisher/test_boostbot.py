#!/usr/bin/env python3
"""Offline regression test for the Local Bitcoiners boost bot's deciding
(local_bitcoiners_boostbot.py): the boost in the engine's terms, the five
outcomes, and the tags each one publishes.

Pins the things that fail silently: NIP-73 tags on a show note beside the
booster's own (the boost counted twice), "could not look" filed as "no note
exists" (the same) or as "a note exists" (a boost that never gets its tags
while nobody else carries them), the show's own note taken for somebody
else's, and a second show note beside a site-signed one.

No network, throwaway keys. Run it from anywhere:

    python3 bots/boost-publisher/test_boostbot.py
"""
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "shared"))
import local_bitcoiners_boostbot as bot  # noqa: E402
import relay_notes as rn  # noqa: E402
from boost_formatter import LB_FEED_GUID, NO_COMMENT_PLACEHOLDER, make_cache  # noqa: E402
from nostr_utils import hex_to_npub, sign_event  # noqa: E402
from collector_common import verify_raw_event  # noqa: E402
from pynostr.key import PrivateKey  # noqa: E402

cov = bot.coverage
FAILURES = []


def check(label, cond):
    print(f"  {'ok  ' if cond else 'FAIL'}  {label}")
    if not cond:
        FAILURES.append(label)


SHOW = bot.SHOW_PUBKEY_HEX
ALICE_KEY, BOB_KEY = PrivateKey(), PrivateKey()
ALICE, BOB = ALICE_KEY.public_key.hex(), BOB_KEY.public_key.hex()
ALICE_NPUB = hex_to_npub(ALICE)
T0 = 1_796_016_800
ISO = "2026-11-30T05:33:20Z"
assert cov._ts(ISO) == T0, cov._ts(ISO)
I_SHOW = ["i", f"podcast:guid:{LB_FEED_GUID}"]
GOOD = {"wss://relay.fountain.fm": rn.OK, "wss://a": rn.OK, "wss://b": rn.OK}


def note(key, text, at=T0 + 5, tags=None):
    return sign_event(text, key.bech32(), tags=[I_SHOW] + (tags or []), created_at=at)


def rec(ev, sats=None, pk=None):
    pk = pk or ev["pubkey"]
    return {"id": ev["id"], "ts": ev["created_at"], "sats": sats, "msg": ev["content"],
            "booster": {"pk": pk, "npub": hex_to_npub(pk)}}


def look(indexed=(), events=(), health=None, index_down=False):
    lk = bot.Look(T0, fetch_index=lambda since, guids: list(indexed),
                  sweep=lambda guid, since: ({e["id"]: e for e in events}, health or GOOD))
    if index_down:
        lk.indexed, lk.index_why = None, "unreachable (test)"
    return lk


def einfo(**over):
    base = {"payment_hash": "a" * 64, "settled_at": ISO, "sender_npub": None, "sender_pubkey_hex": None,
            "total_sats": 1000, "amount_verified": True, "message": "", "item_guids": set()}
    base.update(over)
    return base


OLD, YOUNG = T0 + 4000, T0 + 60      # past every hold; inside the 300 s hold

print("the boost in the engine's terms")
info = {"payment_hash": "a" * 64, "settled_at": ISO, "source": "fountain_boost", "divisor": 1.0,
        "total_sats": 500, "sender_npub": ALICE_NPUB, "message": NO_COMMENT_PLACEHOLDER, "show_level": True}
e = bot.engine_info(info, None)
check("the no-comment sentinel reaches the engine as an empty message", e["message"] == "")
check("npub and its hex both travel", e["sender_npub"] == ALICE_NPUB and e["sender_pubkey_hex"] == ALICE)
check("a show-level boost names no episode", e["item_guids"] == set())
check("a total that was read is exact", e["amount_verified"] is True)
check("a total rebuilt from our leg is not", not bot.amount_is_exact(dict(info, divisor=0.34)))
check("a keysend with no total in its boostagram is not exact, whatever its divisor",
      not bot.amount_is_exact({"source": "keysend", "divisor": 1.0, "boostagram": {"value_msat": 1000}}))
check("a keysend that carries its total is",
      bot.amount_is_exact({"source": "keysend", "divisor": 1.0, "boostagram": {"value_msat_total": 5000}}))
check("a malformed npub costs the hex, not the run",
      bot.engine_info(dict(info, sender_npub="npub1nope"), None)["sender_pubkey_hex"] is None)

print("\ncovered: the booster's note exists, so no NIP-73 tags")
a1 = note(ALICE_KEY, "great episode, thanks for coming to town")
v = bot.judge(einfo(sender_npub=ALICE_NPUB, sender_pubkey_hex=ALICE), look(events=[a1]), OLD, set())
check("the booster's note on the relays alone covers it", v["decision"] == bot.COVERED and v["event"] is a1)
v = bot.judge(einfo(sender_npub=ALICE_NPUB, sender_pubkey_hex=ALICE), look(events=[a1]), YOUNG, set())
check("and does so inside the hold window too", v["decision"] == bot.COVERED)
v = bot.judge(einfo(sender_npub=ALICE_NPUB, sender_pubkey_hex=ALICE), look(indexed=[rec(a1, 1000)]), OLD, set())
check("the index covers it, with the record and the tier for the wall",
      v["decision"] == bot.COVERED and v["record"]["id"] == a1["id"] and v["how"] == "npub")
f1 = note(BOB_KEY, "")       # a Fountain note: no amount, no boost tags
v = bot.judge(einfo(), look(indexed=[rec(f1, 1000)]), OLD, set())
check("an npub-less payment is matched to a tagless note by the index's amount",
      v["decision"] == bot.COVERED and v["how"] == "sats")
check("a covered note carries the zap tags and nothing else",
      bot.note_tags(bot.COVERED, [["zap", "x", "", "1"]], info, None) == [["zap", "x", "", "1"]])

print("\ntagged: nobody's note exists, and that was established")
v = bot.judge(einfo(), look(), OLD, set())
check("no note anywhere, exact amount: tagged", v["decision"] == bot.TAGGED)
tags = bot.note_tags(bot.TAGGED, [], dict(info, total_sats=500), make_cache())
check("a tagged note carries the show's i/k pair and the payment evidence",
      I_SHOW in tags and ["k", "podcast:guid"] in tags and ["t", "boost"] in tags
      and ["amount", "500000"] in tags and ["P", ALICE] in tags)
v = bot.judge(einfo(amount_verified=False), look(), OLD, set())
check("an estimated amount is still tagged, the show's practice", v["decision"] == bot.TAGGED)
bot.CLAIM_ESTIMATED_AMOUNTS = False
v = bot.judge(einfo(amount_verified=False), look(), OLD, set())
check("and goes out plain when that practice is switched off", v["decision"] == bot.PLAIN)
bot.CLAIM_ESTIMATED_AMOUNTS = True
check("a plain note carries no NIP-73 tag", bot.note_tags(bot.PLAIN, [], info, None) == [])
ours = sign_event("⚡ New boost on Local Bitcoiners!\n💰 1,000 sats", ALICE_KEY.bech32(),
                  tags=[I_SHOW, ["t", "boost"], ["amount", "1000000"]], created_at=T0 + 30)
ours["pubkey"] = SHOW
v = bot.judge(einfo(), look(indexed=[rec(ours, 1000)], events=[ours]), OLD, set())
check("the show's own note for another payment never covers this one", v["decision"] == bot.TAGGED)
other = sign_event("boosted", BOB_KEY.bech32(), tags=[I_SHOW, ["t", "boost"], ["amount", "1000000"]],
                   created_at=T0 + 30)
v = bot.judge(einfo(), look(events=[other]), OLD, set())
check("somebody else's tagged note of the same size does", v["decision"] == bot.COVERED)
v = bot.judge(einfo(sender_npub=ALICE_NPUB, sender_pubkey_hex=ALICE), look(index_down=True), OLD, set())
check("index down, relays healthy, booster named: the relays settle it", v["decision"] == bot.TAGGED)

print("\nhold, and the two ways out of not knowing")
v = bot.judge(einfo(), look(), YOUNG, set())
check("a young payment with no note yet is held", v["decision"] == bot.HOLD)
BAD = {"wss://relay.fountain.fm": "timeout", "wss://a": rn.OK, "wss://b": rn.OK}
v = bot.judge(einfo(), look(health=BAD), T0 + 900, set())
check("relays that did not answer: held, not tagged", v["decision"] == bot.HOLD)
v = bot.judge(einfo(), look(health=BAD), OLD, set())
check("and past the wait, published with no NIP-73 tags", v["decision"] == bot.PLAIN)
v = bot.judge(einfo(sender_npub=ALICE_NPUB, sender_pubkey_hex=ALICE), look(health=BAD, events=[a1]), T0 + 900, set())
check("a note that WAS found covers it however poorly the relays answered", v["decision"] == bot.COVERED)
v = bot.judge(einfo(), look(index_down=True), T0 + 900, set())
check("index down and no npub to look for: held", v["decision"] == bot.HOLD)
v = bot.judge(einfo(), look(index_down=True), OLD, set())
check("and past the wait, plain", v["decision"] == bot.PLAIN)
many = [dict(a1, id=f"{i:064x}") for i in range(cov.RELAY_LIMIT)]
v = bot.judge(einfo(), look(events=many), T0 + 900, set())
check("a window with more notes than the engine reads is not knowing either", v["decision"] == bot.HOLD)
v = bot.judge(einfo(settled_at="garbage"), look(), OLD, set())
check("an unreadable settle time is published plain, never dropped", v["decision"] == bot.PLAIN)

print("\ntwo boosts, one note")
lk, consumed = look(indexed=[rec(a1, 1000)], events=[a1]), set()
me = einfo(sender_npub=ALICE_NPUB, sender_pubkey_hex=ALICE)
first = bot.judge(me, lk, OLD, consumed)
second = bot.judge(dict(me, payment_hash="b" * 64), lk, OLD, consumed)
check("the index record covers one payment only", first["decision"] == bot.COVERED and second["decision"] == bot.TAGGED)
lk, consumed = look(events=[a1]), set()
first = bot.judge(me, lk, OLD, consumed)
second = bot.judge(dict(me, payment_hash="b" * 64), lk, OLD, consumed)
check("and so does a relay note", first["decision"] == bot.COVERED and second["decision"] == bot.TAGGED)
lk, consumed = look(indexed=[rec(a1, 1000)], events=[a1]), set()
first = bot.judge(me, lk, OLD, consumed)
second = bot.judge(dict(me, payment_hash="b" * 64), lk, OLD, consumed)
check("a note read from both places is still one note",
      first["decision"] == bot.COVERED and second["decision"] == bot.TAGGED)

print("\nnotes that are spoken for")
# 2026-11-09: a keysend with no npub and a Fountain boost four minutes later,
# both saying "#freesamourai". The note is the Fountain booster's.
tag_note = note(ALICE_KEY, "#freesamourai", at=T0 + 200)
keysend = einfo(payment_hash="c" * 64, message="#freesamourai", amount_verified=False, total_sats=420)
fountain = einfo(payment_hash="d" * 64, settled_at="2026-11-30T05:37:03Z", message="#freesamourai",
                 sender_npub=ALICE_NPUB, sender_pubkey_hex=ALICE, total_sats=2100, comment_rule=True)
lk, consumed = look(indexed=[rec(tag_note, 2100)], events=[tag_note]), set()
check("unreserved, the earlier payment takes the note on its message alone",
      bot.judge(keysend, look(indexed=[rec(tag_note, 2100)]), OLD, set())["decision"] == bot.COVERED)
owners = bot.reserve([(keysend, None), (fountain, None)], lk)
check("a note signed by a booster the batch names is that booster's",
      owners == {tag_note["id"]: ("npub", ALICE_NPUB)})
check("it is barred to the other payment and not to its own",
      bot.barred_for(owners, keysend) == {tag_note["id"]} and bot.barred_for(owners, fountain) == set())
first = bot.judge(keysend, lk, OLD, consumed, bot.barred_for(owners, keysend))
second = bot.judge(fountain, lk, OLD, consumed, bot.barred_for(owners, fountain))
check("so the keysend carries the tags and the Fountain boost's note covers its own boost",
      first["decision"] == bot.TAGGED and second["decision"] == bot.COVERED
      and second["record"]["id"] == tag_note["id"])
lk = look(events=[tag_note])
owners = bot.reserve([(keysend, None), (fountain, None)], lk)
first = bot.judge(keysend, lk, OLD, set(), bot.barred_for(owners, keysend))
check("the same when the note is on the relays alone", first["decision"] == bot.TAGGED
      and owners == {tag_note["id"]: ("npub", ALICE_NPUB)})
far = dict(fountain, settled_at="2026-11-30T09:00:00Z")
check("a note outside the booster's window is nobody's", bot.reserve([(far, None)], lk) == {})
share = note(ALICE_KEY, "⚡ New boost", at=T0 + 1)
web1 = einfo(payment_hash="e" * 64, sender_npub=ALICE_NPUB, sender_pubkey_hex=ALICE)
web2 = einfo(payment_hash="f" * 64, sender_npub=ALICE_NPUB, sender_pubkey_hex=ALICE)
owners = bot.reserve([(web1, None), (web2, share["id"])], look(events=[share]))
check("a receipt's share note is its own payment's, not the booster's other boost's",
      owners == {share["id"]: ("ph", "f" * 64)}
      and bot.barred_for(owners, web1) == {share["id"]} and bot.barred_for(owners, web2) == set())

print("\na Fountain note says what the boost said")
# 2026-10-08, Ep. 031: 500 sats with a comment, then 2000 sats without, two
# minutes apart. The one note is the empty one.
TRAILER = ("https://fountain.fm/episode/SH0NpljaGELAe5jljZWq\n\nnostr:nevent1qvzqqqpxqupzpwrxeemtukuzv62esq"
           "jgxg4cmaxrs9sgl7j6tdrufuaturv0wea9qqs0gf2hkmkxuqerj7uu0zn3gkfy8fqz7j6cfh2c4nusg95qxv0cees7lpl48")
empty = note(ALICE_KEY, TRAILER, at=T0 + 125)
said = einfo(payment_hash="1" * 64, message="Ausome entropy", total_sats=500, comment_rule=True,
             sender_npub=ALICE_NPUB, sender_pubkey_hex=ALICE)
quiet = einfo(payment_hash="2" * 64, settled_at="2026-11-30T05:35:21Z", message="", total_sats=2000,
              comment_rule=True, sender_npub=ALICE_NPUB, sender_pubkey_hex=ALICE)
bare = dict(rec(empty), msg="")          # the index keeps the comment without the trailer
for where, lk in (("index", look(indexed=[bare], events=[empty])), ("relays", look(events=[empty]))):
    consumed = set()
    first = bot.judge(said, lk, OLD, consumed)
    second = bot.judge(quiet, lk, OLD, consumed)
    check(f"the boost with a comment does not take the empty note ({where})",
          first["decision"] == bot.TAGGED and second["decision"] == bot.COVERED)
check("without the rule (a keysend, a website boost) the engine's pick stands",
      bot.judge(dict(said, comment_rule=False), look(indexed=[bare]), OLD, set())["decision"] == bot.COVERED)
wrapped = note(ALICE_KEY, "Ausome entropy to my bitcoin\n\n" + TRAILER, at=T0 + 3)
check("a note that carries the comment is the boost's",
      bot.judge(said, look(events=[wrapped]), OLD, set())["decision"] == bot.COVERED)

print("\nthe website receipt's share note")
site = sign_event("⚡ New boost", ALICE_KEY.bech32(), tags=[I_SHOW], created_at=T0)
site_show = dict(site, pubkey=SHOW)
store = {}
real_fetch, real_verify = bot.fetch_event, bot.verify_raw_event
bot.fetch_event = lambda eid, relays, cache=None: store.get(eid)
winfo = {"share_status": "published", "share_note_id": site["id"]}
check("no receipt share note: the engine decides",
      bot.share_note_verdict({"share_status": "declined"}, None, 10) == (None, None))
d, why = bot.share_note_verdict(winfo, None, 120)
check("named and not on the relays yet: held", d == bot.HOLD and site["id"][:12] in why)
check("still missing past the wait: the receipt is trusted, nothing is published",
      bot.share_note_verdict(winfo, None, bot.SHARE_NOTE_HOLD_SEC + 1) == (bot.SITE, None))
store[site["id"]] = site
d, ev = bot.share_note_verdict(winfo, None, 120)
check("the booster's own share note covers the boost", d == bot.COVERED and ev is site)
bot.verify_raw_event = lambda ev: True      # a throwaway key cannot sign as the show
store[site["id"]] = site_show
d, ev = bot.share_note_verdict(winfo, None, 120)
check("a share note signed by the show's key is the show note", d == bot.SITE and ev is site_show)
bot.verify_raw_event = real_verify
check("a share note whose signature fails is not believed",
      bot.share_note_verdict(winfo, None, 120) == (None, None))
bot.fetch_event = real_fetch

print("\nsign once, send the same event again")
ev1 = sign_event("x", ALICE_KEY.bech32(), tags=[["t", "boost"]], created_at=T0)
ev2 = sign_event("x", ALICE_KEY.bech32(), tags=[["t", "boost"]], created_at=T0)
check("a signed event verifies and its id is a function of its content",
      verify_raw_event(ev1) and ev1["id"] == ev2["id"])
check("a run without --live is a dry run, whatever DRY_RUN says",
      "dry = DRY_RUN or not args.live" in Path(bot.__file__).read_text())

print("\nrelay.onlyboosts.social takes only a note with an i tag")
outbox = lambda pk: ["wss://outbox.example", "wss://nos.lol"]
tagged = {"pubkey": "ab" * 32, "tags": [["zap", "x"], ["i", "podcast:guid:x"], ["t", "boost"]]}
relays = bot.publish_relays(tagged, outbox=outbox)
check("a TAGGED note goes to relay.onlyboosts.social first, then the outbox and NOSTR_RELAYS",
      relays[0] == bot.BOOST_RELAY and relays[1:3] == ["wss://outbox.example", "wss://nos.lol"]
      and set(bot.NOSTR_RELAYS) <= set(relays) and len(relays) == len(set(relays)))
check("a note without an i tag (PLAIN, COVERED) keeps broadcast_event's default",
      bot.publish_relays({"pubkey": "ab" * 32, "tags": [["zap", "x"], ["t", "boost"]]}, outbox=outbox) is None)
check("the live send asks publish_relays of the signed event (a resend asks the same relays)",
      "broadcast_event(event, relays=publish_relays(event))" in Path(bot.__file__).read_text())

print()
if FAILURES:
    print(f"{len(FAILURES)} FAILED:")
    for f in FAILURES:
        print(f"  - {f}")
    sys.exit(1)
print("all ok")
