#!/usr/bin/env node
/* Tests the GIF in a boost (2026-12-06): OnlyBoosts' picker and its rules
 * (their d571c5a1, ob-v275), ported with this site's own placement of the
 * link. The rules worth protecting:
 *
 *   - THE GIF IS A LINE OF THE MESSAGE, NOT A FIELD BESIDE IT. Words (with
 *     every @mention already `nostr:npub1…`), then the GIF's link on its own
 *     line, then the voice clip's link last. That one string reaches the
 *     keysend TLV, the LNURL comment, the 30078 receipts, the show note, the
 *     booster's own note and the bots' standalone, so the show note stays
 *     byte-identical with the bots' for the same message.
 *   - NO `imeta` ANYWHERE, and the oracle's allowlists did not change: a
 *     client and our cards draw a bare .gif link inline.
 *   - NO CUT LANDS INSIDE THE GIF'S LINK (nor inside an npub): the voice
 *     clip's room, the TLV's 200, an LNURL `commentAllowed`, the show note's
 *     1500. A link is kept whole or dropped whole; with a clip it is the
 *     words that yield.
 *   - On the Podcast Boosts note the link sits on its own line under the
 *     quoted words, outside the quotation marks (OnlyBoosts' layout).
 *   - nostr.build's terms: no key and no Authorization header from the page,
 *     the "GIFs from nostr.build" link stays in the picker, and their grid
 *     module is vendored byte for byte.
 *
 * Run: node scripts/test-gif.mjs   (the last check needs the built widget)
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { GIF_URL_RE, isGifUrl, withGif, splitGif, pickedGif } from '../login-widget/src/lib/gif.js'
import { sliceOutsideMentions, pubkeyFromNpub, boostagramBytes } from '../assets/js/mention-search.js'
import {
  buildExternalNoteTemplate, buildDonationNoteTemplate, buildBoostagram, buildLnurlComment, MAX_MESSAGE_BYTES,
} from '../login-widget/src/lib/externalBoostagram.js'
import {
  buildShowSiteNoteTemplate, buildEpisodeBoostShareTemplate, SHOW_NOTE_MAX_MESSAGE,
} from '../login-widget/src/lib/boostagram.js'
import { composeVoiceMessage, VOICE_TEXT_MAX } from '../login-widget/src/lib/voiceMessage.js'
import { validateBoostTemplate, validateDonationTemplate, validateShowBoostTemplate } from '../functions/api/sign-boost.js'
import { mediaKindOf, stripBoilerplate } from '../assets/js/note-media.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (f) => readFileSync(join(ROOT, f), 'utf8')
let passed = 0
function ok(label, fn) { fn(); passed++; console.log(`  ✓ ${label}`) }
const now = () => Math.floor(Date.now() / 1000)

// A search result as the API returned it on 2026-11-12 (OnlyBoosts' fixture),
// less the fields nothing here reads.
const GIF_ID = '7dc051d7361c238f30954c360077e1357e716b52070a753ce9829f385729ce19.gif'
const GIF_ITEM = {
  id: GIF_ID,
  url: `https://gifs.nostr.build/${GIF_ID}`,
  width: 450, height: 244, frames: 25, duration: 2.5, bytes: 1021553, format: 'gif',
  title: 'The Mask thanking you repeatedly',
  mp4: `https://gifs.nostr.build/mp4/orig/${GIF_ID}`,
  previews: {
    w240: { width: 240, height: 130, animated: `https://gifs.nostr.build/anim/w240/${GIF_ID}`, still: `https://gifs.nostr.build/still/w240/${GIF_ID}` },
  },
}
const GIF = pickedGif(GIF_ITEM)
const A_NPUB = 'npub1nmd7u4f5ewsjn6wp4zd9pc4jnadtmluanfhm2g0xryrdga7e7xxq0as4ck'
const URI_A = `nostr:${A_NPUB}`
const CLIP = `https://blossom.primal.net/${'ab'.repeat(32)}.mp3`
const SESSION = '7d0f1a52-3c43-4b0e-9a55-1d1b2f0c9e11'
const EPISODE = { number: 106, title: 'Local Bitcoiners • Ep 106 w/Someone: Somewhere', guid: 'abc-123' }
const PAGE = 'https://localbitcoiners.com'
const showNote = (message, over = {}) => buildShowSiteNoteTemplate({
  paidSats: 2100, intendedSats: 2100, legsFailed: 0, message, senderName: '',
  episode: EPISODE, pageUrl: PAGE, boostSession: SESSION, ...over,
})
const extNote = (message, over = {}) => buildExternalNoteTemplate({
  paidSats: 100, legsPaid: 1, legsTotal: 1, message, showTitle: 'Show', episodeTitle: 'Ep', podcastGuid: 'g', ...over,
})
const imetaOf = (t) => t.tags.filter((tag) => tag[0] === 'imeta')

/** No person URI in `text` that fails to decode, and no last word that is
 *  the front of one. */
