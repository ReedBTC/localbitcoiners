#!/usr/bin/env python3
"""Offline regression test for a boost made during a song (shared/songs.py and
its wiring in local_bitcoiners_boostbot.py), against OnlyBoosts' contract of
2026-12-09: the song's pair last with no `k`, a 🎵 line, the money deciding
whether the song was paid, and the duplicate search under the song's feed.

Pins the things that fail silently: a note filed under the song that the
search under the show's guid never sees (a second note for one boost), a song
credited when the show's whole share landed, an unverified song claimed, and
the song's pair before the episode's or with a `k` (the collector credits
nothing, or the wrong item).

No network, throwaway keys. The feed is Ep. 040's value block as published.

    python3 bots/boost-publisher/test_songs.py
"""
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "shared"))
import local_bitcoiners_boostbot as bot  # noqa: E402
import relay_notes as rn  # noqa: E402
import songs  # noqa: E402
from boost_formatter import LB_FEED_GUID, make_cache, format_note_from_info, _new_info  # noqa: E402
from nostr_utils import hex_to_npub, sign_event  # noqa: E402
from pynostr.key import PrivateKey  # noqa: E402

cov = bot.coverage
FAILURES = []


def check(label, cond):
    print(f"  {'ok  ' if cond else 'FAIL'}  {label}")
    if not cond:
        FAILURES.append(label)


EP = "a5c9692e-01c4-4ab6-bb37-aa17c0145f67"
SONG_FEED = "c5d9676a-4549-5715-a7ab-f421d61d207a"
SONG_ITEM = "e10baec0-bf92-4b11-9942-a2aa947181dd"
FEED_XML = f"""<?xml version="1.0"?>
<rss xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel>
<podcast:guid>{LB_FEED_GUID}</podcast:guid><title>Local Bitcoiners</title>
<podcast:value type="lightning" method="lnaddress">
  <podcast:valueRecipient name="reed@getalby.com" type="lnaddress" address="reed@getalby.com" split="33" />
  <podcast:valueRecipient name="revhodl@minibits.cash" type="lnaddress" address="revhodl@minibits.cash" split="33" />
  <podcast:valueRecipient name="lb_v4v@getalby.com" type="lnaddress" address="lb_v4v@getalby.com" split="34" />
</podcast:value>
<item><title>ATL BitLab | Ep. 040</title><guid isPermaLink="false">{EP}</guid>
<podcast:value type="lightning" method="lnaddress">
  <podcast:valueRecipient name="reed@getalby.com" type="lnaddress" address="reed@getalby.com" split="33" fee="false" />
  <podcast:valueRecipient name="revhodl@minibits.cash" type="lnaddress" address="revhodl@minibits.cash" split="33" fee="false" />
  <podcast:valueRecipient name="lb_v4v@getalby.com" type="lnaddress" address="lb_v4v@getalby.com" split="34" fee="false" />
  <podcast:valueTimeSplit startTime="7235" duration="211" remotePercentage="97">
    <podcast:remoteItem feedGuid="{SONG_FEED}" feedUrl="https://wavlake.com/feed/music/x" itemGuid="{SONG_ITEM}" />
  </podcast:valueTimeSplit>
</podcast:value></item>
</channel></rss>"""

TOTAL = 1_000_000                    # msat: a 1,000-sat boost
IN_SONG = round(TOTAL * 0.33 * 0.03)  # reed@'s leg with the song playing: 9,900
WHOLE = round(TOTAL * 0.33)           # reed@'s leg with the show talking: 330,000


def cache():
    c = make_cache()
    c["guid_to_fountain"] = {}        # the index counts as built: no fetch
    c["rss_xml"] = FEED_XML
    return c


