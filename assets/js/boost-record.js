/* Boost-wall record rules: pure, no DOM, no network, no nostr-tools.
 *
 * Since the donor-note wall (lb-v86) a record in /api/boost-wall carries two
 * notes for one boost: `event`, the show bot's boost-board reply, always
 * present and the record's identity (thread position, excluded-id list, the
 * New Member payment-hash join, the card cache all key on it), and optionally
 * `donor_event`, the booster's OWN kind-1 as published by their app (Fountain,
 * the site's episode flow, BullishBoosts, …). The site shows ONE card per
 * boost: the donor's note when the record has one, the show's note otherwise.
 * That is the OnlyBoosts model, and it is the whole reason this file exists.
 *
 * Kept as a NEW module on purpose: boosts-thread.js is shared and cached, and
 * a named export added to a cached shared module is a link-time error on
 * every page that imports it. It is also what makes these rules testable in
 * Node (scripts/test-boost-record.mjs) — boosts-thread.js imports the vendored
 * nostr-tools by absolute URL and cannot load outside a browser.
 *
 * Everything here reads the record's payment meta rather than note text
 * wherever it can. A Fountain donor note is just the comment: no sats, no app,
 * no episode anywhere in its text or tags beyond the NIP-73 guid. The text
 * regexes survive only as fallbacks for records without meta (the thread root,
 * Reed's hand-published corrections, third-party replies).
 */

// ── Record parsing ──────────────────────────────────────────────────
// ⚠️ episode_num is a zero-padded STRING ("019", "001") matching sats.csv's
// column, and is absent rather than 0 when unknown. Compare it through
// episodeNumMatches below, never with `=== 19`.
//
// donor_event is passed through unverified here; boosts-thread.js verifies
// the signature (same chunked pass as `event`) and drops it on failure or on
// a pubkey that disagrees with sender_npub. `"donor_event" in rec` absent
// means "no donor note known"; a record may carry donor_note_id without the
// raw event (known but not fetched yet), which renders as the show note.
export function parseWallRecord(rec) {
  const num = typeof rec.episode_num === 'string' ? rec.episode_num : null
  const donor = rec.donor_event
  return {
    paymentHash:  rec.payment_hash  || null,
    sats:         Number.isFinite(rec.sats) ? rec.sats : null,
    senderNpub:   rec.sender_npub   || null,
    senderName:   rec.sender_name   || null,
    episodeId:    rec.episode_id    || null,
    episodeNum:   num,
    episodeTitle: rec.episode_title || null,
    showLevel:    rec.show_level === true,
    app:          rec.app           || null,
    source:       rec.source        || null,
    settledAt:    rec.settled_at    || null,
    standaloneId: rec.standalone_id || null,
    message:      typeof rec.message === 'string' ? rec.message : null,
    donorNoteId:  rec.donor_note_id || null,
    donorMatch:   rec.donor_match   || null,
    donorEvent:   donor && typeof donor.id === 'string' && donor.kind === 1 ? donor : null,
    ledgerOnly:   rec.ledger_only === true,
    song:         songOfRecord(rec),
  }
}

// A boost made during a song (song-boosts, 2026-12-09): the song the boost's
// note names, as the bots write it on the record. The item guid is required;
// the title and artist are text the card prints. `song_sats` and `show_sats`
// are the ledger's booking of the boost (they sum to its total_sats), present
// together and only when a song share was booked; they are read as a pair and
// never derived from the record's `sats`, which a ledger override can leave
// different (LB-back, 2026-12-09). Not exported: a new name on this cached
// module is a link-time error for its importers.
function songOfRecord(rec) {
  const itemGuid = typeof rec.song_item_guid === 'string' ? rec.song_item_guid.trim() : ''
  if (!itemGuid) return null
  const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const booked = Number.isInteger(rec.song_sats) && rec.song_sats > 0 &&
    Number.isInteger(rec.show_sats) && rec.show_sats >= 0
  return {
    itemGuid,
    feedGuid: text(rec.song_feed_guid),
    title:    text(rec.song_title),
    artist:   text(rec.song_artist),
    sats:     booked ? rec.song_sats : null,
    showSats: booked ? rec.show_sats : null,
  }
}

