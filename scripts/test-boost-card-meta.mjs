/**
 * The boost card's meta row: `assets/js/boost-card-meta.js`.
 *
 * Run: node scripts/test-boost-card-meta.mjs
 *
 * No network. Feeds the module parsed wall records (boost-record.js's
 * parseWallRecord, the same shapes test-boost-record.mjs uses) and checks:
 *
 *   1. The row is sats, "via <app>", and the episode by TITLE with a link to
 *      /ep### (zero-padded), the show-name prefix cut from the feed's title.
 *   2. A record with a number but no title falls back to "Ep. N"; a
 *      show-level boost says "Show boost"; no sats, no row.
 *   3. `withEpisode: false` (the episode's own page) drops the episode part
 *      and keeps the rest.
 *   4. A boost made during a song gets OnlyBoosts' second line
 *      (`boost-song-line.js`): the song, its artist, and the division only
 *      when the record carries the ledger's song_sats / show_sats pair.
 */
import assert from 'node:assert/strict'
import { parseWallRecord } from '../assets/js/boost-record.js'
import { metaRowOf, episodeDisplayTitle, episodeHrefOf } from '../assets/js/boost-card-meta.js'
import { songLineOf, songHrefOf } from '../assets/js/boost-song-line.js'

let passed = 0
function ok(label, fn) {
  try { fn(); passed++; console.log(`  ✓ ${label}`) }
  catch (err) { console.error(`  ✗ ${label}\n    ${err.message}`); process.exitCode = 1 }
}

const record = (over = {}) => ({
  event: { id: 'a'.repeat(64), kind: 1, pubkey: 'b'.repeat(64), created_at: 1, tags: [], content: '' },
  payment_hash: 'ph1', sats: 2100, sender_npub: null,
  episode_id: 'JXHZ', episode_num: '034',
  episode_title: 'Local Bitcoiners • VanCity Inflation Mints Meetups w/Kurtis and Fustler: Vancouver, BC | Ep. 034',
  show_level: false, app: 'Fountain', source: 'fountain_boost', settled_at: '2026-10-29T13:20:02Z',
  ...over,
})

console.log('episodeDisplayTitle')
ok('cuts the show-name prefix and keeps the rest verbatim', () => {
  assert.equal(episodeDisplayTitle('Local Bitcoiners • Making Meetups Fun & Sustainable: Bitcoin Bay | Ep. 008'),
    'Making Meetups Fun & Sustainable: Bitcoin Bay | Ep. 008')
  assert.equal(episodeDisplayTitle('Local Bitcoiners • 001. The First One'), '001. The First One')
  assert.equal(episodeDisplayTitle('local bitcoiners - Lowercase Dash'), 'Lowercase Dash')
})
ok('a title without the prefix is untouched; a non-string is empty', () => {
  assert.equal(episodeDisplayTitle('Some Other Title'), 'Some Other Title')
  assert.equal(episodeDisplayTitle(null), '')
  assert.equal(episodeDisplayTitle(undefined), '')
})
ok('the bare show name (what show-level records carry) is empty', () => {
  assert.equal(episodeDisplayTitle('Local Bitcoiners'), '')
})

console.log('episodeHrefOf')
ok('/ep### from the zero-padded episode_num string', () => {
  assert.equal(episodeHrefOf(parseWallRecord(record())), '/ep034')
  assert.equal(episodeHrefOf(parseWallRecord(record({ episode_num: '7' }))), '/ep007')
  assert.equal(episodeHrefOf(parseWallRecord(record({ episode_num: '1234' }))), '/ep1234')
})
ok('null without a usable number', () => {
  const rec = record(); delete rec.episode_num
  assert.equal(episodeHrefOf(parseWallRecord(rec)), null)
  assert.equal(episodeHrefOf(parseWallRecord(record({ episode_num: 'abc' }))), null)
  assert.equal(episodeHrefOf(null), null)
})

console.log('metaRowOf')
ok('sats · via app · episode title linking to the episode page', () => {
  assert.deepEqual(metaRowOf(parseWallRecord(record())), {
    sats: '2,100 sats', via: 'via Fountain',
    episode: { label: 'VanCity Inflation Mints Meetups w/Kurtis and Fustler: Vancouver, BC | Ep. 034', href: '/ep034', num: 34 },
    showBoost: false,
  })
})
ok('no app, no via', () => {
  assert.equal(metaRowOf(parseWallRecord(record({ app: '' }))).via, null)
})
ok('a number without a title falls back to "Ep. N"', () => {
  const rec = record(); delete rec.episode_title
  assert.deepEqual(metaRowOf(parseWallRecord(rec)).episode, { label: 'Ep. 34', href: '/ep034', num: 34 })
})
ok('a title that is only the show name falls back to "Ep. N" too', () => {
  assert.equal(metaRowOf(parseWallRecord(record({ episode_title: 'Local Bitcoiners' }))).episode.label, 'Ep. 34')
})
ok('a show-level boost says so and names no episode', () => {
  const rec = record({ show_level: true, episode_title: 'Local Bitcoiners' }); delete rec.episode_num
  const row = metaRowOf(parseWallRecord(rec))
  assert.equal(row.episode, null); assert.equal(row.showBoost, true); assert.equal(row.sats, '2,100 sats')
})
ok('withEpisode: false keeps sats and app and drops the episode', () => {
  const row = metaRowOf(parseWallRecord(record()), { withEpisode: false })
  assert.equal(row.episode, null); assert.equal(row.showBoost, false)
  assert.equal(row.sats, '2,100 sats'); assert.equal(row.via, 'via Fountain')
})
ok('no sats, no row; no meta, no row', () => {
  const rec = record(); delete rec.sats
  assert.equal(metaRowOf(parseWallRecord(rec)), null)
  assert.equal(metaRowOf(null), null)
})

