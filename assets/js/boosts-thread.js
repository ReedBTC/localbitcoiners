/* Shared boost-wall read renderer.
 *
 * Loads + renders the boost wall for any page that wants to display it:
 * /boosts.html in full, or /ep### filtered to a single episode's boosts. The
 * list is the wall file's records (/api/boost-wall): the boost mega-thread's
 * direct replies, as it was until Reed retired it on 2026-12-05, plus every
 * boost since then and the boosts that never had a show note (see
 * fetchThreadFromBoostWall). Replies to boosts are never shown.
 *
 * This module is read-only on purpose. Mutation (reply, like, repost, zap) is
 * page-specific and stays in /boosts.html — it consumes this module's
 * `actionsBuilder` hook to inject per-card buttons.
 *
 * Vendored nostr-tools — same bundle the rest of the site uses. Module-level
 * caches (profile/embed/calendar/card) are intentionally process-global so a
 * follow-up reply on /boosts.html can rerender the tree without losing
 * already-fetched profile data, and so the same DOM nodes get reused across
 * mutating repaints.
 */
import { SimplePool, nip19, verifyEvent } from '/assets/widgets/nostr-tools.js'
import { mediaKindOf, imetaMapOf, splitTrailingPunct, linkLabel, stripBoilerplate } from '/assets/js/note-media.js'
import { buildMediaEl, attachLinkPreview } from '/assets/js/link-preview.js'
import { resolveProfiles } from '/assets/js/profile-cache.js'
import {
  parseWallRecord,
  displayEventOf,
  displayContentOf,
  isDonorCard,
  donorEventProblem,
  boostTimeOf,
  wallRecordKind,
  cardIdOf,
  ledgerCardOf,
} from '/assets/js/boost-record.js'
import { metaRowOf } from '/assets/js/boost-card-meta.js'
import { songLineOf } from '/assets/js/boost-song-line.js'
// The site-wide person-click rule (supporters wall, stats lists, the feeds):
// OnlyBoosts page when they have one, copy npub otherwise. ready() must have
// resolved before a card is built, so fetchBoostThread awaits it alongside
// the wall fetch; see the note there.
import {
  ready as obReady,
  hasBoosterPage,
  wireBoosterAction,
} from '/assets/js/onlyboosts.js'
import {
  KIND_DATE_EVENT,
  KIND_TIME_EVENT,
  fetchCalendarEventsFromRelays,
  renderCalendarCard,
  anonBoosterName,
} from '/assets/js/calendar-events.js'

// ── Config ───────────────────────────────────────────────────────────
export const ROOT_NEVENT = 'nevent1qvzqqqqqqypzpses3q0zsa5rs8wchh7jws6pmjsvtzpv9xuxgt4yhjp0w43jv3vjqyd8wumn8ghj7urewfsk66ty9enxjct5dfskvtnrdakj7qgwwaehxw309ahx7uewd3hkctcqyr3keved458q3n7x7839r86vj4dx0s4xh0p8j7fzvf4nq7824ulagy77tpj'

// The show's own pubkey, read off the root nevent's author TLV rather than
// restated as a second constant. A card whose shown note is the show's (the
// bot's boost-board reply) keeps a plain author; every other author is a
// person and gets the site's person-click treatment (renderNoteCard).
const SHOW_PUBKEY = (() => {
  try { return String(nip19.decode(ROOT_NEVENT).data.author || '').toLowerCase() }
  catch { return '' }
})()

// A person with no usable picture gets a generic silhouette, not the show's
// logo (Reed, 2026-10-29: the logo on a stranger's card read as the show's
// own note). The show's cards keep the logo when its picture fails.
const DEFAULT_AVATAR = '/assets/avatar-default.svg'
function avatarFallback(pubkey) {
  return String(pubkey || '').toLowerCase() === SHOW_PUBKEY ? '/assets/LocalBitcoiners.png' : DEFAULT_AVATAR
}

const PRIMAL_WS_URL = 'wss://cache1.primal.net/v1'
const PRIMAL_TIMEOUT_MS = 6000
// The site-wide READ set. Exported and imported by feeds.js, feeds-articles.js,
// feeds-market.js, featured-articles.js, supporter-set.js and stats-boosts.js,
// so it answers for every kind this site reads, not just the boost thread.
//
// Chosen by measurement rather than reputation, 2026-08-12, against the 399
// boost notes on the megathread and the 92 distinct booster pubkeys mentioned
// in them. Coverage per relay:
//
//   relay              kind 1  kind 0  kind 10002  kind 3
//   relay.fountain.fm     92%      0%          0%      9%
//   relay.ditto.pub       88%     89%         50%     90%
//   relay.damus.io        52%     71%         45%     78%
//   nos.lol               50%     92%         84%     97%
//   nostr.mom             38%     79%         62%     78%
//   relay.mostr.pub       29%     74%         49%     64%
//   relay.wavlake.com      0%     59%         41%     35%
//   purplepag.es           0%     41%         35%     59%
//   relay.primal.net       0%     12%          7%     22%
//   relay.nostr.band       0%      0%          0%      0%
//
// Marginal coverage is what picked the four, and they are not all here for the
// same reason. fountain answers 368 of the 399 notes and ditto takes that to
// 398; nos.lol adds ZERO kind-1 and earns its slot outright on the other three
// kinds, where it is the single best relay we have; nostr.mom holds the one
// note the first three miss and is a second source behind nos.lol for profiles
// and follow packs. That last slot is the weakest case in the list — one note
// and redundancy — and is worth re-examining before it is taken as settled.
//
// The set that shipped before this one covered 349 of 399, and that gap is
// exactly what a listener saw as boosts silently missing from the feed. The
// four below cover 399 of 399 from relays alone, which is what takes the page
// off depending on Primal's cache (a 4.8 MB response behind a 6s timeout) for
// completeness rather than for speed.
//
// ⚠️ relay.fountain.fm is a kind-1 relay ONLY. It answers a REQ for kinds
// 39089 or 30078 with `kinds not supported`, returns no kind 0 at all, and does
// not EOSE on an UNFILTERED kind-1 REQ. Every consumer here filters by id,
// author or #e, which it answers normally; keep it that way. It costs one
// socket on the addressable-kind queries and contributes nothing to them, which
// is the price of one list serving every reader rather than a per-kind seam
// someone eventually imports the wrong half of.
//
// ⚠️ Don't re-add a relay because it is famous or because it aggregates.
// purplepag.es was here as the dedicated profile aggregator and scored 41% with
// ZERO marginal contribution once nos.lol and ditto are present; relay.damus.io
// intermittently answers a WebSocket connect with HTTP 503 and holds none of
// the show's follow packs; relay.nostr.band answered 0% on every kind tested
// and burns the full connection budget failing on every load. Re-measure
// instead — the script that produced this table is in the lb-v50 commit.
const STATIC_RELAYS = [
  'wss://relay.fountain.fm',
  'wss://nos.lol',
  'wss://relay.ditto.pub',
  'wss://nostr.mom',
]
export { STATIC_RELAYS }

// ⚠️ STATIC_RELAYS is the NOTE list. Anything querying a kind other than 1 has
// to filter it, because relay.fountain.fm is kind-1 only and answers everything
// else with `kinds not supported`.
//
// That refusal is not free, and it is not cheap-because-it-is-fast. Measured on
// boosts.html, the calendar query spent 1158 ms connecting to fountain and got
// its rejection 30 ms later — the slowest connect in the whole trace, gating a
// Promise.all that waits on every relay in the list. Dropping it costs nothing:
// it can never hold a NIP-52 calendar event.
const KIND1_ONLY_RELAYS = new Set(['wss://relay.fountain.fm'])
export function relaysForAddressableKinds(relays) {
  return relays.filter((u) => !KIND1_ONLY_RELAYS.has(u))
}