def boost(source="fountain_boost", our=IN_SONG, **stated):
    info = _new_info(source, "ph" * 32, "2026-12-09T20:00:00Z", our, TOTAL, 1.0)
    info.update(item_guid=EP, episode_number="040", episode_title="ATL BitLab | Ep. 040",
                app_name="Fountain", message="great track")
    if source != "website":
        info["descriptor"] = dict({"value_msat_total": TOTAL, "position": None,
                                   "remote_feed_guid": None, "remote_item_guid": None}, **stated)
    return info


print("which song, and whether it was paid")
i = songs.place(boost(position=7300.0), cache())
check("a position inside the window names the song", (i["song"] or {}).get("item_guid") == SONG_ITEM)
check("and our leg at the show's in-song share verifies it", i["song_verified"] is True)
check("the window's percentage rides along", i["song"]["remote_pct"] == 97.0)
i = songs.place(boost(position=7235.0 + 211), cache())
check("the window's end is outside it", i["song"] is None and i["played"] is None)
i = songs.place(boost(position=7000.0, remote_feed_guid=SONG_FEED, remote_item_guid=SONG_ITEM), cache())
check("the remote item guid wins over the position", i["song_verified"] and i["song"]["item_guid"] == SONG_ITEM)
i = songs.place(boost(position=7300.0, remote_item_guid=EP), cache())
check("a remote item that is the episode itself (BoostMeBuddy): the position names the song",
      i["song_verified"] and i["song"]["item_guid"] == SONG_ITEM)
i = songs.place(boost(our=WHOLE, position=7235.0, remote_item_guid=EP), cache())
check("and the show's whole share at the song's start stays a show boost",
      i["song"] is None and i["played"]["item_guid"] == SONG_ITEM)
i = songs.place(boost(remote_item_guid="not-in-the-feed"), cache())
check("a remote item the episode does not list names no song", i["song"] is None and i["played"] is None)
i = songs.place(boost(our=WHOLE, position=7300.0), cache())
check("the show's whole share during the song is a boost to the show",
      i["song"] is None and i["played"]["item_guid"] == SONG_ITEM)
i = songs.place(boost(position=7300.0, value_msat_total=None), cache())
check("no total: the song is named, unverified", i["song"] and i["song_verified"] is False)
i = songs.place(boost(our=50_000, position=7300.0), cache())
check("a leg that fits neither share: named, unverified", i["song"] and i["song_verified"] is False)
ks = boost("keysend")
ks.pop("descriptor")
tlv = {"action": "boost", "feedID": "x", "item_guid": EP, "value_msat_total": TOTAL,
       "remote_feed_guid": SONG_FEED, "remote_item_guid": SONG_ITEM}
tx = {"boostagram": {"valueMsatTotal": TOTAL},           # Alby's decoded copy drops the remote guids
      "metadata": {"tlv_records": [{"type": 7629169, "value": __import__("json").dumps(tlv).encode().hex()}]}}
i = songs.place(ks, cache(), tx)
check("a keysend's remote guids are read from the raw TLV", i["song_verified"] and i["song"]["item_guid"] == SONG_ITEM)
i = songs.place(boost("website", position=7300.0), cache())
check("a website boost carries no position and names no song", i["song"] is None)
i = songs.place(dict(boost(position=7300.0), show_level=True), cache())
check("a show-level boost names no song", i["song"] is None)


print("\na website boost of the song (the booster picks it in the form)")
import boost_formatter as bf  # noqa: E402
PICK = {"feed_guid": SONG_FEED, "item_guid": SONG_ITEM, "pct": 97.0}


def site(our=IN_SONG, intent=PICK, named=None, receipts=True):
    info = boost("website", our=our)
    info.update(site_song_intent=intent, site_song_named=named, site_receipts=receipts, intended_msats=TOTAL)
    return info


