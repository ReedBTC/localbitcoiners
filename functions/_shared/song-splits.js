// The songs an episode plays, read from its <podcast:valueTimeSplit> tags, and
// the song's own value block, read from the song's feed. Pure: the fetching is
// `functions/api/song.js`; this file only reads markup, so
// `scripts/test-song-boost.mjs` holds every rule in it.
//
// Ported from OnlyBoosts (functions/api/value.js: the regex helpers,
// firstValueElement, valueFromXml's strip, channelXml and timeSplitAt's window
// rules), on OB-web's advice of 2026-12-09. Regex, not an XML parser: Workers
// have no DOMParser. Every tag is matched on its local name with any namespace
// prefix, since a feed binds the podcast namespace to whatever prefix it likes.
//
// ⚠️ A WINDOW IS A CHOICE THE BOOSTER MAKES, NOT A MOMENT OF THE PLAYER (Reed,
// 2026-12-09: "in the boost modal we just ask them if they want to boost the
// episode (normal episode splits) or the song"). So every window naming a song
// is listed, and nothing here reads a position.

export const NS = "(?:[A-Za-z0-9_-]+:)?";

export function decodeEntities(str) {
  return String(str)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

export function stripCdata(str) {
  return String(str).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
}

export function parseAttrs(tag) {
  const out = {};
  const re = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(tag))) out[m[1]] = decodeEntities(m[2] ?? m[3] ?? "");
  return out;
}

// Remove every <name>…</name> block (and self-closing <name/>) from a fragment.
export function stripBlocks(frag, name) {
  const re = new RegExp(`<${NS}${name}(?=[\\s>/])[^>]*?/>|<${NS}${name}(?=[\\s>/])[\\s\\S]*?</${NS}${name}\\s*>`, "gi");
  return String(frag).replace(re, "");
}

// The first <podcast:value> element of a fragment, depth-aware: a feed may nest
// a second <podcast:value> inside a valueTimeSplit, and a non-greedy match to
// the first close tag would hand back half a block. { attrs, inner } or null.
export function firstValueElement(frag) {
  const tok = new RegExp(`<(/?)${NS}value(?=[\\s>/])([^>]*)>`, "gi");
  let m, depth = 0, start = -1, attrs = null;
  while ((m = tok.exec(frag))) {
    const closing = m[1] === "/";
    const selfClosing = !closing && /\/\s*$/.test(m[2]);
    if (start < 0) {
      if (closing) continue;
      if (selfClosing) return null;
      start = tok.lastIndex; attrs = parseAttrs(m[2]); depth = 1;
      continue;
    }
    if (closing) { depth -= 1; if (depth === 0) return { attrs, inner: frag.slice(start, m.index) }; }
    else if (!selfClosing) depth += 1;
  }
  return null;
}

// Payable node / lnaddress recipients with a positive split, or null.
export function normalizeRecipients(destinations) {
  const recipients = [];
  for (const d of destinations || []) {
    const type = String(d?.type || "").trim();
    const address = String(d?.address || "").trim();
    const split = Number(d?.split);
    if (type !== "node" && type !== "lnaddress") continue;
    if (!address || address.length > 300 || !Number.isFinite(split) || split <= 0) continue;
    const rec = { name: String(d?.name || "").trim().slice(0, 120), type, address, split };
    if (d?.customKey && d?.customValue) { rec.customKey = String(d.customKey); rec.customValue = String(d.customValue); }
    recipients.push(rec);
  }
  return recipients.length ? { recipients } : null;
}

// One <podcast:value> block's recipients. ⚠️ TIME SPLITS ARE CUT OUT FIRST:
// their recipients belong to a window of the episode, not to every boost of it.
export function valueFromXml(frag) {
  const el = firstValueElement(frag || "");
  if (!el) return null;
  const body = stripBlocks(el.inner, "valueTimeSplit");
  const re = new RegExp(`<${NS}valueRecipient(?=[\\s>/])([^>]*)>`, "gi");
  const destinations = [];
  let m;
  while ((m = re.exec(body))) destinations.push(parseAttrs(m[1]));
  return normalizeRecipients(destinations);
}

// The <item> whose <guid> is `guid`, or null.
export function findItem(xml, guid) {
  const want = String(guid || "").trim();
  if (!want) return null;
  const re = /<item(?=[\s>])[\s\S]*?<\/item\s*>/gi;
  let m;
  while ((m = re.exec(xml || ""))) {
    const g = /<guid(?=[\s>])[^>]*>([\s\S]*?)<\/guid\s*>/i.exec(m[0]);
    if (g && decodeEntities(stripCdata(g[1])).trim() === want) return m[0];
  }
  return null;
}