// Hardcoded boost-note exclusions. kind-1 notes can't be deleted from
// relays, so when boost-publisher emits a note that's wrong (e.g. the
// Castamatic-message-dropping bug fixed in boost_formatter), we leave the
// bad note on relays but suppress it here and republish a corrected reply
// to the megathread. Keyed by the CARD id: the event id (hex) for a note,
// "ph:<payment_hash>" for a ledger-only card (boost-record.js#cardIdOf). A
// booster's note id works too: it hides the card whose record carries that
// note, shown or refused, and a donor-only record's ledger fallback. A
// hidden card still covers its payment, so no second record brings it back.
// This is the going-forward mitigation pattern for boost-publisher mistakes.
//   2026-06-17: 4 ChadF / Ep.016 Castamatic boosts published without their
//   💬 message line; corrected replies republished to the megathread.
//   2026-07-22: boost note published with the wrong sat total (the leg-retry
//   amount_total bug fixed in lb-v39); corrected note republished manually.
//   2026-07-22: additional bad boost note hidden at Reed's request.
const EXCLUDED_NOTE_IDS = new Set([
  '3d37e26095d46e844f4ad80ed00ce6bec94e9ba39b5b25278d3b1a8acfe20afc',
  '82d715867ce36bcf121eb8ef3b9844b42b6b9e9151b255328f98534bb30619ef',
  'bdf30ffae16bab70291733961931d95ca2bd73ed16341a236d9025bac26009a4',
  'a1e400e578c1cd78fecd5348a533c487ca57b85723968e66cb3567b93c6f8dfd',
  '44313741181237c5a833358f261f0e1bde53f5b3e2d3d54f6e95355965a5e82d',
  '0a9bae72c5f6327bc4dfb18d85f2bc38ab66bf868529da49e3a213f39b40f282',
  // 2026-08-19: Chad & Reed boosts misfiled as LB during a DNS outage
  '24f53bb20d243b27d5356fa7f40955006511f4abf3ceecb797d1114a9e5bbf12',
  '9b91a3bb306faae58873e08d86cf8cd11e04f58dee2ed44b7d1a10b12780c22a',
  // 2026-08-22: OnlyBoosts test boost on Chad & Reed misfiled as LB (its
  // Tardbox page carried no Show row, so the feed gate saw "absent")
  'edb91c5a52cbc1fee15cd1f931f3c129c4daac7ed44efef5dcb627ffa39f9451',
  // 2026-09-10: two Chad and Reeds Podcast boosts paged at truefans.fm
  // misfiled as LB (the BOLT11 path gated only fountain.fm/castamatic/tardbox)
  '54485346b694567283d3c9579e547525d2a64fefe57e435f4b1f2caab9302ecf',
  'f4ec888b64c4448f1c39f2efe0fd17a885aa86bb80f4802498dc0f559e354d4b',
  '5c66e1fe528a4231df9634d232d1231ace845a3b67c1407e721309fef7624613',
  '569ec88fd2d710091dc55066569da13d2f4f54d9952f796c67a3cd0624e15368',
  // 2026-12-03: seven Chad and Reeds Podcast payments (2026-07-22 to 10-04,
  // Castamatic and BoostMeBitch) the publisher booked as LB once a refused
  // payment's feed-page read failed; each pair is the standalone, then the
  // megathread reply. The bots' EXCLUDED_EVENT_IDS (boost_wall.py) drops the
  // same ids from the wall file; this list was the relay fallback's half.
  // 0a9bae72… (the first reply) was already hidden above on 2026-07-22.
  '03dd5990edf7d7f06e413828b0236d2478554b4f5f3a0e259316b59fc97ac5af',
  '9b6848c14bb390ce94bb85b10b4a3088d707d38303c3089e8d03a92b2733f45b',
  'dfdbff566519ce7a63a395bafe58640b8b548603582da84cb5048ca239e9e458',
  'a99728e55e9548fbd9d79945a3ba4c5e70cec46372f600c77b0b40ad6d501a1f',
  '31c2b4cbfc43b1c41c09a28e2120570de44e46b1f8ed20908ed14efef1f36eb6',
  'a9c9beeb3e121c35f487a3df0ddd19e52c33c417b61f38a2c2d4ef5fa93a8275',
  '543af09d62b9ccada562f7ea1a8b351b9bf623b1191ecfd018115c407816429c',
  '271ea85d63e5aa35084032b8bf87b5d567895b830084c2b48f759408441280c8',
  'eb56b7d7d6f00d674cbe7c749e73f2f26adb213f8681039d4dbe35e9cbc60de5',
  'b0ad07f5caa891e12534e9e619942735082ce047849e56219e89e280fed41608',
  '38d95ccf2460e15769bb939c4433a4541ee408dbd88fab5bc22e31f70466a224',
  'ad998acc3898eff0349c9b5d22c4d26f6ec93b62f62a92846b0b156c4d8afd95',
  '0398b9dd207aa0ba76b7b9d589a984a4490415de7ad871487d1de4b4417c6585',
])

// ── Module state ─────────────────────────────────────────────────────
// Caches survive multiple `fetchBoostThread` calls so subsequent paints
// (e.g. after an optimistic reply insert) skip re-fetching profiles.
const profileCache  = new Map()  // pubkey hex → { pubkey, name, picture, nip05, lud16, lud06 }
const embedCache    = new Map()  // event id hex → kind-1 event (or null = not found)
const calendarCache = new Map()  // "<kind>:<pubkey>:<dTag>" → parsed event (or null = miss)
const cardCache     = new Map()  // event id (lowercased) → cached <article> node

// Page-supplied callback that returns a per-card action bar (Reply/Like/
// Repost/Zap on /boosts.html, null on /ep### read-only pages).
let actionsBuilder = null

export function configureBoostsThread({ actionsBuilder: builder = null } = {}) {
  actionsBuilder = typeof builder === 'function' ? builder : null
}

// ── Generic helpers ──────────────────────────────────────────────────
function isSafeUrl(url) {
  if (typeof url !== 'string') return false
  try {
    const u = new URL(url)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch { return false }
}

// Copy a person's npub, the fallback click for an author with no OnlyBoosts
// page. The toast reuses boost-actions.css's .lb-toast (loaded on every page
// that renders these cards) rather than importing boost-actions.js, which
// imports this module. prompt() is the last resort so the click never
// silently does nothing (Firefox Android gates the async clipboard).
async function copyNpub(npub) {
  let ok = false
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(npub); ok = true } catch {}
  }
  if (!ok) {
    try {
      const ta = document.createElement('textarea')
      ta.value = npub
      ta.setAttribute('readonly', '')
      ta.style.position = 'fixed'
      ta.style.top = '0'
      ta.style.left = '0'
      ta.style.width = '1px'
      ta.style.height = '1px'
      ta.style.fontSize = '16px'
      document.body.appendChild(ta)
      ta.focus()
      ta.select()
      try { ta.setSelectionRange(0, npub.length) } catch {}
      ok = document.execCommand('copy')
      ta.remove()
    } catch { ok = false }
  }
  if (ok) { showToast('npub copied'); return }
  try { window.prompt('Copy this npub:', npub) }
  catch { showToast('Couldn’t copy npub', true) }
}

function showToast(text, isError = false) {
  const t = document.createElement('div')
  t.className = 'lb-toast' + (isError ? ' is-error' : '')
  t.textContent = text
  document.body.appendChild(t)
  requestAnimationFrame(() => t.classList.add('show'))
  setTimeout(() => {
    t.classList.remove('show')
    setTimeout(() => t.remove(), 350)
  }, 3000)
}

function relTime(ts) {
  const sec = Math.floor(Date.now() / 1000) - ts
  if (sec < 60)      return `${sec}s ago`
  if (sec < 3600)    return `${Math.floor(sec/60)}m ago`
  if (sec < 86400)   return `${Math.floor(sec/3600)}h ago`
  if (sec < 2592000) return `${Math.floor(sec/86400)}d ago`
  return new Date(ts * 1000).toLocaleDateString()
}

// ── Profile cache management ─────────────────────────────────────────
// Bidi-control chars get stripped from displayable text so a hostile profile
// can't visually impersonate another user via RLO/LRI tricks.
const PROFILE_BIDI = /[‪-‮⁦-⁩]/g
function cleanProfileText(s) {
  if (typeof s !== 'string' || !s) return s || ''
  return s.replace(PROFILE_BIDI, '')
}

export function setCachedProfile(pubkey, raw) {
  if (typeof pubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(pubkey)) return
  const safe = {
    pubkey,
    name:    cleanProfileText(raw?.name)    || null,
    picture: isSafeUrl(raw?.picture) ? raw.picture : null,
    nip05:   cleanProfileText(raw?.nip05)   || null,
    lud16:   typeof raw?.lud16 === 'string' ? raw.lud16 : null,
    lud06:   typeof raw?.lud06 === 'string' ? raw.lud06 : null,
  }
  profileCache.set(pubkey, safe)
}