function hasBrokenMention(text) {
  for (const m of String(text).matchAll(/nostr:((?:npub|nprofile)1[0-9a-z]*)/gi)) {
    if (!pubkeyFromNpub(m[1])) return true
  }
  const last = String(text).split(/\s/).pop().toLowerCase()
  return last.length > 0 && ['nostr:npub1', 'nostr:nprofile1'].some((u) => u.startsWith(last))
}
/** The GIF's link is in `text` whole, or nothing of it is: no `gifs.nostr.build`
 *  outside the whole link, and no last word that is the front of it ("ht",
 *  "https:/", …; a lone "h" is any word's first letter). */
function gifWholeOrAbsent(text) {
  const s = String(text)
  if (s.includes(GIF.url)) return s.split(GIF.url).join('').includes('gifs.nostr.build') === false
  const last = s.split(/\s/).pop()
  return !s.includes('gifs.nostr.build') && !(last.length >= 2 && GIF.url.startsWith(last))
}

console.log('\nthe link and the message (gif.js, OnlyBoosts’ rules):')
ok('the message and its GIF are one string, and split back apart', () => {
  assert.equal(withGif('  hello  ', GIF.url), `hello\n${GIF.url}`)
  assert.equal(withGif('', GIF.url), GIF.url)
  assert.equal(withGif('hello', ''), 'hello')
  assert.equal(withGif('hello', 'https://example.com/a.gif'), 'hello', 'only a link from the GIF library is appended')
  assert.deepEqual(splitGif(`hello\n${GIF.url}`), { text: 'hello', gifUrl: GIF.url })
  assert.deepEqual(splitGif(GIF.url), { text: '', gifUrl: GIF.url })
  assert.deepEqual(splitGif(`two\nlines\n${GIF.url}`), { text: 'two\nlines', gifUrl: GIF.url })
  // Not the last line, or not the whole of it: it is ordinary text.
  assert.deepEqual(splitGif(`${GIF.url}\nhello`), { text: `${GIF.url}\nhello`, gifUrl: '' })
  assert.deepEqual(splitGif(`see ${GIF.url}`), { text: `see ${GIF.url}`, gifUrl: '' })
})
ok('a preview or a video address is never taken for the GIF', () => {
  for (const u of [GIF_ITEM.mp4, GIF_ITEM.previews.w240.animated, GIF_ITEM.previews.w240.still,
    `http://gifs.nostr.build/${GIF_ID}`, `https://gifs.nostr.build.evil.example/${GIF_ID}`,
    `https://gifs.nostr.build/${GIF_ID}?x=1`, `https://gifs.nostr.build/${GIF_ID}#x`, 'https://gifs.nostr.build/a.png']) {
    assert.equal(isGifUrl(u), false, u)
    assert.equal(pickedGif({ ...GIF_ITEM, url: u }), null, u)
  }
  assert.equal(isGifUrl(GIF.url), true)
  assert.equal(isGifUrl(GIF.url.replace(/\.gif$/, '.webp')), true)
  assert.equal(GIF_URL_RE.test(GIF.url), true)
})
ok('the picked item keeps the link and the small preview', () => {
  assert.deepEqual(GIF, {
    url: GIF_ITEM.url, width: 450, height: 244, format: 'gif', title: 'The Mask thanking you repeatedly',
    animated: GIF_ITEM.previews.w240.animated, still: GIF_ITEM.previews.w240.still,
  })
  // 93 characters, the common case OnlyBoosts measured.
  assert.equal(GIF.url.length, 93)
})

