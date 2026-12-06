/**
 * A GIF in a boost message, ported from OnlyBoosts (their d571c5a1, ob-v275,
 * merged 2026-11-18) on Reed's ask, 2026-12-06.
 *
 * The picker in `components/GifPicker.jsx` searches gifs.nostr.build, and the
 * GIF a booster picks travels as ONE LINK ON ITS OWN LINE AFTER THE WORDS:
 *
 *     great episode
 *     https://gifs.nostr.build/<sha256>.gif
 *
 * That one string is the message, exactly as the voice clip's link is
 * (`voiceMessage.js`), and for the same reason: the message already reaches
 * every place a boost lands (the keysend TLV, the LNURL comment, the kind
 * 30078 receipt the bots read, the ledger, the site-signed show note, the
 * booster's own note and the bots' standalone), so nothing downstream had to
 * change and the show note stays byte-identical with the bots' for the same
 * message. On the show and episode forms the voice clip's link, when there is
 * one, comes after the GIF's: words, GIF, clip.
 *
 * ⚠️ NO `imeta` TAG, ANYWHERE. OnlyBoosts writes a NIP-92 tag and validates it
 * in its oracle; this site does not, as the voice clip does not: a client
 * draws a bare .gif link inline, and our cards draw it through
 * `assets/js/note-media.js` (image by extension). So `/api/sign-boost` needed
 * no change, and the show family still refuses any tag it does not know.
 *
 * ⚠️ THE LINK SPENDS THE MESSAGE'S CHARACTERS. Measured by OnlyBoosts over
 * 1,200 search results: 93 characters for 87% of them, 105 for 12%, 106 at
 * most. Both forms count the link like any other text and decline a pick that
 * would not fit; nothing is shortened to make room for it. Every later cut
 * (`sliceOutsideMentions`) drops a link whole rather than cutting into it.
 *
 * ⚠️ ONLY A LINK THIS FILE RECOGNISES IS TREATED AS A GIF, and the pattern is
 * the whole of what the API hands out as an item's `url`: the host, one path
 * segment, `.gif` or `.webp`. A preview or video URL (`/anim/…`, `/mp4/…`)
 * has a second segment and does not fit, on purpose: those are for picking,
 * never for posting.
 */
export const GIF_HOST = 'https://gifs.nostr.build'
export const GIF_URL_RE = /^https:\/\/gifs\.nostr\.build\/[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.(?:gif|webp)$/

export function isGifUrl(url) {
  return typeof url === 'string' && GIF_URL_RE.test(url)
}

/** The message with the GIF's link on a line of its own after it; the bare
 *  link when there are no words, and the words alone when there is no GIF. */
export function withGif(text, url) {
  const t = String(text || '').trim()
  if (!isGifUrl(url)) return t
  return t ? `${t}\n${url}` : url
}

/** `withGif` undone: the words, and the GIF link when the message ends on one.
 *  The Podcast Boosts note builders use it to put the link outside the
 *  quotation marks, where a client's link parser reads it clean, and
 *  `composeVoiceMessage` uses it so the words yield to both links. A link
 *  typed by hand as the last line is the same string and gets the same
 *  treatment. */
export function splitGif(message) {
  const m = String(message || '').trim()
  const at = m.lastIndexOf('\n')
  const last = at < 0 ? m : m.slice(at + 1)
  if (!isGifUrl(last)) return { text: m, gifUrl: '' }
  return { text: at < 0 ? '' : m.slice(0, at).trimEnd(), gifUrl: last }
}

const onHost = (u) => (typeof u === 'string' && u.startsWith(`${GIF_HOST}/`) && !u.includes('#') ? u : '')

/** What the form keeps of a picked search result: the link it posts and the
 *  small preview it shows under the field. Null for anything that is not one
 *  of the API's own items. The size and type are kept as OnlyBoosts keeps
 *  them; nothing here writes them into a tag. */
export function pickedGif(item) {
  if (!item || !isGifUrl(item.url)) return null
  const dim = (n) => { const v = Math.round(Number(n)); return v > 0 && v <= 99999 ? v : 0 }
  const preview = item.previews?.w240 || item.previews?.medium || null
  return {
    url: item.url,
    width: dim(item.width),
    height: dim(item.height),
    format: item.format === 'webp' || (item.format !== 'gif' && /\.webp$/.test(item.url)) ? 'webp' : 'gif',
    title: String(item.title || '').trim().slice(0, 120),
    animated: onHost(preview?.animated),
    still: onHost(preview?.still),
  }
}