export function getCachedProfile(pubkey) {
  return profileCache.get(pubkey) || null
}

// ── Event + card cache management ────────────────────────────────────
export function registerEvent(ev) {
  if (ev && typeof ev.id === 'string') embedCache.set(ev.id, ev)
}

export function evictCard(id) {
  if (typeof id === 'string') cardCache.delete(id.toLowerCase())
}

// ── Content parsing ──────────────────────────────────────────────────
const NOSTR_URI_RE = /nostr:(npub1[a-z0-9]+|nprofile1[a-z0-9]+|note1[a-z0-9]+|nevent1[a-z0-9]+|naddr1[a-z0-9]+)/gi
const URL_RE = /https?:\/\/[^\s<>"')\]]+/g

function parseSegments(content) {
  if (!content) return [{ type: 'text', value: '' }]
  const tokens = []

  // Nostr URIs first — npub/nprofile become 'mention', note/nevent/naddr
  // become 'note_embed'. Decoding failures degrade to a plain text token.
  for (const m of content.matchAll(NOSTR_URI_RE)) {
    const raw = m[1]
    const tok = { start: m.index, end: m.index + m[0].length, value: m[0], data: { bech32: raw } }
    try {
      const decoded = nip19.decode(raw)
      tok.data.decoded = decoded
      if (decoded.type === 'npub') {
        tok.type = 'mention'
        tok.data.pubkey = decoded.data
      } else if (decoded.type === 'nprofile') {
        tok.type = 'mention'
        tok.data.pubkey = decoded.data.pubkey
      } else if (decoded.type === 'note') {
        tok.type = 'note_embed'
        tok.data.eventId = decoded.data
      } else if (decoded.type === 'nevent') {
        tok.type = 'note_embed'
        tok.data.eventId = decoded.data.id
        tok.data.author  = decoded.data.author || null
      } else if (decoded.type === 'naddr') {
        tok.type = 'note_embed'
        tok.data.addressable = true
        tok.data.naddr = decoded.data
      } else {
        tok.type = 'text'
      }
    } catch {
      tok.type = 'text'
    }
    tokens.push(tok)
  }

  // URLs that don't overlap a nostr URI.
  for (const m of content.matchAll(URL_RE)) {
    if (tokens.some(t => m.index >= t.start && m.index < t.end)) continue
    tokens.push({
      type: 'link',
      start: m.index, end: m.index + m[0].length,
      value: m[0], data: { url: m[0] },
    })
  }

  tokens.sort((a, b) => a.start - b.start)

  const segments = []
  let cursor = 0
  for (const tok of tokens) {
    if (tok.start > cursor) segments.push({ type: 'text', value: content.slice(cursor, tok.start) })
    segments.push({ type: tok.type, value: tok.value, data: tok.data })
    cursor = tok.end
  }
  if (cursor < content.length) segments.push({ type: 'text', value: content.slice(cursor) })

  return segments.length ? segments : [{ type: 'text', value: content }]
}

// How many link-preview cards one body may carry. A note that lists six
// links gets cards for the first three and plain (shortened) anchors after.
const PREVIEWS_PER_BODY = 3

// opts: inEmbed (a quoted note: no nested embeds, no preview cards),
//       imeta (Map from note-media.js#imetaMapOf, the note's NIP-92 tags),
//       previews (override: cards on/off; default on unless inEmbed).
function renderSegmentsInto(el, segments, opts = {}) {
  const wantPreviews = opts.previews ?? !opts.inEmbed
  let previews = 0
  // A link that became a block (a picture, a card) leaves the newline the
  // author typed after it; with pre-wrap that is a blank line between the
  // block and the next paragraph, so one newline on each side is dropped.
  let afterBlock = false
  for (const seg of segments) {
    if (seg.type === 'text') {
      let value = seg.value
      if (afterBlock && value.startsWith('\n')) value = value.slice(1)
      afterBlock = false
      if (value) el.appendChild(document.createTextNode(value))
    } else if (seg.type === 'link') {
      afterBlock = false
      const { url, tail } = splitTrailingPunct(seg.data?.url || seg.value)
      if (isSafeUrl(url)) {
        const kind = mediaKindOf(url, opts.imeta || null)
        if (kind) {
          trimTrailingNewline(el)
          el.appendChild(buildMediaEl(url, kind))
          afterBlock = true
        } else {
          const a = document.createElement('a')
          a.href = url
          a.textContent = linkLabel(url)
          a.title = url
          a.target = '_blank'
          a.rel = 'noopener noreferrer'
          el.appendChild(a)
          if (wantPreviews && previews < PREVIEWS_PER_BODY) {
            previews++
            attachLinkPreview(el, url)
          }
        }
      } else {
        el.appendChild(document.createTextNode(url))
      }
      if (tail) el.appendChild(document.createTextNode(tail))
    } else if (seg.type === 'mention') {
      el.appendChild(buildMentionEl(seg))
    } else if (seg.type === 'note_embed') {
      if (opts.inEmbed) {
        // No nested embeds — degrade to a chip that links to njump.
        el.appendChild(buildEmbedChip(seg))
      } else {
        el.appendChild(buildEmbedNoteEl(seg))
      }
    } else {
      el.appendChild(document.createTextNode(seg.value || ''))
    }
  }
}

function trimTrailingNewline(el) {
  const last = el.lastChild
  if (last && last.nodeType === 3 && last.nodeValue.endsWith('\n')) {
    last.nodeValue = last.nodeValue.slice(0, -1)
    if (!last.nodeValue) last.remove()
  }
}

// Exposed for other read-only renderers (e.g. the Podcast Boosts feed) that
// want to show verbatim community text with the same safe, tokenized
// treatment used here — nostr: mentions become chips, URLs become links,
// and everything else is a plain text node (never innerHTML). Callers that
// don't render a full note tree should pass { inEmbed: true } so a quoted
// note degrades to a chip instead of triggering an embed fetch.
export { parseSegments, renderSegmentsInto }

function buildMentionEl(seg) {
  const profile = seg.data.pubkey ? profileCache.get(seg.data.pubkey) : null

  // Link by a clean npub whenever we have the pubkey: njump resolves an
  // npub reliably, whereas a bulky nprofile (relay hints baked in) — or an
  // empty identifier — opens a blank page. That blank tab was the bug.
  let ident = seg.data.bech32 || (seg.value || '').replace(/^nostr:/i, '')
  if (seg.data.pubkey) {
    try { ident = nip19.npubEncode(seg.data.pubkey) } catch {}
  }
  const label = profile?.name ? '@' + profile.name : '@' + (ident ? ident.slice(0, 14) + '…' : 'user')

  // Nothing usable to point at → render the name as plain text, not a dead
  // link that opens an empty tab.
  if (!ident) {
    const span = document.createElement('span')
    span.className = 'nostr-mention'
    span.textContent = label
    return span
  }

  const a = document.createElement('a')
  a.className = 'nostr-mention'
  a.target = '_blank'
  a.rel = 'noopener noreferrer'
  a.href = `https://njump.me/${ident}`
  a.textContent = label
  if (profile?.name && profile.nip05) a.title = profile.nip05
  return a
}

function buildEmbedChip(seg) {
  const a = document.createElement('a')
  a.className = 'nostr-mention'
  a.target = '_blank'
  a.rel = 'noopener noreferrer'
  a.href = `https://njump.me/${seg.data.bech32 || seg.value.replace(/^nostr:/i, '')}`
  a.textContent = '@' + (seg.data.bech32 || seg.value).slice(0, 14) + '…'
  return a
}

function buildEmbedNoteEl(seg) {
  const card = document.createElement('div')
  card.className = 'embed-note'

  // naddr (long-form, calendar event, etc.) — NIP-52 calendar events
  // get a rich inline card; every other addressable kind falls back to
  // a chip linking out.
  if (seg.data.addressable) {
    const naddrKind = seg.data.naddr?.kind
    const isCalendar = naddrKind === KIND_DATE_EVENT || naddrKind === KIND_TIME_EVENT
    const coord = isCalendar
      ? `${naddrKind}:${seg.data.naddr.pubkey}:${seg.data.naddr.identifier}`
      : null
    const parsedEvent = coord ? calendarCache.get(coord) : null

    if (parsedEvent) {
      return renderCalendarCard(parsedEvent, {
        bech32: seg.data.bech32,
        profile: profileCache.get(parsedEvent.pubkey),
      })
    }

    card.classList.add('is-naddr')
    const link = document.createElement('a')
    if (isCalendar) {
      link.href = `https://mynostr.app/${seg.data.bech32}`
      link.textContent = '📅 Linked event on Nostr →'
    } else {
      // Articles read on mynostr.app, matching the link the boost publisher
      // now writes into the note itself for kind-30023 naddrs (the bot sends
      // calendar naddrs to plektos and articles to MyNostr).
      link.href = `https://mynostr.app/${seg.data.bech32}`
      link.textContent = '📄 Linked article on Nostr →'
    }
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    card.appendChild(link)
    return card
  }

  const ev = seg.data.eventId ? embedCache.get(seg.data.eventId) : null
  if (!ev) {
    card.classList.add('is-missing')
    card.appendChild(document.createTextNode('Quoted note not available'))
    const link = document.createElement('a')
    link.href = `https://njump.me/${seg.data.bech32}`
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    link.textContent = 'View on Nostr →'
    card.appendChild(link)
    return card
  }

  const authorRow = document.createElement('div')
  authorRow.className = 'embed-author'
  const profile = profileCache.get(ev.pubkey)

  const img = document.createElement('img')
  img.src = profile?.picture || avatarFallback(ev.pubkey)
  img.alt = ''
  img.referrerPolicy = 'no-referrer'
  img.onerror = () => { img.onerror = null; img.src = avatarFallback(ev.pubkey) }
  authorRow.appendChild(img)

  const nameEl = document.createElement('span')
  nameEl.className = 'author-name'
  nameEl.textContent = profile?.name || (ev.pubkey.slice(0, 8) + '…')
  authorRow.appendChild(nameEl)

  const time = document.createElement('time')
  time.dateTime = new Date(ev.created_at * 1000).toISOString()
  time.textContent = relTime(ev.created_at)
  time.title = new Date(ev.created_at * 1000).toLocaleString()
  authorRow.appendChild(time)

  card.appendChild(authorRow)

  const body = document.createElement('div')
  body.className = 'embed-body'
  const text = ev.content || ''
  const tidy = stripBoilerplate(text)
  const snippet = tidy.length > 600 ? tidy.slice(0, 600) + '…' : tidy
  renderSegmentsInto(body, parseSegments(snippet), { inEmbed: true, imeta: imetaMapOf(ev.tags) })
  card.appendChild(body)

  const footer = document.createElement('div')
  footer.className = 'embed-footer'
  let nevent = ''
  try { nevent = nip19.neventEncode({ id: ev.id, author: ev.pubkey }) } catch {}
  if (nevent) {
    const link = document.createElement('a')
    link.href = `https://njump.me/${nevent}`
    link.textContent = 'View on Nostr →'
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    footer.appendChild(link)
  }
  card.appendChild(footer)

  return card
}

// `source` is the event whose text this is (the donor note or the show note),
// read for its NIP-92 imeta tags only. The app boilerplate (the bot's 🔗
// line, share-card images, listen links) comes off here, at render, so the
// thread scanner still sees the whole note.
function renderContentInto(el, text, source = null) {
  renderSegmentsInto(el, parseSegments(stripBoilerplate(text)), { imeta: imetaMapOf(source?.tags) })
}

// ── Profile parsing ──────────────────────────────────────────────────
function parseProfileEvent(ev) {
  try {
    const meta = JSON.parse(ev.content)
    return {
      pubkey:  ev.pubkey,
      name:    meta.display_name || meta.name || '',
      picture: isSafeUrl(meta.picture) ? meta.picture : null,
      nip05:   meta.nip05 || '',
      lud16:   typeof meta.lud16 === 'string' ? meta.lud16.trim() : '',
      lud06:   typeof meta.lud06 === 'string' ? meta.lud06.trim() : '',
    }
  } catch {
    return { pubkey: ev.pubkey }
  }
}

// ── Primal cache: one shared socket ──────────────────────────────────
// Every query used to open its own WebSocket and close it on EOSE. A single
// page load makes three (user_infos, events, user_infos again for embed
// authors), and measured on boosts.html those connects cost 478 + 396 + 398 ms
// — about 800 ms spent redialling a host already spoken to. Primal multiplexes
// on subscription id like any relay, so one socket serves them all.
//
// The socket closes on its own once nothing has used it for PRIMAL_IDLE_MS,
// so a page that queries once still ends up with no lingering connection; it
// just doesn't pay to reconnect for a query arriving moments later.
const PRIMAL_IDLE_MS = 5000
let primalSocket = null      // Promise<WebSocket> while connecting or open
let primalIdleTimer = null
const primalSubs = new Map() // subId → { onEvent, onDone }

function releasePrimalSocketWhenIdle() {
  clearTimeout(primalIdleTimer)
  if (primalSubs.size) return
  primalIdleTimer = setTimeout(() => {
    if (primalSubs.size) return
    const pending = primalSocket
    primalSocket = null
    Promise.resolve(pending).then((ws) => { try { ws?.close() } catch {} }).catch(() => {})
  }, PRIMAL_IDLE_MS)
}

function openPrimalSocket() {
  if (primalSocket) return primalSocket
  primalSocket = new Promise((resolve, reject) => {
    let ws
    try { ws = new WebSocket(PRIMAL_WS_URL) } catch (e) { return reject(e) }
    const failed = (err) => {
      // Drop the memoized promise so the NEXT caller redials rather than
      // inheriting a dead socket for the life of the page.
      if (primalSocket) primalSocket = null
      // Everything still waiting resolves with what it has; callers of this
      // module treat an empty result as "unavailable", never as "none exist".
      for (const [, sub] of primalSubs) sub.onDone()
      primalSubs.clear()
      reject(err)
    }
    ws.onopen = () => resolve(ws)
    ws.onerror = () => failed(new Error('Primal WS error'))
    ws.onclose = () => failed(new Error('Primal WS closed'))
    ws.onmessage = (e) => {
      let msg; try { msg = JSON.parse(e.data) } catch { return }
      const [type, subId, payload] = msg
      const sub = primalSubs.get(subId)
      if (!sub) return
      if (type === 'EVENT' && payload) sub.onEvent(payload)
      else if (type === 'EOSE' || type === 'CLOSED') sub.onDone()
    }
  })
  return primalSocket
}

function primalQuery(op, params, timeoutMs = PRIMAL_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false
    const events = []
    const subId = `lb_${op}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    const finish = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      primalSubs.delete(subId)
      // Tell Primal to stop streaming this sub; the socket stays up for the
      // next query. Best-effort — a closed socket makes this moot.
      Promise.resolve(primalSocket)
        .then((ws) => { try { ws?.send(JSON.stringify(['CLOSE', subId])) } catch {} })
        .catch(() => {})
      releasePrimalSocketWhenIdle()
      if (err) reject(err); else resolve(events)
    }
    const timer = setTimeout(
      () => finish(new Error(`Primal "${op}" timed out`)),
      timeoutMs,
    )
    primalSubs.set(subId, {
      onEvent: (ev) => events.push(ev),
      // As before, a close arriving before EOSE yields whatever arrived
      // rather than failing the query.
      onDone: () => finish(null),
    })
    openPrimalSocket().then(
      (ws) => {
        if (settled) return
        try { ws.send(JSON.stringify(['REQ', subId, { cache: [op, params] }])) }
        catch { finish(new Error(`Primal send failed (${op})`)) }
      },
      () => finish(new Error(`Primal WS error (${op})`)),
    )
  })
}

async function fetchProfilesFromPrimal(pubkeys) {
  if (!pubkeys.length) return new Map()
  try {
    const evs = await primalQuery('user_infos', { pubkeys })
    const out = new Map()
    for (const ev of evs) if (ev.kind === 0) out.set(ev.pubkey, parseProfileEvent(ev))
    return out
  } catch { return new Map() }
}

// Display-path profile resolution: the nightly cache first, Primal only for
// whoever it doesn't hold (someone who boosted since last night's sweep).
//
// ⚠️ Deliberately NOT wired into the exported fetchProfilesFromPrimal, which
// boost-actions.js calls to read a recipient's lud16 before paying them. A
// cache hit that predates a user adding or changing their Lightning address
// would satisfy that call and suppress the live lookup, which is the wrong
// trade on a payment path. Display names and avatars can be a night stale;
// a payout address cannot.
async function fetchProfilesForDisplay(pubkeys) {
  if (!pubkeys.length) return new Map()
  const { found, missing } = await resolveProfiles(pubkeys).catch(() => ({
    found: new Map(),
    missing: pubkeys,
  }))
  if (!missing.length) return found
  const live = await fetchProfilesFromPrimal(missing)
  for (const [pk, p] of live) found.set(pk, p)
  return found
}

async function fetchEventsFromPrimal(eventIds) {
  if (!eventIds.length) return { notes: new Map(), profiles: new Map() }
  try {
    const evs = await primalQuery('events', { event_ids: eventIds }, 8000)
    const notes = new Map()
    const profiles = new Map()
    for (const ev of evs) {
      if (ev.kind === 1) notes.set(ev.id, ev)
      else if (ev.kind === 0) profiles.set(ev.pubkey, parseProfileEvent(ev))
    }
    return { notes, profiles }
  } catch { return { notes: new Map(), profiles: new Map() } }
}

// Expose Primal lookups for page-level handlers (e.g. /boosts.html zap flow
// needs to fetch a recipient's lud16 on demand if not cached).
export { fetchProfilesFromPrimal }

// ── Megathread membership ────────────────────────────────────────────
// Whether a wall event sits in the retired megathread (an e tag naming the
// root). Those keep their thread placement through buildThread; anything
// else on the wall is a card of its own (fetchThreadFromBoostWall).
function eventReferencesRoot(ev, rootId) {
  if (!Array.isArray(ev?.tags)) return false
  for (const t of ev.tags) {
    if (Array.isArray(t) && t[0] === 'e' && t[1] === rootId) return true
  }
  return false
}

// Author profiles normally come from the nightly profiles file and Primal
// (fetchProfilesForDisplay); this only runs when neither answered, so cards
// still get display names + avatars instead of bare npubs.
async function fetchProfilesFromRelays(pubkeys, relays) {
  if (!pubkeys.length) return new Map()
  const pool = new SimplePool()
  try {
    const profiles = new Map()
    await Promise.all(pubkeys.map(async (pk) => {
      const ev = await pool.get(relays, { kinds: [0], authors: [pk] }).catch(() => null)
      if (ev && ev.pubkey === pk && verifyEvent(ev)) {
        profiles.set(pk, parseProfileEvent(ev))
      }
    }))
    return profiles
  } finally {
    pool.close(relays)
  }
}

// ── The wall file (the only source) ─────────────────────────────────
// /api/boost-wall proxies a file the bots build: one record per boost with
// the payment context (sats, settled time, app, episode, sender) and the
// notes that exist for it, plus the megathread's root and its other replies.
// It serves all four pages that call fetchBoostThread (boosts.html,
// index.html, stats.html, /ep###).
//
// ⚠️ There is no live fallback any more (2026-12-05). The pages used to
// rebuild the wall from the relays' megathread when the file failed, but the
// megathread is retired: that path would have shown a wall that silently
// stopped at the retirement date, show notes only, which reads as "no new
// boosts". The proxy now keeps the last good copy and serves it when the VPS
// does not answer (functions/api/boost-wall.js); a page shows its error
// message only when even that is missing.
//
// Same-origin is NOT a reason to trust it. Every note is a signed event and
// is verified here; the proxy is transport. What each kind of record must
// pass is listed at fetchThreadFromBoostWall.
const BOOST_WALL_URL = '/api/boost-wall'
// ⚠️ Longer than the proxy's own upstream timeouts (FETCH_TIMEOUT_MS +
// PREVIEW_TIMEOUT_MS in functions/api/boost-wall.js): when the VPS is down
// the proxy waits those out before it serves the last good copy, and a page
// that gave up first would show its error instead. It also covers reading
// the ~2 MB body, which on a slow phone connection takes seconds.
const BOOST_WALL_TIMEOUT_MS = 15000

// Payment context by CARD id (boost-record.js#cardIdOf: the show note's id,
// else the donor note's, else "ph:<payment_hash>"). The megathread's notes
// carry no episode identifier, which is why episode/sats/app live in the
// record and not in the event's tags. Absent for the root and the replies
// nobody paid for, so callers must treat a miss as "unknown", never as zero.
//
// Since lb-v86 a show record may also carry the booster's own note
// (`donorEvent`, verified below); the card swaps it in at render time
// (displayEventFor). The card id stays the key everywhere: thread position,
// card cache, excluded ids, the New Member join (through the meta's payment
// hash). The parsing and the one-card rule live in boost-record.js.
const boostMetaById = new Map()
export function getBoostMeta(id) {
  return boostMetaById.get(id) || null
}

// The note a card shows for a thread event: the booster's own when the
// record has one, else the event itself. Pages hand this to anything that
// acts on "the note" (reply, like, repost, zap, View on Nostr).
export function displayEventFor(ev) {
  return displayEventOf(ev, boostMetaById.get(ev?.id) || null)
}

function npubToHex(npub) {
  try {
    const d = nip19.decode(npub)
    return d.type === 'npub' ? d.data : null
  } catch { return null }
}

// Verifying the whole wall is ~1.3 ms per event, so ~550 ms for 400 notes on a
// wired desktop and several times that on a phone. As one loop that is a
// single long task that blocks paint and input for the duration, which would
// spend a good part of what the file just saved. Yielding between chunks keeps
// the total the same but lets the browser stay responsive through it.
async function verifyEventsChunked(events, chunkSize = 40) {
  const verified = []
  for (let i = 0; i < events.length; i += chunkSize) {
    const end = Math.min(i + chunkSize, events.length)
    for (let j = i; j < end; j++) {
      if (verifyEvent(events[j])) verified.push(events[j])
    }
    if (end < events.length) await new Promise((r) => setTimeout(r, 0))
  }
  return verified
}

// Returns null on anything unexpected, and the page shows its error message.
// That deliberately includes a body that doesn't parse: the upstream relay
// answers a MISSING file with HTTP 200 and 37 bytes of English prose ("Please
// use a Nostr client to connect."), so a 200 is not on its own evidence that
// the file exists.
//
// Returns `notes`, the megathread (the root and every event naming it, which
// buildThread places exactly as before), and `cards`, every other record as
// its card's event, for fetchBoostThread to list beside the root's replies.
// The three kinds of record are boost-record.js's; what each must pass here:
//   show    a megathread event as before, or else a kind-1 signed by the
//           show key (the standalone a boost gets since the retirement);
//           a valid signature either way. A donor note riding along that
//           fails its checks is dropped and the show note renders.
//   donor   the note signed by the npub the record names, plus the same
//           checks as a donor note on a show record. There is no show note
//           to fall back on, so a record that names no sender, or a note
//           that fails, gets a ledger card instead (the payment is ours);
//           nothing when it lacks the ledger's fields.
//   ledger  `ledger_only` with a payment hash, settled time and sats. There
//           is nothing to verify; the ledger is our own.
// A record for a payment another card already covers is a duplicate and
// dropped; a donor record whose note another card already shows gets the
// ledger card. Only a card that renders, or one hidden on purpose, covers a
// payment, so every signature is checked first. The megathread's records
// are taken first, so a payment carried both as a reply and as a standalone
// keeps its megathread card (and a hidden reply hides that payment).
async function fetchThreadFromBoostWall(rootId) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), BOOST_WALL_TIMEOUT_MS)
  try {
    const resp = await fetch(BOOST_WALL_URL, { signal: ctrl.signal })
    if (!resp.ok) return null
    const records = await resp.json()
    if (!Array.isArray(records) || records.length === 0) return null

    const thread = []      // [event, parsed record]: the megathread
    const standalone = []  // [event, parsed record]: the show key's, outside it
    const rest = []        // [kind, record, parsed record]: donor and ledger
    for (const rec of records) {
      const kind = wallRecordKind(rec)
      if (!kind) continue
      if (kind !== 'show') { rest.push([kind, rec, parseWallRecord(rec)]); continue }
      const ev = rec.event
      if (ev.id === rootId || eventReferencesRoot(ev, rootId)) thread.push([ev, parseWallRecord(rec)])
      else if (String(ev.pubkey || '').toLowerCase() === SHOW_PUBKEY) standalone.push([ev, parseWallRecord(rec)])
    }

    const donorNotes = []
    for (const [, m] of [...thread, ...standalone]) if (m.donorEvent) donorNotes.push(m.donorEvent)
    for (const [, , m] of rest) if (m.donorEvent) donorNotes.push(m.donorEvent)
    const [signed, donorSigned] = await Promise.all([
      verifyEventsChunked([...thread, ...standalone].map(([ev]) => ev)),
      verifyEventsChunked(donorNotes),
    ])
    const signedIds = new Set(signed.map((ev) => ev.id))
    const donorOk = new Set(donorSigned.map((ev) => ev.id))
    // A donor note is shown as if it came off the booster's own feed, so it
    // is held to the same bar as the show note (its signature) plus the
    // record's checks: the signer must be the sender the payment record
    // names, and a Fountain note must carry the record's comment.
    const donorPasses = (m, senderHex) =>
      donorOk.has(m.donorEvent.id) && !donorEventProblem(m, senderHex)

    const meta = new Map()
    const paidFor = new Set()    // payment hashes a card already covers
    const donorShown = new Set() // donor note ids a show record shows
    const hiddenByNote = new Set() // show cards whose booster's note is hidden
    const take = (id, m) => {
      meta.set(id, m)
      if (m.paymentHash) paidFor.add(m.paymentHash.toLowerCase())
    }
    // A show record's donor note that fails is dropped, never the record:
    // the show note still renders, exactly as before lb-v86. A note it
    // refuses stays free for the donor-only record that owns it.
    const takeShow = (ev, m) => {
      // Hiding a booster's note hides the card that carries it, whether the
      // note passes here (and is shown) or not (and the show note would be).
      const noteId = m.donorEvent?.id || m.donorNoteId
      if (noteId && EXCLUDED_NOTE_IDS.has(noteId)) hiddenByNote.add(ev.id)
      if (m.donorEvent) {
        const senderHex = m.senderNpub ? npubToHex(m.senderNpub) : null
        if (donorPasses(m, senderHex)) donorShown.add(m.donorEvent.id)
        else m.donorEvent = null
      }
      take(ev.id, m)
    }
    const notes = []
    for (const [ev, m] of thread) {
      if (!signedIds.has(ev.id)) continue
      notes.push(ev)
      takeShow(ev, m)
    }
    // No root means buildThread would return nothing renderable. Treat a
    // rootless file as a failed fetch rather than as an empty wall.
    if (!notes.some((ev) => ev.id === rootId)) return null

    const covered = (m) => Boolean(m.paymentHash) && paidFor.has(m.paymentHash.toLowerCase())
    const showCards = []
    for (const [ev, m] of standalone) {
      if (!signedIds.has(ev.id) || meta.has(ev.id) || covered(m)) continue
      showCards.push(ev)
      takeShow(ev, m)
    }

    // Donor and ledger records in three rounds, so a weaker card never takes
    // a payment from a stronger one: a booster's note that passes, then a
    // ledger record, then the ledger card of a note the page refused (or
    // one another card already shows). A hidden card still covers its
    // payment, so hiding a boost cannot be undone by a second record for it.
    const donorCards = []
    const ledgerCards = []
    const fallback = []
    for (const [kind, rec, m] of rest) {
      if (covered(m)) continue
      const id = cardIdOf(rec)
      const senderHex = m.senderNpub ? npubToHex(m.senderNpub) : null
      const free = !meta.has(id) && !donorShown.has(id)
      if (kind === 'donor' && free && senderHex && donorPasses(m, senderHex)) {
        donorCards.push(m.donorEvent)
        take(id, m)
      } else {
        fallback.push([kind, rec, m, id, senderHex])
      }
    }
    for (const round of ['ledger', 'donor']) {
      for (const [kind, rec, m, id, senderHex] of fallback) {
        if (kind !== round || covered(m)) continue
        const card = ledgerCardOf(rec, senderHex)
        if (!card) continue
        take(card.id, { ...m, donorEvent: null, ledgerOnly: true })
        // A hidden donor note hides its boost, ledger fallback included.
        if (!EXCLUDED_NOTE_IDS.has(id)) ledgerCards.push(card)
      }
    }

    // The megathread's events meet EXCLUDED_NOTE_IDS by their own id in
    // buildThread; by their booster's note, here. The cards meet both here.
    // A hidden card was still taken above, so it covers its payment.
    const hidden = (ev) => EXCLUDED_NOTE_IDS.has(ev.id) || hiddenByNote.has(ev.id)
    const cards = [...showCards, ...donorCards, ...ledgerCards].filter((ev) => !hidden(ev))
    return { notes: notes.filter((ev) => !hiddenByNote.has(ev.id)), cards, meta }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

// ── Card renderer ────────────────────────────────────────────────────
// `ev` is the THREAD event (the show note); what the card shows is
// displayEventFor(ev): the booster's own note when the wall record carries
// one. Author, time, body, the Nostr link and the action bar all follow the
// shown note; the card itself stays keyed and cached by the thread event.
//
// The card is the OnlyBoosts card (Reed's call, 2026-10-29): the author row,
// then a meta row of sats · via app · episode title (linking to /ep###),
// then the message. `hideEpisode` is for the episode's own page, where the
// title would restate the heading.
//
// The author is clickable when the shown note is a person's, which is every
// note but the show bot's own: their OnlyBoosts page when they have one (a
// blue dot on the avatar, the site-wide mark), a copy of their npub
// otherwise. The NAME is the primary control and the avatar a mouse-only
// duplicate (aria-hidden, out of the tab order), so a card announces one
// link, not two to one destination.
//
// A ledger card (a boost with no note on Nostr; boost-record.js#ledgerCardOf)
// is the same card built from the record: the sender's profile when the
// ledger names an npub, else the name they typed ("A Local Bitcoiner" when
// blank), the message as the body, the meta row as usual. It has nothing to
// act on, so no action bar, and its footer says so where the Nostr link sits.
export function renderNoteCard(ev, { isRoot = false, hideEpisode = false } = {}) {
  const meta = boostMetaById.get(ev.id) || null
  const shown = displayEventOf(ev, meta)
  const donor = isDonorCard(meta)
  const ledger = ev.ledgerOnly === true
  const profile = shown.pubkey ? profileCache.get(shown.pubkey) : null
  const card = document.createElement('article')
  card.className = 'note-card' + (isRoot ? ' is-root' : '') + (donor ? ' is-donor' : '') + (ledger ? ' is-ledger' : '')
  card.dataset.noteSource = ledger ? 'ledger' : donor ? 'donor' : 'show'

  const authorRow = document.createElement('div')
  authorRow.className = 'note-author'

  const img = document.createElement('img')
  img.src = profile?.picture || avatarFallback(shown.pubkey)
  img.alt = ''
  img.referrerPolicy = 'no-referrer'
  img.onerror = () => { img.onerror = null; img.src = avatarFallback(shown.pubkey) }

  const label = profile?.name
    || (shown.pubkey ? shown.pubkey.slice(0, 8) + '…' : anonBoosterName(meta?.senderName))
  const person = Boolean(shown.pubkey) && shown.pubkey.toLowerCase() !== SHOW_PUBKEY
  let npub = ''
  if (person) { try { npub = nip19.npubEncode(shown.pubkey) } catch { npub = '' } }

  const nameWrap = document.createElement('div')
  nameWrap.style.display = 'flex'
  nameWrap.style.flexDirection = 'column'
  nameWrap.style.minWidth = '0'

  let nameEl
  if (npub) {
    // <a> when there is a page to open, <button> when the click copies:
    // decided here and never revised, which is why ready() is awaited in
    // fetchBoostThread before any card is built (a late swap would lose
    // middle-click and open-in-new-tab, and a window.open after an await
    // is a blocked popup on mobile).
    const linked = hasBoosterPage(shown.pubkey)
    const tag = linked ? 'a' : 'button'
    nameEl = document.createElement(tag)
    if (!linked) nameEl.type = 'button'
    nameEl.className = 'author-name author-id'
    nameEl.textContent = label

    const avatar = document.createElement(tag)
    if (!linked) avatar.type = 'button'
    avatar.className = 'note-avatar-link'
    avatar.appendChild(img)

    const onCopy = () => { copyNpub(npub) }
    wireBoosterAction(nameEl, { id: shown.pubkey, name: label, avatar, onCopy })
    wireBoosterAction(avatar, { id: shown.pubkey, name: label, onCopy })
    avatar.setAttribute('tabindex', '-1')
    avatar.setAttribute('aria-hidden', 'true')
    if (!linked) {
      nameEl.title = 'Copy npub'
      nameEl.setAttribute('aria-label', `Copy npub for ${label}`)
    }
    authorRow.appendChild(avatar)
  } else {
    nameEl = document.createElement('span')
    nameEl.className = 'author-name'
    nameEl.textContent = label
    authorRow.appendChild(img)
  }
  nameWrap.appendChild(nameEl)

  if (profile?.nip05) {
    const handle = document.createElement('span')
    handle.className = 'author-handle'
    handle.textContent = profile.nip05
    nameWrap.appendChild(handle)
  }
  authorRow.appendChild(nameWrap)

  // The card's clock is the payment's settled time, the one the Latest sort
  // and the range windows use; a booster's note is stamped anywhere from
  // minutes before to minutes after the payment, and the show note at the
  // bot's publish time. Without a record this is the shown note's created_at.
  const when = boostTimeOf(ev, meta)
  const time = document.createElement('time')
  time.dateTime = new Date(when * 1000).toISOString()
  time.textContent = relTime(when)
  time.title = new Date(when * 1000).toLocaleString()
  authorRow.appendChild(time)

  card.appendChild(authorRow)

  // The meta row: sats, app, episode off the payment record, on every card
  // that has one. A Fountain donor note is only the comment, so without this
  // row the card would not say what was boosted or where. The parts and the
  // episode link are boost-card-meta.js's; this only lays them out.
  const row = metaRowOf(meta, { withEpisode: !hideEpisode })
  if (row) {
    const strip = document.createElement('div')
    strip.className = 'note-meta'

    const sats = document.createElement('span')
    sats.className = 'note-meta-sats'
    sats.textContent = `⚡ ${row.sats}`
    strip.appendChild(sats)

    if (row.via) {
      const via = document.createElement('span')
      via.className = 'note-meta-via'
      via.textContent = row.via
      strip.appendChild(via)
    }

    if (row.episode) {
      const ep = document.createElement(row.episode.href ? 'a' : 'span')
      ep.className = 'note-meta-ep'
      ep.textContent = row.episode.label
      if (row.episode.href) {
        ep.href = row.episode.href
        if (row.episode.num !== null) ep.title = `Episode ${row.episode.num}`
      }
      strip.appendChild(ep)
    } else if (row.showBoost) {
      const show = document.createElement('span')
      show.className = 'note-meta-ep'
      show.textContent = 'Show boost'
      strip.appendChild(show)
    }
    card.appendChild(strip)
  }

  // A boost made during a song: "During <song> by <artist> · 97 to the song
  // · 3 to the show", OnlyBoosts' second line (boost-song-line.js), on every
  // page these cards render on.
  const songLine = songLineOf(meta)
  if (songLine) {
    const line = document.createElement('div')
    line.className = 'note-song'
    line.appendChild(document.createTextNode('During '))
    if (songLine.title) {
      const t = document.createElement(songLine.href ? 'a' : 'span')
      t.className = 'note-song-title'
      t.textContent = songLine.title
      if (songLine.href) {
        t.href = songLine.href
        t.target = '_blank'
        t.rel = 'noopener noreferrer'
      }
      line.appendChild(t)
    } else {
      line.appendChild(document.createTextNode('a song'))
    }
    if (songLine.artist) line.appendChild(document.createTextNode(` by ${songLine.artist}`))
    if (songLine.split) line.appendChild(document.createTextNode(` · ${songLine.split}`))
    card.appendChild(line)
  }

  const body = document.createElement('div')
  body.className = 'note-body'
  renderContentInto(body, displayContentOf(ev, meta), shown)
  card.appendChild(body)

  const footer = document.createElement('div')
  footer.className = 'note-footer'
  let nevent = ''
  if (!ledger) {
    try { nevent = nip19.neventEncode({ id: shown.id, author: shown.pubkey }) } catch {}
  }
  if (ledger) {
    const off = document.createElement('span')
    off.className = 'note-offline'
    off.textContent = 'Not on Nostr'
    off.title = 'This boost has no note on Nostr; the card comes from the show’s payment records.'
    footer.appendChild(off)
  } else if (nevent) {
    const link = document.createElement('a')
    link.href = `https://njump.me/${nevent}`
    link.textContent = 'View on Nostr →'
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    footer.appendChild(link)
  }
  card.appendChild(footer)

  // Per-card actions (Reply/Like/Repost/Zap) injected by the host page,
  // acting on the note the card shows: a reply or a zap on a donor card
  // goes to the booster, not to the bot's reply about them.
  // Skipped on the root card, on a ledger card (no note to act on) and
  // entirely on read-only pages.
  if (!isRoot && !ledger && typeof actionsBuilder === 'function') {
    const bar = actionsBuilder(shown, card)
    if (bar) card.appendChild(bar)
  }

  return card
}