console.log('\nthe order: words, GIF, voice clip:')
ok('the composed message is the words, then the GIF’s line, then the clip’s', () => {
  assert.equal(composeVoiceMessage(withGif('Great episode!', GIF.url), CLIP), `Great episode!\n${GIF.url}\n${CLIP}`)
  assert.equal(composeVoiceMessage(withGif('', GIF.url), CLIP), `${GIF.url}\n${CLIP}`)
  assert.equal(composeVoiceMessage(withGif(`hi ${URI_A}`, GIF.url), CLIP), `hi ${URI_A}\n${GIF.url}\n${CLIP}`)
  assert.equal(composeVoiceMessage(withGif('no clip', GIF.url), ''), `no clip\n${GIF.url}`)
})
ok('with a clip it is the WORDS that yield: the GIF and the clip stay whole, at any length', () => {
  const tail = `\n${GIF.url}\n${CLIP}`
  const room = SHOW_NOTE_MAX_MESSAGE - tail.length
  for (let pad = room - URI_A.length - 3; pad <= room + 3; pad++) {
    const out = composeVoiceMessage(withGif(`${'x'.repeat(pad)} ${URI_A} tail`, GIF.url), CLIP)
    assert.ok(out.endsWith(tail), `pad=${pad}`)
    assert.ok(out.length <= SHOW_NOTE_MAX_MESSAGE, `pad=${pad}`)
    const words = out.slice(0, -tail.length)
    assert.equal(hasBrokenMention(words), false, `pad=${pad}: …${words.slice(-30)}`)
  }
  // A text far over the limit still ends on both links.
  const long = composeVoiceMessage(withGif('Loved it. '.repeat(400), GIF.url), CLIP)
  assert.ok(long.endsWith(tail) && long.length <= SHOW_NOTE_MAX_MESSAGE)
})
ok('the field’s limit with a clip counts the GIF, so a composed text at the limit is never cut', () => {
  const words = 'y'.repeat(VOICE_TEXT_MAX - GIF.url.length - 1)
  const field = withGif(words, GIF.url)
  assert.equal(field.length, VOICE_TEXT_MAX)
  assert.equal(composeVoiceMessage(field, CLIP), `${field}\n${CLIP}`)
  assert.equal(composeVoiceMessage(field, CLIP).length, SHOW_NOTE_MAX_MESSAGE)
})

