/* The boost wall, pre-assembled.
 *
 * Serves data/boost_wall.json off the VPS: one record per boost (the show's
 * note, the booster's own, or neither for a boost with no note on Nostr) with
 * its payment context, plus the retired megathread's root, so boosts.html /
 * index.html / stats.html / every /ep### page render the wall from one cached
 * JSON fetch. It is the only source of the boost list (see the last good copy
 * below). Written by bots/boost-publisher (live, per boost) and rebuilt by
 * build_boost_wall.py.
 *
 * The events are signed, so keep verifying them client-side — this proxy is a
 * transport, not a source of trust. Unrelated to community-boosts.js, which
 * serves OTHER podcasts' boosts for the /feeds tab.
 */
const BOOST_WALL_URL = "https://relay.mynostr.app/boost_wall.json";

// Bound the upstream fetch: 10s wall-clock, 10 MB body cap. Same rationale
// as rss.js — an unbounded fetch could pin the Pages Function's CPU/memory
// budget. The file is ~640 KB at ~400 notes and grows by ~1,500 notes a year,
// so the cap leaves years of headroom.
const FETCH_TIMEOUT_MS = 10_000;
const RESPONSE_MAX_BYTES = 10 * 1024 * 1024; // 10 MB

// Exact-match origin allowlist — mirrors rss.js. `startsWith` checks let
// lookalike origins get reflected into Access-Control-Allow-Origin, so this
// stays an exact Set match, not a prefix check.
const ALLOWED_ORIGINS = new Set([
  "https://localbitcoiners.com",
  "http://localhost:8765",
  "http://127.0.0.1:8765",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);

// The file is a JSON array of records. Anything that doesn't start with `[`
// after whitespace is not the boost wall, whatever status code carried it.
function looksLikeJsonArray(text) {
  return typeof text === "string" && text.trimStart().startsWith("[");
}

function pickCorsOrigin(originHeader) {
  if (typeof originHeader === "string" && ALLOWED_ORIGINS.has(originHeader)) {
    return originHeader;
  }
  return "https://localbitcoiners.com";
}

// ⚠️ The last good copy (2026-12-05). Since the megathread was retired the
// pages have no live fallback: the wall file is the only place the boost list
// exists, so an upstream failure would otherwise blank the wall on four pages.
// Every good answer is also written to the Cache API under a key of our own
// with a 30-day life, and a failed upstream serves that copy instead (marked
// `X-Boost-Wall: stale`, cached by the browser for a minute only). The Cache
// API is per data centre and is not durable storage (a data centre that has
// not served the wall since its copy was evicted has none); it covers a VPS
// outage of hours or days, which is the case that matters. With no copy, a
// failure still answers 502 as before.
const LAST_GOOD_KEY = "https://localbitcoiners.com/__boost-wall-last-good";
const LAST_GOOD_TTL_S = 30 * 24 * 3600;

// A preview of a new wall format. When the bots change the file, they can put
// a dry-run copy beside it as boost_wall_preview.json, and every host that is
// not the production site (a branch's *.pages.dev preview, a local wrangler)
// serves that copy instead, marked `X-Boost-Wall: preview`, so Reed can check
// the change on his phone before either side ships. Production never reads
// it. A copy older than PREVIEW_MAX_AGE_DAYS (by the upstream's Last-Modified)
// is ignored, so one left behind after a cut-over cannot quietly stand in for
// the real wall on later previews; the bots should still delete it.
const BOOST_WALL_PREVIEW_URL = "https://relay.mynostr.app/boost_wall_preview.json";
const PRODUCTION_HOSTS = new Set(["localbitcoiners.com", "www.localbitcoiners.com"]);
const PREVIEW_MAX_AGE_DAYS = 14;

function jsonResponse(body, corsHeaders, extra = {}) {
  return new Response(body, {
    status: 200,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      ...extra,
    },
  });
}

async function readLastGood() {
  try {
    const hit = await caches.default.match(LAST_GOOD_KEY);
    if (!hit) return null;
    const text = await hit.text();
    return looksLikeJsonArray(text) ? text : null;
  } catch {
    return null;
  }
}