// The channel's own markup: the document with every <item> and <liveItem> cut
// out, cut again at an item the byte cap left unclosed.
export function channelXml(xml) {
  const s = stripBlocks(stripBlocks(xml || "", "item"), "liveItem");
  const cut = s.search(new RegExp(`<${NS}(?:item|liveItem)(?=[\\s>/])`, "i"));
  return cut < 0 ? s : s.slice(0, cut);
}

function firstText(frag, name) {
  const m = new RegExp(`<${NS}${name}(?=[\\s>])[^>]*>([\\s\\S]*?)</${NS}${name}\\s*>`, "i").exec(frag || "");
  return m ? decodeEntities(stripCdata(m[1])).replace(/\s+/g, " ").trim().slice(0, 200) : "";
}

export const MAX_SONGS = 6;

/**
 * Every window of an episode's value block that names a song, in the order it
 * plays: [{ start, duration, pct, feedGuid, itemGuid, feedUrl, title }].
 *
 * The window rules are OnlyBoosts' (timeSplitAt): a missing remotePercentage
 * is 100, the spec's default; 0, a negative or over 100 is no window; a window
 * holding inline recipients and no remoteItem is left out (nothing here pays
 * one, as on OnlyBoosts); a song played twice is listed once, at its first
 * window. `title` is the remoteItem's own title attribute, which the bots'
 * 🎵 line prefers (songs.py#song_line).
 */
export function songWindows(itemXml) {
  const el = firstValueElement(itemXml || "");
  if (!el) return [];
  const re = new RegExp(`<${NS}valueTimeSplit(?=[\\s>/])([^>]*?)(?:/>|>([\\s\\S]*?)</${NS}valueTimeSplit\\s*>)`, "gi");
  const out = [];
  const seen = new Set();
  let m;
  while ((m = re.exec(el.inner))) {
    const a = parseAttrs(m[1]);
    const start = Number(a.startTime), duration = Number(a.duration);
    if (!Number.isFinite(start) || !Number.isFinite(duration) || start < 0 || duration <= 0) continue;
    const ri = new RegExp(`<${NS}remoteItem(?=[\\s>/])([^>]*)>`, "i").exec(m[2] || "");
    if (!ri) continue;
    const r = parseAttrs(ri[1]);
    const feedGuid = (r.feedGuid || "").trim(), itemGuid = (r.itemGuid || "").trim();
    if (!feedGuid || !itemGuid || feedGuid.length > 200 || itemGuid.length > 200) continue;
    if (/\s/.test(feedGuid) || /\s/.test(itemGuid)) continue;
    const rawPct = a.remotePercentage;
    const pct = rawPct == null || String(rawPct).trim() === "" ? 100 : Number(rawPct);
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100) continue;
    if (seen.has(itemGuid)) continue;
    seen.add(itemGuid);
    out.push({
      start, duration, pct, feedGuid, itemGuid,
      feedUrl: /^https?:\/\//i.test(r.feedUrl || "") ? r.feedUrl : null,
      title: (r.title || "").trim(),
    });
  }
  out.sort((x, y) => x.start - y.start);
  return out.slice(0, MAX_SONGS);
}

/**
 * The song's feed's answer for its item: the item's own block, else the
 * channel's when the item is there without one (it inherits the channel's).
 * ⚠️ AN ITEM MISSING FROM ITS FEED GETS NO BLOCK HERE: Wavlake's channel block
 * names the album (its customValue is the album guid), so paying it would
 * credit the album and not the track. The caller asks Podcast Index instead.
 *
 *   { value, title, artist, itemFound }
 */
export function readSongFeed(xml, itemGuid) {
  const item = findItem(xml, itemGuid);
  const channel = channelXml(xml);
  if (!item) return { value: null, title: "", artist: "", itemFound: false };
  return {
    value: valueFromXml(item) || valueFromXml(channel),
    title: firstText(item, "title"),
    artist: firstText(item, "author") || firstText(channel, "author"),
    itemFound: true,
  };
}

/**
 * The text after "🎵 " in a note naming the song, exactly as the bots print it
 * (`bots/shared/songs.py#song_line`): the remoteItem's title attribute alone;
 * else Podcast Index's episode title, with " - <artist>" when PI names one
 * (feedAuthor, else author). '' when there is no title.
 *
 * ⚠️ A TITLE THAT IS NOT ONE LINE, OR IS OVER 200 CHARACTERS, IS NO LINE. The
 * show note is read line by line, and the bots print `remote_title` verbatim
 * only under those same bounds.
 */
export function songLineText(windowTitle, piEpisode) {
  let text = String(windowTitle || "").trim();
  if (!text) {
    const title = String(piEpisode?.title || "").trim();
    if (title) {
      const artist = String(piEpisode?.feedAuthor || piEpisode?.author || "").trim();
      text = artist ? `${title} - ${artist}` : title;
    }
  }
  if (!text || text.length > 200 || /[\u0000-\u001f\u007f\u2028\u2029]/.test(text)) return "";
  return text;
}
