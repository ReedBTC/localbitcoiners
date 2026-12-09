/* The line under a boost made during a song: which song, and where the boost
 * went. Pure, no DOM.
 *
 * Reed, 2026-12-09, after OnlyBoosts' card for his own Ep. 040 song boost: "i
 * like that it clearly says what song was boosted on the 2nd line." The text
 * is OnlyBoosts' (boost-list.js#splitLineHtml in onlyboosts-web, the show's
 * side), so a card reads alike on both sites:
 *
 *   During <song> by <artist> · 97 to the song · 3 to the show
 *
 * Every part comes off the wall record (boost-record.js#parseWallRecord's
 * `song`), which the bots write: the song the boost's note names, its
 * artist, and `song_sats`, the ledger's booking of the song's share. Without
 * `song_sats` (a song named for readers, never verified) the line names the
 * song and prints no division, OnlyBoosts' rule for a split nobody knows.
 * The show's figure is the record's `sats` less the song's, which holds
 * because a wall record's `sats` is the boost's total.
 *
 * The title links to the song's OnlyBoosts page, where its boosts are
 * listed; the site already sends a podcast episode there (the featured
 * Podcast Boosts episodes use the same URL).
 *
 * A NEW module rather than a new export on boost-card-meta.js, for the reason
 * that module gives: a named export added to a cached shared module is a
 * link-time error on every page that imports it.
 */

const TITLE_MAX = 70
const ARTIST_MAX = 60

function truncate(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length <= n ? t : t.slice(0, n - 1).trimEnd() + '…'
}

/** https://onlyboosts.social/episode/<item guid>, or null without a guid. */
export function songHrefOf(itemGuid) {
  if (typeof itemGuid !== 'string' || !itemGuid.trim()) return null
  return `https://onlyboosts.social/episode/${encodeURIComponent(itemGuid.trim())}`
}

/**
 * The line's parts, or null when the record names no song.
 *
 *   title   the song's title, cut at 70 characters, or null ("During a song")
 *   href    its OnlyBoosts page, set only when there is a title to link
 *   artist  "by <artist>" text without the "by", or null
 *   split   "97 to the song · 3 to the show", or null when the song's share
 *           is not known
 */
export function songLineOf(meta) {
  const song = meta?.song
  if (!song) return null
  const title = song.title ? truncate(song.title, TITLE_MAX) : null
  const artist = song.artist ? truncate(song.artist, ARTIST_MAX) : null
  let split = null
  if (Number.isFinite(song.sats) && Number.isFinite(meta.sats) && song.sats <= meta.sats) {
    const showSats = meta.sats - song.sats
    split = `${song.sats.toLocaleString('en-US')} to the song · ${showSats.toLocaleString('en-US')} to the show`
  }
  return { title, href: title ? songHrefOf(song.itemGuid) : null, artist, split }
}
