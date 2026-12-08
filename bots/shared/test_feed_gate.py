#!/usr/bin/env python3
"""Offline regression test for the feed gate — the check that keeps another
show's boost off the Local Bitcoiners profile.

The node is a shared Lightning value-split recipient, so every incoming-payment
path has to positively identify our feed. That has failed three times, each
time in a different path (see "The feed gate" in bots/CLAUDE.md). This test
pins the two things that fail silently:

  1. the VERDICT SEMANTICS of feed_verdict — one OTHER vote is decisive, a
     missing or placeholder signal abstains rather than mismatching;
  2. the DISPATCH SHAPE of _classify_fountain_boost — every BOLT11 boost-page
     host either has a dedicated reader with its own gate, or goes through the
     generic unknown-host check. A host that reaches neither is the 2026-09-10
     bug (two Chad and Reeds boosts paged at truefans.fm, published as LB).

Since 2026-09-12 it also pins the feed REGISTRY (shared/feeds.py — one
description of a show, and the wallet allowlist that keeps a sub-wallet's
second leg of the same boost from becoming a second note), the UNROUTED log
every drop lands in, and the boost_session index the publisher dedupes legs by.

No network: requests.get is stubbed with canned pages. Run it from anywhere:

    python3 bots/shared/test_feed_gate.py
"""

import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import boost_formatter as bf  # noqa: E402

# No payment descriptor unless a test supplies one. Every check written before
# the descriptor read (2026-12-05) runs against this, which is the proof of the
# read's fail-safe: with no descriptor the readers behave exactly as they did.
bf.fetch_boost_descriptor = lambda url: None

FAILURES = []


def check(label, cond):
    print(f"  {'ok  ' if cond else 'FAIL'}  {label}")
    if not cond:
        FAILURES.append(label)


# ── 1. feed_verdict semantics ────────────────────────────────────────────────
def test_feed_verdict():
    print("feed_verdict")
    v = bf.lb_feed_verdict
    check("feed guid names LB -> match",
          v({"guid": bf.LB_FEED_GUID}) == bf.FEED_MATCH)
    check("feed id names LB -> match",
          v({"feed_id": bf.LB_FEED_ID}) == bf.FEED_MATCH)
    check("another show's title -> other",
          v({"title": "Chad and Reeds Podcast"}) == bf.FEED_OTHER)
    check("no signal at all -> absent",
          v({}) == bf.FEED_ABSENT)
    check("feedId '0' is absent, not a mismatch",
          v({"feed_id": "0"}) == bf.FEED_ABSENT)
    check("empty title abstains rather than voting other",
          v({"title": ""}) == bf.FEED_ABSENT)
    # Mixed signals are untrustworthy: one OTHER outvotes a MATCH.
    check("LB guid + another show's title -> other",
          v({"guid": bf.LB_FEED_GUID, "title": "Chad and Reeds Podcast"})
          == bf.FEED_OTHER)


# ── 2. host parsing ──────────────────────────────────────────────────────────
def test_host_matching():
    print("boost-page host matching")
    known = bf._is_known_boost_page_host
    check("fountain.fm is known", known("https://fountain.fm/episode/abc"))
    check("castamatic.com is known", known("https://castamatic.com/boost/abc"))
    check("a subdomain of a known host is known",
          known("https://www.castamatic.com/boost/abc"))
    check("truefans.fm is not known", not known("https://truefans.fm/x/y"))
    # A substring test on the URL — which is what the dispatch used to do —
    # lets an arbitrary host borrow a known host's reader AND its gate.
    check("a known host in the PATH does not count as that host",
          not known("https://evil.example/castamatic.com/boost/abc"))
    check("a known host in the QUERY does not count as that host",
          not known("https://evil.example/x?u=fountain.fm"))


# ── 3. the generic unknown-host page check ───────────────────────────────────
class _Resp:
    def __init__(self, text):
        self.text = text

    def raise_for_status(self):
        pass


def test_unknown_host_feed():
    print("unknown-host page check")
    pages = {
        # The real shape of the 2026-09-10 misfile: an app page for another
        # show. Names us nowhere.
        "https://truefans.fm/chad-and-reeds-podcast/6aa20397":
            '<title>TrueFans | Shows | 006.</title>'
            '<script>{"title":"Chad and Reeds Podcast"}</script>',
        # A hypothetical new app paging a genuine LB boost: the show name is
        # on the page, so the boost is ours.
        "https://newapp.example/boost/1":
            '<title>NewApp | Boost</title><h1>Local Bitcoiners</h1>',
        # Identity by feed guid rather than by name.
        "https://newapp.example/boost/2":
            f'<meta name="podcast-guid" content="{bf.LB_FEED_GUID}">',
    }
    real_get = bf.requests.get

    def fake_get(url, **kw):
        if url in pages:
            return _Resp(pages[url])
        raise OSError("unreachable")

    bf.requests.get = fake_get
    try:
        cache = {}
        f = bf._unknown_host_feed
        check("page for another show -> other",
              f("https://truefans.fm/chad-and-reeds-podcast/6aa20397", cache) == "other")
        check("page naming Local Bitcoiners -> lb",
              f("https://newapp.example/boost/1", cache) == "lb")
        check("page carrying the LB feed guid -> lb",
              f("https://newapp.example/boost/2", cache) == "lb")
        check("unreachable page -> unknown (never silently 'other')",
              f("https://newapp.example/boost/404", cache) == "unknown")
        # One fetch per URL per run: a batch of boosts from one app is cheap.
        calls = []
        bf.requests.get = lambda url, **kw: (calls.append(url), fake_get(url, **kw))[1]
        f("https://newapp.example/boost/1", cache)
        check("a verdict already in the cache is not re-fetched", not calls)
    finally:
        bf.requests.get = real_get


# ── 4. end-to-end: the two misfiled boosts, and a real LB one ────────────────
def test_classify_dispatch():
    print("classify_lb_tx dispatch")
    real_get = bf.requests.get

    def fake_get(url, **kw):
        if url.startswith("https://truefans.fm/"):
            return _Resp('<title>TrueFans | Shows | 006.</title>'
                         '<script>{"title":"Chad and Reeds Podcast"}</script>')
        raise OSError("unreachable")

    bf.requests.get = fake_get
    try:
        # A cache whose RSS index is already built (empty) so nothing reaches
        # the network but the boost page itself.
        cache = bf.make_cache()
        cache["guid_to_fountain"] = {}
        cache["num_to_rss_item"] = {}

        def classify(desc, ph):
            return bf.classify_lb_tx({
                "type": "incoming", "state": "settled", "description": desc,
                "paymentHash": ph, "settledAt": "2026-09-10T03:21:52Z",
                "amount": 527000,
            }, cache)

        tf = ("rss::payment::boost https://truefans.fm/chad-and-reeds-podcast/"
              "6aa20397a90daa0ed6b235cd?payment=50e507b4 Liberty Boost!")
        check("a boost paged on an unrecognized host for another show is dropped",
              classify(tf, "88ed6060" * 8) is None)

        # The stream path is fail-closed by construction — it matches only a
        # fountain.fm URL. Pin that, since it is why the truefans.fm STREAMS on
        # the node were never filed.
        ts = ("rss::payment::stream https://truefans.fm/chad-and-reeds-podcast/"
              "6aa20397a90daa0ed6b235cd")
        check("a stream on an unrecognized host is dropped",
              classify(ts, "ce362322" * 8) is None)
    finally:
        bf.requests.get = real_get