// ── The three kinds of record (boost-wall-records, 2026-12-05) ──────
// Reed retired the megathread for new boosts ("the megathread was only for
// us"): a card is the booster's own note wherever one exists, and the boosts
// that never had a note anywhere get a card from the ledger. So a record is
// one of three kinds, and the card's id follows from which:
//
//   'show'   `event` present: the show's kind-1 for the boost. Every record
//            before the change is a megathread reply; new ones are the
//            show's standalone (or the site-signed note of a website boost).
//            `donor_event` may ride along as before. Card id = event.id.
//   'donor'  no `event`, `donor_event` present: the booster's own note and
//            nothing of ours. Card id = donor_event.id.
//   'ledger' neither, and `ledger_only: true`: a boost with no note on
//            Nostr at all (most predate the boost bot), drawn from the
//            ledger's own fields. Card id = "ph:" + payment_hash.
//
// Anything else is not a card. The ids are what the card cache,
// getBoostMeta and EXCLUDED_NOTE_IDS key on, so a ledger card is hidden by
// its "ph:<payment_hash>".
export const LEDGER_CARD_PREFIX = 'ph:'

const HEX64_RE = /^[0-9a-f]{64}$/i

export function wallRecordKind(rec) {
  if (!rec || typeof rec !== 'object') return null
  const ev = rec.event
  if (ev && typeof ev === 'object') return typeof ev.id === 'string' && ev.kind === 1 ? 'show' : null
  const donor = rec.donor_event
  if (donor && typeof donor === 'object') {
    return typeof donor.id === 'string' && donor.kind === 1 ? 'donor' : null
  }
  if (rec.ledger_only !== true) return null
  return hasLedgerFields(rec) ? 'ledger' : null
}

// What a card drawn from the ledger needs: a payment hash, sats and a
// settled time.
function hasLedgerFields(rec) {
  return typeof rec.payment_hash === 'string' && Boolean(rec.payment_hash)
    && Number.isFinite(rec.sats) && rec.sats > 0
    && Number.isFinite(Date.parse(rec.settled_at || ''))
}

export function cardIdOf(rec) {
  switch (wallRecordKind(rec)) {
    case 'show':   return rec.event.id
    case 'donor':  return rec.donor_event.id
    case 'ledger': return LEDGER_CARD_PREFIX + rec.payment_hash.toLowerCase()
    default:       return null
  }
}

// The ledger's message as a card body: the literal backslash-n pairs the
// ledger keeps become line breaks, the no-comment sentinel is nothing, and
// Fountain's zap-receipt trailer comes off as it does on a donor note.
export function ledgerMessageText(message) {
  let t = typeof message === 'string' ? message : ''
  if (t.trim() === NO_COMMENT) return ''
  t = t.replace(/\\n/g, '\n')
  return stripFountainTrailer(t).trim()
}

// The stand-in event a ledger card renders from. It is NOT a Nostr event:
// no signature, an id that is not a hash, and nothing may act on it (the card
// has no action bar and no Nostr link). `pubkey` is the sender's when the
// ledger names an npub (decoded by the caller, which owns nostr-tools), so
// the author row resolves their profile like any other card; '' otherwise,
// and the card prints the typed name.
//
// It is also the card of a 'donor' record whose note the page refuses (a bad
// signature, a signer other than the sender, a comment that is another
// boost's): the payment is still ours, so the boost keeps a card, drawn from
// the ledger, with the "ph:" id. A show record never gets one; its show note
// is the fallback.
export function ledgerCardOf(rec, senderPubkeyHex) {
  const kind = wallRecordKind(rec)
  if ((kind !== 'ledger' && kind !== 'donor') || !hasLedgerFields(rec)) return null
  return {
    id: LEDGER_CARD_PREFIX + rec.payment_hash.toLowerCase(),
    kind: 1,
    pubkey: HEX64_RE.test(senderPubkeyHex || '') ? senderPubkeyHex.toLowerCase() : '',
    created_at: Math.floor(Date.parse(rec.settled_at) / 1000),
    content: ledgerMessageText(rec.message),
    tags: [],
    ledgerOnly: true,
  }
}

// ── Which note the card shows ───────────────────────────────────────
// The one rule. `showEvent` is the record's `event`; `meta` its parsed
// record (null for the root and the replies nobody paid for).
export function displayEventOf(showEvent, meta) {
  return meta?.donorEvent || showEvent
}

export function isDonorCard(meta) {
  return Boolean(meta?.donorEvent)
}

// ── Sats, time, episode: meta first, note text as the fallback ──────
const SATS_LINE_RE = /💰\s*([\d,]+)\s*sats/i

export function boostSatsOf(showEvent, meta) {
  if (meta && Number.isFinite(meta.sats)) return meta.sats
  const m = (showEvent?.content || '').match(SATS_LINE_RE)
  return m ? parseInt(m[1].replace(/,/g, ''), 10) || 0 : 0
}