function saveLastGood(context, text) {
  try {
    const put = caches.default.put(
      LAST_GOOD_KEY,
      new Response(text, {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": `public, max-age=${LAST_GOOD_TTL_S}`,
        },
      }),
    ).catch(() => {});
    if (typeof context.waitUntil === "function") context.waitUntil(put);
  } catch {}
}

// The upstream read: { json, lastModified } on a good file, { error }
// otherwise.
async function fetchUpstream(url = BOOST_WALL_URL, cacheTtl = 300) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const resp = await fetch(url, {
      headers: { "User-Agent": "LocalBitcoiners-BoostWall-Proxy/1.0" },
      cf: { cacheTtl, cacheEverything: true },
      signal: ctrl.signal,
    });
    if (!resp.ok) return { error: "Boost wall upstream returned an error" };
    const lastModified = Date.parse(resp.headers.get("last-modified") || "");
    // ⚠️ resp.ok is NOT evidence the file exists. The upstream is a relay host,
    // and Caddy answers a path it doesn't serve with HTTP 200 and a 37-byte
    // body: "Please use a Nostr client to connect." Passing that through would
    // hand the page a 200 with Content-Type: application/json containing
    // English prose, and the wall would silently render empty. Verified
    // against this exact URL before the bots started writing the file.
    // `looksLikeJsonArray` is the guard; it is a shape check, not a full
    // parse, since parsing the file in the Function just to re-serialize it
    // would be wasted work.

    // Cheap pre-flight check on Content-Length. The streamed read below is
    // the real guard — a hostile/misbehaving upstream can omit or lie about
    // this header.
    const tooBig = { error: "Upstream boost-wall file exceeded size limit" };
    const cl = parseInt(resp.headers.get("content-length") || "", 10);
    if (Number.isFinite(cl) && cl > RESPONSE_MAX_BYTES) return tooBig;

    // Stream the body, aborting once cumulative bytes exceed the cap.
    // resp.text() would buffer the whole thing into memory before we can
    // check size.
    const reader = resp.body?.getReader?.();
    let json;
    if (!reader) {
      // Older runtime — fall back to text() with a length check.
      json = await resp.text();
      if (json.length > RESPONSE_MAX_BYTES) return tooBig;
    } else {
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > RESPONSE_MAX_BYTES) {
          try { ctrl.abort(); } catch {}
          try { reader.cancel(); } catch {}
          return tooBig;
        }
        chunks.push(value);
      }
      const buf = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
      json = new TextDecoder("utf-8").decode(buf);
    }
    if (!looksLikeJsonArray(json)) return { error: "Boost wall upstream did not return JSON" };
    return { json, lastModified };
  } catch (err) {
    return {
      error: err?.name === "AbortError" ? "Boost wall upstream timed out" : "Failed to fetch the boost wall",
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function onRequest(context) {
  const origin = context.request.headers.get("Origin") || "";
  const corsOrigin = pickCorsOrigin(origin);
  const corsHeaders = {
    "Access-Control-Allow-Origin": corsOrigin,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };

  if (context.request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  let host = "";
  try { host = new URL(context.request.url).hostname; } catch {}
  if (!PRODUCTION_HOSTS.has(host)) {
    const preview = await fetchUpstream(BOOST_WALL_PREVIEW_URL, 60);
    const fresh = Number.isFinite(preview.lastModified)
      && Date.now() - preview.lastModified < PREVIEW_MAX_AGE_DAYS * 86400_000;
    if (preview.json && fresh) {
      return jsonResponse(preview.json, corsHeaders, {
        "Cache-Control": "no-store",
        "X-Boost-Wall": "preview",
      });
    }
  }

  const { json, error } = await fetchUpstream();
  if (json) {
    saveLastGood(context, json);
    return jsonResponse(json, corsHeaders);
  }
  const stale = await readLastGood();
  if (stale) {
    return jsonResponse(stale, corsHeaders, {
      "Cache-Control": "public, max-age=60",
      "X-Boost-Wall": "stale",
    });
  }
  return new Response(error, { status: 502, headers: corsHeaders });
}