# ── 5. source scan: no BOLT11 host may be dispatched by substring ────────────
def test_no_substring_host_dispatch():
    print("source scan: host dispatch is parsed, not substring")
    src = (Path(bf.__file__).with_suffix(".py")).read_text(encoding="utf-8")
    body = src.split("def _classify_fountain_boost", 1)[1] \
              .split("\ndef _classify_castamatic_boost", 1)[0]
    for host in bf.KNOWN_BOOST_PAGE_HOSTS:
        # `"fountain.fm" in episode_url` matches any URL merely CONTAINING the
        # host, which both mis-routes the reader and skips that reader's gate.
        bad = re.search(rf'["\'][^"\']*{re.escape(host)}[^"\']*["\']\s+in\s+\w*episode_url',
                        body)
        check(f"{host} is not dispatched by a substring test on the URL", not bad)
    check("the unknown-host gate is wired into the BOLT11 boost path",
          "_is_known_boost_page_host" in body and "_unknown_host_feed" in body)
    check("an unreachable unknown host defers rather than publishing",
          "feed_unverified = True" in body)


# ── 6. the registry: one description of a show ──────────────────────────────
def test_registry():
    print("feed registry")
    import feeds
    lb = feeds.LB
    check("the classifier's LB constants are views onto the registry",
          bf.LB_FEED_GUID == lb.guid and bf.LB_FEED_ID == lb.feed_id
          and bf.LB_SHOW_ID == lb.fountain_show_id and bf.RSS_FEED == lb.feed_url
          and bf.LB_SHOW_TITLE == lb.title and bf.LB_PAGE_MARKERS == lb.page_markers)
    m = bf.LB_WEBSITE_RE.match("LocalBitcoinersEp028")
    check("the website comment regex still captures the episode number",
          m is not None and m.group(1) == "028"
          and bf.LB_WEBSITE_RE.match("LocalBitcoinersShow") is not None)
    check("another site's comment prefix is not ours",
          bf.LB_WEBSITE_RE.match("SoloPodEp001") is None)
    ident = feeds.identify_feed
    check("an LB keysend identifies as localbitcoiners",
          ident({"title": "Local Bitcoiners", "feed_id": "7683299"}) == "localbitcoiners")
    check("Chad and Reeds by podhome url with feedId 0",
          ident({"title": "Chad and Reeds Podcast", "feed_id": "0",
                 "feed_url": "https://serve.podhome.fm/rss/7c6f7875-2b73-491e-b32c-e2c8d6e91d53"})
          == "chad-and-reeds")
    check("Chad and Reed's second guid + apostrophe title is the same show",
          ident({"guid": "6ec986d8-5b37-5237-b801-30b1efb5846c",
                 "title": "Chad and Reed's Podcast"}) == "chad-and-reeds")
    check("Bowl After Bowl by guid alone",
          ident({"guid": "2d418249-453a-5714-8abc-5b657570b641"}) == "bowl-after-bowl")
    check("a Fountain show id is decisive on its own",
          ident({"fountain_show_id": "IFLdE3GAAG8B4knvF48F"}) == "chad-and-reeds"
          and ident({"fountain_show_id": lb.fountain_show_id}) == "localbitcoiners"
          and ident({"fountain_show_id": "nope"}) is None)
    check("an unregistered show is nobody's", ident({"title": "Homegrown Hits"}) is None)
    check("no signal is nobody's", ident({}) is None and ident(None) is None)
    check("mixed signals are nobody's (LB guid, Chad and Reeds title)",
          ident({"guid": lb.guid, "title": "Chad and Reeds Podcast"}) is None)
    ours = [f for f in feeds.FEEDS.values() if f.ours]
    check("Local Bitcoiners is the only show these bots publish for",
          [f.slug for f in ours] == ["localbitcoiners"])
    check("no two of our shows share an ingest wallet",
          sum(len(f.ingest_app_ids) for f in ours)
          == len(set().union(*(f.ingest_app_ids for f in ours))))
    check("the host leg wallet (4) and direct keysends (None) are LB ingest wallets",
          {4, None} <= lb.ingest_app_ids)
    check("the lb_v4v sub-wallet (57) is NOT an ingest wallet",
          57 not in lb.ingest_app_ids)


# ── 7. the wallet gate: one boost, two legs, one row ────────────────────────
def _offline_cache():
    cache = bf.make_cache()
    cache["guid_to_fountain"] = {}
    cache["num_to_rss_item"] = {}
    cache["channel_value_all"] = []
    return cache


def _no_network(url, **kw):
    raise OSError(f"test tried to reach the network: {url}")


LB_KEYSEND = {
    "type": "incoming", "state": "settled", "amount": 10_000_000,
    "paymentHash": "ab" * 32, "settledAt": "2026-09-11T21:00:00Z",
    "boostagram": {
        "action": "boost", "podcast": "Local Bitcoiners", "feedId": "7683299",
        "url": "https://feeds.fountain.fm/uv4pyDVtNAiiCCx5emOU",
        "episode": "Reducing Friction and Increasing Velocity builds Culture | Ep. 028",
        "message": "great show", "appName": "TestApp", "senderName": "tester",
        "valueMsatTotal": 10_000_000,
    },
}


def test_wallet_gate():
    print("wallet gate (feeds.LB.ingest_app_ids)")
    real_get = bf.requests.get
    bf.requests.get = _no_network
    try:
        cache = _offline_cache()
        on_sub = dict(LB_KEYSEND, appId=57)
        check("an LB boost that settled in the sub-wallet is not classified",
              bf.classify_lb_tx(on_sub, cache) is None)
        rec = cache["unrouted"][-1] if cache["unrouted"] else {}
        check("…and is logged as unrouted on the wallet path, attributed to LB",
              rec.get("path") == "wallet" and rec.get("app_id") == "57"
              and rec.get("feed") == "localbitcoiners" and rec.get("our_sats") == 10_000)
        check("the unrouted record has exactly the documented columns",
              set(rec) == set(bf.UNROUTED_COLUMNS))
        info = bf.classify_lb_tx(dict(LB_KEYSEND, appId=4), cache)
        check("the same boost in the host wallet is classified",
              info is not None and info["source"] == "keysend" and info["total_sats"] == 10_000)
        check("a direct keysend (no appId at all) is classified",
              bf.classify_lb_tx(dict(LB_KEYSEND), cache) is not None)
        n = len(cache["unrouted"])
        bf.classify_lb_tx({"type": "incoming", "state": "settled", "appId": 57,
                           "description": "", "amount": 21000, "paymentHash": "cd" * 32,
                           "settledAt": "2026-09-11T21:00:00Z"}, cache)
        check("a plain payment to the sub-wallet (a zap, a transfer) is not logged",
              len(cache["unrouted"]) == n)
        # The live 2026-09-14 test boost: the website's second leg, 32 sats
        # into the sub-wallet with the LNURL comment and nothing else.
        bf.classify_lb_tx({"type": "incoming", "state": "settled", "appId": 57,
                           "description": "LocalBitcoinersEp028", "amount": 32000,
                           "paymentHash": "ef" * 32, "settledAt": "2026-09-14T12:12:48Z"}, cache)
        rec = cache["unrouted"][-1]
        check("a website leg in the sub-wallet is logged as OUR show's second leg",
              rec["path"] == "wallet" and rec["feed"] == "localbitcoiners" and rec["our_sats"] == 32)
    finally:
        bf.requests.get = real_get


