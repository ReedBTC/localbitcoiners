#!/usr/bin/env node
/* Tests the @mention machinery: `assets/js/mention-search.js` (the pure half
 * both boost forms share, OnlyBoosts' module ported 2026-12-06), the `p` tags
 * the note builders owe a mention, the cuts that must never land inside one,
 * and the wiring rules a text scan can hold.
 *
 * The rules worth protecting, each with a reason in the module's own header:
 *
 *   - EVERY COPY OF THE MESSAGE CARRIES `nostr:npub1…`, never `@npub1…` and
 *     never the label the editor shows: the keysend TLV, the LNURL comment,
 *     the 30078 receipts, the show note the site signs, the booster's own
 *     note, a retry. `expand()` is the message.
 *   - MOST FOLLOWED FIRST. Primal's order is only the tiebreak.
 *   - AN EMAIL IS NOT A TRIGGER. `@` opens the menu only at the start of the
 *     text or after whitespace or an opening bracket/quote.
 *   - `@reed` MUST NOT EAT `@reedbtc`, and a label is matched whole.
 *   - THE SHOW KEY'S NOTES CARRY NO MENTION `p` TAG. The oracle refuses one,
 *     so the builders emit them only when asked, and the forms ask only for a
 *     note the booster signs.
 *   - NO CUT LANDS INSIDE A MENTION: the voice clip's room, the TLV's 200, an
 *     LNURL `commentAllowed`, the show note's 1500. Half an npub names nobody.
 *
 * The codec is checked against nostr-tools' nip19 (the edge signer's copy),
 * which is an independent implementation.
 *
 * Run: node scripts/test-mentions.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  npubEncode, pubkeyFromNpub, mentionQueryAt, insertMention, mentionLabel, createMentionMap,
  normaliseNpubs, mentionedPubkeys, rankSearchEvents, formatFollowers, matchesSpacedQuery, SEARCH_LIMIT,
  sliceOutsideMentions, sliceKeepingLinks, fitEdit, wellFormed, utf8Bytes, boostagramBytes, sliceBytes,
} from '../assets/js/mention-search.js'
import { nip19 } from '../functions/_shared/nostr-sign.js'
import {
  buildExternalNoteTemplate, buildDonationNoteTemplate, buildBoostagram, buildLnurlComment, MAX_MESSAGE_BYTES,
  SHOW_KEYSEND_MESSAGE_BYTES, MAX_SENDER_NAME_BYTES,
} from '../login-widget/src/lib/externalBoostagram.js'
import {
  buildShowSiteNoteTemplate, buildEpisodeBoostShareTemplate, SHOW_NOTE_MAX_MESSAGE, RECIPIENT_PUBKEY_HEX,
} from '../login-widget/src/lib/boostagram.js'
import { composeVoiceMessage, VOICE_TEXT_MAX, VOICE_URL_LENGTH } from '../login-widget/src/lib/voiceMessage.js'
import { validateBoostTemplate, validateDonationTemplate, validateShowBoostTemplate } from '../functions/api/sign-boost.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (f) => readFileSync(join(ROOT, f), 'utf8')
let passed = 0
function ok(label, fn) { fn(); passed++; console.log(`  ✓ ${label}`) }

const SHOW_HEX = RECIPIENT_PUBKEY_HEX
const SHOW_NPUB = 'npub1cvcgs83gw6pcrhvtmlf8gdqaegx93qkznwry96jteqhh2cexgkfq45rtya'
const A_HEX = '9edbee5534cba129e9c1a89a50e2b29f5abdff9d9a6fb521e61906d477d9f18c'
const A_NPUB = 'npub1nmd7u4f5ewsjn6wp4zd9pc4jnadtmluanfhm2g0xryrdga7e7xxq0as4ck'
const B_HEX = '3a87a19c801d57111b0905569225d2b20b39d154fc93bef5a8f2860c409b84d9'
const B_NPUB = npubEncode(B_HEX)
const URI_A = `nostr:${A_NPUB}`
const CLIP = `https://blossom.primal.net/${'ab'.repeat(32)}.mp3`
const SESSION = '7d0f1a52-3c43-4b0e-9a55-1d1b2f0c9e11'
const EPISODE = { number: 106, title: 'Local Bitcoiners • Ep 106 w/Someone: Somewhere', guid: 'abc-123' }

/** Does `text` hold a person URI that fails to decode (a cut one)? */
function hasBrokenMention(text) {
  for (const m of String(text).matchAll(/nostr:((?:npub|nprofile)1[0-9a-z]*)/gi)) {
    if (!pubkeyFromNpub(m[1])) return true
  }
  // A last word that is the front of a URI ("nostr:", "nostr:np") is a cut too.
  const last = String(text).split(/\s/).pop().toLowerCase()
  return last.length > 0 && ['nostr:npub1', 'nostr:nprofile1'].some((u) => u.startsWith(last))
}

