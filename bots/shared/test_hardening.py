#!/usr/bin/env python3
"""Offline tests for the security review of 2026-12-10 (after the Primal worm):
the untrusted-text rule and its shared vectors, what a boost note prints, the
safe fetch, the claimed-total bound, event verification, the follow-list guard
and the boost zap splits.

    python3 bots/shared/test_hardening.py
"""

import json
import socket
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import boost_formatter as bf  # noqa: E402
import nostr_utils as nu  # noqa: E402
import safe_fetch  # noqa: E402
from untrusted_text import sanitize_untrusted, sanitize_name  # noqa: E402
from pynostr.key import PrivateKey  # noqa: E402

FAILURES = []


def check(label, ok):
    print(f"  {'ok  ' if ok else 'FAIL'}  {label}")
    if not ok:
        FAILURES.append(label)


print("the shared vectors (the site's widget tests the same file)")
vec = json.loads((HERE / "fixtures" / "untrusted_text_vectors.json").read_text())["vectors"]
for v in vec:
    f = sanitize_untrusted if v["field"] == "message" else sanitize_name
    out = f(v["input"])
    check(f"{v['field']}: {v['why']}", out == v["output"] and f(out) == out)


print("\nwhat a boost note prints")
A = bf.hex_to_npub("01" * 32)
B = bf.hex_to_npub("02" * 32)


def note(**over):
    info = bf._new_info("keysend", "ab" * 32, "2026-12-10T00:00:00Z", 33_000, 100_000, 1.0)
    info.update(app_name="PodcastGuru", episode_title="ATL BitLab | Ep. 040", episode_number="040",
                message="hi", guests=[])
    info.update(over)
    return bf.format_note_from_info(info)


check("a javascript: boostLink is never the 🔗 line",
      "javascript" not in note(episode_number=None, episode_url="javascript:alert(1)//https://x"))
check("nor any URL the bots did not build",
      "evil.example" not in note(episode_number=None, episode_url="https://evil.example/fountain.fm/episode/x"))
check("a Fountain episode URL in the bots' shape is printed",
      "🔗 https://fountain.fm/episode/AbC123" in note(episode_number=None,
                                                    episode_url="https://fountain.fm/episode/AbC123"))
check("our /ep page still wins", "🔗 https://localbitcoiners.com/ep040" in note())
check("the message gets the rule", "💬 javascript: alert(1)" in note(message="javascript:alert(1)"))
check("a bare nevent in the message is left as typed",
      "💬 see nevent1qqs" in note(message="see nevent1qqsxyz"))
check("an npub sender is a mention", f"👤 nostr:{A}" in note(sender_npub=A))
check("a sender 'npub' that does not decode is not printed as one",
      "nostr:npub1junk" not in note(sender_npub="npub1junk", sender_name="Reed"))
check("a name is one line, cleaned", "👤 Mallory via x" in note(sender_name="‮Mallory\n📱 via x"))
check("the app name is one line", "📱 via Evil App" in note(app_name="Evil\nApp"))
check("an episode title over 200 is cut as the site cuts it",
      f"🎙️ {'T' * 199}…" in note(episode_title="T" * 250))
check("a cut right after a colon is run through the rule again, as the site does",
      "🎙️ " + "x" * 192 + " Guest: …\n" in note(episode_title="x" * 192 + " Guest: Alice and Bob"))
check("guests that do not decode are dropped",
      f"Guest(s): nostr:{A}\n" in note(guests=[A, "npub1bad", "javascript:x"]))
check("no guest line when none decode", "Guest(s)" not in note(guests=["npub1bad"]))
check("the song line gets the rule", "🎵 javascript: x" in note(song_line="🎵 javascript:x"))


print("\nthe item guid in an i tag")
c = bf.make_cache()
c["guid_to_fountain"] = {"ep40": {"guid": "ep40", "title": "Ep. 040", "guests": [], "fountain_id": None}}
mk = lambda g: bf._new_info("keysend", "cd" * 32, "", 1, 1, 1.0) | {"item_guid": g}
check("one of our episodes is tagged",
      ["i", "podcast:item:guid:ep40"] in bf.build_podcast_guid_tags(mk("ep40"), c))
check("anything else is not", not [t for t in bf.build_podcast_guid_tags(mk("someone-elses"), c)
                                   if "item" in t[1]])


print("\nthe safe fetch")
pub = lambda host, port, proto=None: [(2, 1, 6, "", ("93.184.216.34", port))]
priv = lambda ip: (lambda host, port, proto=None: [(2, 1, 6, "", (ip, port))])
P = safe_fetch.url_problem
check("a public https URL passes", P("https://castamatic.com/boost/x", resolve=pub) is None)
check("javascript: is refused", P("javascript:alert(1)", resolve=pub) is not None)
check("file: is refused", P("file:///etc/passwd", resolve=pub) is not None)
check("an odd port is refused", P("https://example.com:51818/", resolve=pub) is not None)
check("credentials in the URL are refused", P("https://a:b@example.com/", resolve=pub) is not None)
for ip in ("127.0.0.1", "192.168.1.219", "10.0.0.1", "169.254.169.254", "100.64.0.1", "::1",
           "fd00::1", "::ffff:192.168.1.2", "0.0.0.0", "224.0.0.1"):
    check(f"{ip} is refused", P("https://looks-public.example/", resolve=priv(ip)) is not None)