# ── 8. every drop is a record, and a URL-less BOLT11 boost is a drop ────────
def test_unrouted_records():
    print("unrouted records")
    real_get = bf.requests.get
    bf.requests.get = _no_network
    try:
        cache = _offline_cache()
        cr = dict(LB_KEYSEND, appId=4, paymentHash="ef" * 32)
        cr["boostagram"] = dict(LB_KEYSEND["boostagram"], podcast="Chad and Reeds Podcast",
                                feedId="0", url="https://serve.podhome.fm/rss/7c6f7875-2b73-491e-b32c-e2c8d6e91d53")
        check("a Chad and Reeds keysend in our wallet is still dropped by the feed gate",
              bf.classify_lb_tx(cr, cache) is None)
        rec = cache["unrouted"][-1] if cache["unrouted"] else {}
        check("…and the unrouted record names the show it belongs to",
              rec.get("path") == "keysend" and rec.get("feed") == "chad-and-reeds"
              and rec.get("feed_title") == "Chad and Reeds Podcast")

        bare = {"type": "incoming", "state": "settled", "appId": 4, "amount": 5_000_000,
                "description": "rss::payment::boost", "paymentHash": "01" * 32,
                "settledAt": "2026-09-11T21:00:00Z"}
        check("a BOLT11 boost with no boost page URL is dropped, not published empty",
              bf.classify_lb_tx(bare, cache) is None)
        rec = cache["unrouted"][-1] if cache["unrouted"] else {}
        check("…and is logged on the bolt11 path", rec.get("path") == "bolt11"
              and rec.get("payment_hash") == "01" * 32)
        check("record_unrouted with no cache is a harmless no-op",
              bf.record_unrouted(None, bare, "bolt11", "x") is None)

        # The recurring live case: a Chad and Reeds boost that arrives through
        # Fountain. The page gate refuses it; the record should name the show.
        def fountain_page(url, **kw):
            if url.startswith("https://fountain.fm/episode/"):
                return _Resp('<a href="https://fountain.fm/show/IFLdE3GAAG8B4knvF48F">show</a>')
            raise OSError("unreachable")
        bf.requests.get = fountain_page
        cr_fountain = {"type": "incoming", "state": "settled", "appId": 4, "amount": 33000,
                       "description": "rss::payment::boost https://fountain.fm/episode/G8YZMq5ImH5H98L3BMuy hi",
                       "paymentHash": "45" * 32, "settledAt": "2026-09-13T23:12:58Z"}
        check("a Chad and Reeds boost arriving through Fountain is dropped",
              bf.classify_lb_tx(cr_fountain, cache) is None)
        rec = cache["unrouted"][-1] if cache["unrouted"] else {}
        check("…and the record names Chad and Reeds from the page's show id",
              rec.get("path") == "bolt11" and rec.get("feed") == "chad-and-reeds")
        cr_stream = dict(cr_fountain, paymentHash="67" * 32,
                         description="rss::payment::stream https://fountain.fm/episode/G8YZMq5ImH5H98L3BMuy")
        check("the same show's Fountain stream is dropped and named too",
              bf.classify_lb_tx(cr_stream, cache) is None
              and cache["unrouted"][-1].get("feed") == "chad-and-reeds")
    finally:
        bf.requests.get = real_get


# ── 9. a website leg carries its boost_session; sessions index legs ─────────
def test_boost_session():
    print("boost_session on website legs")
    real_get = bf.requests.get
    bf.requests.get = _no_network
    try:
        cache = _offline_cache()
        ph = "23" * 32
        cache["kind_30078"][ph] = {
            "content": "hello from the site",
            "tags": [["d", ph], ["sender", ""], ["amount", "330000"], ["amount_total", "1000000"],
                     ["recipient", "reed@getalby.com"], ["boost_session", "sess-1"],
                     ["item_guid", "guid-028"], ["episode_title", "Ep. 028"]],
        }
        cache["kind_30078_by_d"]["sess-1"] = []
        tx = {"type": "incoming", "state": "settled", "appId": 4, "amount": 330000,
              "description": "LocalBitcoinersEp028", "paymentHash": ph,
              "settledAt": "2026-09-11T21:00:00Z"}
        info = bf.classify_lb_tx(tx, cache)
        check("a website leg is classified and carries its boost_session",
              info is not None and info["source"] == "website"
              and info.get("boost_session") == "sess-1")

        ev = {}
        bf.record_published_event(ev, "h1", "e1", "2026-09-11T21:00:00Z", boost_session="sess-1")
        bf.record_published_event(ev, "h2", "e1", "2026-09-11T21:00:01Z",
                                  boost_session="sess-1", sibling_of="h1")
        bf.record_published_event(ev, "h3", "e3", "2026-09-11T21:00:02Z")
        check("published_sessions maps a session to the leg whose note was published",
              bf.published_sessions(ev) == {"sess-1": "h1"})
        check("a sibling record keeps the parent's event id",
              ev["h2"]["event_id"] == "e1" and ev["h2"]["sibling_of"] == "h1")
        check("records without a session are unchanged in shape",
              set(ev["h3"]) == {"event_id", "settled_at", "published_at"})
    finally:
        bf.requests.get = real_get


def test_podhome_move():
    """The feed moved to Podhome on 2026-11-25. Both URLs name LB (the old one
    rides every pre-move boostagram), and an item's Fountain id comes from
    contentLink, else a fountain.fm/episode/ <link>, else nothing."""
    print("podhome move")
    lb = bf.LB
    for u in ("https://serve.podhome.fm/rss/56fbb1aa-da79-5e4b-bebc-3b934ab8914c",
              "https://feeds.fountain.fm/uv4pyDVtNAiiCCx5emOU"):
        check(f"feed url {u} → LB",
              bf.feed_verdict({"feed_url": u, "title": "Local Bitcoiners"},
                              lb.identity()) == bf.FEED_MATCH)
        check(f"feed url {u} → identify_feed localbitcoiners",
              bf.identify_feed({"feed_url": u}) == "localbitcoiners")
    for fid in ("7683299", "8129640"):
        check(f"PI feed id {fid} → LB",
              bf.feed_verdict({"feed_id": fid, "title": "Local Bitcoiners"},
                              lb.identity()) == bf.FEED_MATCH)
    check("primary feed_url is Podhome",
          lb.feed_url == "https://serve.podhome.fm/rss/56fbb1aa-da79-5e4b-bebc-3b934ab8914c")
    fid = bf._item_fountain_id
    check("contentLink wins over <link>",
          fid('<link>https://fountain.fm/episode/BBB</link>'
              '<podcast:contentLink href="https://fountain.fm/episode/AAA">x</podcast:contentLink>') == "AAA")
    check("Fountain <link> alone → its id",
          fid("<link>https://fountain.fm/episode/HNqXnzeY6eLR0cIFPkuz</link>") == "HNqXnzeY6eLR0cIFPkuz")
    check("non-Fountain <link> (Ep. 001's nostree.me) → None",
          fid("<link>https://nostree.me/npub1cvcgs83gw6pc</link>") is None)
    check("site <link> → None", fid("<link>https://localbitcoiners.com/</link>") is None)
    check("no link at all → None", fid("<title>x</title>") is None)