NAMED = dict(PICK, title="Bitcoin Money - Captain Youth")
i = songs.place(site(named=NAMED), cache())
check("picked, and the receipt names it: named and verified", i["song_verified"] and i["song"]["item_guid"] == SONG_ITEM)
check("the 🎵 line is the site's own text, word for word", songs.song_line(i) == "🎵 Bitcoin Money - Captain Youth")
i = songs.place(site(named=None), cache())
check("picked, and the receipt names no song (its leg failed): an episode boost",
      i["song"] is None and i["played"]["item_guid"] == SONG_ITEM)
i = songs.place(site(receipts=False), cache())
check("picked, no receipt yet: named for readers, unverified (PLAIN)",
      i["song"] and not i["song_verified"] and bot.song_verdict(bot.TAGGED, "x", i)[0] == bot.PLAIN)
i = songs.place(site(intent=None), cache())
check("the episode picked: no song", i["song"] is None and i["played"] is None)
i = site(our=1000, named=NAMED)                 # 100 sats: 0.99 of a sat, floored to 1
i["intended_msats"] = 100_000
i = songs.place(i, cache())
check("a 100-sat boost's show leg floored at 1 sat still verifies", i["song_verified"])
bad = dict(NAMED, title="Bitcoin Money\n#spam")
check("a stated title over two lines is one line, as the site prints it",
      songs.song_line(dict(i, site_song_named=bad)) == "🎵 Bitcoin Money #spam")
check("a stated title in a scheme other than http(s) is broken up",
      songs.song_line(dict(i, site_song_named=dict(NAMED, title="javascript:alert(1)"))) == "🎵 javascript: alert(1)")
leg = {"tags": [["d", "x"], ["remote_feed_guid", SONG_FEED], ["remote_item_guid", SONG_ITEM], ["remote_pct", "97"]]}
check("the leg event's tags read as the pick", bf._song_tags_of({t[0]: t[1] for t in leg["tags"]}) == PICK)
rcpt = {"created_at": 2, "tags": [["type", "boost_receipt"], ["remote_feed_guid", SONG_FEED],
                                  ["remote_item_guid", SONG_ITEM], ["remote_pct", "97"],
                                  ["remote_title", "Bitcoin Money"]]}
plain_rcpt = {"created_at": 1, "tags": [["type", "boost_receipt"]]}
check("a retry's receipt naming the song names it for the session",
      (bf._receipt_song([plain_rcpt, rcpt]) or {}).get("title") == "Bitcoin Money")
check("receipts that never name it: none", bf._receipt_song([plain_rcpt]) is None)
check("a per-leg event is not a receipt", bf._receipt_song([dict(rcpt, tags=rcpt["tags"][1:])]) is None)


# Through the website classifier itself, relays stubbed.
leg_event = {"id": "e" * 64, "content": "for the song", "tags": [
    ["d", "ph" * 32], ["type", "donation_boostagram"], ["sender", ""], ["amount", str(IN_SONG)],
    ["amount_total", str(TOTAL)], ["recipient", "reed@getalby.com"], ["item_guid", EP],
    ["episode_title", "ATL BitLab | Ep. 040"], ["boost_session", "s" * 16],
    ["remote_feed_guid", SONG_FEED], ["remote_item_guid", SONG_ITEM], ["remote_pct", "97"]]}
