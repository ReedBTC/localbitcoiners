"""A boost made during a song: which song was playing, whether it was paid,
and how the show's note names it.

Since Ep. 040 (2026-12-09) an episode's value block can carry a
`podcast:valueTimeSplit`: for its window a remote item (a song) takes
`remotePercentage` of every boost and the show's recipients share the rest.
OnlyBoosts' contract for a note made during a song (OB-back, 2026-12-09; their
bots/boostbot/README.md, "A boost during a song names the song"):

  * the show's `podcast:guid` and the episode's `podcast:item:guid` pairs with
    their `k` tags, then the song's `podcast:guid` and `podcast:item:guid`
    LAST, with no `k`. Never more than two items: the collector's
    split_credit refuses anything else, and credits song and show by the
    window's percentage.
  * a "🎵 <title>" line after the episode line; "🎵 <title> - <artist>" when
    the title came from Podcast Index. A failed lookup costs the line, never
    the tags.

Which song: the boostagram's `remote_item_guid` when it sends one (the feed's
split naming that item), else its position inside a split's window. Both come
from the app's own record of the boost (a remote item equal to the episode
itself, BoostMeBuddy's habit, counts as none sent): the raw keysend TLV (Alby's decoded
copy drops the remote guids) or a BOLT11 boost's `x-rss-payment` descriptor.
A website boost has no position: the booster picks the episode or the song
in the boost form (Reed, 2026-12-09), and the site stamps the pick on every
leg's kind 30078 (remote_feed_guid / remote_item_guid / remote_pct, the
INTENT) and, only when the song's leg landed, on the boost_receipt with the
🎵 text it printed (remote_title, the OUTCOME). The bot names the song when
the receipt does and our leg is the show's in-song share; with no receipt yet
it names it for readers, PLAIN, as with any unverified song.

⚠️ THE MONEY DECIDES WHETHER THE SONG WAS PAID. An app that cannot read the
song's value block, or a listener who picks "pay the show instead", pays the
show's whole share during a song. With the boost's total stated, our leg is
checked against the show's share in the window and against its whole share;
the whole share means a boost to the show, and no song is named. With no total
nothing can be checked: the song is named for readers and the note carries no
NIP-73 tags (`song_verified` False).

The feed is parsed with OnlyBoosts' feed.py (vendored, ob_engine.feed) from
the RSS text build_rss_item_index already fetched, so a run reads the feed once.
"""
import hashlib
import time
import xml.etree.ElementTree as ET

import requests

import ob_engine
from untrusted_text import sanitize_untrusted, TITLE_CHARS
from boost_formatter import (
    OUR_VALUE_ADDRESSES, LB_FEED_GUID, build_rss_item_index, resolve_item_guid,
)

feedmod = ob_engine.feed
boostagram = ob_engine.boostagram

# OnlyBoosts' figures (onlyboosts_boostbot.py, _amount_check).
AMOUNT_TOLERANCE_MSAT = 2000
AMOUNT_TOLERANCE_FRAC = 0.05

PI_BASE = "https://api.podcastindex.org/api/1.0"
ITUNES = "{http://www.itunes.com/dtds/podcast-1.0.dtd}"
MAX_SONG_FEED_BYTES = 4 * 1024 * 1024


def stated(info, tx=None):
    """The app's own record of the boost, normalised by OnlyBoosts' reader, or
    None: the keysend TLV read raw, or the BOLT11 descriptor the classifier
    already fetched."""
    if info.get("source") == "website":
        pick = info.get("site_song_intent")
        if not pick:
            return None
        return {"remote_feed_guid": pick["feed_guid"], "remote_item_guid": pick["item_guid"],
                "position": None, "value_msat_total": info.get("intended_msats") or None}
    if info.get("source") == "keysend":
        rec = boostagram.keysend_record(tx or info.get("raw_tx") or {})
        return boostagram.normalize(rec, "keysend") if rec else None
    return info.get("descriptor")


def show_feed(cache):
    """The show's feed in feed.py's shape, parsed once per run, or None."""
    if "ob_feed" not in cache:
        build_rss_item_index(cache)
        xml = cache.get("rss_xml")
        try:
            cache["ob_feed"] = feedmod.parse(xml.encode("utf-8")) if xml else None
        except feedmod.FeedUnavailable as e:
            print(f"  [warn] song splits unreadable: {e}")
            cache["ob_feed"] = None
    return cache["ob_feed"]


def our_share(feed, item, split):
    """The fraction of a boost our addresses receive with `split` playing."""
    return sum(feedmod.show_share(feed, item, split, a) for a in OUR_VALUE_ADDRESSES)


def _landed(feed, item, split, total, ours):
    share = our_share(feed, item, split)
    expected = total * share
    return share > 0 and abs(ours - expected) <= max(AMOUNT_TOLERANCE_MSAT, AMOUNT_TOLERANCE_FRAC * expected)