def test_episode_page_link():
    """The 🔗 line is the site's /ep### page whenever the episode is known, for
    every source (byte-identical to the site-signed show note), and the boost's
    own URL otherwise."""
    print("episode page link")
    epu = bf.episode_page_url
    check("padded number → /ep038", epu({"episode_number": "038"}) == "https://localbitcoiners.com/ep038")
    check("unpadded number → /ep001", epu({"episode_number": "1"}) == "https://localbitcoiners.com/ep001")
    check("show-level → None", epu({"episode_number": "038", "show_level": True}) is None)
    check("no number → None", epu({"episode_number": None}) is None)
    check("non-numeric → None", epu({"episode_number": "abc"}) is None)
    check("Ep. 001's Fountain title (no number) → /ep001",
          epu({"episode_number": None, "episode_id": "",
               "episode_title": "Local Bitcoiners • 001. Starting and Growing Meetups"})
          == "https://localbitcoiners.com/ep001")
    base = {"message": "", "total_sats": 111, "app_name": "Fountain", "sender_npub": None,
            "sender_name": "", "source": "fountain_boost", "guests": [],
            "episode_title": "Local Bitcoiners • Ep. 038", "legs_failed": 0}
    note = bf.format_note_from_info({**base, "episode_number": "038",
                                     "episode_url": "https://fountain.fm/episode/HNqXnzeY6eLR0cIFPkuz"})
    check("Fountain boost prints the site page, not Fountain",
          "\n🔗 https://localbitcoiners.com/ep038\n" in note and "fountain.fm/episode" not in note)
    note = bf.format_note_from_info({**base, "episode_number": "038", "episode_url": None,
                                     "source": "website", "app_name": "localbitcoiners.com"})
    check("website boost with no Fountain id still gets the line",
          "\n🔗 https://localbitcoiners.com/ep038\n" in note)
    show = "https://fountain.fm/show/Q48WBr6nT3mrbwMZ8ydY"
    note = bf.format_note_from_info({**base, "episode_number": None, "show_level": True,
                                     "episode_title": "", "episode_url": show})
    check("show-level keeps its URL", f"\n🔗 {show}\n" in note)
    note = bf.format_note_from_info({**base, "episode_number": None, "episode_url": None})
    check("unknown episode with no URL prints no 🔗 line", "🔗" not in note)


# ── 12. a keysend on a Podhome-era episode takes its id from the map ────────
def test_keysend_episode_id_map():
    print("keysend boost: lb_episode_ids.json fallback")
    real_get, real_scrape = bf.requests.get, bf.scrape_fountain_episode
    bf.requests.get = _no_network
    bf.scrape_fountain_episode = lambda url: (None, [])
    try:
        # The live 2026-12-02 BoostMeBitch boost (2d472e65…): the Podhome feed
        # has no Fountain id for Ep. 039, so before this fallback the keysend
        # carried no episode_id and the publisher skipped it as a live boost.
        ks = dict(LB_KEYSEND, appId=4, boostagram=dict(
            LB_KEYSEND["boostagram"],
            episode="PlebLab and Embracing DIY Culture in Bitcoin w/Car: Austin, TX | Ep. 039"))
        cache = _offline_cache()
        cache["episode_id_map"] = {"039": "AeJtMnA7LR5dNrvg4a6R"}
        info = bf.classify_lb_tx(ks, cache)
        check("the map supplies the episode id",
              info is not None and info["episode_id"] == "AeJtMnA7LR5dNrvg4a6R")
        check("…and the note links the episode page",
              "🔗 https://localbitcoiners.com/ep039" in bf.format_note_from_info(info))
        cache = _offline_cache()
        cache["episode_id_map"] = {}
        info = bf.classify_lb_tx(ks, cache)
        check("an episode the map lacks still classifies, with no id",
              info is not None and info["episode_id"] is None and not info["show_level"])
    finally:
        bf.requests.get, bf.scrape_fountain_episode = real_get, real_scrape


# ── 13. a keysend with no Fountain id is published, not skipped ─────────────
def test_no_id_keysend_publishes():
    """Until 2026-12-03 the publisher skipped every keysend boost with no
    episode_id as a "live" boost, and the next published boost moved last_seen
    past it: Reed's own Ep. 015 boost and the 333-sat Ep. 039 one were lost
    that way on 2026-12-02. On the Podhome feed "no id" is every new episode
    until its first Fountain boost, so the note must stand on the boostagram."""
    print("keysend boost with no episode id: publishes")
    real_get, real_scrape = bf.requests.get, bf.scrape_fountain_episode
    bf.requests.get = _no_network
    bf.scrape_fountain_episode = lambda url: (None, [])
    try:
        ks = dict(LB_KEYSEND, appId=4, boostagram=dict(
            LB_KEYSEND["boostagram"],
            episode="A Brand New Episode w/Somebody: Somewhere | Ep. 040"))
        cache = _offline_cache()
        cache["episode_id_map"] = {}
        res = bf.build_note_from_tx(ks, cache=cache)
        check("the classifier hands the publisher a note",
              bool(res) and res["info"]["episode_id"] is None)
        note = (res or {}).get("note_text", "")
        check("…with the episode's title", "Ep. 040" in note)
        check("…the episode page link", "\n🔗 https://localbitcoiners.com/ep040\n" in note)
        check("…and the sats", "💰 10000 sats" in note)
    finally:
        bf.requests.get, bf.scrape_fountain_episode = real_get, real_scrape

    src = (Path(__file__).resolve().parent.parent
           / "boost-publisher" / "local_bitcoiners_boosts.py").read_text()
    m = re.search(r'if info\["source"\] == "keysend" and not info\.get\("episode_id"\):\n'
                  r'((?:[ ]{12}.*\n|\n)+)', src)
    check("the publisher still names the case", m is not None)
    body = m.group(1) if m else "continue"
    check("…and neither skips nor defers it",
          not re.search(r"^\s+(continue|break)\b", body, re.M))
    check("no '[skip] live keysend' line is left anywhere", "live keysend" not in src)