console.log('\nno cut lands inside the GIF’s link or an npub:')
ok('sliceOutsideMentions keeps a link whole or drops it, at every length', () => {
  const text = `hello ${URI_A} words\n${GIF.url}`
  const at = text.indexOf(GIF.url)
  for (let n = 0; n <= text.length + 1; n++) {
    const cut = sliceOutsideMentions(text, n)
    assert.ok(cut.length <= n, `n=${n}`)
    assert.ok(text.startsWith(cut), `n=${n}: a prefix`)
    assert.equal(hasBrokenMention(cut), false, `n=${n}: ${cut}`)
    assert.ok(gifWholeOrAbsent(cut), `n=${n}: …${cut.slice(-20)}`)
    if (n > at && n < at + GIF.url.length) assert.equal(cut, `hello ${URI_A} words`, `n=${n}`)
  }
  assert.equal(sliceOutsideMentions(text, text.length), text, 'a link ending exactly at the limit is kept')
  // A cut that lands outside any link is still a plain cut.
  assert.equal(sliceOutsideMentions('hello world', 5), 'hello')
  assert.equal(sliceOutsideMentions(`${GIF.url} and more`, GIF.url.length + 4), `${GIF.url} and`)
  assert.equal(sliceOutsideMentions('hello', 0), '')
  assert.equal(sliceOutsideMentions(GIF.url, 50), '')
})
ok('the keysend boostagram’s 200 carries the GIF whole or not at all', () => {
  for (let pad = MAX_MESSAGE_BYTES - GIF.url.length - 3; pad <= MAX_MESSAGE_BYTES + 2; pad++) {
    const b = buildBoostagram({ legMsats: 1000, totalMsats: 1000, message: withGif('y'.repeat(pad), GIF.url) })
    assert.ok(boostagramBytes(b.message) <= MAX_MESSAGE_BYTES, `pad=${pad}`)
    assert.ok(gifWholeOrAbsent(b.message), `pad=${pad}`)
  }
  // Words and a GIF inside the Podcast Boosts form's 200 ride whole; the line
  // break between them is 2 in the record's JSON.
  const fits = withGif('w'.repeat(MAX_MESSAGE_BYTES - GIF.url.length - 2), GIF.url)
  assert.equal(boostagramBytes(fits), MAX_MESSAGE_BYTES)
  assert.equal(buildBoostagram({ legMsats: 1, totalMsats: 1, message: fits }).message, fits)
})
ok('the Lightning comment carries the GIF whole or not at all, and the words yield to it', () => {
  const msg = withGif('great episode', GIF.url)
  assert.equal(buildLnurlComment({ descriptorUrl: '', message: msg, commentAllowed: 255 }), msg)
  // 13 characters of words, a line break, 93 of link: 107. Short of that,
  // the WORDS are cut and the link kept (the Coordinator's review,
  // 2026-12-06); only a limit shorter than the link itself drops it.
  assert.equal(msg.length, 107)
  assert.equal(buildLnurlComment({ descriptorUrl: '', message: msg, commentAllowed: 107 }), msg)
  assert.equal(buildLnurlComment({ descriptorUrl: '', message: msg, commentAllowed: 106 }), `great episod\n${GIF.url}`)
  assert.equal(buildLnurlComment({ descriptorUrl: '', message: msg, commentAllowed: 94 }), GIF.url)
  assert.equal(buildLnurlComment({ descriptorUrl: '', message: msg, commentAllowed: 20 }), 'great episode')
  assert.equal(buildLnurlComment({ descriptorUrl: '', message: GIF.url, commentAllowed: 50 }), '')
  // Beside the receipt link: the receipt first, then the GIF, then the words.
  const box = 'https://boostbox.example/b/1'
  const full = buildLnurlComment({ descriptorUrl: box, message: msg, commentAllowed: 255 })
  assert.ok(full.endsWith(` ${msg}`))
  const tight = buildLnurlComment({ descriptorUrl: box, message: msg, commentAllowed: full.length - 1 })
  assert.equal(tight, full.replace(`great episode\n`, `great episod\n`))
  const none = buildLnurlComment({ descriptorUrl: box, message: GIF.url, commentAllowed: 60 })
  assert.equal(none.includes('gifs.nostr.build'), false)
  assert.equal(none.endsWith(' '), false)
  for (let allowed = 1; allowed <= 160; allowed++) {
    for (const descriptorUrl of ['', box]) {
      const c = buildLnurlComment({ descriptorUrl, message: withGif(`ty ${URI_A}`, GIF.url), commentAllowed: allowed })
      assert.ok(c.length <= allowed && gifWholeOrAbsent(c) && !hasBrokenMention(c), `allowed=${allowed}: ${c}`)
    }
  }
})
ok('the show note’s 1500 carries the GIF whole or not at all', () => {
  for (let pad = SHOW_NOTE_MAX_MESSAGE - GIF.url.length - 3; pad <= SHOW_NOTE_MAX_MESSAGE + 2; pad++) {
    const tpl = showNote(withGif('w'.repeat(pad), GIF.url))
    const body = tpl.content.slice(tpl.content.indexOf('💬 '), tpl.content.indexOf('\n🎙️'))
    assert.ok(gifWholeOrAbsent(body), `pad=${pad}`)
    validateShowBoostTemplate({ ...tpl, created_at: now() })
  }
})

