/* The @mention lookup: Primal's cache, ranked by followers, and the pure
 * functions every boost composer shares. OnlyBoosts' module (their 9e8f4a01
 * of 2026-09-09 and the spaced lead-in of 83eef415, 2026-10-03), ported on
 * Reed's ask of 2026-12-06: "@RevHodl" in a boost message looks the person up
 * and tags them, as it does there. Two changes from their copy: the smiley
 * swap is left out (not asked for here), and `sliceOutsideMentions` is added
 * for the cuts this site makes after the field (see its comment; since the
 * GIF picker of 2026-12-06 it keeps a link whole too).
 *
 * ⚠️ IT IMPORTS NOTHING. The login widget imports it by relative path
 * (`../../../assets/js/mention-search.js`) and Vite inlines it into the
 * bundle; `scripts/test-mentions.mjs` imports it straight into Node; and a
 * site composer may load it from `/assets/js/` one day. A sibling import would
 * have to resolve the same way in all three, which is why the bech32 codec is
 * written out here rather than taken from nostr-tools (the widget bundles its
 * own copy, the site loads another). The widget's Tailwind never sees this
 * file, so no class names belong in it either. It is deliberately NOT merged
 * with `login-widget/src/lib/primalSearch.js`, the meetup search's client:
 * kept as OnlyBoosts' file, a fix there ports here as a copy.
 *
 * The lookup is `user_search` on cache1.primal.net. One round trip answers
 * both halves: the kind-0 profiles, and a synthetic kind 10000133 whose
 * content is `{ pubkey: followerCount }` for every result (measured 2026-09-09:
 * 10 profiles + the counts in ~780ms). No second `user_infos` call.
 *
 * ⚠️ THE ORDER IS FOLLOWERS, DESCENDING. Reed's ask on OnlyBoosts: the names
 * most people follow first, because a typeahead's job is to guess who was
 * meant and the account with 2,000 followers is the one the typist has heard
 * of. Primal's own order is close to that but is not documented, so it is only
 * the tiebreak.
 *
 * ⚠️ THE NOTE CARRIES `nostr:npub1…`, NEVER `@npub1…` AND NEVER THE LABEL.
 * That is the form NIP-27 specifies, so Helipad and every Nostr client render
 * it as a mention, and the bots' `nostrify_mentions` leaves it exactly as it
 * is (so the show note the site signs and the one the bots would write stay
 * the same text). The editor shows `@name` because a 63-character bech32
 * string in a message is unreadable; the map built here is what turns the
 * label back into the URI at publish. The label is chrome; `expand()` is the
 * note.
 *
 * The socket is a singleton with an idle close, because a typeahead fires a
 * query every few hundred milliseconds and a handshake per keystroke is the
 * whole latency budget (mynostr's `primal.js` is the design this follows).
 * Identical in-flight queries share one promise: Primal answers a duplicate
 * REQ on the same socket with an empty EOSE.
 */

const PRIMAL_WS_URL = 'wss://cache1.primal.net/v1'
const KIND_FOLLOWER_COUNTS = 10000133
const CONNECT_TIMEOUT_MS = 8000
const QUERY_TIMEOUT_MS = 6000
const IDLE_CLOSE_MS = 30_000
export const SEARCH_LIMIT = 8
/** The longest label the trigger will search for. Nobody's handle is longer,
 *  and it bounds what gets sent to a third party on every keystroke. */
const MAX_QUERY_CHARS = 40
/** A lead-in may run past a space, since a display name has them ("Sir TJ The
 *  Wrathful") and `@Sir` cannot narrow a crowded prefix. Three spaces is four
 *  words, which no name needs and which keeps ordinary prose after a mention
 *  from being searched word by word (BMB's number, #457). */
const MAX_QUERY_SPACES = 3
/** ⚠️ PRIMAL ANSWERS A SPACED QUERY WITH NOTHING, AND THE SAME LETTERS WITH
 *  THE SPACES REMOVED WITH THE RIGHT PEOPLE. Measured 2026-10-03: `sir tj` →
 *  0 rows, `sirtj` → 4, all of them Sir TJ; `chad f` → 0, `chadf` → 14. So a
 *  spaced query goes over the wire spaceless, wider than the menu, and is
 *  narrowed here by `matchesSpacedQuery`. */