# ── 14. a payment the classifier could not finish is asked about again ──────
def test_retry_later():
    """A website leg whose kind 30078 no relay returns classifies as None, the
    same answer as an ordinary payment, and both bots used to walk past it for
    good. The classifier now marks it and the cursor stays behind it."""
    print("retry later: website leg with no 30078")
    from datetime import datetime, timezone
    real = bf.fetch_kind_30078
    bf.fetch_kind_30078 = lambda payment_hash, cache=None: None
    try:
        tx = {"type": "incoming", "state": "settled", "amount": 330_000, "appId": 4,
              "paymentHash": "cd" * 32, "settledAt": "2026-12-01T12:00:00Z",
              "description": "LocalBitcoinersEp039"}
        cache = _offline_cache()
        check("no 30078 → still None", bf.classify_lb_tx(tx, cache) is None)
        check("…but marked for a retry", "cd" * 32 in cache["retry_later"])
        now = datetime(2026, 12, 1, 13, 0, tzinfo=timezone.utc)
        check("held an hour in",
              bf.should_retry_later(cache, "cd" * 32, tx["settledAt"],
                                    bf.WEBSITE_30078_RETRY_SEC, now=now))
        late = datetime(2026, 12, 1, 19, 0, tzinfo=timezone.utc)
        check("let go past the window",
              not bf.should_retry_later(cache, "cd" * 32, tx["settledAt"],
                                        bf.WEBSITE_30078_RETRY_SEC, now=late))
        check("an ordinary non-boost payment is never held",
              not bf.should_retry_later(cache, "ef" * 32, tx["settledAt"],
                                        bf.WEBSITE_30078_RETRY_SEC, now=now))
        check("an unreadable stamp is never held",
              not bf.should_retry_later(cache, "cd" * 32, "",
                                        bf.WEBSITE_30078_RETRY_SEC, now=now))
    finally:
        bf.fetch_kind_30078 = real

    print("cursor_behind_held")
    c = bf.cursor_behind_held
    A, B, C, D = ("2026-12-01T10:00:00Z", "2026-12-01T11:00:00Z",
                  "2026-12-01T12:00:00Z", "2026-12-01T13:00:00Z")
    check("nothing held → the newest stamp, untouched", c(D, [B, D], [], A) == D)
    check("nothing held and nothing new → the prior cursor", c(A, [], [], A) == A)
    check("held in the middle → the newest processed stamp before it",
          c(D, [B, D], [C], A) == B)
    check("held first → the cursor does not move", c(D, [C, D], [B], A) == A)
    check("held last → everything before it is kept", c(C, [B, C], [D], A) == C)
    check("two held → behind the earlier", c(D, [B, D], [C, B + "x"], A) == B)
    check("no prior cursor and held first → None", c(D, [D], [B], None) is None)
    check("order of the processed stamps does not matter (sats-log walks newest first)",
          c(D, [D, B], [C], A) == B)


def test_refusal_is_final():
    """The page verdict is not stable: the same Chad and Reeds episode reads
    'other' when Fountain serves its page and 'unknown' on a timeout or a page
    with no show link, and 'unknown' is accepted. A refused payment that is
    asked about again on every run is therefore booked sooner or later, so
    both bots treat a refusal as final (load_refused_hashes)."""
    print("a refusal is final")
    url = "https://fountain.fm/episode/G8YZMq5ImH5H98L3BMuy"
    real_get = bf.requests.get
    try:
        bf.requests.get = lambda u, **kw: _Resp(
            '<a href="https://fountain.fm/show/IFLdE3GAAG8B4knvF48F">show</a>')
        check("page served → other", bf._fountain_episode_feed(url, _offline_cache()) == "other")
        bf.requests.get = _no_network
        check("same episode, request fails → unknown",
              bf._fountain_episode_feed(url, _offline_cache()) == "unknown")
        bf.requests.get = lambda u, **kw: _Resp("<html>Just a moment...</html>")
        check("same episode, a page with no show link → unknown",
              bf._fountain_episode_feed(url, _offline_cache()) == "unknown")

        bf.requests.get = lambda u, **kw: _Resp(
            '<a href="https://fountain.fm/show/IFLdE3GAAG8B4knvF48F">show</a>')
        cache = _offline_cache()
        tx = {"type": "incoming", "state": "settled", "appId": 4, "amount": 33000,
              "description": f"rss::payment::boost {url} hi",
              "paymentHash": "67" * 32, "settledAt": "2026-11-02T02:47:09Z"}
        check("refused", bf.classify_lb_tx(tx, cache) is None)
        check("…and the run knows it refused it", bf.refused_this_run(cache, "67" * 32))
        check("a payment it only walked past is not a refusal",
              not bf.refused_this_run(cache, "89" * 32) and not bf.refused_this_run(cache, ""))
        check("no cache → no refusal", not bf.refused_this_run(None, "67" * 32))
    finally:
        bf.requests.get = real_get

    src = (Path(__file__).resolve().parent.parent
           / "boost-publisher" / "local_bitcoiners_boosts.py").read_text()
    loop = src[src.index("    for tx in candidates:"):]
    check("the publisher skips a hash the unrouted log holds before classifying it",
          "refused = load_refused_hashes()" in src
          and 0 < loop.index("in refused:") < loop.index("build_note_from_tx(tx"))
    check("…and moves last_seen past a payment refused on this run",
          re.search(r"elif refused_this_run\(cache, tx_hash\):\n(?:\s*#.*\n)*"
                    r"\s+newest_ts = tx\.get\(\"settledAt\", newest_ts\)\n"
                    r"\s+seen_ts\.append\(newest_ts\)", loop) is not None)