console.log('\nthe show’s notes (the show and episode form):')
ok('the show note prints the GIF on its own line under the 💬 line, and the oracle signs it', () => {
  const tpl = showNote(withGif(`great episode ${URI_A}`, GIF.url))
  const lines = tpl.content.split('\n')
  const at = lines.indexOf(`💬 great episode ${URI_A}`)
  assert.notEqual(at, -1)
  assert.equal(lines[at + 1], GIF.url)
  assert.ok(lines[at + 2].startsWith('🎙️ '))
  assert.deepEqual(imetaOf(tpl), [])
  const signed = validateShowBoostTemplate({ ...tpl, created_at: now() })
  assert.equal(signed.content, tpl.content)
  assert.deepEqual(signed.tags, tpl.tags)
})
ok('a GIF with no words is the 💬 line itself, as the bots print the same message', () => {
  const tpl = showNote(withGif('', GIF.url))
  assert.ok(tpl.content.split('\n').includes(`💬 ${GIF.url}`))
  validateShowBoostTemplate({ ...tpl, created_at: now() })
})
ok('words, GIF and voice clip: three lines in that order, and still signed', () => {
  const tpl = showNote(composeVoiceMessage(withGif('we have been talking about this one 👀', GIF.url), CLIP), { senderName: 'Sam' })
  assert.ok(tpl.content.includes(`💬 we have been talking about this one 👀\n${GIF.url}\n${CLIP}\n🎙️ `))
  assert.deepEqual(imetaOf(tpl), [])
  validateShowBoostTemplate({ ...tpl, created_at: now() })
})
ok('the booster’s own note carries the same lines and no imeta', () => {
  const message = composeVoiceMessage(withGif('Hi Reed and Rev', GIF.url), CLIP)
  const tpl = buildEpisodeBoostShareTemplate({ amountSats: 1000, message, episode: EPISODE, pageUrl: PAGE, boostSession: SESSION })
  assert.ok(tpl.content.includes(`\nHi Reed and Rev\n${GIF.url}\n${CLIP}\n`))
  assert.deepEqual(imetaOf(tpl), [])
})

console.log('\nthe Podcast Boosts notes (OnlyBoosts’ layout, no imeta):')
ok('the note carries the GIF under the quoted words, outside the quotation marks', () => {
  const t = extNote(withGif('great episode', GIF.url))
  const lines = t.content.split('\n')
  const at = lines.indexOf('💬 "great episode"')
  assert.notEqual(at, -1)
  assert.equal(lines[at + 1], GIF.url)
  assert.equal(lines[at + 2], '', 'and a blank line still parts the message from the show')
  assert.equal(t.content.split(GIF.url).length, 2, 'once')
  assert.equal(t.content.includes(`${GIF.url}"`), false)
  assert.deepEqual(imetaOf(t), [])
  const v = validateBoostTemplate(t)
  assert.deepEqual(v.tags, t.tags)
  assert.equal(v.content, t.content)
})
ok('a GIF with no words is a note with the link and no empty quotation', () => {
  const t = extNote(withGif('', GIF.url))
  assert.equal(t.content.includes('💬'), false)
  assert.ok(t.content.split('\n').includes(GIF.url))
  validateBoostTemplate(t)
})
ok('a WebP rides the same way', () => {
  const url = GIF.url.replace(/\.gif$/, '.webp')
  const t = extNote(withGif('hi', url))
  assert.ok(t.content.includes(`💬 "hi"\n${url}\n`))
  validateBoostTemplate(t)
})
ok('a donation carries the GIF the same way, and validates', () => {
  const t = buildDonationNoteTemplate({ paidSats: 2100, message: withGif('thanks', GIF.url) })
  const lines = t.content.split('\n')
  assert.equal(lines[lines.indexOf('💬 "thanks"') + 1], GIF.url)
  assert.deepEqual(imetaOf(t), [])
  const v = validateDonationTemplate(t)
  assert.deepEqual(v.tags, t.tags)
})
ok('a message without a GIF is exactly what it was', () => {
  const t = extNote('just words')
  assert.ok(t.content.includes('💬 "just words"\n\n🎙️ Show • Ep'))
})