// Unix seconds the boost settled, for sorting and range windows. Never the
// donor note's created_at: measured over 441 matched boosts on 2026-10-17 it
// sits a median 2 s after settlement but ranges from 13 min before to 15 min
// after, and 124 notes precede their own payment. The show note's created_at
// is the bot's publish time, which is what the wall sorted on before and is
// still the fallback for records without meta.
export function boostTimeOf(showEvent, meta) {
  if (meta?.settledAt) {
    const t = Date.parse(meta.settledAt)
    if (Number.isFinite(t)) return Math.floor(t / 1000)
  }
  return showEvent?.created_at || 0
}

// Boost-bot notes carry the episode in the 🎙️ line, copied verbatim from the
// Fountain title. Most episodes read `… | Ep. NNN`; episode 1 is the lone
// exception (`Local Bitcoiners • 001. …`), caught by the second alternative,
// anchored to the show-name prefix so a stray bullet list in a message body
// does not match.
export function episodePattern(epNum) {
  return new RegExp(
    `\\bEp\\.?\\s*0*${epNum}\\b|Local Bitcoiners\\s*•\\s*0*${epNum}\\.`,
    'i',
  )
}

export function episodeNumMatches(showEvent, meta, epNum) {
  if (!Number.isFinite(epNum) || epNum <= 0) return false
  if (meta?.episodeNum) return parseInt(meta.episodeNum, 10) === epNum
  // A record with payment meta but no episode number is a show-level boost
  // or one the bot could not place; the show note's text would not name an
  // episode either, so only meta-less events fall through to the regex.
  if (meta?.paymentHash) return false
  return episodePattern(epNum).test(showEvent?.content || '')
}

// ── The meta strip ──────────────────────────────────────────────────
// Printed on every card with payment meta, so a donor card says what the
// show card's text says: how much, from which app, on which episode. Returns
// the parts as strings; the renderer joins them.
export function metaStripParts(meta) {
  if (!meta || !Number.isFinite(meta.sats)) return []
  const parts = [`⚡ ${meta.sats.toLocaleString('en-US')} sats`]
  if (meta.app) parts.push(`via ${meta.app}`)
  if (meta.episodeNum) {
    const n = parseInt(meta.episodeNum, 10)
    parts.push(Number.isFinite(n) ? `Ep. ${n}` : `Ep. ${meta.episodeNum}`)
  } else if (meta.showLevel) {
    parts.push('Show boost')
  }
  return parts
}

// ── Fountain's trailer ──────────────────────────────────────────────
// Fountain appends `\n\nhttps://fountain.fm/episode/<id>\n\nnostr:nevent1…`
// to every boost comment it publishes, the nevent being the kind-9735 zap
// receipt; BoostMeBitch appends the receipt alone. Rendered verbatim that is
// a dead episode link plus a "quoted note not available" embed under the
// card. Same rule as strip_fountain_trailer in bots/shared/boost_formatter.py
// (which only knows Fountain's form): a no-op unless the trailing nevent
// decodes to kind 9735, so a donor who quoted a note on purpose keeps it.
// Render-time only; the signed event is never rewritten. The two regexes
// below share their pieces so the strip and the comment comparison cannot
// drift apart.
const FOUNTAIN_URL_SRC = 'https?:\\/\\/fountain\\.fm\\/episode\\/\\S+'
const NEVENT_SRC = '(?:nostr:)?(nevent1[02-9ac-hj-np-z]+)'
const FOUNTAIN_TRAILER_RE = new RegExp('\\s*(?:' + FOUNTAIN_URL_SRC + '\\s+)?' + NEVENT_SRC + '\\s*$', 'i')
// For comparing a comment with the ledger message: the URL, the nevent, or
// both, in any form the ledger or Fountain has written them. Kind unchecked.
const COMMENT_TRAILER_RE = new RegExp('(?:\\s*' + FOUNTAIN_URL_SRC + ')?(?:\\s*' + NEVENT_SRC + ')?\\s*$', 'i')
const FOUNTAIN_URL_RE = new RegExp(FOUNTAIN_URL_SRC, 'i')

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'