def test_page_boost_unverified():
    """Castamatic and Tardbox accept a boost whose page names no feed (their
    gates drop only a positive OTHER). With no LB episode behind it either,
    that acceptance rests on nothing: the fetch-failed case booked and
    published Chad and Reeds boosts as ours on the spot. It is flagged now,
    which the publisher defers and the ledger holds."""
    print("page boosts with nothing behind them are unverified")
    real_get = bf.requests.get

    def tardbox(html):
        return {"type": "incoming", "state": "settled", "appId": 4, "amount": 33000,
                "description": "rss::payment::boost https://tardbox.com/boost/abc123",
                "paymentHash": "9a" * 32, "settledAt": "2026-09-18T20:00:19Z"}, html

    def row(label, value):
        return (f'<div class="boost-field"><strong class="boost-label">{label}:</strong>'
                f'<span class="boost-value">{value}</span></div>')
    try:
        tx, _ = tardbox(None)
        bf.requests.get = _no_network
        info = bf.classify_lb_tx(tx, _offline_cache())
        check("Tardbox page not fetched → accepted but unverified",
              bool(info) and info["feed_unverified"] is True and not info["episode_number"])

        bf.requests.get = lambda u, **kw: _Resp(row("Amount", "109 sats") + row("App", "BoostMeBitch"))
        info = bf.classify_lb_tx(tx, _offline_cache())
        check("page read, no Show row, no episode → unverified",
              bool(info) and info["feed_unverified"] is True)

        bf.requests.get = lambda u, **kw: _Resp(
            row("Episode", "Bitcoin Is For Everyone | Ep. 039") + row("Amount", "109 sats"))
        info = bf.classify_lb_tx(tx, _offline_cache())
        check("no Show row but an LB episode number → verified",
              bool(info) and info["feed_unverified"] is False and info["episode_number"] == "039")

        bf.requests.get = lambda u, **kw: _Resp(
            row("Show", "Local Bitcoiners") + row("Amount", "109 sats"))
        info = bf.classify_lb_tx(tx, _offline_cache())
        check("Show row names us, no episode (a show boost) → verified",
              bool(info) and info["feed_unverified"] is False)

        bf.requests.get = lambda u, **kw: _Resp(
            row("Show", "Chad and Reeds Podcast") + row("Amount", "109 sats"))
        cache = _offline_cache()
        check("Show row names another show → refused, as before",
              bf.classify_lb_tx(tx, cache) is None and bf.refused_this_run(cache, "9a" * 32))

        cm = {"type": "incoming", "state": "settled", "appId": 4, "amount": 3000,
              "description": "rss::payment::boost https://castamatic.com/boost/xyz",
              "paymentHash": "8f" * 32, "settledAt": "2026-08-28T11:30:58Z"}
        bf.requests.get = _no_network
        info = bf.classify_lb_tx(cm, _offline_cache())
        check("Castamatic JSON not fetched → accepted but unverified",
              bool(info) and info["feed_unverified"] is True)

        class _Json(_Resp):
            def __init__(self, data):
                super().__init__("")
                self._data = data
            def json(self):
                return self._data
        bf.requests.get = lambda u, **kw: _Json({"item_title": "New Episode", "value_msat_total": 9000})
        info = bf.classify_lb_tx(cm, _offline_cache())
        check("JSON read, names no feed, no LB episode → unverified",
              bool(info) and info["feed_unverified"] is True)

        bf.requests.get = lambda u, **kw: _Json(
            {"feed_title": "Local Bitcoiners", "item_title": "New Episode", "value_msat_total": 9000})
        info = bf.classify_lb_tx(cm, _offline_cache())
        check("JSON names our feed → verified", bool(info) and info["feed_unverified"] is False)

        bf.requests.get = lambda u, **kw: _Json(
            {"item_title": "Bitcoin Is For Everyone | Ep. 039", "value_msat_total": 9000})
        info = bf.classify_lb_tx(cm, _offline_cache())
        check("no feed field but an LB episode number → verified",
              bool(info) and info["feed_unverified"] is False)
    finally:
        bf.requests.get = real_get

    src = (Path(__file__).resolve().parent.parent
           / "boost-publisher" / "local_bitcoiners_boosts.py").read_text()
    check("the publisher's defer keys on the flag for every fountain_boost-source app",
          'if info["source"] == "fountain_boost" and info.get("feed_unverified"):' in src)



def test_castamatic_item_gate():
    """Castamatic's JSON names the item, never the feed. The 2026-12-08
    misfile: HeyCitizen's 3,333-sat boost of Chad and Reeds' "016. vibing it
    into the site" sat out the 24 h unverified hold and was published as LB
    (and linked /ep016 off its "016." title). The LB feed lists every guid we
    have, so an item guid it does not list is held and looked up again each
    run, and refused once it is a day old; the title never places it."""
    print("Castamatic item gate")
    from datetime import datetime, timedelta, timezone
    real_get = bf.requests.get
    lb_guid = "a11cec13-2057-4664-8c8a-dd0a4ad0834d"

    def stamp(hours_ago):
        t = datetime.now(timezone.utc) - timedelta(hours=hours_ago)
        return t.strftime("%Y-%m-%dT%H:%M:%SZ")

    def tx(hours_ago):
        return {"type": "incoming", "state": "settled", "appId": 4, "amount": 1_100_000,
                "description": "rss::payment::boost https://castamatic.com/boost/BD20D940 msg",
                "paymentHash": "00230fbe" + "0" * 56, "settledAt": stamp(hours_ago)}

    class _Json(_Resp):
        def __init__(self, data):
            super().__init__("")
            self._data = data
        def json(self):
            return self._data

    def lb_cache(feed_read=True):
        cache = _offline_cache()
        if feed_read:
            cache["guid_to_fountain"] = {lb_guid: {"guid": lb_guid, "fountain_id": None,
                                                   "guests": [], "episode_number": "039"}}
        else:
            cache["rss_index_failed"] = True
        return cache

    def boost(**extra):
        data = {"app_name": "Castamatic", "item_guid": "fa6bff58-a21d-46d2-b8a2-1e949901eab0",
                "sender_name": "HeyCitizen", "item_title": "016. vibing it into the site",
                "value_msat_total": 3_333_000}
        data.update(extra)
        bf.requests.get = lambda u, **kw: _Json(data)

    try:
        boost()
        info = bf.classify_lb_tx(tx(0.1), lb_cache())
        check("the real boost, minutes old: held, not booked and not refused",
              bool(info) and info["item_unplaced"] is True)
        info = bf.classify_lb_tx(tx(23.9), lb_cache())
        check("…still held just short of a day", bool(info) and info["item_unplaced"] is True)
        cache = lb_cache()
        check("…refused once a day old and the feed still lacks it",
              bf.classify_lb_tx(tx(24.1), cache) is None
              and bf.refused_this_run(cache, tx(0)["paymentHash"]))

        for label, extra in (
                ("an \"Ep. N\" title does not place it",
                 {"item_title": "Bitcoin Is For Everyone | Ep. 039"}),
                ("a \"001.\" title does not place it", {"item_title": "001. Pilot"}),
                ("nor does a feed field naming us", {"feed_title": "Local Bitcoiners"})):
            boost(**extra)
            info = bf.classify_lb_tx(tx(1), lb_cache())
            check(label + " (held)", bool(info) and info["item_unplaced"] is True)
            check(label + " (refused at a day)", bf.classify_lb_tx(tx(25), lb_cache()) is None)

        boost()
        info = bf.classify_lb_tx(tx(30), lb_cache(feed_read=False))
        check("LB feed unreadable: held however old, nothing refused",
              bool(info) and info["item_unplaced"] is True)

        boost(item_guid=lb_guid)
        info = bf.classify_lb_tx(tx(30), lb_cache())
        check("an item the LB feed lists → ours, not held",
              bool(info) and info["item_unplaced"] is False and info["feed_unverified"] is False)

        boost(item_guid="")
        info = bf.classify_lb_tx(tx(1), lb_cache())
        check("no item guid at all → the old unverified path, not this one",
              bool(info) and info["item_unplaced"] is False)
    finally:
        bf.requests.get = real_get

    import importlib.util
    here = Path(__file__).resolve().parent.parent
    spec = importlib.util.spec_from_file_location(
        "satslog_for_gate", here / "sats-log" / "local_bitcoiners_satslog.py")
    sl = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(sl)
    check("sats-log holds an unplaced item with no deadline of its own",
          sl.hold_reason({"item_unplaced": True}, stamp(48)) is not None)
    bot = (here / "boost-publisher" / "local_bitcoiners_boostbot.py").read_text()
    check("the boost bot holds an unplaced item before deciding anything",
          0 < bot.index('info.get("item_unplaced")') < bot.index("share_note_verdict(info, cache, age)"))
    old = (here / "boost-publisher" / "local_bitcoiners_boosts.py").read_text()
    check("so does the old publisher (the rollback)",
          'if info.get("item_unplaced"):' in old)