console.log('\nno imeta, and the oracle unchanged:')
ok('no builder writes an imeta tag, and no oracle allowlist admits one', () => {
  for (const f of ['boostagram.js', 'externalBoostagram.js', 'gif.js', 'voiceMessage.js']) {
    assert.equal(/\[\s*'imeta'/.test(read(`login-widget/src/lib/${f}`)), false, f)
  }
  const oracle = read('functions/api/sign-boost.js')
  for (const name of ['ALLOWED_TAGS', 'SHOW_ALLOWED_TAGS', 'DONATION_ALLOWED_TAGS']) {
    const m = oracle.match(new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`))
    assert.ok(m, name)
    assert.equal(m[1].includes('imeta'), false, name)
  }
  const t = extNote(withGif('x', GIF.url))
  assert.throws(() => validateBoostTemplate({ ...t, tags: [...t.tags, ['imeta', `url ${GIF.url}`, 'm image/gif', 'dim 450x244']] }), /unsupported tag/)
})

console.log('\nthe cards draw it:')
ok('a GIF line is an image to the boost cards, and app boilerplate stripping leaves it', () => {
  assert.equal(mediaKindOf(GIF.url), 'image')
  assert.equal(mediaKindOf(GIF.url.replace(/\.gif$/, '.webp')), 'image')
  const shown = `great episode\n${GIF.url}`
  assert.equal(stripBoilerplate(shown), shown)
  const note = showNote(withGif('great episode', GIF.url)).content
  assert.ok(stripBoilerplate(note).includes(`\n${GIF.url}\n`))
})

console.log('\nwiring, by text scan:')
const form = read('login-widget/src/components/MultiLegBoostForm.jsx')
const ext = read('login-widget/src/components/ExternalBoostModal.jsx')
const picker = read('login-widget/src/components/GifPicker.jsx')
const show = read('login-widget/src/components/BoostModal.jsx')
const ep = read('login-widget/src/components/EpisodeBoostModal.jsx')
ok('nostr.build’s grid is vendored byte for byte under its header', () => {
  const src = read('login-widget/src/lib/gifGrid.js')
  assert.ok(src.startsWith('// VENDORED from https://gifs.nostr.build/developers/grid on 2026-11-12'))
  // OnlyBoosts' copy (onlyboosts-web login-widget/src/lib/gifGrid.js). Replace
  // the file with a newer copy of theirs, never edit it, and update this.
  assert.equal(createHash('sha256').update(src).digest('hex'), 'e69cd3888c7f42281ee47781d75e02959cbcc9dae96b5167e6a8a87cb70e0738')
})
ok('the picker sends no key and no header, and names nostr.build', () => {
  for (const [name, src] of [['GifPicker.jsx', picker], ['gif.js', read('login-widget/src/lib/gif.js')]]) {
    assert.equal(/authorization|api[_-]?key|headers\s*:/i.test(src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')), false, name)
  }
  assert.equal(/\binit\s*:/.test(picker), false, 'no fetch options reach the grid')
  assert.ok(picker.includes('GIFs from <a href="https://nostr.build"'), 'the attribution is a condition of use')
})
ok('the grid’s class is in the React className, not left to the module', () => {
  assert.ok(picker.includes('className={`gif-grid '))
})
ok('both forms put the GIF in the one message, measure it, and decline what does not fit', () => {
  for (const [name, src] of [['MultiLegBoostForm', form], ['ExternalBoostModal', ext]]) {
    assert.ok(src.includes('const expandedMessage = useMemo(() => wellFormed(withGif(mentionMapRef.current.expand(message), gif?.url)), [message, gif])'), name)
    assert.ok(src.includes('No room for that GIF: its link takes'), name)
    assert.ok(src.includes("import { withGif } from '../lib/gif.js'"), name)
    assert.equal(src.includes('gifImetaTag'), false, name)
  }
  // The voice clip is composed after, from the message that already holds the GIF.
  assert.ok(form.indexOf('let trimmedMessage = expandedMessage.trim()') < form.indexOf('trimmedMessage = composeVoiceMessage(trimmedMessage, clipUrl)'))
})
ok('the picker lies over the card, and the card’s header and body are inert under it', () => {
  assert.ok(form.includes('createPortal(<GifPicker onPick={onGifPick} onClose={closeGifPicker} />, overlayHost)'))
  assert.ok(form.includes("const pickingGif = allowGif && !!overlayHost && gifOpen && phase === 'form'"))
  for (const [name, src] of [['BoostModal', show], ['EpisodeBoostModal', ep]]) {
    assert.ok(src.includes('ref={setCard}'), name)
    assert.equal((src.match(/<div inert=\{inert\}/g) || []).length, 2, `${name}: the header and the body`)
    assert.ok(src.includes('overlayHost={card}') && src.includes('onOverlayChange={setOverlayOpen}'), name)
  }
  assert.ok(show.includes('allowGif={!feature}'), 'the Feature boost has no GIF, as it has no voice message')
  assert.ok(/\ballowGif\n/.test(ep))
  assert.equal((ext.match(/<div inert=\{pickingGif \? '' : undefined\}/g) || []).length, 2)
  assert.ok(ext.includes('{pickingGif && <GifPicker onPick={onGifPick} onClose={closeGifPicker} />}'))
})
ok('a widget modal steps the sticky nav under its scrim', () => {
  const lock = read('login-widget/src/lib/scrollLock.js')
  assert.ok(lock.includes("document.documentElement.setAttribute('data-lb-modal-open', '')"))
  assert.ok(lock.includes("document.documentElement.removeAttribute('data-lb-modal-open')"))
  const nav = read('assets/css/nav.css')
  const m = nav.match(/html\[data-lb-modal-open\] #top-nav \{ z-index: (\d+); \}/)
  assert.ok(m, 'the nav rule')
  const z = Number(m[1])
  assert.ok(z < 70 && z > 60, 'under the scrim (70), over the page’s own sticky bars')
})
ok('every page the boost modal opens on lets the picker search, show and play', () => {
  const pages = ['index.html', 'boosts.html', 'episodes.html', 'events.html', 'market.html', 'podcasts.html',
    'articles.html', 'stats.html', 'supporters.html', 'functions/_middleware.js']
  for (const f of pages) {
    const src = read(f)
    const csp = src.slice(src.indexOf('Content-Security-Policy'))
    assert.ok(/connect-src [^;]*\bhttps:/.test(csp), `${f}: connect-src (the search)`)
    assert.ok(/img-src [^;]*\bhttps:/.test(csp), `${f}: img-src (the preview, a tile without video)`)
    assert.ok(/media-src [^;]*\bhttps:/.test(csp), `${f}: media-src (the grid’s mp4 tiles)`)
  }
})
ok('the built widget carries the picker', () => {
  const bundle = read('assets/widgets/login-widget.js')
  assert.ok(bundle.includes('GIFs from') && bundle.includes('https://gifs.nostr.build') && bundle.includes('No room for that GIF'),
    'rebuild the widget: cd login-widget && npm run build')
})

console.log(`\n${passed} checks passed`)