const SPACED_FETCH_LIMIT = 24

// ── the socket ──────────────────────────────────────────────────────────────

let ws = null
let opening = null
let seq = 0
let idleTimer = null
const pending = new Map()   // subId → { events, resolve, reject, timer }
const inflight = new Map()  // op+params → Promise

function armIdleClose() {
  clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    if (pending.size) { armIdleClose(); return }
    try { ws?.close() } catch {}
  }, IDLE_CLOSE_MS)
}

function failAll(err) {
  for (const [id, p] of pending) {
    clearTimeout(p.timer)
    p.reject(err)
    pending.delete(id)
  }
}

function ensureSocket() {
  if (ws && ws.readyState === WebSocket.OPEN) return Promise.resolve(ws)
  if (opening) return opening
  opening = new Promise((resolve, reject) => {
    let sock
    try { sock = new WebSocket(PRIMAL_WS_URL) } catch (e) { opening = null; reject(e); return }
    // A socket stuck in CONNECTING fires neither onopen nor onerror for
    // minutes; without this every query would hang before its own timeout.
    const t = setTimeout(() => {
      if (sock.readyState !== WebSocket.OPEN) { try { sock.close() } catch {}; opening = null; reject(new Error('Primal connect timed out')) }
    }, CONNECT_TIMEOUT_MS)
    sock.onopen = () => { clearTimeout(t); ws = sock; opening = null; armIdleClose(); resolve(sock) }
    sock.onerror = () => { clearTimeout(t); if (ws !== sock) { opening = null; reject(new Error('Primal socket error')) } }
    sock.onclose = () => {
      clearTimeout(t)
      if (ws === sock) ws = null
      opening = null
      failAll(new Error('Primal socket closed'))
    }
    sock.onmessage = (e) => {
      let msg; try { msg = JSON.parse(e.data) } catch { return }
      const [type, id, payload] = msg
      const p = pending.get(id)
      if (!p) return
      if (type === 'EVENT' && payload) p.events.push(payload)
      else if (type === 'EOSE' || type === 'NOTICE' || type === 'CLOSED') {
        clearTimeout(p.timer)
        pending.delete(id)
        p.resolve(p.events)
        armIdleClose()
      }
    }
  })
  return opening
}