# ── the payment descriptor (x-rss-payment) ──────────────────────────────────
CR_FEED_GUID = "7c6f7875-2b73-491e-b32c-e2c8d6e91d53"      # Chad and Reeds Podcast
EP39_GUID = "a11cec13-2057-4664-8c8a-dd0a4ad0834d"
EP39_TITLE = "PlebLab and Embracing DIY Culture in Bitcoin w/Car: Austin, TX | Ep. 039"
BOOSTER = "npub1srqgvupkre8hggp5new59qdnpgr9lhnz23yf78p9tdrqraq04pwq9hpxxh"
OTHER_NPUB = "npub1snldunp4avmq9z6kkjpjhm40j8lesexawkv6tfe7m3z5d5r0wfjs5gz7xn"


def _fountain_descriptor(**over):
    """Fountain's descriptor as measured on 2026-12-04 (payment 115cf76e3d…)."""
    d = {"id": "OBkKt5txw3cHis7SbGv5", "action": "BOOST", "split": 0.33,
         "group": "Y0b7Y4mP6TpsNRawQVh7", "message": "Good shi",
         "app_name": "Fountain", "sender_name": "code27@fountain.fm",
         "sender_npub": BOOSTER, "recipient_address": "reed@getalby.com",
         "value_msat": 165000, "value_msat_total": 500000,
         "feed_guid": bf.LB_FEED_GUID, "feed_title": "Local Bitcoiners",
         "item_guid": EP39_GUID, "item_title": EP39_TITLE}
    d.update(over)
    return {k: v for k, v in d.items() if v is not None}


def _cache_with_ep39():
    cache = _offline_cache()
    entry = {"guid": EP39_GUID, "title": EP39_TITLE, "fountain_id": None,
             "guests": [], "episode_number": "039"}
    cache["guid_to_fountain"] = {EP39_GUID: entry}
    cache["num_to_rss_item"] = {"039": entry}
    # Not the machine's lb_episode_ids.json: on the bot box it knows this
    # episode's Fountain id, which places the boost without any descriptor
    # and turns the "unverified" cases below into verified ones.
    cache["episode_id_map"] = {}
    return cache


def test_payment_descriptor():
    """The x-rss-payment header behind a boost page: the app's own statement
    of the payment. It refuses another show's payment before any page is read,
    confirms ours without one, and fills the booster, the episode, the amount
    and the message where the page readers came up empty."""
    print("the payment descriptor")
    url = "https://fountain.fm/episode/AeJtMnA7LR5dNrvg4a6R?payment=OBkKt5txw3cHis7SbGv5"
    tx = {"type": "incoming", "state": "settled", "appId": 4, "amount": 165000,
          "description": f"rss::payment::boost {url} Good shi",
          "paymentHash": "d1" * 32, "settledAt": "2026-12-04T19:11:14Z"}
    real = (bf.fetch_boost_descriptor, bf.requests.get, bf.scrape_fountain_episode,
            bf.lookup_fountain_sender)
    asked = []

    def serve(d):
        def fetch(u):
            asked.append(u)
            return d
        bf.fetch_boost_descriptor = fetch

    try:
        bf.requests.get = _no_network
        bf.scrape_fountain_episode = lambda u: (None, [])
        bf.lookup_fountain_sender = lambda *a, **kw: (None, None, None)

        # The URL the descriptor is asked for keeps the payment id.
        serve(_fountain_descriptor())
        cache = _cache_with_ep39()
        info = bf.classify_lb_tx(tx, cache)
        check("the descriptor is asked for by the memo's whole URL, ?payment= included",
              asked == [url])
        check("the memo parser of the page readers still drops the query",
              bf.parse_description(tx["description"])["episode_url"]
              == "https://fountain.fm/episode/AeJtMnA7LR5dNrvg4a6R")

        # Ours: no page check, and everything the readers could not find.
        check("our feed's guid → accepted with no page read (the network is off)", bool(info))
        check("…and verified", info["feed_unverified"] is False)
        check("the booster's npub comes from the descriptor",
              info["sender_npub"] == BOOSTER and info["sender_npub_from"] == "descriptor")
        check("the episode is the descriptor's item guid",
              info["item_guid"] == EP39_GUID and bf.resolve_item_guid(info, cache) == EP39_GUID)
        check("…with the number and title from the feed",
              info["episode_number"] == "039" and info["episode_title"] == EP39_TITLE)
        check("the total is the descriptor's, not our leg divided by a split",
              info["total_sats"] == 500 and info["amount_method"] == "boost descriptor"
              and info["divisor"] == 1.0 and info["our_sats"] == 165)
        check("the note is not held for a comment the descriptor already carries",
              info["fountain_comment_pending"] is False and info["message"] == "Good shi")
        check("the descriptor rides on the info", info["descriptor"]["group"] == "Y0b7Y4mP6TpsNRawQVh7")
        check("one read per payment per run",
              (bf.classify_lb_tx(tx, cache), len(asked))[1] == 1)

        # A total Fountain derived from the leg (value_msat / split) is rounded.
        serve(_fountain_descriptor(value_msat=167000, value_msat_total=506060, message=None))
        t2 = dict(tx, amount=167000, description=f"rss::payment::boost {url} undefined")
        info = bf.classify_lb_tx(t2, _cache_with_ep39())
        check("a derived total rounds to whole sats", info["total_sats"] == 506)
        check("a boost with no comment still names its booster",
              info["sender_npub"] == BOOSTER and info["message"] == bf.NO_COMMENT_PLACEHOLDER)

        # The whole message replaces the memo's cut.
        long = "Fair points on lurking as a virtue, at least at first; you don't want to step on toes."
        serve(_fountain_descriptor(message=long))
        t3 = dict(tx, description=f"rss::payment::boost {url} Fair points on lurking as a virtue, at l")
        info = bf.classify_lb_tx(t3, _cache_with_ep39())
        check("the memo's 40 characters become the whole message", info["message"] == long)

        # What the readers found stands.
        bf.lookup_fountain_sender = lambda *a, **kw: (OTHER_NPUB, "Good shi indeed", 512)
        serve(_fountain_descriptor())
        info = bf.classify_lb_tx(tx, _cache_with_ep39())
        check("the comments API's npub is not replaced", info["sender_npub"] == OTHER_NPUB)
        check("…nor its amount", info["total_sats"] == 512 and info["amount_method"] == "fountain api")
        check("…nor its message", info["message"] == "Good shi indeed")
        bf.lookup_fountain_sender = lambda *a, **kw: (None, None, None)

        # Another show's payment is refused before anything else is read.
        serve(_fountain_descriptor(feed_guid=CR_FEED_GUID, feed_title="Chad and Reeds Podcast",
                                   item_guid="fa6bff58-a21d-46d2-b8a2-1e949901eab0"))
        cache = _cache_with_ep39()
        t4 = dict(tx, paymentHash="d4" * 32)
        check("another feed's guid → refused (the network is off: no page was needed)",
              bf.classify_lb_tx(t4, cache) is None)
        check("…and the refusal is recorded as final", bf.refused_this_run(cache, "d4" * 32))
        rec = cache["unrouted"][-1]
        check("…naming the feed it belongs to",
              CR_FEED_GUID in rec["reason"] and rec["feed_title"] == "Chad and Reeds Podcast")

        # Castamatic and BoostBox pages: the same refusal, before their readers.
        for host_url, label in (("https://castamatic.com/boost/8D7A5BAA", "Castamatic"),
                                ("https://tardbox.com/boost/01M7NQSWCGE0", "BoostBox")):
            serve(_fountain_descriptor(feed_guid=CR_FEED_GUID, app_name=label))
            c = _cache_with_ep39()
            t = dict(tx, paymentHash="d5" * 32, description=f"rss::payment::boost {host_url}")
            check(f"{label}: another feed's guid → refused with the page unread",
                  bf.classify_lb_tx(t, c) is None and bf.refused_this_run(c, "d5" * 32))

        # A BoostBox page with no Show row used to be accepted as ours.
        class _Page(_Resp):
            pass
        bf.requests.get = lambda u, **kw: _Page("<html><body>no rows here</body></html>")
        serve(None)
        t = dict(tx, paymentHash="d6" * 32,
                 description="rss::payment::boost https://tardbox.com/boost/01M7NQSWCGE0")
        info = bf.classify_lb_tx(t, _cache_with_ep39())
        check("BoostBox, no descriptor, a page that names nothing → unverified, as before",
              bool(info) and info["feed_unverified"] is True)
        serve(_fountain_descriptor(app_name="BoostMeBitch", message=None))
        info = bf.classify_lb_tx(t, _cache_with_ep39())
        check("…and with our guid in the descriptor → verified, with its episode and booster",
              bool(info) and info["feed_unverified"] is False
              and info["item_guid"] == EP39_GUID and info["sender_npub"] == BOOSTER)
        bf.requests.get = _no_network

        # Fail-safe.
        serve(None)
        info = bf.classify_lb_tx(dict(tx, paymentHash="d7" * 32), _cache_with_ep39())
        check("no descriptor → the page reader's answer (unverified: the page is unreachable)",
              bool(info) and info["feed_unverified"] is True and "descriptor" not in info
              and info["sender_npub"] is None)

        def boom(u):
            raise OSError("down")
        bf.fetch_boost_descriptor = boom
        info = bf.classify_lb_tx(dict(tx, paymentHash="d8" * 32), _cache_with_ep39())
        check("a reader that raises → the same", bool(info) and "descriptor" not in info)

        serve(_fountain_descriptor(value_msat=999000))
        info = bf.classify_lb_tx(dict(tx, paymentHash="d9" * 32), _cache_with_ep39())
        check("a descriptor whose leg is not this payment's amount is ignored",
              bool(info) and "descriptor" not in info and info["feed_unverified"] is True)

        serve(_fountain_descriptor(feed_guid=None))
        info = bf.classify_lb_tx(dict(tx, paymentHash="da" * 32), _cache_with_ep39())
        check("a descriptor that names no feed confirms nothing, and still fills the booster",
              bool(info) and info["feed_unverified"] is True and info["sender_npub"] == BOOSTER)

        serve(_fountain_descriptor(sender_npub="npub1notanpub"))
        info = bf.classify_lb_tx(dict(tx, paymentHash="db" * 32), _cache_with_ep39())
        check("a malformed npub is not taken", bool(info) and info["sender_npub"] is None)

        serve(_fountain_descriptor(value_msat_total=100000))
        info = bf.classify_lb_tx(dict(tx, paymentHash="dc" * 32), _cache_with_ep39())
        check("a total smaller than our own leg is not taken",
              bool(info) and info["amount_method"] != "boost descriptor")

        serve(_fountain_descriptor(item_guid="not-in-the-feed"))
        info = bf.classify_lb_tx(dict(tx, paymentHash="dd" * 32), _cache_with_ep39())
        check("an item guid the feed does not have is not taken",
              bool(info) and not info.get("item_guid"))
    finally:
        (bf.fetch_boost_descriptor, bf.requests.get, bf.scrape_fountain_episode,
         bf.lookup_fountain_sender) = real

    check("the reader is OnlyBoosts', loaded from the vendored copy",
          bf.ob_engine.boostagram.__name__ == "ob_boostagram")


