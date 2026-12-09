// Song boosts: the episode boost modal asks whether to boost the episode or a
// song it plays (Reed, 2026-12-09), and a boost to the song pays the episode's
// <podcast:valueTimeSplit> for it. The rules that fail silently if lost.
//
//   node scripts/test-song-boost.mjs
//
// The window and the song's block are read at the edge (/api/song,
// functions/_shared/song-splits.js); the widget combines the two blocks
// (songBoost.js), floors every leg at a sat (distribute.js), and names the
// song in the receipt and both notes only when a leg paying it landed. The
// bots read the receipt (LB-back's contract) and OnlyBoosts credits the song
// from the note's two items (OB-web's contract).

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  songWindows, valueFromXml, readSongFeed, songLineText, findItem, stripBlocks, MAX_SONGS,
} from '../functions/_shared/song-splits.js'
import {
  combineTimeSplit, songLanded, songNoteTags, songLine, songLegTags, songReceiptTags,
  paysSong, songNeedsKeysend, TRACK_GROUP, songBoostNote,
} from '../login-widget/src/lib/songBoost.js'
import { distributeMsats } from '../login-widget/src/lib/distribute.js'
import {
  buildShowSiteNoteTemplate, buildEpisodeBoostShareTemplate, buildBoostReceiptTemplate,
} from '../login-widget/src/lib/boostagram.js'
import { validateShowBoostTemplate } from '../functions/api/sign-boost.js'
import {
  buildBoostagram, SHOW_KEYSEND_MESSAGE_BYTES, SONG_KEYSEND_MESSAGE_BYTES,
} from '../login-widget/src/lib/externalBoostagram.js'
import { isReportable } from '../assets/js/bug-link.js'

let passed = 0
function ok(label, fn) {
  try { fn(); passed++; console.log(`  ✓ ${label}`) }
  catch (err) { console.error(`  ✗ ${label}\n    ${err.message}`); process.exitCode = 1 }
}
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')

// Ep. 040's value block as Podhome published it on 2026-12-09.
const EP_GUID = 'f6b0d6b4-0000-4000-8000-000000000040'
const SONG_FEED = 'c5d9676a-4549-5715-a7ab-f421d61d207a'
const SONG_ITEM = 'e10baec0-bf92-4b11-9942-a2aa947181dd'
const WAVLAKE_NODE = '02682b7c86f474d082fa9d274c3751291225448468691784c6f112187de975a8c2'
const EP040 = `<item><title>ATL BitLab | Ep. 040</title><guid isPermaLink="false">${EP_GUID}</guid>
  <podcast:value type="lightning" method="lnaddress" suggested="0.00000005000">
    <podcast:valueRecipient name="reed@getalby.com" type="lnaddress" address="reed@getalby.com" split="33" fee="false" />
    <podcast:valueRecipient name="revhodl@minibits.cash" type="lnaddress" address="revhodl@minibits.cash" split="33" fee="false" />
    <podcast:valueRecipient name="lb_v4v@getalby.com" type="lnaddress" address="lb_v4v@getalby.com" split="34" fee="false" />
    <podcast:valueTimeSplit startTime="7235" duration="211" remotePercentage="97">
      <podcast:remoteItem feedGuid="${SONG_FEED}" feedUrl="https://wavlake.com/feed/music/ca5a683e-2625-4a32-b06d-e63603ab2ddf" itemGuid="${SONG_ITEM}" />
    </podcast:valueTimeSplit>
  </podcast:value></item>`

// The song's own feed (Wavlake), trimmed: the channel's block names the ALBUM.
const WAVLAKE = `<?xml version="1.0"?><rss xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
  <title><![CDATA[Bitcoin Money]]></title><author><![CDATA[Captain Youth]]></author>
  <podcast:guid>${SONG_FEED}</podcast:guid>
  <podcast:value type="lightning" method="keysend">
    <podcast:valueRecipient name="Bitcoin Money via Wavlake" type="node" address="${WAVLAKE_NODE}" customKey="16180339" customValue="ca5a683e-2625-4a32-b06d-e63603ab2ddf" split="100"/>
  </podcast:value>
  <itunes:author>Captain Youth</itunes:author>
  <item><title><![CDATA[Bitcoin Money]]></title><guid isPermaLink="false">${SONG_ITEM}</guid>
    <podcast:value type="lightning" method="keysend">
      <podcast:valueRecipient name="Captain Youth via Wavlake" type="node" address="${WAVLAKE_NODE}" customKey="16180339" customValue="${SONG_ITEM}" split="100"/>
    </podcast:value>
  </item></channel></rss>`