function getOrRenderCard(ev, opts) {
  const key = ev.id.toLowerCase()
  let card = cardCache.get(key)
  if (!card) {
    card = renderNoteCard(ev, opts)
    cardCache.set(key, card)
  }
  return card
}

// ── Direct-child card list ───────────────────────────────────────────
// Renders the immediate child notes of `parentId` as a flat card list.
// Deliberately one level deep: replies to those notes are not shown
// anywhere on the site (spam mitigation).
export function renderChildCards(parentId, childrenOf, container) {
  const kids = childrenOf.get(parentId) || []
  if (!kids.length) return
  const ul = document.createElement('ul')
  ul.className = 'reply-children'
  for (const ev of kids) {
    const li = document.createElement('li')
    li.appendChild(getOrRenderCard(ev))
    ul.appendChild(li)
  }
  container.appendChild(ul)
}

// ── Thread building ──────────────────────────────────────────────────
export function buildThread(rootId, allNotes) {
  const root = allNotes.find(n => n.id === rootId)
  const childrenOf = new Map()
  for (const ev of allNotes) {
    if (!ev?.id || ev.id === rootId) continue
    if (EXCLUDED_NOTE_IDS.has(ev.id)) continue
    const eTags = (ev.tags || []).filter(t => t[0] === 'e')
    if (!eTags.length) continue
    const replyTag = eTags.find(t => t[3] === 'reply') || eTags[eTags.length - 1]
    const parentId = replyTag?.[1]
    if (!parentId) continue
    if (!childrenOf.has(parentId)) childrenOf.set(parentId, [])
    childrenOf.get(parentId).push(ev)
  }
  for (const arr of childrenOf.values()) {
    arr.sort((a, b) => (b.created_at || 0) - (a.created_at || 0))
  }
  return { root, childrenOf }
}

