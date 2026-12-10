/**
 * A boost to a song the episode plays (Reed, 2026-12-09): the episode boost
 * modal asks whether to boost the episode, on its normal splits, or the song,
 * on the episode's `<podcast:valueTimeSplit>` for it. Pure, so
 * `scripts/test-song-boost.mjs` holds every rule here.
 *
 * The song arrives from `/api/song` and rides the boost as `episodeMeta.song`:
 *   { feedGuid, itemGuid, pct, start, line, title, artist }
 * `line` is the text after "🎵 " in both notes and the receipt's remote_title
 * (the bots' song_line, resolved once at the edge); '' prints no line.
 *
 * The contract with the bots (LB-back, 2026-12-09):
 *   - every per-leg kind 30078 carries remote_feed_guid / remote_item_guid /
 *     remote_pct when the song was picked (the intent; `songLegTags`);
 *   - the boost_receipt carries those three and remote_title ONLY when a song
 *     leg landed (the outcome; `songReceiptTags` behind `songLanded`);
 *   - no `ts` on either; the keysend TLV carries the window's start as `ts`.
 * And OnlyBoosts' note contract (OB-web, 2026-12-09): the song pair goes after
 * the episode pair, with no `k`, never a third item (`songNoteTags`).
 */

import { sanitizeUntrusted } from './untrustedText.js'

export const SONG_LINE_PREFIX = '🎵 '

/** The legs of a song boost that pay the song carry this group. It marks them
 *  ♪ on the screen and decides the notes; it changes nothing about how a leg is
 *  paid, retried or checked. */
export const TRACK_GROUP = 'track'

/**
 * One payment, two blocks, no leg dropped (OnlyBoosts' combineTimeSplit): the
 * song's block at `pct`, the show's at the rest, each in its own proportions,
 * so the weights sum to 100. The song's legs come first, so the leg that
 * carries most of the boost is paid first and a wallet that cannot pay it
 * shows that at once.
 *
 * @param {{recipients: Array, totalWeight?: number}} showBundle  the episode's splits
 * @param {{recipients: Array}} songValue  /api/song's `value` (`split`, not `splitWeight`)
 * @param {number} pct  the window's remotePercentage, 0 < pct ≤ 100
 * @returns {{recipients: Array, totalWeight: number} | null}
 */
export function combineTimeSplit(showBundle, songValue, pct) {
  const p = Number(pct)
  if (!Number.isFinite(p) || p <= 0 || p > 100) return null
  const songRecips = (songValue?.recipients || []).filter((r) => Number(r?.split) > 0 && r?.address)
  if (!songRecips.length) return null
  const songTotal = songRecips.reduce((n, r) => n + Number(r.split), 0)
  const showRecips = (showBundle?.recipients || []).filter((r) => Number(r?.splitWeight) > 0)
  const showTotal = showRecips.reduce((n, r) => n + Number(r.splitWeight), 0)
  const showPct = showTotal > 0 ? 100 - p : 0
  const recipients = [
    ...songRecips.map((r) => {
      const leg = {
        name: r.name || r.address,
        address: r.address,
        type: r.type,
        splitWeight: (p * Number(r.split)) / songTotal,
        group: TRACK_GROUP,
      }
      if (r.customKey && r.customValue) { leg.customKey = String(r.customKey); leg.customValue = String(r.customValue) }
      return leg
    }),
    ...showRecips.map((r) => ({ ...r, splitWeight: showTotal > 0 ? (showPct * Number(r.splitWeight)) / showTotal : 0 })),
  ]
  const totalWeight = recipients.reduce((n, r) => n + r.splitWeight, 0)
  return totalWeight > 0 ? { recipients, totalWeight } : null
}

/** True when a leg that pays the song landed (paid, or uncertain and counted,
 *  the bots' credit-uncertain-as-paid policy). The one decision both notes and
 *  the receipt follow; a note that names a song nobody paid would credit it on
 *  OnlyBoosts. */
export function songLanded(legs) {
  return (legs || []).some((l) => l?.recipient?.group === TRACK_GROUP && (l?.status === 'paid' || l?.status === 'uncertain'))
}

/** True when the run pays the song: some leg of it is the song's. */
export function paysSong(recipients) {
  return (recipients || []).some((r) => r?.group === TRACK_GROUP)
}

/** True when paying the song needs keysend (a node recipient). */
export function songNeedsKeysend(recipients) {
  return (recipients || []).some((r) => r?.group === TRACK_GROUP && r?.type === 'node')
}

/** The song's NIP-73 pair for a note that already names the show and the
 *  episode: last, with no `k`. [] when there is no song. */
export function songNoteTags(song) {
  if (!song?.feedGuid || !song?.itemGuid) return []
  return [['i', `podcast:guid:${song.feedGuid}`], ['i', `podcast:item:guid:${song.itemGuid}`]]
}

// The song's text as both notes and the receipt carry it: the untrusted-text
// rule on one line of 200 code points, the bots' songs.song_line exactly
// (LB-back, 2026-12-10), so the two notes match and a forged receipt puts
// nothing new on the bots' standalone. The text comes from a song's own feed
// or Podcast Index, which the show does not control.
function songText(song) {
  return typeof song?.line === 'string' ? sanitizeUntrusted(song.line, { singleLine: true, limit: 200 }) : ''
}

/** The 🎵 line, or '' when the song has no line. */
export function songLine(song) {
  const text = songText(song)
  return text ? `${SONG_LINE_PREFIX}${text}` : ''
}

/** The per-leg kind 30078's intent tags. */
export function songLegTags(song) {
  if (!song?.feedGuid || !song?.itemGuid) return []
  return [
    ['remote_feed_guid', song.feedGuid],
    ['remote_item_guid', song.itemGuid],
    ['remote_pct', String(song.pct)],
  ]
}

/** The boost_receipt's outcome tags, for a boost whose song leg landed. */
export function songReceiptTags(song) {
  const tags = songLegTags(song)
  if (tags.length && songText(song)) tags.push(['remote_title', songText(song)])
  return tags
}

function clock(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}

function pctText(n) {
  const v = Number(n)
  return Number.isInteger(v) ? String(v) : v.toFixed(1).replace(/\.0$/, '')
}

/**
 * The line under the Boost Song button: what the button pays, stated before
 * the press (Reed, 2026-12-09: "list that caveat about 97% to the artist").
 * `label` is the button's own name, so the line reads against it.
 */
export function songBoostNote(song, label = 'Boost Song') {
  const name = song?.title ? `“${song.title}”` : 'the song'
  const by = song?.artist ? ` by ${song.artist}` : ''
  const at = Number.isFinite(Number(song?.start)) ? ` (played at ${clock(song.start)})` : ''
  const showPct = 100 - Number(song?.pct)
  const split = showPct > 0
    ? `${pctText(song.pct)}% goes to the artist and ${pctText(showPct)}% to the show`
    : 'all of it goes to the artist'
  return `${label} pays ${name}${by}${at}; ${split}.`
}

/** The line for a song whose payment details could not be read. */
export const SONG_UNAVAILABLE_NOTE = 'The song’s payment details couldn’t be read right now, so it can’t be boosted. The episode can.'