console.log('songLineOf')
// Reed's Ep. 040 song boost of 2026-12-09 (cadb7330…), with the fields the
// bots write on a song boost's record.
const songRecord = (over = {}) => record({
  sats: 100, episode_num: '040', app: 'localbitcoiners.com', source: 'website',
  episode_title: 'ATL BitLab and Repping Your Region w/Stephen: Atlanta, GA | Ep. 040',
  song_feed_guid: 'c5d9676a-4549-5715-a7ab-f421d61d207a',
  song_item_guid: 'e10baec0-bf92-4b11-9942-a2aa947181dd',
  song_title: 'Bitcoin Money', song_artist: 'Captain Youth', song_sats: 97, show_sats: 3,
  ...over,
})
ok('OnlyBoosts\' line: the song, its artist and the division', () => {
  assert.deepEqual(songLineOf(parseWallRecord(songRecord())), {
    title: 'Bitcoin Money',
    href: 'https://onlyboosts.social/episode/e10baec0-bf92-4b11-9942-a2aa947181dd',
    artist: 'Captain Youth',
    split: '97 to the song · 3 to the show',
  })
})
ok('thousands are grouped; a song share of the whole boost prints 0 to the show', () => {
  assert.equal(songLineOf(parseWallRecord(songRecord({ sats: 21000, song_sats: 20370, show_sats: 630 }))).split,
    '20,370 to the song · 630 to the show')
  assert.equal(songLineOf(parseWallRecord(songRecord({ song_sats: 100, show_sats: 0 }))).split,
    '100 to the song · 0 to the show')
})
ok('the figures are the ledger\'s as given, never the record\'s sats less the song\'s', () => {
  // ChadF's Castamatic boost of 2026-12-09 (78126e64…), and the same pair on
  // a record whose sats a ledger override left different.
  assert.equal(songLineOf(parseWallRecord(songRecord({ sats: 333, song_sats: 324, show_sats: 9 }))).split,
    '324 to the song · 9 to the show')
  assert.equal(songLineOf(parseWallRecord(songRecord({ sats: 350, song_sats: 324, show_sats: 9 }))).split,
    '324 to the song · 9 to the show')
  const rec = songRecord(); delete rec.sats
  assert.equal(songLineOf(parseWallRecord(rec)).split, '97 to the song · 3 to the show')
})
ok('no booked share, no division: a song named for readers only', () => {
  const rec = songRecord(); delete rec.song_sats; delete rec.show_sats
  const line = songLineOf(parseWallRecord(rec))
  assert.equal(line.title, 'Bitcoin Money'); assert.equal(line.split, null)
})
ok('half a pair, or a figure that is not a whole number in range, prints no division', () => {
  for (const over of [{ song_sats: 0 }, { song_sats: -3 }, { song_sats: 97.5 }, { song_sats: '97' }, { song_sats: null },
    { show_sats: -1 }, { show_sats: 2.5 }, { show_sats: '3' }, { show_sats: undefined }]) {
    assert.equal(songLineOf(parseWallRecord(songRecord(over))).split, null, JSON.stringify(over))
  }
})
ok('no artist, no "by"; no title, "During a song" with no link', () => {
  const noArtist = songRecord(); delete noArtist.song_artist
  assert.equal(songLineOf(parseWallRecord(noArtist)).artist, null)
  const noTitle = songLineOf(parseWallRecord(songRecord({ song_title: '  ' })))
  assert.equal(noTitle.title, null); assert.equal(noTitle.href, null)
  assert.equal(noTitle.artist, 'Captain Youth')
})
ok('long titles and artists are cut as OnlyBoosts cuts them (70 / 60)', () => {
  const line = songLineOf(parseWallRecord(songRecord({ song_title: 'x'.repeat(90), song_artist: 'y '.repeat(50) })))
  assert.equal(line.title.length, 70); assert.ok(line.title.endsWith('…'))
  assert.ok(line.artist.length <= 60); assert.ok(line.artist.endsWith('…'))
})
ok('no song item guid, no line; every other record, no line', () => {
  assert.equal(songLineOf(parseWallRecord(songRecord({ song_item_guid: '' }))), null)
  assert.equal(songLineOf(parseWallRecord(record())), null)
  assert.equal(parseWallRecord(record()).song, null)
  assert.equal(songLineOf(null), null)
})
ok('the OnlyBoosts link encodes the guid', () => {
  assert.equal(songHrefOf('https://example.com/a b'), 'https://onlyboosts.social/episode/https%3A%2F%2Fexample.com%2Fa%20b')
  assert.equal(songHrefOf(''), null); assert.equal(songHrefOf(null), null)
})

console.log(`\n${passed} passed${process.exitCode ? ', with failures' : ''}`)