def test_show_note_is_not_the_boosters_comment():
    """Fountain lists the show's own tagged boost notes as comments on the
    episode. Such a note quotes the booster's message; it is not the booster."""
    print("Fountain comment lookup: the show's own notes")
    show = bf.FOUNTAIN_VIEWER
    booster = "ab" * 32
    show_note = {"action": {"pubkey": show, "type": "POST",
                            "timestamp": "2026-10-29T13:41:45.000Z",
                            "message": "⚡ New boost on Local Bitcoiners!\n💬 Courage!"}}
    real = bf.fetch_fountain_comments
    try:
        bf.fetch_fountain_comments = lambda eid, cache: [show_note]
        check("the show's note alone gives no sender and no message",
              bf.lookup_fountain_sender("EP", "2026-10-29T13:20:02Z", "Courage!", {})
              == (None, "", None))
        # Even when the show's note lands inside the timestamp window.
        check("nor does its timestamp make it the boost",
              bf.lookup_fountain_sender("EP", "2026-10-29T13:41:44Z", "Courage!", {})
              == (None, "", None))
        theirs = {"action": {"pubkey": booster, "satoshis": 100,
                             "timestamp": "2026-10-29T13:20:05.000Z", "message": "Courage!"}}
        bf.fetch_fountain_comments = lambda eid, cache: [show_note, theirs]
        npub, msg, sats = bf.lookup_fountain_sender("EP", "2026-10-29T13:20:02Z", "Courage!", {})
        check("the booster's comment beside it is the match",
              bf.npub_to_hex(npub) == booster and msg == "Courage!" and sats == 100)
        paid = {"action": {"pubkey": show, "satoshis": 2100,
                           "timestamp": "2026-04-21T15:00:03.000Z", "message": "testing"}}
        bf.fetch_fountain_comments = lambda eid, cache: [paid]
        npub, msg, sats = bf.lookup_fountain_sender("EP", "2026-04-21T15:00:00Z", "testing", {})
        check("a boost the show's account paid for is still the show's",
              bf.npub_to_hex(npub) == show and sats == 2100)
    finally:
        bf.fetch_fountain_comments = real


def main():
    for t in (test_show_note_is_not_the_boosters_comment, test_payment_descriptor,
              test_feed_verdict, test_host_matching, test_unknown_host_feed,
              test_classify_dispatch, test_no_substring_host_dispatch,
              test_registry, test_wallet_gate, test_unrouted_records,
              test_boost_session, test_podhome_move,
              test_episode_page_link, test_keysend_episode_id_map,
              test_no_id_keysend_publishes, test_retry_later,
              test_refusal_is_final, test_page_boost_unverified,
              test_castamatic_item_gate):
        t()
        print()
    if FAILURES:
        print(f"{len(FAILURES)} FAILURE(S):")
        for f in FAILURES:
            print(f"  - {f}")
        return 1
    print("all feed-gate checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
