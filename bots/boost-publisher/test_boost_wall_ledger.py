#!/usr/bin/env python3
"""Offline regression test for the one-record-per-boost wall: the three record
kinds and their card key (boost_wall.py), the ledger pass and the bare-reply
join (build_boost_wall.py), and the relay sweep's health rule
(shared/relay_notes.py).

Pins the things that fail silently: a boost getting two cards, a ledger-only
card for a hidden or refused payment, a show record being rewritten, a reply
paired with the wrong payment, and "no note exists" concluded from a relay
that never answered.

No network, throwaway keys. Run it from anywhere:

    python3 bots/boost-publisher/test_boost_wall_ledger.py
"""

import hashlib
import json
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "shared"))
import boost_wall as bw  # noqa: E402
import build_boost_wall as bbw  # noqa: E402
import donor_notes as dn  # noqa: E402
import relay_notes as rn  # noqa: E402
from nostr_utils import hex_to_npub  # noqa: E402
from pynostr.key import PrivateKey  # noqa: E402

FAILURES = []


def check(label, cond):
    print(f"  {'ok  ' if cond else 'FAIL'}  {label}")
    if not cond:
        FAILURES.append(label)


SHOW = bw.SHOW_PUBKEY_HEX
ALICE_KEY = PrivateKey()
ALICE = ALICE_KEY.public_key.hex()
ALICE_NPUB = hex_to_npub(ALICE)
BOB_KEY = PrivateKey()
BOB_NPUB = hex_to_npub(BOB_KEY.public_key.hex())
GUID = "56fbb1aa-da79-5e4b-bebc-3b934ab8914c"
T0 = 1_775_000_000          # 2026-03-31T23:33:20Z