console.log('\nbech32, both ways:')
ok('an npub round-trips, and agrees with nostr-tools', () => {
  assert.equal(npubEncode(A_HEX), A_NPUB)
  assert.equal(pubkeyFromNpub(A_NPUB), A_HEX)
  assert.equal(npubEncode(SHOW_HEX), SHOW_NPUB)
  assert.equal(npubEncode(B_HEX), nip19.npubEncode(B_HEX))
  for (let i = 0; i < 20; i++) {
    const hex = Array.from({ length: 64 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('')
    assert.equal(npubEncode(hex), nip19.npubEncode(hex), hex)
    assert.equal(pubkeyFromNpub(nip19.npubEncode(hex)), hex)
  }
})
ok('a bad checksum, a wrong length and a non-npub decode to null', () => {
  assert.equal(pubkeyFromNpub(A_NPUB.slice(0, -1) + 'q'), null)
  assert.equal(pubkeyFromNpub('npub1abc'), null)
  assert.equal(pubkeyFromNpub(nip19.noteEncode(A_HEX)), null)
  assert.equal(npubEncode('nothex'), '')
})
ok('an nprofile decodes to its pubkey', () => {
  const nprofile = nip19.nprofileEncode({ pubkey: A_HEX, relays: ['wss://relay.primal.net'] })
  assert.equal(pubkeyFromNpub(nprofile), A_HEX)
})

console.log('\nthe trigger:')
ok('`@` at the start, after a space, after a bracket or a quote opens the menu', () => {
  assert.deepEqual(mentionQueryAt('@re', 3), { query: 're', start: 0, end: 3 })
  assert.deepEqual(mentionQueryAt('hi @re', 6), { query: 're', start: 3, end: 6 })
  assert.deepEqual(mentionQueryAt('(@re', 4), { query: 're', start: 1, end: 4 })
  assert.deepEqual(mentionQueryAt('"@re', 4), { query: 're', start: 1, end: 4 })
  assert.deepEqual(mentionQueryAt('line\n@re', 8), { query: 're', start: 5, end: 8 })
})
ok('an email address is not a trigger, and neither is an `@` mid-word', () => {
  assert.equal(mentionQueryAt('reed@nostrplebs.com', 19), null)
  assert.equal(mentionQueryAt('lb_v4v@getalby.com', 18), null)
  assert.equal(mentionQueryAt('foo@bar', 7), null)
})
ok('a bare `@` reports an empty query; the caller decides whether to search', () => {
  assert.deepEqual(mentionQueryAt('@', 1), { query: '', start: 0, end: 1 })
})
ok('the lead-in runs past a space (a display name has them), to three spaces and forty characters', () => {
  assert.deepEqual(mentionQueryAt('@rev hodl', 9), { query: 'rev hodl', start: 0, end: 9 })
  assert.deepEqual(mentionQueryAt('@sir tj the w', 13), { query: 'sir tj the w', start: 0, end: 13 })
  assert.equal(mentionQueryAt('@a b c d e', 10), null, 'a fourth space is prose')
  assert.equal(mentionQueryAt('@' + 'x'.repeat(41), 42), null)
  assert.ok(mentionQueryAt('@' + 'x'.repeat(40), 41))
})
ok('a space straight after the `@`, a line break and a second `@` close it', () => {
  assert.equal(mentionQueryAt('@ foo', 5), null)
  assert.equal(mentionQueryAt('@reed\nhi', 8), null)
  assert.equal(mentionQueryAt('@reed@x', 7), null)
})
ok('a picked label, alone or followed by prose, does not re-open the menu', () => {
  const isPicked = (l) => l === 'RevHodl' || l === 'Sir TJ'
  assert.equal(mentionQueryAt('@RevHodl', 8, { isPicked }), null)
  assert.equal(mentionQueryAt('@RevHodl ', 9, { isPicked }), null)
  assert.equal(mentionQueryAt('@RevHodl great show', 19, { isPicked }), null)
  assert.equal(mentionQueryAt('@Sir TJ rocks', 13, { isPicked }), null)
  assert.deepEqual(mentionQueryAt('@RevHodlx', 9, { isPicked }), { query: 'RevHodlx', start: 0, end: 9 }, 'a label is matched whole')
  assert.deepEqual(mentionQueryAt('@Sir T', 6, { isPicked }), { query: 'Sir T', start: 0, end: 6 }, 'typing toward a picked label still searches')
  assert.deepEqual(mentionQueryAt('@RevHodl', 8), { query: 'RevHodl', start: 0, end: 8 }, 'without a map nothing is picked')
})
ok('a spaced query matches the letters in order with spaces ignored, on handle, display name or NIP-05', () => {
  assert.equal(matchesSpacedQuery({ name: 'manbyt', displayName: 'Sir Double T' }, 'sir d'), true)
  assert.equal(matchesSpacedQuery({ name: 'sirtj', displayName: '' }, 'Sir TJ'), true)
  assert.equal(matchesSpacedQuery({ name: '', displayName: '', nip05: 'sir.tj@example.com' }, 'sir tj'), false, 'the dot is kept; only spaces are ignored')
  assert.equal(matchesSpacedQuery({ name: 'Iris' }, 'sir t'), false)
  assert.equal(matchesSpacedQuery({ name: 'x' }, '  '), false)
})
ok('the caret, not the end of the text, is what is examined', () => {
  assert.deepEqual(mentionQueryAt('@re and more', 3), { query: 're', start: 0, end: 3 })
  assert.deepEqual(mentionQueryAt('@re and more', 12), { query: 're and more', start: 0, end: 12 })
  assert.equal(mentionQueryAt('@re and more and so', 19), null)
})

console.log('\nthe token:')
ok('a pick replaces the lead-in and leaves a space to type on', () => {
  assert.deepEqual(insertMention('hi @re', { start: 3, end: 6 }, 'RevHodl'), { text: 'hi @RevHodl ', caret: 12 })
  assert.deepEqual(insertMention('@re there', { start: 0, end: 3 }, 'reed'), { text: '@reed there', caret: 6 })
  assert.deepEqual(insertMention('@re, ok', { start: 0, end: 3 }, 'reed'), { text: '@reed , ok', caret: 6 })
})
ok('the label is the handle, then the display name, then twelve characters of npub', () => {
  assert.equal(mentionLabel({ name: 'reed', displayName: 'Reed L', npub: A_NPUB }), 'reed')
  assert.equal(mentionLabel({ name: '', displayName: 'Docta  Reed', npub: A_NPUB }), 'Docta Reed')
  assert.equal(mentionLabel({ name: '', displayName: '', npub: A_NPUB }), A_NPUB.slice(0, 12))
  assert.equal(mentionLabel({ pubkey: A_HEX }), A_NPUB.slice(0, 12))
})

console.log('\nthe map:')
ok('a registered label expands to nostr:npub1…, whole-token only', () => {
  const m = createMentionMap()
  assert.equal(m.label({ name: 'reed', pubkey: A_HEX }), 'reed')
  assert.equal(m.expand('hi @reed and @reedbtc, @reed!'), `hi ${URI_A} and @reedbtc, ${URI_A}!`)
  assert.equal(m.expand('email me@reed.com'), 'email me@reed.com')
})
ok('two people with one handle get distinct labels; one person always gets the same label', () => {
  const m = createMentionMap()
  const a = m.label({ name: 'reed', pubkey: A_HEX })
  const b = m.label({ name: 'reed', pubkey: B_HEX })
  assert.equal(a, 'reed')
  assert.equal(b, `reed_${B_NPUB.slice(5, 9)}`)
  assert.equal(m.label({ name: 'reed', pubkey: A_HEX }), 'reed')
  assert.equal(m.size, 2)
  assert.equal(m.expand(`@${b} @${a}`), `nostr:${B_NPUB} ${URI_A}`)
})
ok('the longer label wins when one is a prefix of another', () => {
  const m = createMentionMap()
  m.label({ name: 'reed', pubkey: A_HEX })
  m.label({ name: 'reedbtc', pubkey: B_HEX })
  assert.equal(m.expand('@reedbtc @reed'), `nostr:${B_NPUB} ${URI_A}`)
})
ok('a label with regex characters or a space is matched literally', () => {
  const m = createMentionMap()
  const l = m.label({ name: 'r.e+e(d)', pubkey: A_HEX })
  assert.equal(m.expand(`@${l} x`), `${URI_A} x`)
  const m2 = createMentionMap()
  const l2 = m2.label({ name: '', displayName: 'Docta Reed', pubkey: B_HEX })
  assert.equal(m2.expand(`yo @${l2} yo`), `yo nostr:${B_NPUB} yo`)
})
ok('the expansion is never shorter than the field (why `maxLength` can stay as an outer bound)', () => {
  const m = createMentionMap()
  const long = m.label({ name: 'x'.repeat(60), pubkey: A_HEX })   // cut to 40
  const dupe = m.label({ name: 'x'.repeat(60), pubkey: B_HEX })   // 40 + `_` + 4
  for (const t of [`@${long}`, `@${dupe}`, `@${A_NPUB}`, A_NPUB, 'plain']) assert.ok(m.expand(t).length >= t.length, t)
})

console.log('\npasted npubs:')
ok('`@npub1…` and a bare `npub1…` become `nostr:npub1…`; an existing URI is untouched', () => {
  assert.equal(normaliseNpubs(`see @${A_NPUB}`), `see ${URI_A}`)
  assert.equal(normaliseNpubs(`see ${A_NPUB}`), `see ${URI_A}`)
  assert.equal(normaliseNpubs(`see ${URI_A}`), `see ${URI_A}`)
  assert.equal(normaliseNpubs(`${A_NPUB}`), URI_A)
})
ok('an npub inside a URL, and one with a bad checksum, are left as typed', () => {
  const url = `https://njump.me/${A_NPUB}`
  assert.equal(normaliseNpubs(url), url)
  const bad = `@${A_NPUB.slice(0, -1)}q`
  assert.equal(normaliseNpubs(bad), bad)
})
ok('the map applies the same normalisation on its way out', () => {
  const m = createMentionMap()
  assert.equal(m.expand(`@${B_NPUB}`), `nostr:${B_NPUB}`)
})
ok('a Feature boost’s prefilled naddr is not touched', () => {
  const naddr = nip19.naddrEncode({ kind: 31923, pubkey: A_HEX, identifier: 'meetup-1' })
  const m = createMentionMap()
  assert.equal(m.expand(`Featuring nostr:${naddr}`), `Featuring nostr:${naddr}`)
  assert.equal(m.expand(`Featuring ${naddr}`), `Featuring ${naddr}`)
})

console.log('\nthe p tags a text owes:')
ok('every valid nostr:npub / nostr:nprofile, once each, in order', () => {
  const nprofile = nip19.nprofileEncode({ pubkey: B_HEX, relays: [] })
  const text = `a ${URI_A} b nostr:${nprofile} c ${URI_A} d nostr:${A_NPUB.slice(0, -1)}q`
  assert.deepEqual(mentionedPubkeys(text), [A_HEX, B_HEX])
  assert.deepEqual(mentionedPubkeys(''), [])
  assert.deepEqual(mentionedPubkeys(`nostr:${nip19.noteEncode(A_HEX)}`), [])
})

console.log('\nranking:')
const k0 = (pk, meta) => ({ kind: 0, pubkey: pk, content: JSON.stringify(meta) })
const A = 'a'.repeat(64), B = 'b'.repeat(64), C = 'c'.repeat(64), D = 'd'.repeat(64)
ok('most followed first, Primal order among equals, no count last', () => {
  const rows = rankSearchEvents([
    k0(A, { name: 'a' }), k0(B, { name: 'b' }), k0(C, { name: 'c' }), k0(D, { name: 'd' }),
    { kind: 10000133, tags: [], content: JSON.stringify({ [A]: 5, [B]: 50, [C]: 50 }) },
  ])
  assert.deepEqual(rows.map((r) => `${r.name}:${r.followers}`), ['b:50', 'c:50', 'a:5', 'd:null'])
})
ok('the per-user count shape (a `p` tag) and the nested shape are read too', () => {
  const rows = rankSearchEvents([
    k0(A, { name: 'a' }), k0(B, { name: 'b' }),
    { kind: 10000133, tags: [['p', A]], content: JSON.stringify({ followers_count: 7 }) },
    { kind: 10000133, tags: [], content: JSON.stringify({ [B]: { followers_count: 70 } }) },
  ])
  assert.deepEqual(rows.map((r) => `${r.name}:${r.followers}`), ['b:70', 'a:7'])
})
ok('a duplicate pubkey, a malformed pubkey and an unsafe picture are dropped', () => {
  const rows = rankSearchEvents([
    k0(A, { name: 'a', picture: 'javascript:alert(1)' }), k0(A, { name: 'a2' }), k0('nope', { name: 'x' }),
    { kind: 10000133, tags: [], content: 'not json' },
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].name, 'a')
  assert.equal(rows[0].picture, null)
  assert.equal(rows[0].npub, npubEncode(A))
})
ok('follower counts are shortened the way a menu row wants', () => {
  assert.equal(formatFollowers(38), '38')
  assert.equal(formatFollowers(2233), '2.2k')
  assert.equal(formatFollowers(1000), '1k')
  assert.equal(formatFollowers(1_500_000), '1.5M')
  assert.equal(formatFollowers(null), '')
})
ok('the menu asks for a bounded page', () => { assert.ok(SEARCH_LIMIT >= 5 && SEARCH_LIMIT <= 10) })

console.log('\nno cut lands inside a mention:')
ok('sliceOutsideMentions keeps a mention whole or drops it, with the space before it', () => {
  const text = `hello ${URI_A} after`
  const at = text.indexOf('nostr:')
  for (let n = 0; n <= text.length; n++) {
    const cut = sliceOutsideMentions(text, n)
    assert.ok(cut.length <= n, `n=${n}`)
    assert.equal(hasBrokenMention(cut), false, `n=${n}: ${cut}`)
    if (n > at && n < at + URI_A.length) assert.equal(cut, 'hello', `n=${n}`)
  }
  assert.equal(sliceOutsideMentions(text, at + URI_A.length), `hello ${URI_A}`)
  assert.equal(sliceOutsideMentions(text, 1000), text)
  assert.equal(sliceOutsideMentions('no mentions here', 5), 'no me')
})
ok('the voice clip’s cut never lands inside an npub, at any length of text', () => {
  // A mention straddling every position around the room the clip leaves.
  const room = SHOW_NOTE_MAX_MESSAGE - CLIP.length - 1
  for (let pad = room - URI_A.length - 2; pad <= room + 2; pad++) {
    const body = `${'x'.repeat(pad)} ${URI_A} tail`
    const out = composeVoiceMessage(body, CLIP)
    assert.ok(out.endsWith(`\n${CLIP}`), `pad=${pad}`)
    assert.ok(out.length <= SHOW_NOTE_MAX_MESSAGE, `pad=${pad}`)
    const text = out.slice(0, -(CLIP.length + 1))
    assert.equal(hasBrokenMention(text), false, `pad=${pad}: …${text.slice(-30)}`)
    assert.ok(text.includes(URI_A) || !text.includes('nostr:'), `pad=${pad}`)
  }
  // And a message that fits keeps every mention.
  assert.equal(composeVoiceMessage(`hi ${URI_A}`, CLIP), `hi ${URI_A}\n${CLIP}`)
  assert.equal(VOICE_TEXT_MAX + 1 + CLIP.length, SHOW_NOTE_MAX_MESSAGE)
})
ok('the keysend boostagram’s 200 never ends inside an npub', () => {
  for (let pad = MAX_MESSAGE_BYTES - URI_A.length - 2; pad <= MAX_MESSAGE_BYTES + 2; pad++) {
    const b = buildBoostagram({ legMsats: 1000, totalMsats: 1000, message: `${'y'.repeat(pad)} ${URI_A}` })
    assert.ok(b.message.length <= MAX_MESSAGE_BYTES)
    assert.equal(hasBrokenMention(b.message), false, `pad=${pad}`)
  }
})
ok('an LNURL comment never ends inside an npub, descriptor or not', () => {
  const message = `thanks ${URI_A} and ${'z'.repeat(40)}`
  for (let allowed = 1; allowed <= 220; allowed++) {
    for (const descriptorUrl of ['', 'https://boostbox.example/b/abc']) {
      const c = buildLnurlComment({ descriptorUrl, message, commentAllowed: allowed })
      assert.ok(c.length <= allowed, `allowed=${allowed}`)
      assert.equal(hasBrokenMention(c), false, `allowed=${allowed}: ${c}`)
    }
  }
})
ok('the show note’s 1500 never ends inside an npub', () => {
  for (let pad = SHOW_NOTE_MAX_MESSAGE - URI_A.length - 2; pad <= SHOW_NOTE_MAX_MESSAGE + 2; pad++) {
    const tpl = buildShowSiteNoteTemplate({
      paidSats: 2100, intendedSats: 2100, legsFailed: 0, message: `${'w'.repeat(pad)} ${URI_A}`, senderName: '',
      episode: EPISODE, pageUrl: 'https://localbitcoiners.com', boostSession: SESSION,
    })
    const line = tpl.content.split('\n').find((l) => l.startsWith('💬 '))
    assert.equal(hasBrokenMention(line), false, `pad=${pad}`)
  }
})

console.log('\nnothing inside a link is a mention (the Coordinator’s review, 2026-12-06):')
ok('an npub in a link’s query or fragment, or after a URL’s slash, is left as typed', () => {
  for (const t of [
    `https://nostr.band/?q=${A_NPUB}`, `https://x.com/#${A_NPUB}`, `see https://x.com/?a=1&p=@${A_NPUB} ok`,
    `nostr.band/?q=${A_NPUB}`, `primal.net/p/${A_NPUB}`, `reed@${A_NPUB}`,
  ]) assert.equal(normaliseNpubs(t), t, t)
  // Still a mention beside the link.
  assert.equal(normaliseNpubs(`https://x.com/?q=${A_NPUB} and ${A_NPUB}`), `https://x.com/?q=${A_NPUB} and ${URI_A}`)
  assert.equal(normaliseNpubs(`(${A_NPUB})`), `(${URI_A})`)
})
ok('a picked label inside a link is not expanded; beside it, it is', () => {
  const m = createMentionMap()
  const label = m.label({ pubkey: A_HEX, name: 'reed' })
  assert.equal(m.expand(`https://primal.net/@${label} and @${label}`), `https://primal.net/@${label} and ${URI_A}`)
  assert.equal(m.expand(`me@${label}.com`), `me@${label}.com`)
})
ok('a URI inside a link earns no p tag', () => {
  assert.deepEqual(mentionedPubkeys(`https://njump.me/${URI_A}`), [])
  assert.deepEqual(mentionedPubkeys(`https://njump.me/${URI_A} and ${URI_A}`), [A_HEX])
})
ok('a pick on trial registers nothing; label() commits it', () => {
  const m = createMentionMap()
  const t = m.trial({ pubkey: A_HEX, name: 'reed' })
  assert.equal(t.label, 'reed')
  assert.equal(t.expand('hi @reed'), `hi ${URI_A}`)
  assert.equal(m.has('reed'), false)
  assert.equal(m.expand('hi @reed'), 'hi @reed', 'a declined pick leaves no mention behind')
  assert.equal(m.label({ pubkey: A_HEX, name: 'reed' }), 'reed')
  assert.equal(m.expand('hi @reed'), `hi ${URI_A}`)
  // A second person with the same handle gets the suffixed label on trial too.
  assert.equal(m.trial({ pubkey: B_HEX, name: 'reed' }).label, `reed_${B_NPUB.slice(5, 9)}`)
})

console.log('\nno cut splits a character, and the words yield to the links:')
ok('a cut never leaves half an emoji (a lone surrogate)', () => {
  const t = `${'x'.repeat(199)}😀`
  assert.equal(sliceOutsideMentions(t, 200), 'x'.repeat(199))
  assert.equal(sliceOutsideMentions(t, 201), t)
  const b = buildBoostagram({ legMsats: 1000, totalMsats: 1000, message: t })
  assert.equal(b.message, 'x'.repeat(199))
  assert.doesNotMatch(JSON.stringify(b), /\\ud83d(?!\\ude00)/i)
})
ok('the keysend boostagram carries the voice clip whatever the words cost', () => {
  const words = 'w'.repeat(108)
  const b = buildBoostagram({ legMsats: 1000, totalMsats: 1000, message: composeVoiceMessage(words, CLIP) })
  assert.ok(b.message.endsWith(`\n${CLIP}`), b.message)
  assert.ok(boostagramBytes(b.message) <= MAX_MESSAGE_BYTES)
  // The line break is 2 in the record's JSON (`\n`).
  assert.equal(b.message, `${'w'.repeat(MAX_MESSAGE_BYTES - CLIP.length - 2)}\n${CLIP}`)
})
ok('words, GIF and clip: the clip first, then the GIF if it fits, then the words', () => {
  const gif = `https://gifs.nostr.build/${'c'.repeat(64)}.gif`   // 93 characters
  const msg = `hello ${URI_A} there\n${gif}\n${CLIP}`
  const out = sliceKeepingLinks(msg, 200)
  // 93 + 1 + 95 leaves 10 for the words: the mention cannot fit and goes whole.
  assert.equal(out, `hello\n${gif}\n${CLIP}`)
  assert.ok(out.length <= 200)
  const longGif = `https://gifs.nostr.build/${'d'.repeat(77)}.gif`  // 106 characters
  assert.equal(longGif.length, 106)
  // 106 + 1 + 95 is 202: the clip stays, the GIF goes whole, the words stay.
  assert.equal(sliceKeepingLinks(`hi\n${longGif}\n${CLIP}`, 200), `hi\n${CLIP}`)
  // Mentions in the words are still kept whole or dropped.
  for (let n = CLIP.length + 2; n <= 200; n++) {
    const cut = sliceKeepingLinks(`${'z'.repeat(20)} ${URI_A} more words here\n${CLIP}`, n)
    assert.ok(cut.endsWith(CLIP) && cut.length <= n && !hasBrokenMention(cut.slice(0, -CLIP.length)), `n=${n}`)
  }
  // No trailing link: the same cut as before; a link longer than the limit goes whole.
  assert.equal(sliceKeepingLinks('no links here at all', 8), sliceOutsideMentions('no links here at all', 8))
  assert.equal(sliceKeepingLinks(`words\n${CLIP}`, 50), 'words')
})
ok('an LNURL comment keeps the GIF and cuts the words', () => {
  const gif = `https://gifs.nostr.build/${'c'.repeat(64)}.gif`
  const c = buildLnurlComment({ descriptorUrl: '', message: `${'q'.repeat(90)}\n${gif}`, commentAllowed: 144 })
  assert.ok(c.endsWith(gif) && c.length <= 144, c)
})

console.log('\nan edit is cut to fit, never dropped:')
ok('a paste past the limit keeps its start, a deletion is always taken, nothing fitting is null', () => {
  const len = (t) => t.length
  assert.deepEqual(fitEdit('abc', 'abcdefgh', 5, len), { text: 'abcde', caret: 5, cut: true })
  assert.deepEqual(fitEdit('ab|cd', 'ab|XYZWcd', 7, len), { text: 'ab|XYcd', caret: 5, cut: true })
  assert.deepEqual(fitEdit('abcdef', 'abc', 2, len), { text: 'abc', caret: null, cut: false })
  assert.equal(fitEdit('abcde', 'abcdeX', 5, len), null)
  assert.deepEqual(fitEdit('', 'xx😀', 3, len), { text: 'xx', caret: 2, cut: true })
  // Selecting text and pasting over it replaces it.
  assert.deepEqual(fitEdit('aSELb', 'aPASTEDb', 6, len), { text: 'aPASTb', caret: 5, cut: true })
})
ok('measured on the expansion: a label counts as its 69-character URI', () => {
  const m = createMentionMap()
  m.label({ pubkey: A_HEX, name: 'reed' })
  // 69 for the URI, then " he" makes 72.
  const out = fitEdit('', '@reed hello world', 72, (t) => m.expand(t).length)
  assert.equal(out.text, '@reed he')
})

console.log('\nthe second review (2026-12-06):')
ok('a mention glued to a link is not one, and gets no tag', () => {
  const m = createMentionMap()
  m.label({ pubkey: A_HEX, name: 'reed' })
  assert.equal(m.expand('@reedhttps://x.com/a'), '@reedhttps://x.com/a')
  assert.equal(m.expand('@reed https://x.com/a'), `${URI_A} https://x.com/a`)
  assert.deepEqual(mentionedPubkeys(m.expand('@reedhttps://x.com/a')), [])
  assert.equal(normaliseNpubs(`${A_NPUB}https://x.com`), `${A_NPUB}https://x.com`)
  // A link in capitals is a link too.
  assert.equal(normaliseNpubs(`HTTPS://nostr.band/?q=${A_NPUB}`), `HTTPS://nostr.band/?q=${A_NPUB}`)
})
ok('a pasted npub after a comma, a semicolon, ! or a dash is a mention; after . / = # ? & : @ it is not', () => {
  for (const lead of [',', ';', '!', '—', '–']) assert.equal(normaliseNpubs(`hi${lead}${A_NPUB}`), `hi${lead}${URI_A}`, lead)
  for (const lead of ['.', '/', '=', '#', '?', '&', ':', '@']) assert.equal(normaliseNpubs(`hi${lead}${A_NPUB}`), `hi${lead}${A_NPUB}`, lead)
})
ok('typing an emoji before an emoji never splits the pair they share', () => {
  const len = (t) => t.length
  const prev = `${'x'.repeat(198)}😀`             // 200 units
  const next = `${'x'.repeat(198)}🙀😀`           // 🙀 typed before 😀
  const out = fitEdit(prev, next, 200, len)
  assert.ok(out === null || out.text === wellFormed(out.text), JSON.stringify(out))
  const room = fitEdit(`${'x'.repeat(196)}😀`, `${'x'.repeat(196)}🙀😀`, 200, len)
  assert.equal(room.text, `${'x'.repeat(196)}🙀😀`)
})
ok('a deletion that turns text into a mention is measured; one that only shortens is always taken', () => {
  const m = createMentionMap()
  m.label({ pubkey: A_HEX, name: 'reed' })
  const measure = (t) => m.expand(t).length
  const prev = `${'p'.repeat(180)} @reedx`         // not a mention: 187 measured
  assert.equal(measure(prev), 187)
  assert.equal(fitEdit(prev, prev.slice(0, -1), 200, measure), null, 'the deletion would grow it to 250')
  assert.equal(fitEdit(prev, prev.slice(0, -1), 300, measure).text, prev.slice(0, -1))
  const over = 'o'.repeat(250)
  assert.equal(fitEdit(over, over.slice(0, -1), 200, measure).text, over.slice(0, -1))
})
ok('wellFormed mends half a pair and leaves whole ones', () => {
  assert.equal(wellFormed('a\ud83db'), 'a�b')
  assert.equal(wellFormed('a\ude00'), 'a�')
  assert.equal(wellFormed('ok 😀'), 'ok 😀')
  const b = buildBoostagram({ legMsats: 1, totalMsats: 1, message: 'hi \ud83d', senderName: 'Ree\ud83d' })
  assert.equal(b.message, 'hi �')
  assert.equal(b.sender_name, 'Ree�')
})
ok('a Podcast Boosts note tags only the people its cut text still mentions', () => {
  const msg = `${'m'.repeat(180)} ${URI_A}`
  const t = buildExternalNoteTemplate({ paidSats: 100, legsPaid: 1, legsTotal: 1, message: msg, mentionPubkeys: [A_HEX] })
  assert.equal(t.content.includes(URI_A), false)
  assert.equal(t.tags.some((x) => x[0] === 'p'), false)
  const kept = buildExternalNoteTemplate({ paidSats: 100, legsPaid: 1, legsTotal: 1, message: `hi ${URI_A}`, mentionPubkeys: [A_HEX, B_HEX] })
  assert.deepEqual(kept.tags.filter((x) => x[0] === 'p'), [['p', A_HEX]], 'a pubkey the text never names gets no tag')
})
ok('Anon, the From name and the no-note box are locked while the press runs', () => {
  const ext = read('login-widget/src/components/ExternalBoostModal.jsx')
  assert.equal((ext.match(/aria-pressed=\{!?anonymous\} disabled=\{paying\}/g) || []).length, 2)
  assert.ok(ext.includes('readOnly={paying}\n                      maxLength={MAX_SENDER_NAME_CHARS}'))
  assert.ok(ext.includes('checked={noNote}\n                    disabled={paying}'))
  for (const f of ['MultiLegBoostForm.jsx', 'ExternalBoostModal.jsx']) {
    assert.ok(read(`login-widget/src/components/${f}`).includes('wellFormed(withGif(mentionMapRef.current.expand(message), gif?.url))'), f)
  }
})

console.log('\nthe show’s boost notes (the show and episode form):')
ok('the show note the site signs carries the expanded mention and NO `p` tag, and the oracle signs it', () => {
  const m = createMentionMap()
  const label = m.label({ name: 'RevHodl', pubkey: A_HEX })
  const message = m.expand(`Great one @${label}!`).trim()
  const tpl = buildShowSiteNoteTemplate({
    paidSats: 2100, intendedSats: 2100, legsFailed: 0, message, senderName: '',
    episode: EPISODE, pageUrl: 'https://localbitcoiners.com', boostSession: SESSION,
  })
  assert.ok(tpl.content.split('\n').includes(`💬 Great one ${URI_A}!`))
  assert.equal(tpl.content.includes('@RevHodl'), false, 'the label never reaches a note')
  assert.equal(tpl.tags.some((t) => t[0] === 'p' || t[0] === 'P'), false)
  const signed = validateShowBoostTemplate({ ...tpl, created_at: Math.floor(Date.now() / 1000) })
  assert.equal(signed.content, tpl.content)
})
ok('a show note with a mention AND a voice clip still signs, the link whole and last', () => {
  const message = composeVoiceMessage(`hi ${URI_A}`, CLIP)
  const tpl = buildShowSiteNoteTemplate({
    paidSats: 500, intendedSats: 500, legsFailed: 0, message, senderName: 'Sam',
    episode: EPISODE, pageUrl: 'https://localbitcoiners.com', boostSession: SESSION,
  })
  assert.ok(tpl.content.includes(`💬 hi ${URI_A}\n${CLIP}\n`))
  validateShowBoostTemplate({ ...tpl, created_at: Math.floor(Date.now() / 1000) })
})
ok('⚠️ and a show note carrying a `p` tag is refused, so the builder must never add one', () => {
  const tpl = buildShowSiteNoteTemplate({
    paidSats: 2100, intendedSats: 2100, legsFailed: 0, message: `hi ${URI_A}`, senderName: '',
    episode: EPISODE, pageUrl: 'https://localbitcoiners.com', boostSession: SESSION,
  })
  assert.throws(() => validateShowBoostTemplate({ ...tpl, tags: [...tpl.tags, ['p', A_HEX]] }), /unsupported tag/)
})
ok('the booster’s own note tags each mentioned pubkey once, after the show’s, junk dropped', () => {
  const tpl = buildEpisodeBoostShareTemplate({
    amountSats: 1000, message: `hi ${URI_A} and nostr:${B_NPUB}`, episode: EPISODE,
    pageUrl: 'https://localbitcoiners.com', boostSession: SESSION,
    mentionPubkeys: [A_HEX.toUpperCase(), A_HEX, B_HEX, SHOW_HEX, 'junk', null],
  })
  assert.deepEqual(tpl.tags.filter((t) => t[0] === 'p'), [['p', SHOW_HEX], ['p', A_HEX], ['p', B_HEX]])
  assert.ok(tpl.content.includes(`hi ${URI_A} and nostr:${B_NPUB}`))
  assert.deepEqual(tpl.tags.at(-1), ['p', B_HEX], 'mention tags come last; every other tag keeps its place')
})
ok('with no mentions the booster’s note is exactly what it was', () => {
  const args = { amountSats: 1000, message: 'hi', episode: EPISODE, pageUrl: 'https://localbitcoiners.com', boostSession: SESSION }
  const a = buildEpisodeBoostShareTemplate(args)
  const b = buildEpisodeBoostShareTemplate({ ...args, mentionPubkeys: [] })
  assert.deepEqual(a.tags, b.tags)
  assert.deepEqual(a.tags.filter((t) => t[0] === 'p'), [['p', SHOW_HEX]])
})

console.log('\nthe Podcast Boosts notes (the external form):')
const boostArgs = { paidSats: 100, legsPaid: 1, legsTotal: 1, message: `thanks ${URI_A}`, showTitle: 'Show', podcastGuid: 'g' }
ok('by default a boost note carries no `p` tag, so the oracle still signs it', () => {
  const t = buildExternalNoteTemplate(boostArgs)
  assert.equal(t.tags.filter((x) => x[0] === 'p').length, 0)
  validateBoostTemplate(t)
  assert.ok(t.content.includes(`💬 "thanks ${URI_A}"`))
})
ok('asked to, it tags each mentioned pubkey once, lowercased, dropping junk', () => {
  // Both named in the text: since the second review a pubkey the text does
  // not mention gets no tag.
  const t = buildExternalNoteTemplate({ ...boostArgs, message: `thanks ${URI_A} and nostr:${B_NPUB}`, mentionPubkeys: [A_HEX.toUpperCase(), A_HEX, B_HEX, 'junk', null] })
  assert.deepEqual(t.tags.filter((x) => x[0] === 'p'), [['p', A_HEX], ['p', B_HEX]])
})
ok('⚠️ and THAT note the oracle refuses: the bot route must never pass the list', () => {
  const t = buildExternalNoteTemplate({ ...boostArgs, mentionPubkeys: [A_HEX] })
  assert.throws(() => validateBoostTemplate(t), /unsupported tag/)
})
ok('the donation note behaves the same on both counts', () => {
  const plain = buildDonationNoteTemplate({ paidSats: 2100, message: `ty ${URI_A}` })
  assert.equal(plain.tags.filter((x) => x[0] === 'p').length, 0)
  validateDonationTemplate(plain)
  const tagged = buildDonationNoteTemplate({ paidSats: 2100, message: `ty nostr:${B_NPUB}`, mentionPubkeys: [B_HEX] })
  assert.equal(buildDonationNoteTemplate({ paidSats: 2100, message: 'ty', mentionPubkeys: [B_HEX] }).tags.some((x) => x[0] === 'p'), false, 'not named, not tagged')
  assert.deepEqual(tagged.tags.filter((x) => x[0] === 'p'), [['p', B_HEX]])
  assert.throws(() => validateDonationTemplate(tagged), /unsupported tag/)
})

console.log('\nwiring, by text scan:')
const form = read('login-widget/src/components/MultiLegBoostForm.jsx')
const ext = read('login-widget/src/components/ExternalBoostModal.jsx')
const component = read('login-widget/src/components/MentionAutocomplete.jsx')
const shared = read('assets/js/mention-search.js')
ok('the show and episode form reads the EXPANDED message everywhere, and never the raw field', () => {
  assert.ok(form.includes('let trimmedMessage = expandedMessage.trim()'))
  assert.equal(/\bmessage\.trim\(\)/.test(form), false, 'no copy of the raw field is sent anywhere')
  assert.equal((form.match(/message: sentMessageRef\.current \|\| expandedMessage\.trim\(\)/g) || []).length, 2, 'the retry’s presign and payment')
  assert.equal((form.match(/message: trimmedMessage,/g) || []).length, 4, 'the presign, the donor note, the show note and the queue')
  // Since the GIF picker (2026-12-06) the same memo appends the picked GIF's
  // line after the expansion (scripts/test-gif.mjs holds that half).
  assert.ok(form.includes('const expandedMessage = useMemo(() => wellFormed(withGif(mentionMapRef.current.expand(message), gif?.url)), [message, gif])'))
})
ok('mentions are expanded BEFORE the voice clip is composed', () => {
  const at = form.indexOf('let trimmedMessage = expandedMessage.trim()')
  const compose = form.indexOf('trimmedMessage = composeVoiceMessage(trimmedMessage, clipUrl)')
  const sent = form.indexOf('sentMessageRef.current = trimmedMessage')
  assert.ok(at > 0 && compose > at && sent > compose)
})
ok('the limit is measured on the expansion, and a pick that would not fit is declined', () => {
  assert.ok(form.includes('const messageLimit = SHOW_NOTE_MAX_MESSAGE'))
  // Measured with the picked GIF's line included (withGif), as everything
  // sent carries it, and the voice clip's line (sentLength) on the show form.
  assert.ok(form.includes('fitEdit(message, ta.value, messageLimit, (t) => sentLength(withGif(mentionMapRef.current.expand(t), gif?.url).trim()))'))
  assert.ok(form.includes('if (sentLength(withGif(expand(text), gif?.url).trim()) > messageLimit) {'))
  assert.ok(ext.includes('fitEdit(message, ta.value, MAX_MESSAGE_BYTES, (t) => boostagramBytes(withGif(mentionMapRef.current.expand(t), gif?.url)))'))
  assert.ok(ext.includes('if (boostagramBytes(withGif(expand(text), gif?.url)) > MAX_MESSAGE_BYTES) {'))
  // A pick is on trial until it fits, and only a kept one is registered.
  for (const [name, src] of [['show form', form], ['Podcast Boosts form', ext]]) {
    const pick = src.slice(src.indexOf('const onMentionPick = useCallback('), src.indexOf('function closeGifPicker()'))
    const trial = pick.indexOf('map.trial(profile)'), decline = pick.indexOf('No room for @'), commit = pick.indexOf('map.label(profile)')
    assert.ok(trial > 0 && decline > trial && commit > decline, name)
  }
  assert.ok(ext.includes('{boostagramBytes(expandedMessage)}/{MAX_MESSAGE_BYTES}'), 'the counter is the wire length, in bytes')
  // `maxLength` may stay as an outer bound, and only because the expansion is
  // never shorter than the field (held under "the map" above); the cap that
  // matters is the onChange check on the expansion.
  assert.equal(ext.includes('e.target.value.slice(0, MAX_MESSAGE_BYTES)'), false, 'the raw field is no longer what is capped')
})
ok('only the booster’s own note gets the mention `p` tags; the show note gets none', () => {
  const donor = form.slice(form.indexOf('buildEpisodeBoostShareTemplate({'), form.indexOf('signedKindOne = await signKindOneShareWithUser'))
  assert.ok(donor.includes('mentionPubkeys: mentionedPubkeys(trimmedMessage)'))
  const show = form.slice(form.indexOf('buildShowSiteNoteTemplate({'), form.indexOf('return signKindOneWithSite(template)'))
  assert.ok(show.length > 0 && !show.includes('mentionPubkeys'), 'the show key never tags a mention')
  const builder = read('login-widget/src/lib/boostagram.js')
  const fn = builder.slice(builder.indexOf('export function buildShowSiteNoteTemplate'), builder.indexOf('export const SHOW_SENDER_NAME_CHARS'))
  assert.equal(/\['p'/.test(fn), false)
})
ok('the Podcast Boosts form reads the expansion everywhere and tags on the donor route only', () => {
  // The message is fixed at the press (sentRef) from the expansion, and the
  // note, the presign, the payment and the repay all read that.
  assert.ok(ext.includes('sentRef.current = { message: expandedMessage.trim(), mentionPubkeys }'))
  assert.ok(ext.includes('const sentMessage = () => sentRef.current.message'))
  assert.ok(ext.includes('const sentMentions = () => sentRef.current.mentionPubkeys'), 'no fallback to the field')
  assert.equal((ext.match(/message: sentMessage\(\)/g) || []).length, 4, 'the note, the presign, the payment and the repay')
  assert.equal((ext.match(/message: expandedMessage\.trim\(\)/g) || []).length, 1, 'only the line that fixes it')
  assert.equal(/\bmessage\.trim\(\)/.test(ext), false)
  assert.ok(ext.includes("mentionPubkeys: noteRoute === 'donor' ? sentMentions() : []"))
  const presign = ext.slice(ext.indexOf('async function presignNote'), ext.indexOf('async function startPay'))
  assert.ok(presign.includes("if (noteRoute !== 'donor') return") && presign.includes('mentionPubkeys: sentMentions(),'))
  // And locked while the press runs: the field, the GIF button, its removal.
  assert.ok(ext.includes('onChange={onMessageChange} readOnly={paying}'))
  assert.equal((ext.match(/disabled=\{paying\}/g) || []).length, 5, 'the GIF button and its removal, both Boost-as buttons, the no-note box')
})
ok('the oracle’s allowlists still refuse `p` on every family', () => {
  const oracle = read('functions/api/sign-boost.js')
  for (const name of ['ALLOWED_TAGS', 'SHOW_ALLOWED_TAGS', 'DONATION_ALLOWED_TAGS']) {
    const m = oracle.match(new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`))
    assert.ok(m, name)
    assert.equal(/'p'|'P'/.test(m[1]), false, `${name} admits p`)
  }
})
ok('both forms hand the trigger their own map, so a made mention does not re-open the menu', () => {
  assert.ok(component.includes('mentionQueryAt(value, caret, { isPicked })'))
  for (const src of [form, ext]) {
    assert.ok(src.includes('isPicked={isMentionPicked}'))
    assert.ok(src.includes('const isMentionPicked = useCallback((label) => mentionMapRef.current.has(label), [])'))
  }
})
ok('a spaced query goes to Primal spaceless and wider, and is narrowed here', () => {
  const fn = shared.slice(shared.indexOf('export async function searchUsers'), shared.indexOf('const squash'))
  assert.ok(fn.includes("query: spaced ? q.replace(/\\s+/g, '') : q"), 'Primal answers a spaced query with nothing (measured 2026-10-03)')
  assert.ok(fn.includes('Math.max(limit, SPACED_FETCH_LIMIT)'))
  assert.ok(fn.includes('rows.filter((r) => matchesSpacedQuery(r, q))'))
})
ok('the shared module is imported from the one file and imports nothing', () => {
  for (const src of [component, form, ext]) assert.ok(src.includes("from '../../../assets/js/mention-search.js'"))
  for (const f of ['boostagram.js', 'externalBoostagram.js', 'voiceMessage.js']) {
    assert.match(read(`login-widget/src/lib/${f}`), /import \{ sliceOutsideMentions(, [A-Za-z, ]+)? \} from '\.\.\/\.\.\/\.\.\/assets\/js\/mention-search\.js'/, f)
  }
  assert.equal(/^\s*import\s/m.test(shared), false, 'mention-search.js imports nothing')
  assert.equal(shared.includes('emoticonAt'), false, 'the smiley swap was not asked for here')
})
ok('the built widget carries the menu', () => {
  // Not `user_search`: the meetup search (primalSearch.js) already sends it.
  const bundle = read('assets/widgets/login-widget.js')
  assert.ok(bundle.includes('People to mention') && bundle.includes('Primal connect timed out'),
    'rebuild the widget: cd login-widget && npm run build')
})

// ── Counting the message (Reed, 2026-12-06) ─────────────────────────────────
// The show and episode form counts everything sent against the show note's
// 1,500; a keysend boostagram counts UTF-8 bytes, the onion's unit.
const GIF_URL = `https://gifs.nostr.build/${'cd'.repeat(32)}.gif`
ok('the show form counts words, mentions, the GIF and the clip against 1,500', () => {
  assert.equal(SHOW_NOTE_MAX_MESSAGE, 1500)
  assert.ok(form.includes('const messageLimit = SHOW_NOTE_MAX_MESSAGE'))
  assert.equal(/MESSAGE_MAX_CHARS|10_000/.test(form), false, 'the 10,000 is gone')
  assert.ok(form.includes('(body) => body.length + (hasClip ? (body.trim() ? 1 : 0) + VOICE_URL_LENGTH : 0)'))
  assert.ok(form.includes('const usedChars = sentLength(expandedMessage.trim())'))
  assert.ok(form.includes('{usedChars.toLocaleString(\'en-US\')}/{messageLimit.toLocaleString(\'en-US\')}'), 'the counter')
  assert.ok(form.includes('const whole = sentLength(withGif(words, picked.url).trim())'), 'a GIF pick counts the clip too')
  assert.ok(form.includes("useEffect(() => { setMentionNotice('') }, [hasClip])"), 'a clip change clears a stale notice')
  // sentLength is composeVoiceMessage's arithmetic: the body, a line break
  // when there is one, the clip's 95.
  for (const body of ['', 'hi', withGifLine('hi'), withGifLine('')]) {
    const n = body.length + (body.trim() ? 1 : 0) + VOICE_URL_LENGTH
    assert.equal(composeVoiceMessage(body, CLIP).length, n, JSON.stringify(body))
  }
  // Reed's example: a mention, a GIF and a voice clip are 259 before a word.
  const bare = `${URI_A}\n${GIF_URL}`
  assert.equal(bare.length + 1 + VOICE_URL_LENGTH, 259)
  // At exactly the limit nothing is cut; the show note carries it whole.
  const words = 'w'.repeat(1500 - 1 - GIF_URL.length - 1 - VOICE_URL_LENGTH)
  const sent = composeVoiceMessage(`${words}\n${GIF_URL}`, CLIP)
  assert.equal(sent.length, 1500)
  assert.ok(sent.startsWith(words) && sent.endsWith(`${GIF_URL}\n${CLIP}`))
  // Over it (a clip attached to words already near the limit) the form says so.
  assert.ok(form.includes('the end of your words will be cut to make room for the voice message'))
})
function withGifLine(words) { return words ? `${words}\n${GIF_URL}` : GIF_URL }
ok('a byte cut never passes its budget, never splits an emoji, keeps a mention or a link whole', () => {
  assert.equal(utf8Bytes('🧡'), 4)
  assert.equal(utf8Bytes('é'), 2)
  for (const unit of ['🧡', 'é', '漢', 'a']) {
    for (let max = 0; max <= 40; max++) {
      const cut = sliceOutsideMentions(unit.repeat(30), max, { bytes: true })
      assert.ok(utf8Bytes(cut) <= max && wellFormed(cut) === cut, `${unit} ${max}`)
      assert.ok(cut === unit.repeat(30) || utf8Bytes(cut) > max - utf8Bytes(unit), `${unit} ${max}: the longest start that fits`)
    }
  }
  for (let pad = 0; pad <= 80; pad++) {
    const msg = `${'🧡'.repeat(pad)} ${URI_A} and https://example.com/${'x'.repeat(30)} end`
    const cut = sliceOutsideMentions(msg, 200, { bytes: true })
    assert.ok(utf8Bytes(cut) <= 200 && wellFormed(cut) === cut, `pad=${pad}`)
    assert.ok(!/nostr:npub1\S*$/.test(cut) || cut.includes(URI_A), `pad=${pad}: whole mention or none`)
    assert.ok(!/https:\/\/\S*$/.test(cut) || cut.includes(`https://example.com/${'x'.repeat(30)}`), `pad=${pad}: whole link or none`)
  }
  // The trailing links are kept whole and the words, counted in bytes, yield.
  const k = sliceKeepingLinks(`${'🧡'.repeat(100)}\n${GIF_URL}\n${CLIP}`, 300, { bytes: true })
  assert.ok(k.endsWith(`${GIF_URL}\n${CLIP}`) && utf8Bytes(k) <= 300 && wellFormed(k) === k)
  // Plain ASCII is counted exactly as before.
  assert.equal(sliceKeepingLinks('a'.repeat(300), 200, { bytes: true }), sliceKeepingLinks('a'.repeat(300), 200))
})
ok('the keysend boostagram carries at most its byte budget', () => {
  assert.equal(MAX_MESSAGE_BYTES, 200)
  assert.equal(SHOW_KEYSEND_MESSAGE_BYTES, 300)
  // 200 emoji used to ride as 400 bytes (200 UTF-16 units).
  const b = buildBoostagram({ legMsats: 1000, totalMsats: 1000, message: '🧡'.repeat(200) })
  assert.ok(utf8Bytes(b.message) <= MAX_MESSAGE_BYTES && wellFormed(b.message) === b.message)
  const g = buildBoostagram({ legMsats: 1000, totalMsats: 1000, message: `${'🧡'.repeat(200)}\n${GIF_URL}\n${CLIP}`, messageBytes: SHOW_KEYSEND_MESSAGE_BYTES })
  assert.ok(utf8Bytes(g.message) <= 300 && g.message.endsWith(`${GIF_URL}\n${CLIP}`), 'a guest gets the GIF and the clip')
  // The show form's guest leg asks for 300 (180 on a song boost, whose record
  // carries the song's guids; test-song-boost.mjs); the Podcast Boosts legs take 200.
  const legs = read('login-widget/src/lib/payAllLegs.js')
  assert.ok(legs.includes('messageBytes: episodeMeta?.song ? SONG_KEYSEND_MESSAGE_BYTES : SHOW_KEYSEND_MESSAGE_BYTES,'))
  assert.equal(read('login-widget/src/lib/externalBoost.js').includes('messageBytes'), false)
})
ok('the show form\'s guest record with 300 bytes of message fits a five-hop onion', () => {
  // OnlyBoosts' budget: 1,300 bytes, 55 per intermediate hop, 97 for the
  // final hop's own records, so 983 at five hops for the boostagram record
  // (its type and length take a few more; 8 are allowed here).
  const ROOM = 1300 - 4 * 55 - 97
  const rec = buildBoostagram({
    legMsats: 4_999_999_000, totalMsats: 5_000_000_000,
    message: `${'🧡'.repeat(200)}\n${GIF_URL}\n${CLIP}`,
    senderName: '🧡'.repeat(20),
    showTitle: 'Local Bitcoiners',
    // The feed's longest title on 2026-12-06 is 77 bytes; this is 120.
    episodeTitle: 'x'.repeat(120),
    podcastGuid: '56fbb1aa-da79-5e4b-bebc-3b934ab8914c',
    itemGuid: '00000000-0000-0000-0000-000000000000',
    url: 'https://localbitcoiners.com/ep100',
    recipientName: 'spencer@pay.bowlafterbowl.com',
    boostUuid: SESSION,
    messageBytes: SHOW_KEYSEND_MESSAGE_BYTES,
  })
  const bytes = utf8Bytes(JSON.stringify(rec))
  assert.ok(bytes + 8 <= ROOM, `${bytes} bytes against ${ROOM}`)
  // The Coordinator's shapes (2026-12-06): escapes cost 2 or 6 in the JSON,
  // and a name is bounded however it was typed or whatever the profile says.
  const tail = `\n${GIF_URL}\n${CLIP}`
  for (const [label, message, senderName] of [
    ['quotes', '"great show" '.repeat(40) + tail, '★'.repeat(40)],
    ['80 short lines', 'ok\n'.repeat(80) + tail, 'x'.repeat(40)],
    ['all quotes', '"'.repeat(400), '🧡'.repeat(20)],
    ['control characters', '\u0001\t\\'.repeat(100) + tail, '"'.repeat(200)],
    ['a profile name of 500', 'gm' + tail, 'n'.repeat(500)],
  ]) {
    const r = buildBoostagram({
      legMsats: 4_999_999_000, totalMsats: 5_000_000_000, message, senderName,
      showTitle: 'Local Bitcoiners', episodeTitle: 'x'.repeat(120),
      podcastGuid: '56fbb1aa-da79-5e4b-bebc-3b934ab8914c', itemGuid: '00000000-0000-0000-0000-000000000000',
      url: 'https://localbitcoiners.com/ep100', recipientName: 'spencer@pay.bowlafterbowl.com', boostUuid: SESSION,
      messageBytes: SHOW_KEYSEND_MESSAGE_BYTES,
    })
    const n = utf8Bytes(JSON.stringify(r))
    assert.ok(n + 8 <= ROOM, `${label}: ${n} bytes against ${ROOM}`)
    assert.ok(boostagramBytes(r.message) <= SHOW_KEYSEND_MESSAGE_BYTES, label)
    assert.ok(boostagramBytes(r.sender_name) <= MAX_SENDER_NAME_BYTES, label)
    assert.ok(wellFormed(r.message) === r.message && wellFormed(r.sender_name) === r.sender_name, label)
  }
})
ok('boostagramBytes is the record’s own count, and a cut by it holds under 20,000 random mixes', () => {
  assert.equal(boostagramBytes('a\nb"c'), 7)
  assert.equal(boostagramBytes('\u0001'), 6)
  assert.equal(boostagramBytes('🧡é漢'), 4 + 2 + 3)
  assert.equal(sliceBytes('★'.repeat(40), 80), '★'.repeat(26))
  const parts = ['a', 'é', '漢', '🧡', '👍🏽', 'e\u0301', '"', '\\', '\n', '\t', '\u0001', ' ', URI_A, ` ${URI_A} `, 'https://example.com/x?q=1', `\n${GIF_URL}`]
  let seed = 7
  const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
  for (let i = 0; i < 20000; i++) {
    let msg = ''
    const k = 1 + rand(60)
    for (let j = 0; j < k; j++) msg += parts[rand(parts.length)]
    if (rand(3) === 0) msg += `\n${CLIP}`
    const max = rand(320)
    for (const cut of [sliceOutsideMentions(msg, max, { bytes: true }), sliceKeepingLinks(msg, max, { bytes: true })]) {
      assert.ok(boostagramBytes(cut) <= max, `over: ${JSON.stringify(msg)} ${max}`)
      assert.equal(wellFormed(cut), cut, 'half a pair')
      assert.ok(!/nostr:npub1[02-9ac-hj-np-z]*$/.test(cut) || cut.endsWith(URI_A), 'half an npub')
    }
  }
})
ok('the Podcast Boosts form counts bytes everywhere it cuts', () => {
  const c = buildLnurlComment({ descriptorUrl: '', message: '🧡'.repeat(200), commentAllowed: 5000 })
  assert.ok(utf8Bytes(c) <= MAX_MESSAGE_BYTES && wellFormed(c) === c)
  const lib = read('login-widget/src/lib/externalBoostagram.js')
  assert.equal((lib.match(/const said = sliceOutsideMentions\(msg, MAX_MESSAGE_BYTES, \{ bytes: true \}\)/g) || []).length, 2, 'both notes')
  assert.ok(ext.includes('const whole = boostagramBytes(withGif(words, picked.url))'))
  assert.equal(/utf8Bytes/.test(ext), false, 'the form counts as the record carries it')
  assert.equal(/MAX_MESSAGE_CHARS/.test(ext + lib), false)
})

console.log(`\n${passed} checks passed`)