def place(info, cache, tx=None):
    """Read the song this boost was made during onto `info`:

      played         the split playing, paid or not (the duplicate search
                     looks under its feed either way), else None
      song           the split the note names, else None
      song_verified  True when our leg showed the song's share was paid
      song_why       what was decided, for the log
    """
    info.update(played=None, song=None, song_verified=False, song_why="")
    if info.get("show_level"):
        return info
    b = stated(info, tx)
    if not b:
        return info
    guid = resolve_item_guid(info, cache)
    feed = show_feed(cache)
    item = (feed or {}).get("items", {}).get(guid) if guid else None
    if not item or not item.get("splits"):
        return info
    # BoostMeBuddy sends the episode's own guid as the remote item: that is no
    # remote item, and the position decides (OnlyBoosts' bef6101b).
    if b.get("remote_item_guid") and b["remote_item_guid"] != guid:
        split = feedmod.split_for_remote(item, b.get("remote_feed_guid"), b["remote_item_guid"])
        if split is None:
            info["song_why"] = f"remote item {b['remote_item_guid']} is not in the episode's splits"
            return info
    else:
        split = feedmod.split_at(item, b.get("position"))
        if split is None:
            return info
    info["played"] = split
    if not (split.get("feed_guid") and split.get("item_guid")) or split["item_guid"] == guid:
        info["song_why"] = "the split names no other item"
        return info

    if info.get("source") == "website":
        pct = (info.get("site_song_intent") or {}).get("pct")
        if pct is not None and abs(pct - split["remote_pct"]) > 0.01:
            print(f"  [song] the site says {pct:g}%, the feed {split['remote_pct']:g}%; the feed's figure stands")
        named = info.get("site_song_named")
        if not info.get("site_receipts"):
            info.update(song=split, song_why="the song was picked and no receipt is on the relays yet: "
                                             "named for readers, unverified")
            return info
        if not named or named["item_guid"] != split["item_guid"]:
            info["song_why"] = "the song was picked and its leg did not land (the receipt names no song)"
            return info

    total, ours = b.get("value_msat_total"), int(info.get("our_msats") or 0)
    if not total:
        info.update(song=split, song_why="no total stated: the song is named for readers, unverified")
    elif _landed(feed, item, split, total, ours):
        info.update(song=split, song_verified=True,
                    song_why=f"our leg is the show's share with the song at {split['remote_pct']:g}%")
    elif _landed(feed, item, None, total, ours):
        info["song_why"] = "the show's whole share landed during the song: a boost to the show"
    else:
        info.update(song=split, song_why=(f"our leg ({ours} msat) is neither the show's share in the "
                                          f"song nor its whole share of {total}: unverified"))
    return info


def _pi_get(path, params, key, secret, timeout=15):
    epoch = str(int(time.time()))
    headers = {"X-Auth-Date": epoch, "X-Auth-Key": key,
               "Authorization": hashlib.sha1((key + secret + epoch).encode()).hexdigest(),
               "User-Agent": "LocalBitcoiners-BoostBot/1.0"}
    r = requests.get(f"{PI_BASE}/{path}", params=params, headers=headers, timeout=timeout)
    r.raise_for_status()
    return r.json()


def _song_text(text):
    return sanitize_untrusted(text, single_line=True, limit=TITLE_CHARS)


def booked_song_pct(info):
    """The song's percentage of this boost booked for the song, or None:
    the ledger's song_sats and the wall card's split both follow it.

    Another app's boost: the song songs.place named AND verified (our leg was
    the show's in-song share of a stated total). An unverified song (no total,
    or a leg that fits neither share) books as the show's, as before: its
    total_sats is itself a reconstruction from our leg.

    A website boost: the booster picked the song (the per-leg 30078) and the
    receipt names it, or no receipt ever came (the pick is the best reading;
    the site refuses the song option before paying when the wallet cannot
    keysend). A receipt that names no song means the song's leg failed: the
    show's split of what landed."""
    song = info.get("song")
    if info.get("source") == "website":
        pick = info.get("site_song_intent")
        if not pick or not info.get("played"):
            return None
        if info.get("site_receipts") and not info.get("song_verified"):
            return None
        return info["played"]["remote_pct"]
    if song and info.get("song_verified"):
        return song["remote_pct"]
    return None


def split_song_sats(total, pct):
    """(song, show) sats of a `total` boost with `pct` to the song: the song's
    exact share rounded half up, the show the rest. OnlyBoosts' split_sats
    (bots/global-boost-scan/split_credit.py), restated so the card, the
    ledger and OnlyBoosts print the same figures (333 at 97% is 323 / 10)."""
    total = int(total or 0)
    exact = total * float(pct) / 100.0
    song = int(exact)
    if exact - song >= 0.5:
        song += 1
    song = max(0, min(song, total))
    return song, total - song


def song_split(info):
    """The wall record's `song_sats` / `show_sats` for a boost, written when the
    bot posts its note: present only when a song share is booked
    (booked_song_pct) and the song's share is at least a sat."""
    pct = booked_song_pct(info)
    total = int(info.get("total_sats") or 0)
    if pct is None or total <= 0:
        return {}
    song, show = split_song_sats(total, pct)
    return {"song_sats": song, "show_sats": show} if song > 0 else {}