/** One cache op, one array of events. Rejects on timeout or a dead socket. */
export async function primalSearchQuery(op, params, timeoutMs = QUERY_TIMEOUT_MS) {
  const key = `${op}:${JSON.stringify(params)}`
  if (inflight.has(key)) return inflight.get(key)
  const run = (async () => {
    const sock = await ensureSocket()
    const subId = `lb_${op}_${++seq}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(subId)
        try { sock.send(JSON.stringify(['CLOSE', subId])) } catch {}
        reject(new Error(`Primal "${op}" timed out`))
      }, timeoutMs)
      pending.set(subId, { events: [], resolve, reject, timer })
      try { sock.send(JSON.stringify(['REQ', subId, { cache: [op, params] }])) }
      catch (e) { clearTimeout(timer); pending.delete(subId); reject(e) }
    })
  })()
  inflight.set(key, run)
  try { return await run } finally { inflight.delete(key) }
}

// ── ranking ─────────────────────────────────────────────────────────────────

export function isSafeUrl(url) {
  if (typeof url !== 'string') return false
  try { const u = new URL(url); return u.protocol === 'http:' || u.protocol === 'https:' } catch { return false }
}

/** Follower counts out of a `user_search` / `user_infos` response. Two shapes
 *  exist: the dict `{ pubkey: n }` (what user_search answers) and a per-user
 *  `{ followers_count: n }` under a `p` tag. Both are read. */
function followerCounts(events) {
  const out = new Map()
  for (const ev of events) {
    if (ev.kind !== KIND_FOLLOWER_COUNTS) continue
    let data; try { data = JSON.parse(ev.content) } catch { continue }
    if (!data || typeof data !== 'object') continue
    const tagged = ev.tags?.find((t) => t[0] === 'p')?.[1]
    if (tagged) { if (typeof data.followers_count === 'number') out.set(tagged, data.followers_count); continue }
    for (const [pk, v] of Object.entries(data)) {
      const n = typeof v === 'number' ? v : (typeof v?.followers_count === 'number' ? v.followers_count : null)
      if (n != null) out.set(pk, n)
    }
  }
  return out
}

function parseKind0(ev) {
  let meta = {}
  try { meta = JSON.parse(ev.content) || {} } catch {}
  const name = typeof meta.name === 'string' ? meta.name.trim() : ''
  const display = typeof meta.display_name === 'string' ? meta.display_name.trim() : ''
  return {
    pubkey: ev.pubkey,
    npub: npubEncode(ev.pubkey),
    name,
    displayName: display,
    picture: isSafeUrl(meta.picture) ? meta.picture : null,
    nip05: typeof meta.nip05 === 'string' ? meta.nip05.trim() : '',
    followers: null,
  }
}

/** The pure half of the search, exported for the test: a raw event list to the
 *  ranked result list. Profiles keep Primal's order among equal counts. */
export function rankSearchEvents(events) {
  const counts = followerCounts(events)
  const seen = new Set()
  const rows = []
  for (const ev of events) {
    if (ev.kind !== 0 || !/^[0-9a-f]{64}$/i.test(ev.pubkey || '') || seen.has(ev.pubkey)) continue
    seen.add(ev.pubkey)
    const row = parseKind0(ev)
    row.followers = counts.has(ev.pubkey) ? counts.get(ev.pubkey) : null
    rows.push(row)
  }
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (b.r.followers ?? -1) - (a.r.followers ?? -1) || a.i - b.i)
    .map(({ r }) => r)
}

/** `@quer` → the people it might mean, most-followed first. Never throws:
 *  a dead cache is an empty menu, not a broken composer. */
export async function searchUsers(query, limit = SEARCH_LIMIT) {
  const q = String(query || '').trim().slice(0, MAX_QUERY_CHARS)
  if (!q) return []
  const spaced = /\s/.test(q)
  try {
    const events = await primalSearchQuery('user_search', {
      query: spaced ? q.replace(/\s+/g, '') : q,
      limit: spaced ? Math.max(limit, SPACED_FETCH_LIMIT) : limit,
    })
    const rows = rankSearchEvents(events)
    return (spaced ? rows.filter((r) => matchesSpacedQuery(r, q)) : rows).slice(0, limit)
  } catch { return [] }
}

const squash = (s) => String(s || '').replace(/\s+/g, '').toLowerCase()

/** Does this profile answer to a spaced query? The letters of the query, in
 *  order, somewhere in the letters of the handle, the display name or the
 *  NIP-05, spaces ignored on both sides — so `@sir tj` and `@sirtj` both find
 *  "Sir TJ The Wrathful", and the cache's fuzzier matches ("Iris" for `sir`)
 *  do not survive a query the typist has made specific. */
export function matchesSpacedQuery(profile, query) {
  const q = squash(query)
  if (!q) return false
  return [profile?.name, profile?.displayName, profile?.nip05].some((v) => squash(v).includes(q))
}

export function formatFollowers(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return ''
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  return String(n)
}

// ── the trigger and the token ───────────────────────────────────────────────

/** The `@` lead-in the caret is sitting in, or null. An `@` counts only at the
 *  start of the text or after whitespace or an opening bracket/quote, so
 *  `reed@nostrplebs.com` never opens the menu. `start` is the `@`; `end` is the
 *  caret; `query` is what was typed after the `@`, which may be empty.
 *
 *  The lead-in runs past a space (up to `MAX_QUERY_SPACES`), never past a line
 *  break, a second `@`, or a space straight after the `@`. `isPicked(label)`,
 *  when given, is the composer's own map: a lead-in that IS a picked label, or
 *  opens with one and a space, is the mention already made and the prose after
 *  it, so it does not re-open the menu — without it, every word typed after
 *  `@reed ` would be searched. */
export function mentionQueryAt(text, caret, { isPicked } = {}) {
  const before = String(text || '').slice(0, Math.max(0, caret | 0))
  const at = before.lastIndexOf('@')
  if (at < 0) return null
  const query = before.slice(at + 1)
  if (query.length > MAX_QUERY_CHARS || /[@\r\n\t]/.test(query) || /^\s/.test(query)) return null
  if ((query.match(/ /g) || []).length > MAX_QUERY_SPACES) return null
  if (at > 0 && !/[\s(\["'“‘]/.test(before[at - 1])) return null
  if (typeof isPicked === 'function') {
    for (let i = 0; i <= query.length; i++) {
      if (i < query.length && query[i] !== ' ') continue
      const label = query.slice(0, i)
      if (label && isPicked(label)) return null
    }
  }
  return { query, start: at, end: before.length }
}

/** Replace the `@query` range with `@label`, and keep a space after it so the
 *  typist carries on. Returns the new text and where the caret goes. */
export function insertMention(text, range, label) {
  const src = String(text || '')
  const token = `@${label}`
  const after = src.slice(range.end)
  const space = /^\s/.test(after) ? '' : ' '
  const out = src.slice(0, range.start) + token + space + after
  // The caret lands past the space, added or already there, so typing goes on.
  const skip = space ? 1 : (after.startsWith(' ') ? 1 : 0)
  return { text: out, caret: range.start + token.length + skip }
}

/** The label a picked profile is shown under. The handle (`name`) first, since
 *  that is what `@` means everywhere else on Nostr; the display name when there
 *  is no handle; the npub's first twelve characters when there is neither.
 *  Whitespace inside is kept — the map matches the whole token. */
export function mentionLabel(profile) {
  const handle = (profile?.name || '').replace(/\s+/g, ' ').trim()
  if (handle) return handle.slice(0, MAX_QUERY_CHARS)
  const display = (profile?.displayName || '').replace(/\s+/g, ' ').trim()
  if (display) return display.slice(0, MAX_QUERY_CHARS)
  return (profile?.npub || npubEncode(profile?.pubkey || '') || 'npub').slice(0, 12)
}

/** One composer's labels and the pubkeys behind them.
 *
 *  `label(profile)` registers a pick and answers the token to insert, made
 *  unique with `_` + four npub characters when two different people share a
 *  handle. `expand(text)` is the published form: every registered `@label`
 *  becomes `nostr:npub1…`, then any `@npub1…` or bare `npub1…` the typist
 *  pasted is normalised to the same URI. Longest label first, and a label only
 *  matches where the menu could have put it (see `expandWith`), so `@reed`
 *  cannot eat `@reedbtc`.
 *
 *  ⚠️ A PICK THE FORM DECLINES LEAVES NO LABEL BEHIND (the Coordinator's
 *  review, 2026-12-06). `trial(profile)` answers the label a pick would get
 *  and the text as it would publish with it, registering nothing; the form
 *  measures that and calls `label()` only for a pick it keeps. Registering
 *  first meant a pick refused for want of room still sat in the map, and a
 *  later `@reed` typed by hand silently became a mention and a `p` tag. */
export function createMentionMap() {
  const byLabel = new Map()   // label → hex pubkey
  function labelFor(profile) {
    const pubkey = String(profile?.pubkey || '').toLowerCase()
    const npub = profile?.npub || npubEncode(pubkey)
    for (const [l, pk] of byLabel) if (pk === pubkey) return { label: l, pubkey }
    let label = mentionLabel({ ...profile, npub })
    if (byLabel.has(label) && byLabel.get(label) !== pubkey) label = `${label}_${npub.slice(5, 9)}`
    return { label, pubkey }
  }
  return {
    label(profile) {
      const { label, pubkey } = labelFor(profile)
      byLabel.set(label, pubkey)
      return label
    },
    trial(profile) {
      const { label, pubkey } = labelFor(profile)
      const withIt = new Map(byLabel).set(label, pubkey)
      return { label, expand: (text) => expandWith(withIt, text) }
    },
    has(label) { return byLabel.has(label) },
    get size() { return byLabel.size },
    expand(text) { return expandWith(byLabel, text) },
  }
}

/* Where a mention may stand: the start, or after whitespace or an opening
 * bracket or quote, the places `mentionQueryAt` opens the menu. An `@label`
 * after anything else (`primal.net/@reed`, `reed@reed`) is part of something
 * else and is left as typed. A pasted npub may also follow a comma, a
 * semicolon, an exclamation mark or a dash (prose), but never `/ = # ? & . :
 * @`, which put it inside an address. */
const MENTION_LEAD = `(^|[\\s(\\[{"'“‘])`
const NPUB_LEAD = `(^|[\\s(\\[{"'“‘,;!—–])`

/* ⚠️ NOTHING INSIDE A LINK IS EVER A MENTION, AND A MENTION GLUED TO ONE IS
 * NONE EITHER (the Coordinator's reviews, 2026-12-06). `https://nostr.band/
 * ?q=npub1…` was rewritten to `…?q=nostr:npub1…`, which broke the booster's
 * link and p-tagged (notified) a person nobody mentioned; and `@reedhttps://
 * x.com/a`, cut at the link, became `nostr:npub1…https://…`, which no client
 * reads. So every rule here is one regex whose FIRST alternative is a whole
 * link: scanning left to right, a link is consumed in one piece and left as
 * typed, and a label is tested against the character that really follows it
 * (a letter, for a glued link). Case-blind for the scheme without the `i`
 * flag, which the labels must not have. */
const LINK_SRC = '[Hh][Tt][Tt][Pp][Ss]?:\\/\\/\\S+'

function expandWith(byLabel, text) {
  let out = String(text || '')
  const labels = [...byLabel.keys()].sort((a, b) => b.length - a.length)
  if (labels.length) {
    // Longest first, so `@reedbtc` is never read as `@reed` + "btc".
    const re = new RegExp(`(${LINK_SRC})|${MENTION_LEAD}@(${labels.map(escapeRe).join('|')})(?![\\p{L}\\p{N}_])`, 'gu')
    out = out.replace(re, (m, link, lead, label) => (link ? m : `${lead}nostr:${npubEncode(byLabel.get(label))}`))
  }
  return normaliseNpubs(out)
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

const BECH32_BODY = '[023456789acdefghjklmnpqrstuvwxyz]+'
const LOOSE_NPUB_RE = new RegExp(`(${LINK_SRC})|${NPUB_LEAD}@?(npub1${BECH32_BODY})(?![\\p{L}\\p{N}_])`, 'giu')

/** `@npub1…` and bare `npub1…` → `nostr:npub1…`, when the checksum holds and
 *  the npub stands where one may (`NPUB_LEAD`). A string that merely begins
 *  `npub1` is left as typed, as is an existing `nostr:` URI and an npub
 *  anywhere inside a link. */
export function normaliseNpubs(text) {
  return String(text || '').replace(LOOSE_NPUB_RE, (m, link, lead, npub) =>
    (!link && pubkeyFromNpub(npub) ? `${lead}nostr:${npub}` : m))
}

const NOSTR_PERSON_RE = new RegExp(`nostr:((?:npub|nprofile)1${BECH32_BODY})`, 'gi')
const PERSON_OR_LINK_RE = new RegExp(`(${LINK_SRC})|${NOSTR_PERSON_RE.source}`, 'gi')

/** Every person a published text mentions, as hex pubkeys, in order of first
 *  appearance: the `p` tags a signed note owes them (NIP-27). Only valid
 *  bech32; a corrupted URI names nobody rather than somebody else. A URI
 *  inside a link (`https://njump.me/nostr:npub1…`) is the link's, not a
 *  mention, and earns no tag. */
export function mentionedPubkeys(text) {
  const out = []
  for (const m of String(text || '').matchAll(PERSON_OR_LINK_RE)) {
    if (m[1]) continue
    const pk = pubkeyFromNpub(m[2])
    if (pk && !out.includes(pk)) out.push(pk)
  }
  return out
}

/** The text with every unpaired surrogate replaced by U+FFFD. ⚠️ The one
 *  well-formedness pass (the Coordinator's review, 2026-12-06): the cuts
 *  below never split a pair, but a field edit, a pasted fragment or a typed
 *  name could still carry half of one, and a lone surrogate in a boostagram's
 *  JSON makes Helipad refuse it and a re-serialising relay disagree on an
 *  event id. The forms pass the expanded message through it, and the keysend
 *  boostagram passes its message and name. */
export function wellFormed(text) {
  const s = String(text ?? '')
  return typeof s.toWellFormed === 'function'
    ? s.toWellFormed()
    : s.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '�')
}

/** The first `max` characters of `text`, never ending inside a person URI
 *  or a link.
 *
 *  ⚠️ A MENTION CUT MID-NPUB NAMES NOBODY, AND NOTHING SAYS SO: the note still
 *  publishes and the URI simply fails its checksum in every client. So where
 *  the limit would land inside a `nostr:npub1…` or `nostr:nprofile1…`, the
 *  URI is dropped from its first character, with whatever followed it and
 *  the whitespace before it.
 *
 *  ⚠️ AND A LINK CUT PART WAY IS A DEAD ONE (2026-12-06, with the GIF picker;
 *  the rule is OnlyBoosts' `sliceWholeUrls`). A picked GIF rides as a line of
 *  the message, so a cut that reached it would hand the podcaster, Helipad or
 *  a Nostr client a broken address that still looks like one. An `http(s)://`
 *  link the limit would land inside is dropped the same way, from its first
 *  character; a link that ends exactly at the limit is kept.
 *
 *  Local Bitcoiners' own addition. OnlyBoosts measures one byte cap on the
 *  expanded text in the field and needs no cut after it; here a message the
 *  field allowed is still cut later in four places (the voice clip's link
 *  taking its room, the keysend boostagram's byte budget, an LNURL
 *  recipient's `commentAllowed`, the site-signed show note's 1500), and each
 *  of those cuts goes through this. `{ bytes: true }` counts `max` in
 *  `boostagramBytes`, which is how a keysend onion counts. */
const LINK_RE = /https?:\/\/\S+/gi
export function sliceOutsideMentions(text, max, { bytes = false } = {}) {
  const s = String(text || '')
  const lim = Math.max(0, Math.floor(Number(max) || 0))
  if ((bytes ? boostagramBytes(s) : s.length) <= lim) return s
  // With `bytes`, `max` is bytes as a keysend boostagram carries them
  // (`boostagramBytes`; the onion's budget is in bytes) and becomes the
  // longest start that fits, in units.
  const n = bytes ? unitsWithinBytes(s, lim) : lim
  // The earliest start of anything the limit lands inside. A mention inside a
  // link (`https://…/nostr:npub1…`) can straddle the limit only when the link
  // does too, and the link starts first, so the minimum covers both.
  let cut = n
  for (const source of [NOSTR_PERSON_RE.source, LINK_RE.source]) {
    const re = new RegExp(source, 'gi')
    let m
    while ((m = re.exec(s)) && m.index < n) {
      if (m.index + m[0].length > n) { cut = Math.min(cut, m.index); break }
    }
  }
  if (cut < n) return s.slice(0, cut).trimEnd()
  // ⚠️ NEVER HALF A CHARACTER (the Coordinator's review, 2026-12-06). The
  // limit counts UTF-16 units, and an emoji is two: cut between them and the
  // boostagram's JSON carries a lone surrogate, which serde_json (Helipad)
  // refuses outright and a relay that re-serialises can turn into a different
  // event id. A cut that would split a pair stops before it.
  return s.slice(0, isLeadSurrogate(s.charCodeAt(n - 1)) ? n - 1 : n)
}

export function isLeadSurrogate(code) { return code >= 0xd800 && code <= 0xdbff }
function isTrailSurrogate(code) { return code >= 0xdc00 && code <= 0xdfff }

/** UTF-8 bytes of `text`. An emoji is 4, an accented letter 2. */
const UTF8 = new TextEncoder()
export function utf8Bytes(text) { return UTF8.encode(String(text || '')).length }

/** Bytes `text` takes inside a keysend boostagram, which rides the onion as
 *  `JSON.stringify(boostagram)`: the UTF-8 of its JSON string form, without
 *  the two quotes. So a line break, a quote, a backslash or a tab is 2 there
 *  (`\n`), another control character or a lone surrogate 6 (`\u0001`), on top
 *  of an emoji's 4 (the Coordinator's review, 2026-12-06: 80 short lines went
 *  11 bytes over a five-hop onion counted as plain UTF-8). Every byte budget
 *  in the boost forms is counted this way. */
export function boostagramBytes(text) { return utf8Bytes(JSON.stringify(String(text || ''))) - 2 }

// One character's `boostagramBytes`.
function charBytes(ch) {
  const cp = ch.codePointAt(0)
  if (cp === 0x22 || cp === 0x5c || cp === 0x08 || cp === 0x09 || cp === 0x0a || cp === 0x0c || cp === 0x0d) return 2
  if (cp < 0x20 || (cp >= 0xd800 && cp <= 0xdfff)) return 6
  return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
}

// How many UTF-16 units of `s` fit in `max` boostagram bytes, whole
// characters only, so never half a pair.
function unitsWithinBytes(s, max) {
  let used = 0, units = 0
  for (const ch of s) {
    const b = charBytes(ch)
    if (used + b > max) break
    used += b
    units += ch.length
  }
  return units
}

/** The longest start of `text` that takes at most `max` boostagram bytes,
 *  whole characters only (a name in the TLV, say). */
export function sliceBytes(text, max) {
  const s = String(text || '')
  return s.slice(0, unitsWithinBytes(s, Math.max(0, Math.floor(Number(max) || 0))))
}

/** The first `max` characters of a message whose LAST LINES ARE LINKS (a
 *  picked GIF, the voice clip), the words yielding to the links.
 *
 *  ⚠️ A CUT FROM THE RIGHT TAKES THE LINKS FIRST, AND THEY ARE THE POINT (the
 *  Coordinator's review, 2026-12-06). The keysend boostagram had 200
 *  characters: 108 of words and a voice clip's 95-character link made 204,
 *  and a plain cut sent the guest's Helipad the words and no clip. So the
 *  trailing link lines are kept whole, the last one first (the clip, then
 *  the GIF), as many as fit, and the words above them take what is left
 *  through `sliceOutsideMentions`. The same rule `composeVoiceMessage`
 *  applies at the show note's 1500. A message with no trailing link, or one
 *  whose last link alone is longer than the limit, is cut as before. */
export function sliceKeepingLinks(text, max, { bytes = false } = {}) {
  const s = String(text || '').trim()
  const n = Math.max(0, Math.floor(Number(max) || 0))
  const size = bytes ? boostagramBytes : (t) => t.length
  if (size(s) <= n) return s
  // The line break between kept lines: 2 in the boostagram's JSON (`\n`).
  const sep = size('\n')
  const lines = s.split('\n')
  const links = []
  while (lines.length > 1 && /^https?:\/\/\S+$/i.test(lines[lines.length - 1].trim())) {
    links.unshift(lines.pop().trim())
  }
  if (!links.length) return sliceOutsideMentions(s, n, { bytes })
  const kept = []
  let used = 0
  for (let i = links.length - 1; i >= 0; i--) {
    const cost = size(links[i]) + (kept.length ? sep : 0)
    if (used + cost > n) break
    kept.unshift(links[i])
    used += cost
  }
  if (!kept.length) return sliceOutsideMentions(s, n, { bytes })
  const words = sliceOutsideMentions(lines.join('\n').trimEnd(), Math.max(0, n - used - sep), { bytes }).trimEnd()
  return words ? `${words}\n${kept.join('\n')}` : kept.join('\n')
}

/** An edit to a composer's field, kept within `max` as `measure(text)` counts
 *  it (the published length: mentions expanded, a GIF's line added).
 *
 *  A deletion is always taken, so a text already over the limit (a clip
 *  attached after it was written) can still be shortened. An insertion that
 *  does not fit is CUT TO FIT, never dropped: before mentions the field's
 *  `maxLength` trimmed a long paste, and refusing the whole edit made a paste
 *  vanish without a word (the Coordinator's review, 2026-12-06). The longest
 *  start of the inserted text that fits is kept, never half a character.
 *  Answers `{ text, caret, cut }`, or null when nothing of it fits. */
export function fitEdit(prev, next, max, measure) {
  const a = String(prev || ''), b = String(next || '')
  const mb = measure(b)
  if (mb <= max) return { text: b, caret: null, cut: false }
  // ⚠️ A deletion is taken only when it does not lengthen what is published
  // (the Coordinator's review, 2026-12-06): deleting the letter that kept
  // `@reedx` from being a mention grows the text by the URI's length, and
  // past the limit a later cut drops the mention while its `p` tag stays.
  if (b.length < a.length) return mb <= measure(a) ? { text: b, caret: null, cut: false } : null
  let p = 0
  const lim = Math.min(a.length, b.length)
  while (p < lim && a[p] === b[p]) p++
  let q = 0
  while (q < lim - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++
  // Never inside a pair: typing 🙀 just before 😀 shares the lead unit, and
  // the diff would otherwise begin the insertion on a trail unit.
  if (p > 0 && isLeadSurrogate(b.charCodeAt(p - 1))) p--
  if (q > 0 && isTrailSurrogate(b.charCodeAt(b.length - q))) q--
  const head = b.slice(0, p), tail = b.slice(b.length - q), ins = b.slice(p, b.length - q)
  const take = (k) => ins.slice(0, k > 0 && isLeadSurrogate(ins.charCodeAt(k - 1)) ? k - 1 : k)
  let lo = 0, hi = ins.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (measure(head + take(mid) + tail) <= max) lo = mid
    else hi = mid - 1
  }
  const kept = take(lo)
  if (!kept) return null
  return { text: head + kept + tail, caret: head.length + kept.length, cut: true }
}

// ── bech32, both ways, for npub and nprofile ────────────────────────────────

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]

function polymod(values) {
  let chk = 1
  for (const v of values) {
    const top = chk >>> 25
    chk = ((chk & 0x1ffffff) << 5) ^ v
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i]
  }
  return chk
}

function hrpExpand(hrp) {
  const out = []
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5)
  out.push(0)
  for (const c of hrp) out.push(c.charCodeAt(0) & 31)
  return out
}

function toWords(bytes) {
  const out = []
  let acc = 0, bits = 0
  for (const b of bytes) {
    acc = (acc << 8) | b
    bits += 8
    while (bits >= 5) { bits -= 5; out.push((acc >> bits) & 31) }
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31)
  return out
}

function fromWords(words) {
  const out = []
  let acc = 0, bits = 0
  for (const v of words) {
    acc = (acc << 5) | v
    bits += 5
    while (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff) }
  }
  if (bits >= 5 || ((acc << (8 - bits)) & 0xff)) return null
  return out
}

function bech32Encode(hrp, bytes) {
  const words = toWords(bytes)
  const values = [...hrpExpand(hrp), ...words]
  const mod = polymod([...values, 0, 0, 0, 0, 0, 0]) ^ 1
  let s = `${hrp}1`
  for (const w of words) s += CHARSET[w]
  for (let i = 0; i < 6; i++) s += CHARSET[(mod >>> (5 * (5 - i))) & 31]
  return s
}

function bech32Decode(str) {
  const s = String(str || '').toLowerCase()
  const pos = s.lastIndexOf('1')
  if (pos < 1 || pos + 7 > s.length || s.length > 1023) return null
  const hrp = s.slice(0, pos)
  const words = []
  for (const c of s.slice(pos + 1)) {
    const v = CHARSET.indexOf(c)
    if (v < 0) return null
    words.push(v)
  }
  if (polymod([...hrpExpand(hrp), ...words]) !== 1) return null
  return { hrp, bytes: fromWords(words.slice(0, -6)) }
}

const toHex = (bytes) => bytes.map((b) => b.toString(16).padStart(2, '0')).join('')

/** hex pubkey → `npub1…`, or '' for anything that is not 32 bytes of hex. */
export function npubEncode(hex) {
  const h = String(hex || '').toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(h)) return ''
  const bytes = []
  for (let i = 0; i < 64; i += 2) bytes.push(parseInt(h.slice(i, i + 2), 16))
  return bech32Encode('npub', bytes)
}

/** `npub1…` or `nprofile1…` → the hex pubkey, or null when the checksum or the
 *  shape fails. */
export function pubkeyFromNpub(id) {
  const d = bech32Decode(id)
  if (!d || !d.bytes) return null
  if (d.hrp === 'npub') return d.bytes.length === 32 ? toHex(d.bytes) : null
  if (d.hrp === 'nprofile') {
    const b = d.bytes
    for (let i = 0; i + 2 <= b.length;) {
      const type = b[i], len = b[i + 1]
      if (i + 2 + len > b.length) return null
      if (type === 0) return len === 32 ? toHex(b.slice(i + 2, i + 34)) : null
      i += 2 + len
    }
  }
  return null
}