function isWsUrl(u) {
  if (typeof u !== 'string') return false
  return u.startsWith('wss://') || u.startsWith('ws://')
}

// ── Public: one-shot thread fetch ────────────────────────────────────
// Wraps Primal-first + relay-fallback fetch, resolves cross-references
// (mentioned npubs, quoted notes, NIP-52 calendar events), and populates
// the module-level caches. Returns the parsed thread structure for the
// caller to render.
export async function fetchBoostThread({ rootNevent = ROOT_NEVENT, onPartial = null } = {}) {
  let rootId, hintRelays = []
  try {
    const decoded = nip19.decode(rootNevent)
    if (decoded.type !== 'nevent') throw new Error('not an nevent')
    rootId     = decoded.data.id
    hintRelays = Array.isArray(decoded.data.relays) ? decoded.data.relays.filter(isWsUrl) : []
  } catch {
    return { rootEvent: null, childrenOf: new Map(), error: 'invalid-root' }
  }

  const relays = Array.from(new Set([...STATIC_RELAYS, ...hintRelays]))

  // The OnlyBoosts booster index, so each card can be built as a link or a
  // copy button and never swapped later (see renderNoteCard). Started here
  // so it loads alongside the wall fetch rather than after it; ready()
  // resolves even when the index cannot be fetched, with a 2.5 s cap, so a
  // dead upstream costs the links, never the feed.
  const boosterIndexReady = obReady().catch(() => {})

  // ── The wall ───────────────────────────────────────────────────────
  // One cached same-origin fetch. The file is rebuilt daily and appended to
  // per boost, so it holds every boost the bots know of, including the
  // megathread's root, the corrections published by hand and the replies
  // from other pubkeys the publisher never wrote.
  //
  // The honest cost is staleness. A note reaches the file when the publisher
  // next runs and reaches the browser after the proxy's 300s cache, so a brand
  // new boost can be ~5 minutes late here. The publisher's own cadence already
  // meant a boost was not instant; if it ever needs to be tighter, a post-boost
  // top-up belongs at the call sites that know a boost just settled, not in
  // this function.
  const wall = await fetchThreadFromBoostWall(rootId)
  boostMetaById.clear()
  if (!wall) {
    return { rootEvent: null, childrenOf: new Map(), error: 'wall-unavailable' }
  }
  for (const [id, m] of wall.meta) boostMetaById.set(id, m)

  const { root, childrenOf } = buildThread(rootId, wall.notes)
  if (!root) {
    return { rootEvent: null, childrenOf: new Map(), error: 'no-root' }
  }

  // The boosts outside the megathread join its direct replies, so every page
  // keeps reading one list: childrenOf.get(root.id). Newest first by settled
  // time, as the pages sort it themselves.
  if (wall.cards.length) {
    const list = (childrenOf.get(rootId) || []).concat(wall.cards)
    list.sort((a, b) => boostTimeOf(b, boostMetaById.get(b.id)) - boostTimeOf(a, boostMetaById.get(a.id)))
    childrenOf.set(rootId, list)
  }
  const notes = [...wall.notes, ...wall.cards]

  // The file carries no kind-0. The authors are the show bot, a couple of
  // others and every booster whose own note is shown or whose npub a ledger
  // card names; the nightly profiles.json covers the boosters, so this is one
  // cached batch, with the relays as the backstop when neither it nor Primal
  // answers. A ledger card without an npub has no pubkey to look up.
  const pubkeys = [...new Set(notes.map((n) => displayEventFor(n).pubkey).filter(Boolean))]
  let profiles = await fetchProfilesForDisplay(pubkeys).catch(() => new Map())
  if (pubkeys.length && profiles.size === 0) {
    profiles = await fetchProfilesFromRelays(pubkeys, relays).catch(() => new Map())
  }

  for (const [pk, p] of profiles) setCachedProfile(pk, p)
  for (const ev of notes) {
    if (ev.ledgerOnly) continue   // not a Nostr event; nothing can quote it
    embedCache.set(ev.id, ev)
    const shown = displayEventFor(ev)
    if (shown !== ev) embedCache.set(shown.id, shown)
  }

  // Every note is in hand here, and with the profile cache the authors and
  // boosters already have names and avatars. What is left — quoted notes,
  // NIP-52 calendar cards, and profiles for anyone the nightly file missed —
  // is enrichment of a few cards, not the feed.
  //
  // Measured on boosts.html, this point is reached at ~1.3 s while the call
  // did not resolve until ~4.6 s, so a caller that waits for the return value
  // stares at a spinner for three seconds holding a complete thread. onPartial
  // lets it paint now and repaint when the rest lands; finishBoostThread
  // evicts exactly the cards whose content changed, so the repaint is cheap.
  //
  // Callers that don't pass onPartial behave exactly as before.
  await boosterIndexReady
  if (typeof onPartial === 'function') {
    try { onPartial({ rootEvent: root, childrenOf }) }
    catch (e) { console.warn('[boosts-thread] onPartial threw', e) }
  }

  return finishBoostThread({ root, childrenOf, notes, hintRelays })
}

