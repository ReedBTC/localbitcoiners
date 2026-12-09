// GET /api/song?episode=<item guid>: the songs an episode plays that a boost can
// pay, for the episode boost modal's "the episode or the song" choice (Reed,
// 2026-12-09).
//
//   { songs: [{ start, duration, pct, feedGuid, itemGuid, title, artist, line,
//               value: { recipients } | null, source: 'rss' | 'pi' | null }] }
//
// `pct` and the window come from the show's own feed, read now; `value` is the
// song's block from the song's own feed (the remoteItem's feedUrl), Podcast
// Index only when that feed cannot be read or does not list the item; `line` is
// the text after "🎵 " in the notes, the bots' rule (song-splits.js#songLineText).
// A song whose block cannot be resolved is still listed, with `value: null`, so
// the modal can say why it cannot be boosted. The pure rules live in
// functions/_shared/song-splits.js.
//
// ⚠️ ON THE MONEY PATH. The modal pays what this answers, so every read is
// bounded (time, bytes) and nothing from a third-party feed is trusted beyond
// its shape: recipients are re-checked by normalizeRecipients, labels are text.

import {
  findItem, songWindows, readSongFeed, normalizeRecipients, songLineText,
} from "../_shared/song-splits.js";

const SHOW_RSS_URL = "https://serve.podhome.fm/rss/56fbb1aa-da79-5e4b-bebc-3b934ab8914c";
const PI_BASE = "https://api.podcastindex.org/api/1.0";
const RSS_TIMEOUT_MS = 6_000;
const PI_TIMEOUT_MS = 8_000;
const RSS_MAX_BYTES = 4 * 1024 * 1024;
const GUID_RE = /^[^\s]{1,200}$/;

async function sha1Hex(str) {
  const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function piGet(path, env) {
  const key = env.PODCAST_INDEX_KEY, secret = env.PODCAST_INDEX_SECRET;
  if (!key || !secret) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  const headers = {
    "User-Agent": "LocalBitcoiners-Song/1.0",
    "X-Auth-Key": key,
    "X-Auth-Date": String(nowSec),
    Authorization: await sha1Hex(String(key) + String(secret) + String(nowSec)),
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PI_TIMEOUT_MS);
  try {
    const resp = await fetch(PI_BASE + path, { headers, cf: { cacheTtl: 600, cacheEverything: true }, signal: ctrl.signal });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// A feed, read as text under a wall clock and a byte cap. Null on any failure.
async function fetchFeed(url, cacheTtl) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), RSS_TIMEOUT_MS);
  try {
    const resp = await fetch(url, {
      headers: { "User-Agent": "LocalBitcoiners-Song/1.0", Accept: "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.5" },
      cf: { cacheTtl, cacheEverything: true },
      signal: ctrl.signal,
      redirect: "follow",
    });
    if (!resp.ok) return null;
    const reader = resp.body?.getReader?.();
    if (!reader) {
      const text = await resp.text();
      return text.length > RSS_MAX_BYTES ? text.slice(0, RSS_MAX_BYTES) : text;
    }
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(value);
      total += value.byteLength;
      if (total >= RSS_MAX_BYTES) { try { reader.cancel(); } catch {} break; }
    }
    const buf = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
    return new TextDecoder("utf-8").decode(buf.subarray(0, RSS_MAX_BYTES));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function safeFeedUrl(u) {
  try {
    const p = new URL(u || "");
    if ((p.protocol === "https:" || p.protocol === "http:") && !p.username && !p.password && u.length <= 2048) return u;
  } catch {}
  return null;
}

async function resolveSong(win, env, feeds) {
  const out = {
    start: win.start, duration: win.duration, pct: win.pct,
    feedGuid: win.feedGuid, itemGuid: win.itemGuid,
    title: "", artist: "", line: "", value: null, source: null,
  };
  // 1) The song's own feed. One fetch per URL per request: an album's songs
  // share a feed.
  const url = safeFeedUrl(win.feedUrl);
  if (url) {
    if (!feeds.has(url)) feeds.set(url, fetchFeed(url, 600));
    const xml = await feeds.get(url);
    if (xml && /<channel(?=[\s>])/i.test(xml)) {
      const read = readSongFeed(xml, win.itemGuid);
      out.title = read.title;
      out.artist = read.artist;
      if (read.value) { out.value = read.value; out.source = "rss"; }
    }
  }
  // 2) Podcast Index: the 🎵 line's source whenever the window carries no
  // title (the bots ask the same question), and the block's fallback.
  let ep = null;
  if (!win.title || !out.value) {
    const res = await piGet(`/episodes/byguid?guid=${encodeURIComponent(win.itemGuid)}&podcastguid=${encodeURIComponent(win.feedGuid)}`, env);
    ep = res?.episode || null;
  }
  if (!out.value && ep?.value) {
    const v = normalizeRecipients(ep.value.destinations);
    if (v) { out.value = v; out.source = "pi"; }
  }
  out.line = songLineText(win.title, ep);
  if (!out.title) out.title = String(win.title || ep?.title || "").trim().slice(0, 200);
  if (!out.artist) out.artist = String(ep?.feedAuthor || ep?.author || "").trim().slice(0, 200);
  return out;
}

export async function onRequestGet({ request, env }) {
  const json = (body, status = 200, maxAge = 60) => new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": status === 200 ? `public, max-age=${maxAge}` : "no-store" },
  });
  const episode = (new URL(request.url).searchParams.get("episode") || "").trim();
  if (!GUID_RE.test(episode)) return json({ error: "episode guid required" }, 400);

  const xml = await fetchFeed(SHOW_RSS_URL, 120);
  if (!xml) return json({ error: "feed unavailable" }, 502);
  const item = findItem(xml, episode);
  if (!item) return json({ songs: [] });
  const windows = songWindows(item);
  if (!windows.length) return json({ songs: [] }, 200, 300);

  const feeds = new Map();
  const songs = await Promise.all(windows.map((w) => resolveSong(w, env, feeds)));
  return json({ songs });
}