console.log('the window, read from the show\'s feed')
ok('Ep. 040 has one song: 7235 s for 211 s at 97%', () => {
  const w = songWindows(findItem(`<rss><channel>${EP040}</channel></rss>`, EP_GUID))
  assert.equal(w.length, 1)
  assert.deepEqual(
    { start: w[0].start, duration: w[0].duration, pct: w[0].pct, feedGuid: w[0].feedGuid, itemGuid: w[0].itemGuid, title: w[0].title },
    { start: 7235, duration: 211, pct: 97, feedGuid: SONG_FEED, itemGuid: SONG_ITEM, title: '' },
  )
  assert.match(w[0].feedUrl, /^https:\/\/wavlake\.com\/feed\/music\//)
})
ok('the window rules are OnlyBoosts\': missing % is 100; 0, negative, over 100 and inline recipients are no window', () => {
  const win = (attrs, inner = `<podcast:remoteItem feedGuid="f" itemGuid="i${Math.random()}"/>`) =>
    `<podcast:valueTimeSplit startTime="10" duration="5"${attrs}>${inner}</podcast:valueTimeSplit>`
  const item = (wins) => `<item><podcast:value><podcast:valueRecipient type="lnaddress" address="a@b.c" split="100"/>${wins}</podcast:value></item>`
  assert.equal(songWindows(item(win('')))[0].pct, 100)
  for (const bad of [' remotePercentage="0"', ' remotePercentage="-5"', ' remotePercentage="101"', ' remotePercentage="x"']) {
    assert.equal(songWindows(item(win(bad))).length, 0, bad)
  }
  assert.equal(songWindows(item(win(' remotePercentage="50"', '<podcast:valueRecipient type="lnaddress" address="g@h.i" split="100"/>'))).length, 0)
  assert.equal(songWindows(item(`<podcast:valueTimeSplit startTime="10" duration="0" remotePercentage="50"><podcast:remoteItem feedGuid="f" itemGuid="i"/></podcast:valueTimeSplit>`)).length, 0)
})
ok('a song played twice is listed once; songs are in the order they play; at most six', () => {
  const w = (start, guid) => `<podcast:valueTimeSplit startTime="${start}" duration="60" remotePercentage="90"><podcast:remoteItem feedGuid="f" itemGuid="${guid}"/></podcast:valueTimeSplit>`
  const item = `<item><podcast:value>${w(500, 'b')}${w(100, 'a')}${w(900, 'a')}</podcast:value></item>`
  assert.deepEqual(songWindows(item).map((s) => [s.itemGuid, s.start]), [['b', 500], ['a', 100]].sort((x, y) => x[1] - y[1]))
  const many = `<item><podcast:value>${Array.from({ length: 9 }, (_, i) => w(i * 100, `s${i}`)).join('')}</podcast:value></item>`
  assert.equal(songWindows(many).length, MAX_SONGS)
})
ok('a window\'s own recipients are never the episode\'s (valueFromXml and the /ep page parser)', () => {
  const item = `<item><podcast:value>
    <podcast:valueRecipient type="lnaddress" address="host@x.y" split="100"/>
    <podcast:valueTimeSplit startTime="10" duration="60" remotePercentage="50"><podcast:valueRecipient type="lnaddress" address="guest@x.y" split="100"/></podcast:valueTimeSplit>
  </podcast:value></item>`
  assert.deepEqual(valueFromXml(item).recipients.map((r) => r.address), ['host@x.y'])
  assert.equal(stripBlocks(item, 'valueTimeSplit').includes('guest@x.y'), false)
  const mw = read('functions/_middleware.js')
  assert.ok(mw.includes('import { stripBlocks } from "./_shared/song-splits.js";'))
  assert.ok(mw.includes('stripTimeSplits(itemXml).match(') && mw.includes('stripTimeSplits(haystack).match('),
    'both value-block reads in _middleware.js strip time splits first')
})

console.log('the song\'s block, read from its own feed')
ok('the item\'s block wins (the track), never the channel\'s (the album)', () => {
  const r = readSongFeed(WAVLAKE, SONG_ITEM)
  assert.equal(r.itemFound, true)
  assert.equal(r.value.recipients.length, 1)
  assert.equal(r.value.recipients[0].customValue, SONG_ITEM)
  assert.equal(r.value.recipients[0].type, 'node')
  assert.equal(r.title, 'Bitcoin Money')
  assert.equal(r.artist, 'Captain Youth')
})
ok('an item missing from its feed gets no block (the album\'s would credit the album)', () => {
  const r = readSongFeed(WAVLAKE, 'not-there')
  assert.equal(r.value, null)
  assert.equal(r.itemFound, false)
})
ok('the 🎵 text is the bots\' song_line: window title alone, else PI title " - " artist', () => {
  assert.equal(songLineText('Own Title', { title: 'PI', feedAuthor: 'X' }), 'Own Title')
  assert.equal(songLineText('', { title: ' Bitcoin Money ', feedAuthor: '' }), 'Bitcoin Money')
  assert.equal(songLineText('', { title: 'Bitcoin Money', feedAuthor: 'Captain Youth' }), 'Bitcoin Money - Captain Youth')
  // Python's `" " or "A"` keeps the blank, which .strip() empties: no artist.
  assert.equal(songLineText('', { title: 'T', feedAuthor: ' ', author: 'A' }), 'T')
  assert.equal(songLineText('', { title: 'T', feedAuthor: '', author: 'A' }), 'T - A')
  assert.equal(songLineText('', null), '')
  assert.equal(songLineText('two\nlines', null), '')
  assert.equal(songLineText('x'.repeat(201), null), '')
})

console.log('the payment')
const SHOW = {
  recipients: [
    { name: 'reed@getalby.com', address: 'reed@getalby.com', splitWeight: 33, type: 'lnaddress' },
    { name: 'revhodl@minibits.cash', address: 'revhodl@minibits.cash', splitWeight: 33, type: 'lnaddress' },
    { name: 'lb_v4v@getalby.com', address: 'lb_v4v@getalby.com', splitWeight: 34, type: 'lnaddress' },
  ],
  totalWeight: 100,
}
const SONG_VALUE = readSongFeed(WAVLAKE, SONG_ITEM).value
ok('one payment, two blocks: the song at 97, the show\'s 33/33/34 at 3, no leg dropped', () => {
  const b = combineTimeSplit(SHOW, SONG_VALUE, 97)
  assert.equal(b.recipients.length, 4)
  assert.equal(b.recipients[0].group, TRACK_GROUP)
  assert.equal(b.recipients[0].customKey, '16180339')
  assert.equal(b.recipients[0].customValue, SONG_ITEM)
  assert.ok(Math.abs(b.totalWeight - 100) < 1e-9)
  assert.deepEqual(b.recipients.map((r) => Math.round(r.splitWeight * 100) / 100), [97, 0.99, 0.99, 1.02])
  assert.equal(b.recipients.slice(1).some((r) => r.group), false)
  assert.equal(paysSong(b.recipients), true)
  assert.equal(songNeedsKeysend(b.recipients), true)
  assert.equal(paysSong(SHOW.recipients), false)
  for (const bad of [0, -1, 101, NaN]) assert.equal(combineTimeSplit(SHOW, SONG_VALUE, bad), null)
  assert.equal(combineTimeSplit(SHOW, { recipients: [] }, 97), null)
})
ok('every leg gets a sat: a 100-sat song boost reaches all three hosts, total unchanged', () => {
  const b = combineTimeSplit(SHOW, SONG_VALUE, 97)
  for (let sats = 100; sats <= 3000; sats += 1) {
    const legs = distributeMsats(sats * 1000, b.recipients, b.totalWeight)
    assert.equal(legs.reduce((n, l) => n + l.msats, 0), sats * 1000, `${sats}: total`)
    assert.ok(legs.every((l) => l.msats >= 1000 && l.msats % 1000 === 0), `${sats}: a leg under a sat`)
  }
  const at100 = distributeMsats(100_000, b.recipients, b.totalWeight).map((l) => l.msats / 1000)
  assert.deepEqual(at100, [97, 1, 1, 1])
})
ok('an episode boost divides exactly as before', () => {
  assert.deepEqual(distributeMsats(1_000_000, SHOW.recipients, 100).map((l) => l.msats / 1000), [330, 330, 340])
  assert.deepEqual(distributeMsats(100_000, SHOW.recipients, 100).map((l) => l.msats / 1000), [33, 33, 34])
})
ok('the song\'s keysend record carries the moment and fits a five-hop onion', () => {
  const ROOM = 1300 - 4 * 55 - 97
  const GIF_URL = `https://image.nostr.build/${'a'.repeat(64)}.gif`
  const CLIP = `https://blossom.primal.net/${'b'.repeat(64)}.mp3`
  const rec = buildBoostagram({
    legMsats: 4_999_999_000, totalMsats: 5_000_000_000,
    message: `${'🧡'.repeat(200)}\n${GIF_URL}\n${CLIP}`, senderName: '🧡'.repeat(20),
    showTitle: 'Local Bitcoiners', episodeTitle: 'x'.repeat(120),
    podcastGuid: '56fbb1aa-da79-5e4b-bebc-3b934ab8914c', itemGuid: '00000000-0000-0000-0000-000000000000',
    url: 'https://localbitcoiners.com/ep100', recipientName: 'spencer@pay.bowlafterbowl.com',
    boostUuid: '00000000-0000-4000-8000-000000000000',
    messageBytes: SONG_KEYSEND_MESSAGE_BYTES,
    ts: 7235, remoteFeedGuid: SONG_FEED, remoteItemGuid: SONG_ITEM,
  })
  assert.equal(rec.ts, 7235)
  assert.equal(rec.remote_feed_guid, SONG_FEED)
  assert.equal(rec.remote_item_guid, SONG_ITEM)
  assert.equal(rec.guid, '56fbb1aa-da79-5e4b-bebc-3b934ab8914c', 'guid stays the show\'s')
  const bytes = Buffer.byteLength(JSON.stringify(rec))
  assert.ok(bytes + 8 <= ROOM, `${bytes} bytes against ${ROOM}`)
  assert.ok(SONG_KEYSEND_MESSAGE_BYTES < SHOW_KEYSEND_MESSAGE_BYTES)
  const plain = buildBoostagram({ legMsats: 1000, totalMsats: 1000 })
  assert.equal(plain.ts, 0)
  assert.equal('remote_feed_guid' in plain, false)
})
ok('payAllLegs stamps the intent on every leg and the moment on keysend legs', () => {
  const src = read('login-widget/src/lib/payAllLegs.js')
  assert.ok(src.includes('...songLegTags(episodeMeta?.song),'))
  assert.ok(src.includes('remoteFeedGuid: episodeMeta.song.feedGuid,') && src.includes('remoteItemGuid: episodeMeta.song.itemGuid,'))
  assert.ok(src.includes('ts: Math.max(0, Math.floor(Number(episodeMeta.song.start) || 0)),'))
  assert.ok(src.includes("if (leg.recipient.group) fallback = { ...fallback, group: leg.recipient.group }"))
  assert.ok(src.includes("import { distributeMsats } from './distribute.js'") && !src.includes('function distributeMsats'))
})

console.log('the decision: did a leg paying the song land?')
const SONG = { feedGuid: SONG_FEED, itemGuid: SONG_ITEM, pct: 97, start: 7235, line: 'Bitcoin Money', title: 'Bitcoin Money', artist: 'Captain Youth' }
const leg = (group, status) => ({ recipient: { address: group ? WAVLAKE_NODE : 'reed@getalby.com', group }, status, msats: 1000, paymentHash: '' })
ok('paid or uncertain on a song leg is landed; failed, or a host leg alone, is not', () => {
  assert.equal(songLanded([leg(TRACK_GROUP, 'paid'), leg(undefined, 'failed')]), true)
  assert.equal(songLanded([leg(TRACK_GROUP, 'uncertain')]), true)
  assert.equal(songLanded([leg(TRACK_GROUP, 'failed'), leg(undefined, 'paid')]), false)
  assert.equal(songLanded([leg(undefined, 'paid')]), false)
  assert.equal(songLanded(undefined), false)
})
ok('the per-leg intent: remote_feed_guid, remote_item_guid, remote_pct; no ts', () => {
  assert.deepEqual(songLegTags(SONG), [['remote_feed_guid', SONG_FEED], ['remote_item_guid', SONG_ITEM], ['remote_pct', '97']])
  assert.deepEqual(songLegTags(null), [])
})
ok('the receipt names the song (and its 🎵 text) only when a song leg landed', () => {
  const base = { boostSession: '00000000-0000-4000-8000-000000000000', donorNpub: '', message: 'hi', pageUrl: 'https://localbitcoiners.com', totalMsatsRequested: 100_000 }
  const tagsOf = (legs, song = SONG) => buildBoostReceiptTemplate({ ...base, episodeMeta: { number: 40, title: 'T', guid: EP_GUID, song }, legs }).tags
  const landed = tagsOf([leg(TRACK_GROUP, 'paid'), leg(undefined, 'paid')])
  assert.deepEqual(landed.filter((t) => t[0].startsWith('remote_')), [...songReceiptTags(SONG)])
  assert.deepEqual(landed.find((t) => t[0] === 'remote_title'), ['remote_title', 'Bitcoin Money'])
  assert.equal(tagsOf([leg(TRACK_GROUP, 'failed'), leg(undefined, 'paid')]).some((t) => t[0].startsWith('remote_')), false)
  assert.equal(tagsOf([leg(undefined, 'paid')], null).some((t) => t[0].startsWith('remote_')), false)
  assert.equal(tagsOf([leg(TRACK_GROUP, 'paid')]).some((t) => t[0] === 'ts'), false)
  assert.equal(songReceiptTags({ ...SONG, line: '' }).some((t) => t[0] === 'remote_title'), false)
})

console.log('the notes')
const EPISODE = { number: 40, title: 'ATL BitLab and Repping Your Region w/Stephen: Atlanta, GA | Ep. 040', guid: EP_GUID }
ok('the show note: 🎵 after 🎙️, the song pair after the episode\'s with no k, and the oracle signs it', () => {
  const t = buildShowSiteNoteTemplate({ paidSats: 100, message: 'great track', senderName: '', episode: EPISODE, pageUrl: 'https://localbitcoiners.com', boostSession: '00000000-0000-4000-8000-000000000000', song: SONG })
  const lines = t.content.split('\n')
  const ep = lines.findIndex((l) => l.startsWith('🎙️ '))
  assert.equal(lines[ep + 1], '🎵 Bitcoin Money')
  assert.ok(lines[ep + 2].startsWith('🔗 '))
  const i = t.tags.findIndex((x) => x[0] === 'i' && x[1] === `podcast:item:guid:${EP_GUID}`)
  assert.deepEqual(t.tags.slice(i, i + 4), [
    ['i', `podcast:item:guid:${EP_GUID}`], ['k', 'podcast:item:guid'],
    ['i', `podcast:guid:${SONG_FEED}`], ['i', `podcast:item:guid:${SONG_ITEM}`],
  ])
  assert.equal(t.tags.filter((x) => x[0] === 'k').length, 2)
  assert.doesNotThrow(() => validateShowBoostTemplate(t))
  const plain = buildShowSiteNoteTemplate({ paidSats: 100, message: 'great track', senderName: '', episode: EPISODE, pageUrl: 'https://localbitcoiners.com' })
  assert.equal(plain.content.includes('🎵'), false)
  assert.equal(plain.tags.some((x) => x[1] === `podcast:guid:${SONG_FEED}`), false)
})
ok('the oracle refuses a third item', () => {
  const t = buildShowSiteNoteTemplate({ paidSats: 100, message: '', senderName: '', episode: EPISODE, pageUrl: 'https://localbitcoiners.com', song: SONG })
  t.tags.push(['i', 'podcast:item:guid:another'])
  assert.throws(() => validateShowBoostTemplate(t), /invalid tags/)
  const u = buildShowSiteNoteTemplate({ paidSats: 100, message: '', senderName: '', episode: EPISODE, pageUrl: 'https://localbitcoiners.com', song: SONG })
  u.tags.push(['i', 'podcast:guid:another'])
  assert.throws(() => validateShowBoostTemplate(u), /invalid tags/)
})
ok('the booster\'s note names the song under the episode\'s title, with the same pair', () => {
  const t = buildEpisodeBoostShareTemplate({ amountSats: 100, message: 'great track', episode: EPISODE, pageUrl: 'https://localbitcoiners.com', song: SONG })
  const lines = t.content.split('\n')
  assert.equal(lines[lines.indexOf(`"${EPISODE.title}"`) + 1], '🎵 Bitcoin Money')
  const i = t.tags.findIndex((x) => x[0] === 'i' && x[1] === `podcast:item:guid:${EP_GUID}`)
  assert.deepEqual(t.tags.slice(i + 2, i + 4), songNoteTags(SONG))
  assert.equal(songLine({ line: '' }), '')
})
ok('one decision for both notes: the form and the queue', () => {
  const form = read('login-widget/src/components/MultiLegBoostForm.jsx')
  assert.ok(form.includes('song: paysSong(recipients) ? meta?.song || null : null,'), 'the donor note names the song the run pays')
  assert.ok(form.includes('song: meta?.song && songLanded(legs) ? meta.song : null,'), 'the show note names it only if it landed')
  const queue = read('login-widget/src/lib/boostQueue.js')
  assert.ok(queue.includes('const signedAtPress = !!signedKindOne'))
  assert.ok(queue.includes('const withheld = signedAtPress && !!episode?.song && !songLanded(result?.legs)'))
  assert.ok(queue.indexOf('const signedAtPress') < queue.indexOf('signNoteAfterSettle(result)'), 'read before the site note can fill signedKindOne')
})
ok('a wallet that cannot keysend is told before anything is paid, and it is not a bug', () => {
  const form = read('login-widget/src/components/MultiLegBoostForm.jsx')
  const check = form.indexOf('if (includeShare && songNeedsKeysend(recipients))')
  assert.ok(check > 0 && check < form.indexOf('payStartedRef.current = true\n'), 'the check runs before the press is spent')
  assert.equal(isReportable('Your wallet can’t send keysend payments, which is how the song’s artist is paid. Nothing was paid.'), false)
})
ok('the button is the choice: Boost Episode beside Boost Song, never the player', () => {
  const modal = read('login-widget/src/components/EpisodeBoostModal.jsx')
  assert.ok(modal.includes('fetch(`/api/song?episode=${encodeURIComponent(guid)}`)'))
  assert.ok(modal.includes('combineTimeSplit(resolvedBundle, s.value, s.pct)'))
  assert.ok(modal.includes("label = list.length === 1 ? 'Boost Song'"))
  assert.ok(modal.includes('splitsBundle={resolvedBundle}') && modal.includes('episodeMeta={episode}'), 'the form\'s own plan is the episode\'s')
  assert.equal(/currentTime|ep-player/.test(modal), false)
  assert.equal(/currentTime|ep-player/.test(read('functions/api/song.js')), false)
  const form = read('login-widget/src/components/MultiLegBoostForm.jsx')
  assert.ok(form.includes('onClick={() => handleBoost(plan)}'), 'each button boosts its own plan')
  assert.ok(form.includes('const plan = pressedPlanRef.current || episodePlan'), 'the wallet resume pays the button that was pressed')
  assert.equal(form.match(/runMetaRef\.current \|\| episodeMeta/g).length, 2, 'a retry reports under the plan its boost paid')
  assert.ok(form.includes('runMetaRef.current = meta'))
})
ok('the line under Boost Song states the division before the press', () => {
  assert.equal(songBoostNote(SONG), 'Boost Song pays “Bitcoin Money” by Captain Youth (played at 2:00:35); 97% goes to the artist and 3% to the show.')
  assert.equal(songBoostNote({ ...SONG, pct: 100, artist: '' }, 'Boost “X”'), 'Boost “X” pays “Bitcoin Money” (played at 2:00:35); all of it goes to the artist.')
  assert.equal(/\u2014/.test(songBoostNote(SONG)), false, 'no em dash')
})

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`)