// Kind TLV (type 3) of an nevent, or null. A hand-rolled decoder so this
// module stays free of nostr-tools; the bech32 checksum is not checked, since
// a corrupt string can only make this return null and leave the text alone.
export function neventKind(entity) {
  try {
    const s = String(entity || '').toLowerCase()
    if (!s.startsWith('nevent1')) return null
    const data = s.slice(s.lastIndexOf('1') + 1, -6)
    const five = []
    for (const c of data) {
      const v = BECH32_CHARSET.indexOf(c)
      if (v < 0) return null
      five.push(v)
    }
    const bytes = []
    let acc = 0, bits = 0
    for (const v of five) {
      acc = (acc << 5) | v
      bits += 5
      while (bits >= 8) {
        bits -= 8
        bytes.push((acc >> bits) & 0xff)
      }
    }
    let i = 0
    while (i + 1 < bytes.length) {
      const t = bytes[i], ln = bytes[i + 1]
      if (t === 3) {
        let k = 0
        for (const b of bytes.slice(i + 2, i + 2 + ln)) k = k * 256 + b
        return k
      }
      i += 2 + ln
    }
    return null
  } catch {
    return null
  }
}

export function stripFountainTrailer(text) {
  if (!text) return text || ''
  const m = text.match(FOUNTAIN_TRAILER_RE)
  if (!m || neventKind(m[1]) !== 9735) return text
  return text.slice(0, m.index).replace(/\s+$/, '')
}

// The text a card body renders: the donor note minus Fountain's trailer, or
// the show note verbatim.
export function displayContentOf(showEvent, meta) {
  const ev = displayEventOf(showEvent, meta)
  const text = ev?.content || ''
  return isDonorCard(meta) ? stripFountainTrailer(text) : text
}

// ── Donor-event sanity (shape only; the signature is the caller's) ──
// The wall file is transport, not trust: a donor_event must be a kind 1 and,
// when the record names the sender, must be signed by that sender. Returns
// the reason it was dropped, or null when it may be shown.
export function donorEventProblem(meta, senderPubkeyHex) {
  const ev = meta?.donorEvent
  if (!ev) return null
  if (ev.kind !== 1) return 'not-kind-1'
  if (typeof ev.pubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(ev.pubkey)) return 'bad-pubkey'
  // A record that names a sender the caller could not decode is not an
  // anonymous record: with no pubkey to hold the signer to, refuse the note.
  if (meta.senderNpub && !senderPubkeyHex) return 'bad-sender'
  if (senderPubkeyHex && ev.pubkey.toLowerCase() !== senderPubkeyHex.toLowerCase()) return 'pubkey-mismatch'
  if (!fountainCommentMatches(meta)) return 'comment-mismatch'
  return null
}

// The ledger's "no comment" sentinel (bots/shared/boost_formatter.py).
const NO_COMMENT = '*no comment with boost*'

// A comment as it reads after Fountain and the ledger have each had their
// way with it: trailing fountain.fm episode URL (with or without the nevent
// Fountain appends) gone, the no-comment sentinel empty, whitespace folded.
export function normalizeComment(text) {
  let t = typeof text === 'string' ? text : ''
  if (t.trim() === NO_COMMENT) return ''
  // The ledger keeps a comment's line breaks as a literal backslash-n pair.
  t = t.replace(/\\n/g, ' ')
  // Fountain's trailer in either form: the episode URL alone, or the URL
  // followed by the nevent (older ledger rows kept it too), or a bare nevent.
  // A bare nevent that decodes to a kind other than a zap receipt is not a
  // trailer but the booster's own words: someone who quoted a note as the
  // whole comment (a 2026-04-21 Ep. 7 boost) keeps it on both sides, or the
  // message folds to nothing while the note does not, and the note is
  // refused. A bare nevent with no kind TLV is kept too, as
  // stripFountainTrailer keeps it on the note: the note's trailer is the URL
  // and the receipt AFTER the comment, so a kindless nevent ending the
  // comment survives there, and stripping it here alone was a mismatch (the
  // bots' donor_text keeps it as well). Only a kind-9735 receipt is a bare
  // trailer.
  const m = t.match(COMMENT_TRAILER_RE)
  if (m && m[0]) {
    const bare = Boolean(m[1]) && !FOUNTAIN_URL_RE.test(m[0])
    if (!bare || neventKind(m[1]) === 9735) t = t.slice(0, m.index)
  }
  return t.replace(/\s+/g, ' ').trim()
}

// A Fountain note is the booster's comment verbatim, so a note whose comment
// is not the record's message belongs to another boost (two boosts by one
// npub minutes apart look alike to the bots' npub-only match). Only Fountain
// records are checked: the site's own notes wrap the message in a sentence,
// and a record without a message cannot be checked at all.
export function fountainCommentMatches(meta) {
  if (!meta?.donorEvent || meta.app !== 'Fountain') return true
  if (typeof meta.message !== 'string') return true
  return normalizeComment(meta.donorEvent.content) === normalizeComment(meta.message)
}