// ── Cross-reference resolution ───────────────────────────────────────
// Shared by both sources: mentioned npubs, quoted notes and NIP-52 calendar
// events are referenced from note CONTENT, so they have to be resolved live
// no matter where the notes themselves came from.
async function finishBoostThread({ root, childrenOf, notes, hintRelays }) {
  const wantedPubkeys     = new Set()
  const wantedEventIds    = new Set()
  const wantedCalendarCoords = new Set()
  // note id → the refs it mentions, so that once resolution finishes we can
  // evict exactly the cards whose content changed. A caller that painted early
  // has already rendered these with a truncated npub or an embed skeleton, and
  // getOrRenderCard would otherwise hand back that same stale node forever.
  const refsByNote = new Map()
  for (const ev of notes) {
    const refs = { pubkeys: [], eventIds: [], coords: [] }
    // Scan what the card will SHOW (the donor note where there is one, minus
    // Fountain's trailer, whose zap-receipt nevent would otherwise be fetched
    // for nothing), keyed by the thread event the card cache knows.
    const shownContent = displayContentOf(ev, boostMetaById.get(ev.id) || null)
    for (const m of shownContent.matchAll(NOSTR_URI_RE)) {
      try {
        const decoded = nip19.decode(m[1])
        if (decoded.type === 'npub') { wantedPubkeys.add(decoded.data); refs.pubkeys.push(decoded.data) }
        else if (decoded.type === 'nprofile') { wantedPubkeys.add(decoded.data.pubkey); refs.pubkeys.push(decoded.data.pubkey) }
        else if (decoded.type === 'note') { wantedEventIds.add(decoded.data); refs.eventIds.push(decoded.data) }
        else if (decoded.type === 'nevent') { wantedEventIds.add(decoded.data.id); refs.eventIds.push(decoded.data.id) }
        else if (decoded.type === 'naddr') {
          const { kind, pubkey, identifier } = decoded.data
          if ((kind === KIND_DATE_EVENT || kind === KIND_TIME_EVENT) && pubkey && identifier) {
            const coord = `${kind}:${pubkey}:${identifier}`
            wantedCalendarCoords.add(coord)
            refs.coords.push(coord)
          }
        }
      } catch {}
    }
    if (refs.pubkeys.length || refs.eventIds.length || refs.coords.length) {
      refsByNote.set(ev.id, refs)
    }
  }
  const missingPubkeys     = [...wantedPubkeys].filter(pk => !profileCache.has(pk))
  const missingEventIds    = [...wantedEventIds].filter(id => !embedCache.has(id))
  const missingCalendar    = [...wantedCalendarCoords].filter(c => !calendarCache.has(c))
  const calendarFetchRelays = relaysForAddressableKinds(
    Array.from(new Set([...STATIC_RELAYS, ...hintRelays])),
  )

  if (missingPubkeys.length || missingEventIds.length || missingCalendar.length) {
    const [extraProfiles, extraEvents, extraCalendar] = await Promise.all([
      fetchProfilesForDisplay(missingPubkeys),
      fetchEventsFromPrimal(missingEventIds),
      fetchCalendarEventsFromRelays(missingCalendar, calendarFetchRelays),
    ])
    for (const [pk, p] of extraProfiles) setCachedProfile(pk, p)
    for (const [id, ev] of extraEvents.notes) embedCache.set(id, ev)
    for (const [pk, p] of extraEvents.profiles) setCachedProfile(pk, p)
    for (const [coord, parsed] of extraCalendar) calendarCache.set(coord, parsed)
    // Mark unresolvable ids so the renderer shows the "not available"
    // fallback instead of a perpetual skeleton.
    for (const id of missingEventIds) {
      if (!embedCache.has(id)) embedCache.set(id, null)
    }
    for (const coord of missingCalendar) {
      if (!calendarCache.has(coord)) calendarCache.set(coord, null)
    }

    // Quoted-event authors + calendar-event organisers come back without
    // their kind-0; do a follow-up profile fetch so embed cards render
    // @displayName instead of a truncated npub.
    const embedAuthorPubkeys = new Set()
    for (const [, ev] of extraEvents.notes) {
      if (ev?.pubkey && !profileCache.has(ev.pubkey)) embedAuthorPubkeys.add(ev.pubkey)
    }
    for (const [, parsed] of extraCalendar) {
      if (parsed?.pubkey && !profileCache.has(parsed.pubkey)) embedAuthorPubkeys.add(parsed.pubkey)
    }
    if (embedAuthorPubkeys.size) {
      const more = await fetchProfilesForDisplay([...embedAuthorPubkeys])
      for (const [pk, p] of more) setCachedProfile(pk, p)
    }

    // Drop the cards that were painted before these resolved. Scoped to notes
    // that actually referenced something missing — a full cardCache clear would
    // rebuild all 400 nodes to fix the handful that changed.
    const wasMissing = {
      pubkeys: new Set(missingPubkeys),
      eventIds: new Set(missingEventIds),
      coords: new Set(missingCalendar),
    }
    for (const [noteId, refs] of refsByNote) {
      const touched =
        refs.pubkeys.some((pk) => wasMissing.pubkeys.has(pk)) ||
        refs.eventIds.some((id) => wasMissing.eventIds.has(id)) ||
        refs.coords.some((c) => wasMissing.coords.has(c))
      if (touched) evictCard(noteId)
    }
  }

  return { rootEvent: root, childrenOf, error: null }
}