def song_line(info, config=None, cache=None, pi_get=_pi_get):
    """'🎵 <title>' for the song `info` names, '🎵 <title> - <artist>' from
    Podcast Index when the remoteItem carries no title, or None."""
    song = info.get("song")
    if not song:
        return None
    # The site prints its own line and stamps the text on the receipt; the
    # same words keep the bot's fallback note identical to the site's.
    # Every song text goes through the untrusted-text rule (one line, 200 code
    # points): the receipt's remote_title is the payer's to write, and the
    # site sanitizes its line and remote_title the same way.
    stated_title = _song_text((info.get("site_song_named") or {}).get("title"))
    if stated_title:
        return f"🎵 {stated_title}"
    if _song_text(song.get("title")):
        return f"🎵 {_song_text(song['title'])}"
    store = cache.setdefault("song_titles", {}) if cache is not None else {}
    k = (song["feed_guid"], song["item_guid"])
    if k not in store:
        store[k] = None
        key = (config or {}).get("LOCAL_BITCOINERS_INDEX_KEY")
        secret = (config or {}).get("LOCAL_BITCOINERS_INDEX_SECRET")
        if key and secret:
            try:
                ep = (pi_get("episodes/byguid", {"guid": song["item_guid"], "podcastguid": song["feed_guid"]},
                             key, secret) or {}).get("episode") or {}
                title = (ep.get("title") or "").strip()
                artist = (ep.get("feedAuthor") or ep.get("author") or "").strip()
                text = _song_text(f"{title} - {artist}" if title and artist else title)
                if text:
                    store[k] = f"🎵 {text}"
            except Exception as e:
                print(f"  [song] no title for {song['item_guid'][:12]}...: {type(e).__name__}")
    return store[k]


def _song_feed_item(feed_url, item_guid, get=requests.get):
    """(title, artist) for `item_guid` in the song's own feed, either None:
    the item's <title>, and its itunes:author else the channel's (the rule
    LB-web's /api/song uses, functions/_shared/song-splits.js readSongItem)."""
    r = get(feed_url, timeout=15, headers={"User-Agent": "LocalBitcoiners-BoostBot/1.0"})
    r.raise_for_status()
    if len(r.content) > MAX_SONG_FEED_BYTES:
        raise ValueError("song feed too large")
    ch = ET.fromstring(r.content).find("channel")
    if ch is None:
        return None, None
    channel_artist = (ch.findtext(f"{ITUNES}author") or "").strip() or None
    for it in ch.findall("item"):
        if (it.findtext("guid") or "").strip() == item_guid:
            title = (it.findtext("title") or "").strip() or None
            artist = (it.findtext(f"{ITUNES}author") or "").strip() or channel_artist
            return title, artist
    return None, channel_artist


def song_meta(song, cache=None, get=requests.get):
    """The wall record's song fields for a named song (OnlyBoosts' card line,
    "During <title> by <artist>"): `song_item_guid`, `song_feed_guid`,
    `song_title` (the title ALONE: the remoteItem's title attribute, else the
    song feed item's <title>; never the 🎵 text, which carries " - artist"
    when it came from Podcast Index) and `song_artist` (absent when unknown).
    A song feed that does not answer costs the title and artist, never the
    guids. Cached per run by feed URL and item."""
    if not song or not (song.get("item_guid") and song.get("feed_guid")):
        return {}
    store = cache.setdefault("song_meta", {}) if cache is not None else {}
    k = (song.get("feed_url"), song["item_guid"])
    if k not in store:
        title = artist = None
        if song.get("feed_url"):
            try:
                title, artist = _song_feed_item(song["feed_url"], song["item_guid"], get)
            except Exception as e:
                print(f"  [song] {song['feed_url'][:60]} unreadable: {type(e).__name__}")
        store[k] = (title, artist)
    title, artist = store[k]
    title = (song.get("title") or "").strip() or title
    out = {"song_item_guid": song["item_guid"], "song_feed_guid": song["feed_guid"]}
    if title:
        out["song_title"] = title
    if artist:
        out["song_artist"] = artist
    return out


def song_tags(info):
    """The song's pair, last and with no `k`, for a note that already names
    the show and the episode; [] when no song is named."""
    song = info.get("song")
    if not song:
        return []
    return [["i", f"podcast:guid:{song['feed_guid']}"], ["i", f"podcast:item:guid:{song['item_guid']}"]]


def song_record(info, covering_id, cache=None):
    """state_songs.json's record for a boost another note covers (Fountain's
    names the episode alone), in OnlyBoosts' shape, or None. Their collector
    credits the song from it (split_credit's `wallet` method)."""
    song = info.get("song")
    episode = resolve_item_guid(info, cache)
    if not song or not covering_id or not episode:
        return None
    return {"payment_hash": info["payment_hash"], "settled_at": info["settled_at"],
            "host_feed": LB_FEED_GUID, "host_item": episode,
            "track_feed": song["feed_guid"], "track_item": song["item_guid"],
            "pct": song["remote_pct"]}