def iso(ts):
    from datetime import datetime, timezone
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def signed(key, content, ts=T0, tags=None, kind=1):
    """A real signed event, so the signature checks run for real."""
    tags = tags if tags is not None else [["i", f"podcast:guid:{GUID}"], ["k", "podcast:guid"]]
    pub = key.public_key.hex()
    eid = hashlib.sha256(json.dumps([0, pub, ts, kind, tags, content],
                                    separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()
    return {"id": eid, "pubkey": pub, "created_at": ts, "kind": kind, "tags": tags,
            "content": content, "sig": key.sign(bytes.fromhex(eid)).hex()}


def show_ev(id_, content="⚡ New boost on Local Bitcoiners!", ts=T0):
    return {"id": id_ * 32 if len(id_) == 2 else id_, "pubkey": SHOW, "created_at": ts,
            "kind": 1, "tags": [], "content": content, "sig": "00" * 64}


def row(ph, sats=1000, npub="", msg="", ts=T0, source="fountain_boost", **kw):
    r = {"payment_hash": ph, "kind": "boost", "source": source, "app": "Fountain",
         "sender_npub": npub, "sender_name": "", "total_sats": str(sats),
         "settled_at": iso(ts), "message": msg, "episode_num": "007",
         "episode_title": "Local Bitcoiners • Ep. 007", "show_level": "False",
         "total_sats_method": "sat math 0.98"}
    r.update(kw)
    return r


# ── the three kinds ───────────────────────────────────────────────────────────
print("card key and kind")
note = signed(ALICE_KEY, "great episode")
r_show = bw.build_record(show_ev("aa"), info=row("p1"))
r_donor = bw.build_record(None, info=row("p2", npub=ALICE_NPUB),
                          donor={"donor_event": note, "donor_note_id": note["id"],
                                 "donor_match": "npub+message"})
r_ledger = bw.build_record(None, info=row("p3"))
check("a show note keys the record", bw.card_key(r_show) == "aa" * 32 and bw.record_kind(r_show) == "show")
check("else the booster's note", bw.card_key(r_donor) == note["id"] and bw.record_kind(r_donor) == "donor")
check("else the payment, as ph:<hash>", bw.card_key(r_ledger) == "ph:p3" and bw.record_kind(r_ledger) == "ledger")
check("a record with nothing to key on has no key", bw.card_key({"sats": 5}) is None)
check("a record with no show note carries no `event` field at all", "event" not in r_ledger)

print("one record per boost")
wall = {}
bw.upsert(wall, bw.build_record(None, info=row("p9", msg="hello")))
check("a ledger row makes a ledger record", list(wall) == ["ph:p9"])
bw.upsert(wall, bw.build_record(None, info=row("p9", msg="hello")))
check("the same row again changes nothing", list(wall) == ["ph:p9"])
k = bw.upsert(wall, bw.build_record(show_ev("bb"), info=row("p9", msg="hello"), standalone_id="cc" * 32))
check("the show's note for that payment joins the record and re-keys it",
      list(wall) == ["bb" * 32] and k == "bb" * 32 and wall[k]["standalone_id"] == "cc" * 32)
bw.upsert(wall, bw.build_record(None, info=row("p9", msg="hello")))
check("a ledger row for a payment that has a card adds no second one", list(wall) == ["bb" * 32])
bw.upsert(wall, bw.build_record(show_ev("dd"), info=row("p9")))
check("two show notes with one payment hash are not merged; which is the boost's is not upsert's to guess",
      sorted(wall) == ["bb" * 32, "dd" * 32])
check("…and the pair is what the invariant names",
      len(bw.invariant_problems(wall)) == 1 and "payment p9" in bw.invariant_problems(wall)[0])
wall = {}
bw.upsert(wall, bw.build_record(show_ev("ee"), info=row("p5", sats=4269, npub=ALICE_NPUB)))
bw.upsert(wall, bw.build_record(show_ev("ee")))
check("a reconcile that sees the event alone keeps its payment fields",
      wall["ee" * 32]["sats"] == 4269 and wall["ee" * 32]["payment_hash"] == "p5")

print("save: kinds settled, hidden dropped, stable")
wall = {}
for r in (bw.build_record(show_ev("aa"), info=row("p1", msg="x\\n\\nhttps://fountain.fm/episode/abc\\n\\nnostr:nevent1qqq")),
          bw.build_record(None, info=row("p2", ts=T0 + 5), donor={"donor_event": note, "donor_note_id": note["id"], "donor_match": "sats+app"}),
          bw.build_record(None, info=row("p3", ts=T0 + 9, msg="Great pod\\n\\nhttps://fountain.fm/episode/abc\\n\\nnostr:nevent1qvzqqqpxqupzpwrx")),
          bw.build_record(None, info=row("p4", ts=T0 + 7, msg="*no comment with boost*")),
          bw.build_record(None, info=row("hidden1", ts=T0 + 8))):
    bw.upsert(wall, r)
with tempfile.TemporaryDirectory() as d:
    old = set(bw.EXCLUDED_EVENT_IDS)
    bw.EXCLUDED_EVENT_IDS.add("ph:hidden1")
    try:
        out = Path(d) / "wall.json"
        n, _ = bw.save_wall(wall, out)
        first = out.read_bytes()
        saved = json.loads(first)
        bw.save_wall(bw.load_wall(out), out)
        check("load then save is byte-identical", out.read_bytes() == first)
    finally:
        bw.EXCLUDED_EVENT_IDS.clear()
        bw.EXCLUDED_EVENT_IDS.update(old)
by_ph = {r["payment_hash"]: r for r in saved}
check("a `ph:` exclusion drops the record on save", n == 4 and "hidden1" not in by_ph)
check("newest first by the payment's settled_at", [r["payment_hash"] for r in saved] == ["p3", "p4", "p2", "p1"])
check("a ledger-only record carries the flag", by_ph["p3"].get("ledger_only") is True)
check("…and its message without Fountain's trailer", by_ph["p3"]["message"] == "Great pod")
check("…and no message at all when it was the no-comment sentinel", "message" not in by_ph["p4"])
check("a booster's-note record has no flag and takes the signer as sender_npub",
      "ledger_only" not in by_ph["p2"] and by_ph["p2"]["sender_npub"] == ALICE_NPUB)
check("a show record's message is left exactly as the ledger has it",
      by_ph["p1"]["message"].endswith("nostr:nevent1qqq") and "ledger_only" not in by_ph["p1"])
check("every saved record is one the site can draw", not any(bw.renderable_problem(r) for r in saved))

print("what the site would refuse")
check("a ledger record with no flag", bw.renderable_problem({"payment_hash": "p", "settled_at": iso(T0), "sats": 5}))
check("a ledger record with no sats",
      bw.renderable_problem({"payment_hash": "p", "settled_at": iso(T0), "ledger_only": True}))
check("a booster's note under somebody else's npub",
      bw.renderable_problem({"payment_hash": "p", "settled_at": iso(T0), "donor_event": note, "sender_npub": BOB_NPUB}))
check("a booster's note with no payment", bw.renderable_problem({"donor_event": note, "sender_npub": ALICE_NPUB}))
check("set_donor_note refuses a note the named booster did not sign",
      bw.set_donor_note({"payment_hash": "p", "sender_npub": BOB_NPUB}, donor_event=note, donor_note_id=note["id"]) is None)

print("hidden payments")
pe = {"h1": {"event_id": "x1"}, "h2": {"event_id": "ok", "reply_id": "x2"}, "h3": {"event_id": "fine"}}
check("a payment whose note or reply is excluded, and a ph: entry",
      bw.hidden_payment_hashes(pe, excluded={"x1", "x2", "ph:h9"}) == {"h1", "h2", "h9"})
check("is_excluded reads the event, the standalone and the payment",
      bw.is_excluded({"event": {"id": "x1"}}, {"x1"}) and bw.is_excluded({"standalone_id": "s"}, {"s"})
      and bw.is_excluded({"payment_hash": "h9"}, {"ph:h9"}) and not bw.is_excluded({"payment_hash": "h8"}, {"ph:h9"}))

# ── the bare-reply join ───────────────────────────────────────────────────────
print("reading a show reply")
OLD = ('⚡ New boost on Local Bitcoiners!\n💰 4,269 sats 📱 via Fountain\n'
       f'👤 nostr:{ALICE_NPUB}\n💬 "Great idea for a pod! Inspiring"\n'
       '🎙️ Local Bitcoiners • Ep. 007\n\n🔗 https://fountain.fm/episode/x\n\n#LocalBitcoiners')
p = bbw.parse_boost_reply(OLD)
check("sats with a comma, the npub, the quoted message",
      p == {"sats": 4269, "npub": ALICE_NPUB, "message": '"Great idea for a pod! Inspiring"'})
check("a third party's reply is not a boost reply", bbw.parse_boost_reply("nice boost, 500 sats well spent") is None)
check("a name is not an npub",
      bbw.parse_boost_reply("⚡ New boost on Local Bitcoiners!\n💰 333 sats 📱 via Castamatic\n👤 ChadF\n💬 hi")["npub"] is None)
check("the 100-character cut agrees with the whole ledger message",
      bbw.reply_message_agrees('"' + "word " * 20 + '"', "word " * 40))
check("the ledger's trailer and literal \\n do not break agreement",
      bbw.reply_message_agrees('"Great stuff. Keep going."', "Great stuff. Keep going.\\n\\nhttps://fountain.fm/episode/x\\n\\nnostr:nevent1"))
check('a quoted "undefined" is no message', bbw.reply_message_agrees('"undefined"', "", min_chars=0))
check("different text disagrees", not bbw.reply_message_agrees('"Great stuff"', "Terrible stuff"))


def reply(id_, sats, npub=None, msg="", ts=T0, head=""):
    c = f"⚡ New boost on Local Bitcoiners!{head}\n💰 {sats} sats 📱 via Fountain\n"
    if npub:
        c += f"👤 nostr:{npub}\n"
    if msg:
        c += f'💬 "{msg}"\n'
    return show_ev(id_, c + "🎙️ Local Bitcoiners • Ep. 007\n\n🔗 https://fountain.fm/episode/x\n\n#LocalBitcoiners", ts)


print("pairing replies with ledger rows")
rows = {
    "a": row("a", 1000, ALICE_NPUB, "first", T0),
    "b": row("b", 1000, ALICE_NPUB, "second", T0 + 120),
    "late": row("late", 10000, "", "long gone", T0 - 12000),
    "est": row("est", 999, BOB_NPUB, "Great idea for a pod", T0 + 500),
    "quiet": row("quiet", 100, BOB_NPUB, "", T0 + 900),
    "other": row("other", 5000, BOB_NPUB, "nothing to do with it", T0 + 60),
}
replies = [
    reply("r1", 1000, ALICE_NPUB, "first", T0 + 200),
    reply("r2", 1000, ALICE_NPUB, "second", T0 + 260),
    reply("r3", 10000, None, "long gone", T0 + 300),            # the bot ran 3.4 h late
    reply("r4", 1998, BOB_NPUB, "Great idea for a pod", T0 + 900),   # a divisor estimate
    reply("r5", 100, None, "undefined", T0 + 1000),
    reply("r6", 777, ALICE_NPUB, "a second copy of something", T0 + 50),
]
pairs, unpaired = bbw.join_bare_replies(replies, rows)
got = {eid[:2]: ph for eid, (ph, _) in pairs.items()}
check("two boosts by one person a minute apart pair by their messages", got.get("r1") == "a" and got.get("r2") == "b")
check("a reply hours late pairs when sats and message agree", got.get("r3") == "late")
check("a wrong amount pairs on npub + message, marked relaxed",
      got.get("r4") == "est" and pairs["r4" * 32][1] == "npub+one")
check("an empty boost pairs on sats alone inside six hours", got.get("r5") == "quiet")
check("a reply that fits no row stays unpaired", [e["id"][:2] for e in unpaired] == ["r6"])
check("a row is used once and an unrelated row not at all", sorted(got.values()) == ["a", "b", "est", "late", "quiet"])

pairs, _ = bbw.join_bare_replies([reply("r7", 100, None, "", T0 + 7 * 3600)], {"q": row("q", 100, "", "", T0)})
check("an empty boost does not pair across seven hours", not pairs)
pairs, _ = bbw.join_bare_replies([reply("r8", 500, None, "hello there", T0 - 3600)], {"q": row("q", 500, "", "hello there", T0)})
check("a reply cannot precede its payment by an hour", not pairs)
pairs, _ = bbw.join_bare_replies([reply("r9", 500, ALICE_NPUB, "hello there", T0 + 60)],
                                 {"q": row("q", 500, BOB_NPUB, "hello there", T0)})
check("a reply that names one npub never pairs with another's row", not pairs)

echo = reply("ra", 100, None, "when you boost, you can paste in", T0 + 600)
pairs, _ = bbw.join_bare_replies([echo], {"e": row("e", 100, hex_to_npub(SHOW), echo["content"].replace("\n", "\\n")[:300], T0 + 620)})
check("a row whose message IS the reply (Fountain echoed the show's note) pairs with it", pairs.get("ra" * 32, (None,))[0] == "e")

hand_id, hand_ph = next(iter(bbw.MANUAL_REPLY_PAYMENTS.items()))
pairs, _ = bbw.join_bare_replies([show_ev(hand_id, "⚡ New boost on Local Bitcoiners! [originally boosted July 9th, 2026]\n💰 1 sats", T0 + 9 * 86400)],
                                 {hand_ph: row(hand_ph, 3400, ALICE_NPUB, "x", T0)})
check("the hand map pairs what no rule can", pairs == {hand_id: (hand_ph, "by hand")})

# Two boosts whose comments share more than the 60 characters compared: the
# nearest reply in time is the other boost's, and the hand map says so.
HEAD = "nostr:npub1y3s99smcstupmj0txq3j26s7ue5qynuyjng5xle6jw5jy8jt85tq6kajjt "
(r1, p1), (r2, p2) = list(bbw.MANUAL_REPLY_PAYMENTS.items())[1:3]
twins = [show_ev(r1, f'⚡ New boost on Local Bitcoiners!\n💰 100 sats 📱 via Fountain\n💬 "{HEAD}when you boost, you can paste in"', T0 + 441),
         show_ev(r2, f'⚡ New boost on Local Bitcoiners!\n💰 100 sats 📱 via Fountain\n💬 "{HEAD}nostr:nevent1qqsg20zfr92za2gcvgd"', T0 + 1047)]
twin_rows = {p1: row(p1, 100, ALICE_NPUB, HEAD + "when you boost, you can paste in a Nostr note ID", T0),
             p2: row(p2, 100, ALICE_NPUB, HEAD + "nostr:nevent1qqsg20zfr92za2gcvgd3unecuev", T0 + 671)}
pairs, _ = bbw.join_bare_replies(twins, twin_rows)
check("two comments with one 69-character head keep their own replies", pairs == {r1: (p1, "by hand"), r2: (p2, "by hand")})

# ── the ledger pass ───────────────────────────────────────────────────────────
print("a record for every boost row")
wall = {}
bw.upsert(wall, bw.build_record(show_ev("aa"), info=row("carded")))
boost_rows = {ph: row(ph, ts=T0 + i) for i, ph in enumerate(["carded", "new1", "new2", "hid", "ref"])}
boost_rows["zero"] = row("zero", sats=0)
added, left = bbw.add_ledger_records(wall, boost_rows, {"hid": "hidden", "ref": "refused"})
check("only the rows with no record get one", sorted(added) == ["new1", "new2"])
check("hidden and refused payments are left out, and a zero-sat row",
      sorted(ph for ph, _ in left) == ["hid", "ref", "zero"])
check("the existing card is untouched", wall["aa" * 32] == bw.build_record(show_ev("aa"), info=row("carded")))
check("streams and zaps are not boost rows",
      list(bbw.boost_rows_of({"s": {"kind": "stream"}, "z": {"kind": "zap"}, "b": {"kind": "boost"}})) == ["b"])
rep = bbw.ledger_report(wall, boost_rows, {"hid": "hidden", "ref": "refused"})
check("the report counts kinds and finds the row with no record",
      rep["kinds"] == {"show": 1, "ledger": 2} and rep["rows_without_record"] == ["zero"])
early = {"e1": row("e1", ts=1_771_000_000), "e2": row("e2", ts=1_771_000_100)}
w2 = {}
bbw.add_ledger_records(w2, {"e1": early["e1"]}, {})
check("the before-the-thread guarantee is counted",
      bbw.ledger_report(w2, early, {})["before_thread"] == {"rows": 2, "with_record": 1})

print("the file's invariant: one record per payment, a booster's note on one record")
inv_note = signed(ALICE_KEY, "one note, two boosts", T0 + 60)
inv_don = lambda how: {"donor_event": inv_note, "donor_note_id": inv_note["id"], "donor_match": how}


def good_wall():
    w = {}
    bw.upsert(w, bw.build_record(show_ev("aa"), info=row("i1", npub=ALICE_NPUB, ts=T0 + 50), donor=inv_don("npub+message")))
    bw.upsert(w, bw.build_record(show_ev("bb"), info=row("i2", ts=T0 + 4000)))
    bw.upsert(w, bw.build_record(None, info=row("i3", ts=T0 + 8000)))
    bw.upsert(w, bw.build_record(show_ev("ff")))            # the root, a correction: no payment
    bw.upsert(w, bw.build_record(show_ev("f0")))
    return w


check("a wall of all three kinds, with payment-less notes, has no problem", bw.invariant_problems(good_wall()) == [])
check("…as a dict or as the list the file holds",
      bw.invariant_problems(bw.records_to_write(good_wall())) == [])
with tempfile.TemporaryDirectory() as d:
    out = Path(d) / "wall.json"
    bw.save_wall(good_wall(), out)
    good = out.read_bytes()

    w = good_wall()
    w["dd" * 32] = bw.build_record(show_ev("dd"), info=row("i2", ts=T0 + 4000))
    probs = bw.invariant_problems(w)
    check("a payment on two records is named", len(probs) == 1 and probs[0].startswith("payment i2"))
    try:
        bw.save_wall(w, out)
        raised = False
    except bw.WallInvariantError as e:
        raised = "payment i2" in str(e)
    check("save_wall refuses it", raised)
    check("…and the file is as it was", out.read_bytes() == good)
    try:
        bw.save_wall_settled(w, {}, out, rows={})
        raised = False
    except bw.WallInvariantError:
        raised = True
    check("the live writers' save refuses it too: no rule settles two records for one payment",
          raised and out.read_bytes() == good)

    w = good_wall()
    w["bb" * 32]["donor_note_id"] = inv_note["id"]          # known, not fetched: still the same note
    w["bb" * 32]["donor_match"] = "npub"
    probs = bw.invariant_problems(w)
    check("a booster's note on two records is named, an id without its event included",
          len(probs) == 1 and probs[0].startswith("booster's note " + inv_note["id"][:12]))
    try:
        bw.save_wall(w, out)
        raised = False
    except bw.WallInvariantError:
        raised = True
    check("save_wall refuses it", raised and out.read_bytes() == good)

    old = set(bw.EXCLUDED_EVENT_IDS)
    bw.EXCLUDED_EVENT_IDS.add("bb" * 32)
    try:
        check("a hidden record is not in the file, so it shares nothing",
              bw.invariant_problems(bw.records_to_write(w)) == [] and bw.save_wall(w, out)[0] == 4)
    finally:
        bw.EXCLUDED_EVENT_IDS.clear()
        bw.EXCLUDED_EVENT_IDS.update(old)

    # What a live writer does with the note case: settle it as the build does.
    w = good_wall()
    w.pop("ph:i3")
    bw.upsert(w, bw.build_record(None, info=row("i3", ts=T0 + 8000), donor=inv_don("sats+app")))
    pe = {"i3": {"event_id": None, "donor_note_id": inv_note["id"], "donor_match": "sats+app", "donor_pubkey": ALICE},
          "i1": {"donor_note_id": inv_note["id"], "donor_match": "npub+message"}}
    check("(the setup: a noteless record took the note and its signer's npub)",
          len(bw.invariant_problems(bw.records_to_write(w))) == 1
          and {r["payment_hash"]: r for r in w.values() if r.get("payment_hash")}["i3"].get("sender_npub") == ALICE_NPUB)
    n, _, pe_dirty = bw.save_wall_settled(w, pe, out, rows={"i3": row("i3", ts=T0 + 8000)})
    saved = {r.get("payment_hash"): r for r in json.loads(out.read_text())}
    check("the settled save writes, and the surer pairing kept the note",
          n == 5 and saved["i1"]["donor_event"]["id"] == inv_note["id"] and "donor_event" not in saved["i3"])
    check("the record that lost it is ledger-only again, without the npub the note had lent it",
          saved["i3"].get("ledger_only") is True and "sender_npub" not in saved["i3"]
          and "donor_note_id" not in saved["i3"])
    check("the pairing is forgotten in published_events, and only that one",
          pe_dirty and "donor_note_id" not in pe["i3"] and pe["i1"]["donor_note_id"] == inv_note["id"])
    check("what it wrote holds the invariant", bw.invariant_problems(json.loads(out.read_text())) == [])
    before = out.read_bytes()
    n, _, pe_dirty = bw.save_wall_settled(bw.load_wall(out), pe, out, rows=None)
    check("a wall with nothing to settle is saved as it is, published_events untouched",
          not pe_dirty and out.read_bytes() == before)

print("the whole-span donor pass leaves show records alone")
a_note = signed(ALICE_KEY, "this one is mine", T0 + 2)
b_note = signed(ALICE_KEY, "and so is this", T0 + 5002)
wall = {}
bw.upsert(wall, bw.build_record(show_ev("aa"), info=row("s1", npub=ALICE_NPUB, msg="this one is mine", ts=T0)))
bw.upsert(wall, bw.build_record(None, info=row("l1", npub=ALICE_NPUB, msg="and so is this", ts=T0 + 5000)))
recs = rn.merge_records(None, {a_note["id"]: a_note, b_note["id"]: b_note})
rows_by_ph = {"s1": row("s1", npub=ALICE_NPUB, msg="this one is mine", ts=T0),
              "l1": row("l1", npub=ALICE_NPUB, msg="and so is this", ts=T0 + 5000)}
stats = dn.attach_donor_notes(wall, {}, rows_by_ph, recs, set_donor_note=bw.set_donor_note,
                              only=lambda r: bw.record_kind(r) == "ledger", fetch=False,
                              cache={"event_by_id": {a_note["id"]: a_note, b_note["id"]: b_note}},
                              log=lambda *a, **k: None)
by_ph = {r["payment_hash"]: r for r in wall.values()}
check("the show record gained nothing", "donor_note_id" not in by_ph["s1"] and "donor_event" not in by_ph["s1"])
check("the ledger record took the booster's note id", by_ph["l1"].get("donor_note_id") == b_note["id"])

print("a booster's note sits on one record")
theirs = signed(ALICE_KEY, "#freesamourai", T0 + 180)
don = lambda how: {"donor_event": theirs, "donor_note_id": theirs["id"], "donor_match": how}
wall = {}
bw.upsert(wall, bw.build_record(show_ev("aa"), info=row("anon", msg="#freesamourai", ts=T0), donor=don("message")))
bw.upsert(wall, bw.build_record(show_ev("bb"), info=row("named", npub=ALICE_NPUB, msg="#freesamourai", ts=T0 + 200),
                                donor=don("npub+message")))
bw.upsert(wall, bw.build_record(show_ev("cc"), info=row("alone", npub=ALICE_NPUB, ts=T0 + 9000),
                                donor={"donor_event": note, "donor_note_id": note["id"], "donor_match": "npub"}))
lost = bw.one_note_per_record(wall)
by_ph = {r["payment_hash"]: r for r in wall.values()}
check("the surer pairing keeps the note", lost == [("anon", theirs["id"], "named")]
      and by_ph["named"]["donor_event"] == theirs)
check("the other record goes back to its show note", not any(f in by_ph["anon"] for f in bw.DONOR_FIELDS)
      and by_ph["anon"]["event"]["id"] == "aa" * 32)
check("a note on one record is left alone", by_ph["alone"]["donor_note_id"] == note["id"])
check("a second pass finds nothing", bw.one_note_per_record(wall) == [])
wall = {}
bw.upsert(wall, bw.build_record(show_ev("aa"), info=row("w1", npub=ALICE_NPUB, ts=T0 + 170, source="website"), donor=don("receipt")))
bw.upsert(wall, bw.build_record(show_ev("bb"), info=row("w2", npub=ALICE_NPUB, ts=T0 + 181, source="website"), donor=don("npub")))
check("the receipt's own note stays with its payment, however near the other is",
      bw.one_note_per_record(wall) == [("w2", theirs["id"], "w1")])
wall = {}
bw.upsert(wall, bw.build_record(show_ev("aa"), info=row("named", npub=ALICE_NPUB, ts=T0 + 200), donor=don("npub")))
orphan = bw.build_record(None, info=row("anon", ts=T0), donor=don("message"))
bw.settle_kind(orphan)
wall["stale-key"] = orphan
check("(a record with the note alone had its blank npub filled from the note)", orphan["sender_npub"] == ALICE_NPUB)
lost = bw.one_note_per_record(wall, {"anon": row("anon", ts=T0)})
check("left with no note at all, it is the ledger's record again and nobody's by name",
      lost == [("anon", theirs["id"], "named")] and "ph:anon" in wall
      and "sender_npub" not in wall["ph:anon"] and bw.record_kind(wall["ph:anon"]) == "ledger")

print("notes spoken for, in the donor pass")
wall = {}
bw.upsert(wall, bw.build_record(None, info=row("anon", msg="#freesamourai", ts=T0, source="keysend", app="OnlyBoosts")))
bw.upsert(wall, bw.build_record(None, info=row("named", npub=ALICE_NPUB, msg="#freesamourai", ts=T0 + 200)))
rows_by_ph = {"anon": row("anon", msg="#freesamourai", ts=T0, source="keysend", app="OnlyBoosts"),
              "named": row("named", npub=ALICE_NPUB, msg="#freesamourai", ts=T0 + 200)}
recs = rn.merge_records(None, {theirs["id"]: theirs})
pe = {}
dn.attach_donor_notes(wall, pe, rows_by_ph, recs, set_donor_note=bw.set_donor_note, fetch=False,
                      website=False, log=lambda *a, **k: None)
by_ph = {r["payment_hash"]: r for r in wall.values()}
check("the earlier payment with no npub does not take a named booster's note",
      "donor_note_id" not in by_ph["anon"] and by_ph["named"].get("donor_note_id") == theirs["id"])

# ── the relay sweep ───────────────────────────────────────────────────────────
print("relay sweep: health is not the same as empty")
n1 = signed(ALICE_KEY, "boost one", T0 + 1)
n2 = signed(BOB_KEY, "boost two", T0 + 2)
other_show = signed(BOB_KEY, "another show", T0 + 3, tags=[["i", "podcast:guid:not-ours"]])
forged = dict(signed(ALICE_KEY, "forged", T0 + 4), content="tampered")


def fake(answers):
    def query(relay, filt):
        return answers[relay]
    return query


events, health = rn.sweep(GUID, T0, relays=["wss://relay.fountain.fm", "wss://a", "wss://b"],
                          query=fake({"wss://relay.fountain.fm": ([n1, other_show, forged], rn.OK),
                                      "wss://a": ([n1, n2], rn.OK),
                                      "wss://b": ([], "error: Handshake status 503")}))
check("notes are merged across relays, verified, and only the show's", sorted(events) == sorted([n1["id"], n2["id"]]))
check("each relay's answer is kept", health["wss://b"].startswith("error") and health["wss://a"] == rn.OK)
check("two of three with Fountain's relay answering may rule a note out", rn.sweep_ok(health)[0])
check("Fountain's relay silent may not, however many others answer",
      not rn.sweep_ok({"wss://relay.fountain.fm": "no EOSE in 30s", "wss://a": rn.OK, "wss://b": rn.OK})[0])
check("fewer than half answering may not",
      not rn.sweep_ok({"wss://relay.fountain.fm": rn.OK, "wss://a": "error: x", "wss://b": "error: y"})[0])
check("nothing asked is not a clean sweep", not rn.sweep_ok({})[0])
check("relay.onlyboosts.social down never fails the sweep",
      rn.sweep_ok({"wss://relay.fountain.fm": rn.OK, "wss://a": rn.OK, rn.EXTRA_RELAYS[0]: "error: down"})[0])
check("nor does it make up a short count",
      not rn.sweep_ok({"wss://relay.fountain.fm": rn.OK, "wss://a": "error: x", "wss://b": "error: y",
                       rn.EXTRA_RELAYS[0]: rn.OK})[0])
check("a default sweep asks it", rn.EXTRA_RELAYS[0] in rn.sweep("g", 0, query=lambda r, f: ([], rn.OK))[1])

pages = []


def paged(relay, filt):
    pages.append(filt.get("until"))
    if filt.get("until") is None:
        return [{"id": f"{i:064x}", "created_at": T0 + 1000 - i, "kind": 1, "tags": []}
                for i in range(rn.PAGE_LIMIT)], rn.OK
    return [{"id": "f" * 64, "created_at": T0, "kind": 1, "tags": []}], rn.OK


got, status = rn._sweep_one("wss://a", GUID, T0, None, paged)
check("a full page is followed by an older one",
      status == rn.OK and len(got) == rn.PAGE_LIMIT + 1 and pages == [None, T0 + 1000 - (rn.PAGE_LIMIT - 1)])
got, status = rn._sweep_one("wss://a", GUID, T0, None, lambda r, f: ([n1], "closed: rate-limited"))
check("a page that fails makes the whole relay's answer unknown", status.startswith("closed"))

rec = rn.index_record(n1)
check("a relay note in the index's shape", rec["id"] == n1["id"] and rec["booster"]["npub"] == ALICE_NPUB
      and rec["msg"] == "boost one" and rec["sats"] is None and rec["_event"] is n1)
merged = rn.merge_records([{"id": n1["id"], "sats": 500, "msg": "boost one", "booster": {"pk": ALICE}}],
                          {n1["id"]: n1, n2["id"]: n2})
check("the index's copy wins and carries the raw event; relay-only notes are added",
      len(merged) == 2 and merged[0]["sats"] == 500 and merged[0]["_event"] is n1
      and {m["id"] for m in merged} == {n1["id"], n2["id"]})

print()
if FAILURES:
    print(f"{len(FAILURES)} FAILED:")
    for f in FAILURES:
        print(f"  - {f}")
    sys.exit(1)
print("all ok")