receipt = {"created_at": 5, "tags": [["d", "s" * 16], ["type", "boost_receipt"], ["amount", str(TOTAL)],
                                     ["leg_result", "reed@getalby.com", str(IN_SONG), "paid", "ph" * 32],
                                     ["leg_result", "02" + "ab" * 32, str(TOTAL * 97 // 100), "paid", "aa" * 32],
                                     ["remote_feed_guid", SONG_FEED], ["remote_item_guid", SONG_ITEM],
                                     ["remote_pct", "97"], ["remote_title", "Bitcoin Money"]]}
saved = bf.fetch_kind_30078, bf.fetch_all_kind_30078
bf.fetch_kind_30078 = lambda ph, cache=None: leg_event
bf.fetch_all_kind_30078 = lambda d, cache=None: [receipt]
try:
    c = cache()
    c["guid_to_fountain"] = {EP: {"guid": EP, "title": "ATL BitLab | Ep. 040", "guests": [], "fountain_id": None}}
    w = bf._classify_website({}, "040", "ph" * 32, "2026-12-09T20:00:00Z", IN_SONG, c)
finally:
    bf.fetch_kind_30078, bf.fetch_all_kind_30078 = saved
check("the classifier reads the pick off the leg event", w["site_song_intent"] == PICK)
check("and the receipt's verdict, with its 🎵 text", (w["site_song_named"] or {}).get("title") == "Bitcoin Money")
check("the headline is what landed, the whole boost (both legs here)",
      w["total_sats"] == round((IN_SONG + TOTAL * 97 // 100) / 1000))
w = songs.place(w, c)
check("and place() names the song, verified", w["song_verified"] and songs.song_line(w) == "🎵 Bitcoin Money")


print("\nthe note")
i = songs.place(boost(position=7300.0), cache())
c = cache()
check("a remoteItem with no title goes to Podcast Index, with the artist",
      songs.song_line(i, {"LOCAL_BITCOINERS_INDEX_KEY": "k", "LOCAL_BITCOINERS_INDEX_SECRET": "s"}, c,
                      pi_get=lambda *a, **k: {"episode": {"title": "Bitcoin Money", "feedAuthor": "Captain Youth"}})
      == "🎵 Bitcoin Money - Captain Youth")


def boom(*a, **k):
    raise TimeoutError


check("a failed lookup costs the line", songs.song_line(
    i, {"LOCAL_BITCOINERS_INDEX_KEY": "k", "LOCAL_BITCOINERS_INDEX_SECRET": "s"}, cache(), pi_get=boom) is None)
titled = dict(i, song=dict(i["song"], title="Bitcoin Money"))
check("the remoteItem's own title wins, with no artist", songs.song_line(titled) == "🎵 Bitcoin Money")
i["song_line"] = "🎵 Bitcoin Money - Captain Youth"
i.update(guests=[], episode_url=None, sender_name="Satoshi")
lines = format_note_from_info(i).split("\n")
ep = next(n for n, l in enumerate(lines) if l.startswith("🎙️"))
check("the 🎵 line follows the episode line, before the 🔗 line",
      lines[ep + 1] == i["song_line"] and lines[ep + 2].startswith("🔗"))
plain = dict(i, song_line=None)
check("no song, no line: the note is as it was", "🎵" not in format_note_from_info(plain))


print("\nthe tags")
c = cache()
c["guid_to_fountain"] = {EP: {"guid": EP, "title": "ATL BitLab | Ep. 040", "guests": [], "fountain_id": None}}
check("an item guid the LB feed does not list gets no episode pair (nor a song pair)",
      not [t for t in bot.note_tags(bot.TAGGED, [], dict(i, item_guid="not-ours"), cache())
           if t[0] == "i" and "item" in t[1]])
tags = bot.note_tags(bot.TAGGED, [], i, c)
it = [t for t in tags if t[0] in ("i", "k")]
check("show pair, episode pair, then the song's pair with no k", it == [
    ["i", f"podcast:guid:{LB_FEED_GUID}"], ["k", "podcast:guid"],
    ["i", f"podcast:item:guid:{EP}"], ["k", "podcast:item:guid"],
    ["i", f"podcast:guid:{SONG_FEED}"], ["i", f"podcast:item:guid:{SONG_ITEM}"]])
check("never more than two items", sum(1 for t in tags if t[0] == "i" and t[1].startswith("podcast:item:guid:")) == 2)
check("the claim tags still go on", ["t", "boost"] in tags and any(t[0] == "amount" for t in tags))
check("a COVERED note carries no song tags (and no NIP-73 at all)",
      not [t for t in bot.note_tags(bot.COVERED, [], i, c) if t[0] == "i"])
no_ep = dict(i, item_guid=None, episode_number=None)
check("no episode pair, no song pair", not [t for t in bot.note_tags(bot.TAGGED, [], no_ep, c)
                                            if t[0] == "i" and SONG_FEED in t[1]])
check("an unverified song turns TAGGED into PLAIN",
      bot.song_verdict(bot.TAGGED, "x", dict(i, song_verified=False))[0] == bot.PLAIN)
check("a verified one stays TAGGED", bot.song_verdict(bot.TAGGED, "x", i)[0] == bot.TAGGED)
check("COVERED is untouched", bot.song_verdict(bot.COVERED, "x", dict(i, song_verified=False))[0] == bot.COVERED)


print("\nthe record OnlyBoosts' collector reads for a covered boost")
r = songs.song_record(i, "f" * 64, cache())
check("in their shape", r == {"payment_hash": i["payment_hash"], "settled_at": i["settled_at"],
                              "host_feed": LB_FEED_GUID, "host_item": EP, "track_feed": SONG_FEED,
                              "track_item": SONG_ITEM, "pct": 97.0})
check("none when the show's whole share landed",
      songs.song_record(songs.place(boost(our=WHOLE, position=7300.0), cache()), "f" * 64, cache()) is None)
check("none without a covering note", songs.song_record(i, None, cache()) is None)


print("\nthe duplicate search looks under the song")
T0 = cov._ts(i["settled_at"])
K = PrivateKey()
I_SONG = [["i", f"podcast:guid:{SONG_FEED}"], ["i", f"podcast:item:guid:{SONG_ITEM}"]]
donor = sign_event("great track", K.bech32(), tags=[["i", f"podcast:guid:{LB_FEED_GUID}"]] + I_SONG,
                   created_at=T0 + 20)
filed = {"id": donor["id"], "ts": donor["created_at"], "sats": 1000, "msg": "great track",
         "booster": {"pk": K.public_key.hex(), "npub": hex_to_npub(K.public_key.hex())},
         "episode": {"guid": SONG_ITEM}}
GOOD = {"wss://relay.fountain.fm": rn.OK, "wss://a": rn.OK, "wss://b": rn.OK}
asked = []


def fetch_index(since, guids):
    asked.append(tuple(guids))
    return [filed] if guids == [SONG_FEED] else []


lk = bot.Look(T0, [SONG_FEED], fetch_index=fetch_index, sweep=lambda g, since: ({}, GOOD))
einfo = bot.engine_info(dict(i, sender_npub=hex_to_npub(K.public_key.hex())), cache())
check("the song's item counts as this boost's", SONG_ITEM in einfo["item_guids"] and EP in einfo["item_guids"])
check("the index is asked under the song's feed, separately", (SONG_FEED,) in asked)
v = bot.judge(einfo, lk, T0 + 4000, set(), song=SONG_FEED)
check("a donor's note filed under the song covers the boost", v["decision"] == bot.COVERED
      and (v["record"] or {}).get("id") == donor["id"])
v = bot.judge(einfo, lk, T0 + 4000, set(), song=None)
check("searched under the show alone, it is missed (why the song's feed is asked)", v["decision"] == bot.TAGGED)
lk = bot.Look(T0, [SONG_FEED], fetch_index=lambda s, g: [],
              sweep=lambda g, since: ({donor["id"]: donor} if g == SONG_FEED else {}, GOOD))
v = bot.judge(einfo, lk, T0 + 4000, set(), song=SONG_FEED)
check("the relay sweep under the song finds it too", v["decision"] == bot.COVERED
      and (v["event"] or {}).get("id") == donor["id"])
bad = {"wss://relay.fountain.fm": "timeout", "wss://a": rn.OK, "wss://b": rn.OK}
lk = bot.Look(T0, [SONG_FEED], fetch_index=lambda s, g: [],
              sweep=lambda g, since: ({}, bad if g == SONG_FEED else GOOD))
v = bot.judge(einfo, lk, T0 + 60, set(), song=SONG_FEED)
check("a song sweep that cannot rule a note out is a hold, never a claim", v["decision"] == bot.HOLD)


def down(since, guids):
    if guids == [SONG_FEED]:
        raise cov.CoverageUnavailable("down")
    return []


lk = bot.Look(T0, [SONG_FEED], fetch_index=down, sweep=lambda g, since: ({}, GOOD))
anon = bot.engine_info(dict(i, sender_npub=None), cache())
v = bot.judge(anon, lk, T0 + 60, set(), song=SONG_FEED)
check("the index down under the song, no npub: a hold", v["decision"] == bot.HOLD)
check("a boost while the show talks is not matched against the song's notes",
      bot.Look(T0, [SONG_FEED], fetch_index=fetch_index, sweep=lambda g, s: ({}, GOOD)).view(None)[0] == [])

print("\nthe wall record's song fields (the card's \"During <title> by <artist>\" line)")
import boost_wall  # noqa: E402
import build_boost_wall as bbw  # noqa: E402
SONG_XML = f"""<rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
<itunes:author>Captain Youth</itunes:author>
<item><title>Bitcoin Money</title><guid>{SONG_ITEM}</guid></item></channel></rss>""".encode()


class Resp:
    def __init__(self, body):
        self.content = body

    def raise_for_status(self):
        pass


calls = []


def get(url, **kw):
    calls.append(url)
    return Resp(SONG_XML)


split = dict(songs.place(boost(position=7300.0), cache())["song"], feed_url="https://wavlake.com/feed/music/x")
c = cache()
meta = songs.song_meta(split, c, get=get)
check("guids, the title alone and the channel's artist", meta == {
    "song_item_guid": SONG_ITEM, "song_feed_guid": SONG_FEED,
    "song_title": "Bitcoin Money", "song_artist": "Captain Youth"})
songs.song_meta(split, c, get=get)
check("the song's feed is read once per run", len(calls) == 1)
check("the remoteItem's own title wins", songs.song_meta(dict(split, title="BM"), c, get=get)["song_title"] == "BM")
check("an unreadable song feed keeps the guids", songs.song_meta(split, cache(), get=boom) == {
    "song_item_guid": SONG_ITEM, "song_feed_guid": SONG_FEED})
check("no song, no fields", songs.song_meta(None) == {})
ev = {"id": "e" * 64, "pubkey": "c" * 64, "created_at": 1, "kind": 1, "tags": [], "content": "x"}
rec = boost_wall.build_record(ev, info={"payment_hash": "ph" * 32, "total_sats": 333}, song=meta)
check("build_record writes them", rec["song_title"] == "Bitcoin Money" and rec["song_item_guid"] == SONG_ITEM)
wall = {}
boost_wall.upsert(wall, boost_wall.build_record(None, info={"payment_hash": "ph" * 32, "total_sats": 333,
                                                            "settled_at": "2026-12-09T20:38:07Z"}))
boost_wall.upsert(wall, rec)
r = next(iter(wall.values()))
check("upsert carries them onto the payment's record", r.get("song_artist") == "Captain Youth")
rows = {"ph" * 32: {"payment_hash": "ph" * 32, "total_sats": "333", "song_sats": "324"}}
check("the ledger's share fills song_sats and show_sats", boost_wall.fill_song_sats(wall, rows) == 1
      and (r["song_sats"], r["show_sats"]) == (324, 9))
check("and a second pass changes nothing", boost_wall.fill_song_sats(wall, rows) == 0)
rows["ph" * 32]["song_sats"] = "0"
check("a ledger row with no song share clears them (named for readers only)",
      boost_wall.fill_song_sats(wall, rows) == 1 and "song_sats" not in r and "show_sats" not in r)
check("a payment the ledger has not booked is left alone", boost_wall.fill_song_sats(wall, {}) == 0)
bare = {"k": {"payment_hash": "ab" * 32}}
ledger = {"ab" * 32: {"payment_hash": "ab" * 32, "episode_num": "040", "split_source": "rss(episode_040)+song(97)"}}
c = cache()
c["song_meta"] = {("https://wavlake.com/feed/music/x", SONG_ITEM): ("Bitcoin Money", "Captain Youth")}
check("the build backfills a record its ledger row booked a song for",
      bbw.backfill_song_fields(bare, ledger, c) == 1 and bare["k"]["song_artist"] == "Captain Youth")
check("a record that already names its song is left as it is", bbw.backfill_song_fields(bare, ledger, c) == 0)
ledger["ab" * 32]["split_source"] = "rss(episode_040)+song(50)"
check("a percentage no split of the episode has names nothing",
      bbw.backfill_song_fields({"k": {"payment_hash": "ab" * 32}}, ledger, c) == 0)

print("\nthe split on the wall card, written when the note posts")
check("OnlyBoosts' rounding: 333 at 97% is 323 / 10", songs.split_song_sats(333, 97) == (323, 10))
check("100 at 97% is 97 / 3", songs.split_song_sats(100, 97) == (97, 3))
check("OnlyBoosts' own cases", songs.split_song_sats(1000, 90) == (900, 100)
      and songs.split_song_sats(333, 99) == (330, 3) and songs.split_song_sats(5, 50) == (3, 2))
check("the two always add up", all(sum(songs.split_song_sats(t, p)) == t
                                   for t in (0, 1, 7, 333, 2222, 42000) for p in (0, 1, 33.3, 50, 97, 100)))
played = {"remote_pct": 97.0, "feed_guid": SONG_FEED, "item_guid": SONG_ITEM}
check("a verified song: the split", songs.song_split({"source": "keysend", "song": played,
      "song_verified": True, "total_sats": 333}) == {"song_sats": 323, "show_sats": 10})
check("a song named for readers only: no split", songs.song_split({"source": "keysend", "song": played,
      "song_verified": False, "total_sats": 333}) == {})
web = {"source": "website", "site_song_intent": {"pct": 97.0}, "played": played, "total_sats": 100}
check("a website song boost whose receipt names the song: the split",
      songs.song_split(dict(web, site_receipts=True, song_verified=True)) == {"song_sats": 97, "show_sats": 3})
check("one whose receipt names no song: none", songs.song_split(dict(web, site_receipts=True)) == {})
meta = {"song_item_guid": SONG_ITEM, "song_feed_guid": SONG_FEED, "song_title": "Bitcoin Money"}
rec = boost_wall.build_record({"id": "e" * 64}, {"payment_hash": "f" * 64, "total_sats": 333},
                              song=dict(meta, song_sats=323, show_sats=10))
check("the record carries the split beside the song", rec.get("song_sats") == 323 and rec.get("show_sats") == 10)
rec = boost_wall.build_record({"id": "e" * 64}, {"payment_hash": "f" * 64, "total_sats": 333}, song=meta)
check("no split given, none on the record", "song_sats" not in rec and "show_sats" not in rec)
real_meta = songs.song_meta
songs.song_meta = lambda song, cache=None: meta if song else {}
check("the bot's song_fields: the song and its split together",
      bot.song_fields({"source": "keysend", "song": played, "song_verified": True, "total_sats": 333}, {})
      == dict(meta, song_sats=323, show_sats=10))
check("…and nothing for a boost that names no song", bot.song_fields({"source": "keysend", "total_sats": 333}, {}) == {})
songs.song_meta = real_meta
check("the ledger and the wall read one decision", "return songs.booked_song_pct(info)" in
      (Path(__file__).resolve().parent.parent / "sats-log" / "local_bitcoiners_satslog.py").read_text())

print("\nall ok" if not FAILURES else f"\n{len(FAILURES)} FAILED")
sys.exit(1 if FAILURES else 0)