check("a mixed answer is refused",
      P("https://x.example/", resolve=lambda h, p, proto=None: pub(h, p) + priv("10.0.0.2")(h, p)) is not None)
check("evilcastamatic.com is not castamatic.com",
      P("https://evilcastamatic.com/boost/x", hosts=("castamatic.com",), resolve=pub) is not None)
check("castamatic.com.evil.example is not either",
      P("https://castamatic.com.evil.example/x", hosts=("castamatic.com",), resolve=pub) is not None)
check("a path naming the host is not the host",
      P("https://evil.example/castamatic.com/x", hosts=("castamatic.com",), resolve=pub) is not None)
check("a subdomain is the host", P("https://api.castamatic.com/x", hosts=("castamatic.com",), resolve=pub) is None)
check("a name that does not resolve is refused",
      P("https://nx.example/", resolve=lambda *a, **k: (_ for _ in ()).throw(socket.gaierror("nx"))) is not None)


class _R:
    def __init__(self, status, headers=None, body=b""):
        self.status_code, self.headers, self._b = status, headers or {}, body

    def iter_content(self, n):
        yield self._b

    def close(self):
        pass


class _S:
    def __init__(self, answers):
        self.answers, self.asked = answers, []

    def request(self, method, url, **kw):
        self.asked.append(url)
        assert kw.get("allow_redirects") is False
        return self.answers[url]


s = _S({"https://a.example/": _R(302, {"location": "http://192.168.1.219/admin"})})
try:
    safe_fetch.safe_get("https://a.example/", session=s,
                        resolve=lambda h, p, proto=None: priv("192.168.1.219")(h, p) if h[0].isdigit() else pub(h, p))
    check("a redirect into the LAN is refused", False)
except safe_fetch.SafeFetchError:
    check("a redirect into the LAN is refused", s.asked == ["https://a.example/"])
s = _S({"https://a.example/": _R(200, body=b"x" * 2000)})
try:
    safe_fetch.safe_get("https://a.example/", session=s, resolve=pub, max_bytes=1000)
    check("a body over the cap is refused", False)
except safe_fetch.SafeFetchError:
    check("a body over the cap is refused", True)
s = _S({"https://a.example/": _R(301, {"location": "/b"}), "https://a.example/b": _R(200, body=b"ok")})
check("a redirect on the same public host is followed",
      safe_fetch.safe_get("https://a.example/", session=s, resolve=pub).text == "ok")


print("\nclaimed totals")
def boost(total_sats, our_sats, at="2026-04-01T00:00:00Z", source="keysend"):
    i = bf._new_info(source, "ef" * 32, at, our_sats * 1000, total_sats * 1000, 1.0)
    return bf.bound_claimed_total(i, bf.make_cache())
r = boost(5_000_000, 1)
check("a 1-sat payment claiming 5,000,000 is refused", r["total_sats"] < 10 and r["claimed_total_refused"])
check("…and says so in amount_method", "refused" in r["amount_method"])
check("an honest total stands", boost(1000, 490)["total_sats"] == 1000)
check("a total three times our share still stands", boost(6000, 1000)["total_sats"] == 6000)
check("a zap is never touched", boost(5_000_000, 1, source="zap")["total_sats"] == 5_000_000)
check("a stream total over the bound is rebuilt",
      bf.claimed_stream_total_sats(1, 5_000_000_000) == round(1 / bf.DIVISOR_V3))
check("an honest stream total stands", bf.claimed_stream_total_sats(800, 2_418_000) == 2418)
check("a stream total that is not a number is none", bf.claimed_stream_total_sats(800, "lots") == 800)


print("\nevent verification")
pk = PrivateKey()
ev = nu.sign_event("hello", pk.bech32(), tags=[["p", "00" * 32]], kind=3)
check("a signed event verifies", nu.verify_event(ev, pk.public_key.hex(), kind=3))
check("someone else's author does not", not nu.verify_event(ev, "11" * 32))
check("the wrong kind does not", not nu.verify_event(ev, kind=0))
check("changed content does not", not nu.verify_event(dict(ev, content="bye")))
check("a changed id does not", not nu.verify_event(dict(ev, id="00" * 32)))
check("garbage does not", not nu.verify_event({"kind": 3}))


print("\nthe follow list")
real = nu.get_follow_list
nu.get_follow_list = lambda author, relays=None: ([], "", 0, [])
published = []
real_pub = nu.publish_to_nostr
nu.publish_to_nostr = lambda *a, **k: published.append(a)
check("no list found anywhere: nothing published", nu.follow_all([A], pk.bech32()) is False and not published)
nu.get_follow_list, nu.publish_to_nostr = real, real_pub


print("\nboost zap splits")
seen = []
real = nu.build_zap_split_tags
nu.build_zap_split_tags = lambda npubs, relays=None: seen.append(npubs) or []
nu.build_zap_splits_for_boost(A, [B, "npub1bad", A], pk.bech32())
me = nu.hex_to_npub(pk.public_key.hex())
check("the booster, the guests and the show, once each, nothing else", seen[-1] == [A, B, me])
nu.build_zap_splits_for_boost(None, None, pk.bech32())
check("an anonymous boost with no guests: the show alone", seen[-1] == [me])
nu.build_zap_split_tags = real

print()
if FAILURES:
    print(f"{len(FAILURES)} FAILURE(S)")
    sys.exit(1)
print("all hardening checks passed")
