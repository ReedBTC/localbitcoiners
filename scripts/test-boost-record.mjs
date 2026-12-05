/**
 * The one-card rule on the boost wall: `assets/js/boost-record.js`.
 *
 * Run: node scripts/test-boost-record.mjs
 *
 * No network. Feeds the module wall records shaped like /api/boost-wall
 * since lb-v86 and checks the calls documented in it:
 *
 *   1. A record with donor_event shows the donor's note; without one, the
 *      show's note. The show note stays the key.
 *   2. Sats, time and episode come from the record, never from the shown
 *      note's text; the text regexes only serve events without a record.
 *   3. Fountain's trailer is stripped at render only when its nevent is a
 *      kind-9735 zap receipt; a quoted kind-1 is left alone.
 *   4. A donor_event that is not kind 1, or whose signer is not the sender
 *      the record names, is refused.
 *   5. The meta strip prints sats · app · episode, and nothing on a record
 *      without sats.
 *   6. A record is one of three kinds (show note, booster's note only,
 *      ledger only) and its card id follows from the kind; a ledger card's
 *      body is the ledger's message, cleaned.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  parseWallRecord, displayEventOf, isDonorCard, boostSatsOf, boostTimeOf,
  episodeNumMatches, metaStripParts, stripFountainTrailer, neventKind,
  displayContentOf, donorEventProblem, normalizeComment, fountainCommentMatches,
  wallRecordKind, cardIdOf, ledgerCardOf, ledgerMessageText, LEDGER_CARD_PREFIX,
} from '../assets/js/boost-record.js'

let passed = 0
function ok(label, fn) {
  try { fn(); passed++; console.log(`  ✓ ${label}`) }
  catch (err) { console.error(`  ✗ ${label}\n    ${err.message}`); process.exitCode = 1 }
}

const SENDER_HEX = '0a6863dfcf6534171557d9cac249ef47e0c5d6caa5c311a853149f535ef48681'
const SENDER_NPUB = 'npub1pf5x8h70v56pw92hm89vyj00glsvt4k25hp3r2znzj04xhh5s6qs0jthwf'
const SHOW_HEX = 'c330881e28768381dd8bdfd274341dca0c5882c29b8642ea4bc82f7563264592'
const ROOT = 'e36cb32dad0e08cfc6f1e2519f4c955a67c2a6bbc2797922626b3078eaaf3fd4'

// A real Fountain trailer: the nevent is the zap receipt (kind 9735).
const ZAP_NEVENT = 'nevent1qvzqqqpxqupzpwrxeemtukuzv62esqjgxg4cmaxrs9sgl7j6tdrufuaturv0wea9qqsf0cgz8fjjem0au90rvkmvnymvgjj95vem3fz5f9vwc7vw09n4arskmzmmk'
// A kind-1 nevent (kind TLV = 1), for the quoted-note case.
const NOTE_NEVENT = 'nevent1qqsrg23qx5kjhw3zgs4fmtg9dx3szr6z7tmvjf4svrvsr08nlv7w7q3qzyqqqqqqmyfyn5'

const showEvent = (over = {}) => ({
  id: 'a'.repeat(64), kind: 1, pubkey: SHOW_HEX, created_at: 1792143900, sig: 'x',
  tags: [['e', ROOT, '', 'root']],
  content: '⚡ New boost on Local Bitcoiners!\n💰 100 sats 📱 via Fountain\n👤 nostr:' + SENDER_NPUB
    + '\n💬 Toxic Maximalism has its place.\n🎙️ Local Bitcoiners • The Death Throes w/Johnny | Ep. 032\n🔗 https://fountain.fm/episode/VR6Q',
  ...over,
})
const donorEvent = (over = {}) => ({
  id: 'b'.repeat(64), kind: 1, pubkey: SENDER_HEX, created_at: 1792143773, sig: 'y', tags: [],
  content: 'Toxic Maximalism has its place.\n\nhttps://fountain.fm/episode/VR6Q4kwdypJ8yF51X66y\n\nnostr:' + ZAP_NEVENT,
  ...over,
})
const record = (over = {}) => ({
  event: showEvent(), payment_hash: 'ph1', sats: 100, sender_npub: SENDER_NPUB,
  episode_id: 'VR6Q', episode_num: '032', episode_title: 't', show_level: false,
  app: 'Fountain', source: 'fountain_boost', settled_at: '2026-10-16T09:42:51Z',
  standalone_id: 'c'.repeat(64), ...over,
})

console.log('parseWallRecord')
ok('reads the donor fields and keeps the old ones', () => {
  const m = parseWallRecord(record({ donor_event: donorEvent(), donor_note_id: 'b'.repeat(64), donor_match: 'npub+message', message: 'Toxic Maximalism has its place.' }))
  assert.equal(m.donorEvent.id, 'b'.repeat(64))
  assert.equal(m.donorNoteId, 'b'.repeat(64))
  assert.equal(m.donorMatch, 'npub+message')
  assert.equal(m.message, 'Toxic Maximalism has its place.')
  assert.equal(m.sats, 100); assert.equal(m.episodeNum, '032'); assert.equal(m.paymentHash, 'ph1')
})
ok('absent donor fields are null, not undefined', () => {
  const m = parseWallRecord(record())
  assert.equal(m.donorEvent, null); assert.equal(m.donorNoteId, null); assert.equal(m.message, null)
})
ok('a donor_event that is not a kind 1 is dropped at parse', () => {
  assert.equal(parseWallRecord(record({ donor_event: donorEvent({ kind: 9735 }) })).donorEvent, null)
})

console.log('displayEventOf / isDonorCard')
ok('the donor note is shown when the record has one', () => {
  const ev = showEvent(); const m = parseWallRecord(record({ donor_event: donorEvent() }))
  assert.equal(displayEventOf(ev, m).id, 'b'.repeat(64)); assert.equal(isDonorCard(m), true)
})
ok('the show note is shown otherwise, and with no meta at all', () => {
  const ev = showEvent()
  assert.equal(displayEventOf(ev, parseWallRecord(record())).id, ev.id)
  assert.equal(displayEventOf(ev, null).id, ev.id)
  assert.equal(isDonorCard(null), false)
})
ok('a known-but-unfetched donor note (id only) still shows the show note', () => {
  const m = parseWallRecord(record({ donor_note_id: 'b'.repeat(64) }))
  assert.equal(displayEventOf(showEvent(), m).pubkey, SHOW_HEX); assert.equal(isDonorCard(m), false)
})

console.log('sats / time / episode come from the record')
ok('sats: record first', () => {
  assert.equal(boostSatsOf(showEvent(), parseWallRecord(record({ sats: 2100 }))), 2100)
})
ok('sats: 💰 line of the SHOW note when there is no record', () => {
  assert.equal(boostSatsOf(showEvent(), null), 100)
  assert.equal(boostSatsOf(showEvent({ content: 'hi' }), null), 0)
})
ok('time: settled_at, not the donor note or the show note', () => {
  const m = parseWallRecord(record({ donor_event: donorEvent() }))
  assert.equal(boostTimeOf(showEvent(), m), Math.floor(Date.parse('2026-10-16T09:42:51Z') / 1000))
})
ok('time: show note created_at without a record or with a bad settled_at', () => {
  assert.equal(boostTimeOf(showEvent(), null), 1792143900)
  assert.equal(boostTimeOf(showEvent(), parseWallRecord(record({ settled_at: 'garbage' }))), 1792143900)
})
ok('episode: zero-padded string against an int', () => {
  const m = parseWallRecord(record({ episode_num: '032' }))
  assert.equal(episodeNumMatches(showEvent({ content: 'no marker' }), m, 32), true)
  assert.equal(episodeNumMatches(showEvent(), m, 3), false)
  assert.equal(episodeNumMatches(showEvent(), parseWallRecord(record({ episode_num: '001' })), 1), true)
})
ok('episode: a record without episode_num never matches, whatever the text says', () => {
  const rec = record(); delete rec.episode_num
  assert.equal(episodeNumMatches(showEvent(), parseWallRecord(rec), 32), false)
})
ok('episode: the 🎙️ regex only for events without a record', () => {
  assert.equal(episodeNumMatches(showEvent(), null, 32), true)
  assert.equal(episodeNumMatches(showEvent(), null, 3), false)
  assert.equal(episodeNumMatches(showEvent({ content: '🎙️ Local Bitcoiners • 001. Starting' }), null, 1), true)
  assert.equal(episodeNumMatches(showEvent({ content: '• 1. not the show' }), null, 1), false)
  assert.equal(episodeNumMatches(showEvent(), null, 0), false)
})

console.log('Fountain trailer')
ok('neventKind decodes the kind TLV', () => {
  assert.equal(neventKind(ZAP_NEVENT), 9735)
  assert.equal(neventKind('npub1xyz'), null)
  assert.equal(neventKind(''), null)
})
ok('a zap-receipt trailer is stripped', () => {
  assert.equal(stripFountainTrailer(donorEvent().content), 'Toxic Maximalism has its place.')
})
ok('a bare trailing zap receipt (BoostMeBitch) is stripped; a bare quoted kind-1 is kept', () => {
  assert.equal(stripFountainTrailer('Great rip.\n\nnostr:' + ZAP_NEVENT), 'Great rip.')
  assert.equal(stripFountainTrailer('Great rip.\n\nnostr:' + NOTE_NEVENT), 'Great rip.\n\nnostr:' + NOTE_NEVENT)
})
ok('a quoted kind-1 at the end is kept', () => {
  const text = 'look at this\n\nhttps://fountain.fm/episode/VR6Q\n\nnostr:' + NOTE_NEVENT
  assert.equal(stripFountainTrailer(text), text)
})
ok('no trailer, no change; empty stays empty', () => {
  assert.equal(stripFountainTrailer('plain'), 'plain'); assert.equal(stripFountainTrailer(''), '')
})
ok('displayContentOf strips on donor cards only', () => {
  const m = parseWallRecord(record({ donor_event: donorEvent() }))
  assert.equal(displayContentOf(showEvent(), m), 'Toxic Maximalism has its place.')
  const showWithTrailer = showEvent({ content: 'x https://fountain.fm/episode/a nostr:' + ZAP_NEVENT })
  assert.equal(displayContentOf(showWithTrailer, null), showWithTrailer.content)
})

console.log('donorEventProblem')
ok('a donor note signed by the named sender passes', () => {
  assert.equal(donorEventProblem(parseWallRecord(record({ donor_event: donorEvent() })), SENDER_HEX), null)
})
ok('a donor note signed by someone else is refused', () => {
  const m = parseWallRecord(record({ donor_event: donorEvent({ pubkey: SHOW_HEX }) }))
  assert.equal(donorEventProblem(m, SENDER_HEX), 'pubkey-mismatch')
})
ok('an anonymous record (no sender) accepts any well-formed signer', () => {
  assert.equal(donorEventProblem(parseWallRecord(record({ donor_event: donorEvent(), sender_npub: '' })), null), null)
})
ok('a record that names a sender the caller could not decode is refused', () => {
  const m = parseWallRecord(record({ donor_event: donorEvent(), sender_npub: SENDER_HEX }))
  assert.equal(donorEventProblem(m, null), 'bad-sender')
})
ok('a malformed pubkey is refused; no donor note is no problem', () => {
  assert.equal(donorEventProblem(parseWallRecord(record({ donor_event: donorEvent({ pubkey: 'nope' }) })), null), 'bad-pubkey')
  assert.equal(donorEventProblem(parseWallRecord(record()), SENDER_HEX), null)
})

console.log('Fountain comment check')
ok('normalizeComment: sentinel empty, trailer and bare URL gone, whitespace folded', () => {
  assert.equal(normalizeComment('*no comment with boost*'), '')
  assert.equal(normalizeComment(donorEvent().content), 'Toxic Maximalism has its place.')
  assert.equal(normalizeComment('Gang gang\n\nhttps://fountain.fm/episode/tnzA'), 'Gang gang')
  assert.equal(normalizeComment('Pure signal\n#40HPW'), 'Pure signal #40HPW')
  assert.equal(normalizeComment('Pure signal\\n\\n#40HPW'), 'Pure signal #40HPW')
  assert.equal(normalizeComment(null), '')
})
ok('a Fountain note whose comment is the ledger message passes, whatever the whitespace', () => {
  const m = parseWallRecord(record({ donor_event: donorEvent(), message: 'Toxic Maximalism has its place.\n\nhttps://fountain.fm/episode/VR6Q' }))
  assert.equal(fountainCommentMatches(m), true); assert.equal(donorEventProblem(m, SENDER_HEX), null)
})
ok('an empty Fountain note on a record with a comment is refused (the Lakesurfer pair)', () => {
  const empty = donorEvent({ content: 'https://fountain.fm/episode/VR6Q4kwdypJ8yF51X66y\n\nnostr:' + ZAP_NEVENT })
  const m = parseWallRecord(record({ donor_event: empty, message: 'Ausome entropy to my bitcoin content.  Thanks guys' }))
  assert.equal(donorEventProblem(m, SENDER_HEX), 'comment-mismatch')
  const noComment = parseWallRecord(record({ donor_event: empty, message: '*no comment with boost*' }))
  assert.equal(donorEventProblem(noComment, SENDER_HEX), null)
})
ok('a Fountain note with a different comment is refused; other apps and messageless records are not checked', () => {
  const other = donorEvent({ content: 'Voicemails sound fun.' })
  assert.equal(donorEventProblem(parseWallRecord(record({ donor_event: other, message: 'Bullish' })), SENDER_HEX), 'comment-mismatch')
  assert.equal(donorEventProblem(parseWallRecord(record({ donor_event: other, message: 'Bullish', app: 'localbitcoiners.com' })), SENDER_HEX), null)
  const rec = record({ donor_event: other }); delete rec.message
  assert.equal(donorEventProblem(parseWallRecord(rec), SENDER_HEX), null)
})

ok('a comment that is one quoted note is the comment, not a trailer', () => {
  // A 2026-04-21 Ep. 7 boost: the booster's whole comment is a kind-1 nevent;
  // Fountain's note is that nevent, then its episode URL and zap receipt.
  const quoted = 'nevent1qqsg20zfr92za2gcvgd3unecuevfcznm4wke007eucelvz4xrfnfuaqpz4mhxue69uhhyetvv9ujuerpd46hxtnfduhsygpyvpfvx7yzlqwun6esyvjk58hxdqpylpy569ph7w5n4y3pujeazcpsgqqqqqqs0pf7qw'
  assert.equal(neventKind(quoted), 1)
  const note = donorEvent({ content: quoted + '\n\nhttps://fountain.fm/episode/D1Z2\n\nnostr:' + ZAP_NEVENT })
  assert.equal(normalizeComment(quoted), quoted)
  assert.equal(donorEventProblem(parseWallRecord(record({ donor_event: note, message: quoted })), SENDER_HEX), null)
  // A bare zap receipt is still the trailer (BoostMeBitch's form).
  assert.equal(normalizeComment('Bullish nostr:' + ZAP_NEVENT), 'Bullish')
})
ok('a quoted note with no kind ending the comment is kept on both sides', () => {
  // The note's trailer is the URL and receipt after it, so the kindless
  // nevent survives on the note; stripping it from the message alone was a
  // mismatch (the Coordinator's 2026-12-05 review).
  assert.equal(neventKind(NOTE_NEVENT), null)
  const comment = 'Great show nostr:' + NOTE_NEVENT
  assert.equal(normalizeComment(comment), comment)
  const note = donorEvent({ content: comment + '\n\nhttps://fountain.fm/episode/D1Z2\n\nnostr:' + ZAP_NEVENT })
  assert.equal(donorEventProblem(parseWallRecord(record({ donor_event: note, message: comment })), SENDER_HEX), null)
})

console.log('metaStripParts')
ok('sats · app · episode', () => {
  assert.deepEqual(metaStripParts(parseWallRecord(record({ sats: 2100 }))), ['⚡ 2,100 sats', 'via Fountain', 'Ep. 32'])
})
ok('show-level boost says so; no app is skipped', () => {
  const rec = record({ show_level: true, app: '' }); delete rec.episode_num
  assert.deepEqual(metaStripParts(parseWallRecord(rec)), ['⚡ 100 sats', 'Show boost'])
})
ok('no sats, no strip', () => {
  const rec = record(); delete rec.sats
  assert.deepEqual(metaStripParts(parseWallRecord(rec)), []); assert.deepEqual(metaStripParts(null), [])
})

console.log('three kinds of record')
const PH = 'd'.repeat(64)
const ledgerRecord = (over = {}) => {
  const rec = record({ payment_hash: PH, ledger_only: true, message: 'First boost!\\nGreat show', ...over })
  delete rec.event
  return rec
}
ok('a record with `event` is a show record, keyed by the event', () => {
  assert.equal(wallRecordKind(record()), 'show')
  assert.equal(cardIdOf(record({ donor_event: donorEvent() })), 'a'.repeat(64))
})
ok('no `event` and a donor_event: the booster’s note, keyed by it', () => {
  const rec = record({ donor_event: donorEvent() }); delete rec.event
  assert.equal(wallRecordKind(rec), 'donor')
  assert.equal(cardIdOf(rec), 'b'.repeat(64))
  assert.equal(displayEventOf(rec.donor_event, parseWallRecord(rec)).id, 'b'.repeat(64))
})
ok('neither note and ledger_only: a ledger card keyed "ph:" + payment hash', () => {
  assert.equal(wallRecordKind(ledgerRecord()), 'ledger')
  assert.equal(cardIdOf(ledgerRecord()), LEDGER_CARD_PREFIX + PH)
  assert.equal(cardIdOf(ledgerRecord({ payment_hash: PH.toUpperCase() })), LEDGER_CARD_PREFIX + PH)
  assert.equal(parseWallRecord(ledgerRecord()).ledgerOnly, true)
  assert.equal(parseWallRecord(record()).ledgerOnly, false)
})
ok('a record is never a ledger card by absence alone, nor without a hash, a time or sats', () => {
  assert.equal(wallRecordKind(ledgerRecord({ ledger_only: false })), null)
  assert.equal(wallRecordKind(ledgerRecord({ ledger_only: 'true' })), null)
  assert.equal(wallRecordKind(ledgerRecord({ payment_hash: '' })), null)
  assert.equal(wallRecordKind(ledgerRecord({ settled_at: 'soon' })), null)
  assert.equal(wallRecordKind(ledgerRecord({ sats: 0 })), null)
  assert.equal(cardIdOf(ledgerRecord({ sats: 0 })), null)
  assert.equal(wallRecordKind(record({ event: { id: 'a'.repeat(64), kind: 7 } })), null)
  assert.equal(wallRecordKind(null), null)
})
ok('a ledger card is the record’s message, settled time and sender', () => {
  const card = ledgerCardOf(ledgerRecord(), SENDER_HEX.toUpperCase())
  assert.equal(card.id, LEDGER_CARD_PREFIX + PH)
  assert.equal(card.pubkey, SENDER_HEX)
  assert.equal(card.content, 'First boost!\nGreat show')
  assert.equal(card.created_at, Date.parse('2026-10-16T09:42:51Z') / 1000)
  assert.equal(card.ledgerOnly, true)
  assert.deepEqual(card.tags, [])
  assert.equal(ledgerCardOf(ledgerRecord(), null).pubkey, '')
  assert.equal(ledgerCardOf(ledgerRecord(), 'not-hex').pubkey, '')
  assert.equal(ledgerCardOf(record(), SENDER_HEX), null)
})
ok('a booster’s note the page refuses falls back to a ledger card; a show record never does', () => {
  const rec = record({ donor_event: donorEvent() }); delete rec.event
  const card = ledgerCardOf(rec, SENDER_HEX)
  assert.equal(card.id, LEDGER_CARD_PREFIX + 'ph1')
  assert.equal(card.ledgerOnly, true)
  assert.equal(card.pubkey, SENDER_HEX)
  const unpaid = record({ donor_event: donorEvent(), sats: 0 }); delete unpaid.event
  assert.equal(ledgerCardOf(unpaid, SENDER_HEX), null)
  assert.equal(ledgerCardOf(record({ donor_event: donorEvent() }), SENDER_HEX), null)
})
ok('a ledger card is timed and summed off the record like any other card', () => {
  const rec = ledgerRecord({ sats: 5000 })
  const card = ledgerCardOf(rec, SENDER_HEX), m = parseWallRecord(rec)
  assert.equal(boostSatsOf(card, m), 5000)
  assert.equal(boostTimeOf(card, m), Date.parse('2026-10-16T09:42:51Z') / 1000)
  assert.equal(episodeNumMatches(card, m, 32), true)
  assert.equal(displayContentOf(card, m), 'First boost!\nGreat show')
})
ok('the ledger message: line breaks restored, the no-comment sentinel empty, the zap trailer gone', () => {
  assert.equal(ledgerMessageText('one\\ntwo'), 'one\ntwo')
  assert.equal(ledgerMessageText('*no comment with boost*'), '')
  assert.equal(ledgerMessageText('Bullish\\n\\nhttps://fountain.fm/episode/VR6Q\\n\\nnostr:' + ZAP_NEVENT), 'Bullish')
  assert.equal(ledgerMessageText('see nostr:' + NOTE_NEVENT), 'see nostr:' + NOTE_NEVENT)
  assert.equal(ledgerMessageText(null), '')
})

console.log('the page outwaits the proxy')
ok('BOOST_WALL_TIMEOUT_MS outlasts FETCH_TIMEOUT_MS + PREVIEW_TIMEOUT_MS by 2 s or more', () => {
  // The proxy's last good copy is for a VPS that hangs; a page that gives up
  // before the proxy does shows its error while the copy is on its way. The
  // constants are read from source (boosts-thread.js imports from absolute
  // site paths and cannot load in Node): a product of integer literals, with
  // `_` separators, a trailing comment and CRLF allowed; anything else fails
  // as "not found", never as a pass.
  const read = (path, name) => {
    const src = readFileSync(new URL('../' + path, import.meta.url), 'utf8')
    const m = src.match(new RegExp('^\\s*(?:export\\s+)?const\\s+' + name + '\\s*=\\s*([\\d_\\s*]+?)\\s*;?\\s*(?://.*)?\\r?$', 'm'))
    assert.ok(m, name + ' not found in ' + path)
    const factors = m[1].split('*').map((f) => f.trim().replace(/_/g, ''))
    assert.ok(factors.every((f) => /^\d+$/.test(f)), name + ' is not a product of integers: ' + m[1])
    return factors.reduce((a, f) => a * Number(f), 1)
  }
  const page = read('assets/js/boosts-thread.js', 'BOOST_WALL_TIMEOUT_MS')
  const upstream = read('functions/api/boost-wall.js', 'FETCH_TIMEOUT_MS')
  const preview = read('functions/api/boost-wall.js', 'PREVIEW_TIMEOUT_MS')
  assert.ok(page >= upstream + preview + 2000, `page ${page} ms vs proxy ${upstream} + ${preview} ms`)
})

console.log(`\n${passed} passed${process.exitCode ? ', with failures' : ''}`)
