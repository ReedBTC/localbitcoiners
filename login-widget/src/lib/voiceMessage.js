/**
 * Voice boosts: the rules for where a recorded clip goes in the boost, kept
 * pure so `scripts/test-voice-message.mjs` can hold them in Node.
 *
 * A voice message is an MP3 on blossom.primal.net whose link rides in the
 * boost MESSAGE. That one choice is why nothing else had to change: the
 * message already reaches every place a boost lands (the keysend TLV, the
 * kind 30078 receipt the bots read, the ledger's message column, the
 * site-signed show note, the donor's own note and the bots' fallback
 * standalone), and the boost cards turn a link to an audio file into a player
 * (note-media.js#mediaKindOf → 'audio'). Fountain, Helipad and other Nostr
 * clients show it as a link.
 *
 * ⚠️ THE LINK GOES LAST AND THE TEXT YIELDS TO IT. The show note cuts its
 * message at SHOW_NOTE_MAX_MESSAGE, so a long text with the link after it
 * would lose the link and the clip with it. `composeVoiceMessage` cuts the
 * TEXT instead, which never bites in practice (the longest website message in
 * the ledger was 851 characters on 2026-12-06; the field counts the clip's
 * line toward its 1,500 from the moment the clip is attached, and says so
 * when words written before it no longer fit).
 */
import { SHOW_NOTE_MAX_MESSAGE } from './boostagram.js'
import { sliceOutsideMentions } from '../../../assets/js/mention-search.js'
import { splitGif } from './gif.js'

// Reed's limit, 2026-11-27. The recorder stops itself here and an attached
// file longer than this (plus the slack below) is refused.
export const VOICE_MAX_SECONDS = 180
// A file a few hundred milliseconds over is a three-minute recording made
// elsewhere, not a longer one.
export const VOICE_FILE_SLACK_SECONDS = 1

export const VOICE_BLOSSOM_SERVER = 'https://blossom.primal.net'

// What Primal answers for an audio/mpeg upload: the server, the blob's
// sha256, ".mp3". Checked before the link goes into a payment, so a changed
// or hostile answer can never put some other URL into the boost.
const VOICE_URL_RE = /^https:\/\/blossom\.primal\.net\/([0-9a-f]{64})\.mp3$/

export function voiceClipHash(url) {
  const m = VOICE_URL_RE.exec(String(url || ''))
  return m ? m[1] : ''
}

// A link is "https://blossom.primal.net/" (27) + 64 + ".mp3" (4) = 95
// characters; with the newline before it the text may have the rest.
export const VOICE_URL_LENGTH = 95
export const VOICE_TEXT_MAX = SHOW_NOTE_MAX_MESSAGE - VOICE_URL_LENGTH - 1

// ⚠️ THE TEXT IS THE MENTION-EXPANDED MESSAGE, AND THE CUT NEVER LANDS INSIDE
// A MENTION. The form expands `@label` to `nostr:npub1…` (69 characters)
// BEFORE composing, so the cut sees what will be published; the field measures
// the expanded text against VOICE_TEXT_MAX already, and this cut is what still
// bites when a clip is attached to a text written longer than that. A cut
// mid-npub would name nobody, so `sliceOutsideMentions` drops a mention it
// cannot keep whole.
//
// ⚠️ A PICKED GIF IS THE TEXT'S LAST LINE (gif.js#withGif) AND YIELDS TO
// NOTHING BUT THE CLIP. The order is words, GIF, clip, and when the cut bites
// it is the WORDS that are shortened, never the GIF's link: the booster saw
// the GIF under the field, and a link cut part way is a dead one. The form's
// limit counts the GIF's line too, so this too never bites in practice.
export function composeVoiceMessage(text, url) {
  const clip = String(url || '').trim()
  const body = String(text || '').trim()
  if (!clip) return body
  if (!body) return clip
  const { text: words, gifUrl } = splitGif(body)
  const tail = gifUrl ? `${gifUrl}\n${clip}` : clip
  const room = Math.max(0, SHOW_NOTE_MAX_MESSAGE - tail.length - 1)
  const kept = sliceOutsideMentions(words, room).trimEnd()
  return kept ? `${kept}\n${tail}` : tail
}

// "1:05", seconds floored. The recorder's countdown passes Math.ceil(left), so
// it reads 3:00 through the first second and 0:00 only at the cut.
export function formatClock(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

// The name a saved copy gets: the episode when there is one, else the show.
export function voiceFilename(episodeNumber) {
  const n = Number(episodeNumber)
  const ep = Number.isInteger(n) && n > 0 ? `-ep${String(n).padStart(3, '0')}` : ''
  return `local-bitcoiners-voice-boost${ep}.mp3`
}

// The loudness of each ~85 ms batch, bucketed into `bars` values between 0
// and 1 for the review player's waveform. The loudest bar is 1; silence stays
// a sliver so the shape still reads as a recording.
export function bucketPeaks(levels, bars = 48) {
  const src = Array.isArray(levels) ? levels : Array.from(levels || [])
  if (!src.length) return Array(bars).fill(0.06)
  const out = []
  for (let b = 0; b < bars; b++) {
    const from = Math.floor((b * src.length) / bars)
    const to = Math.max(from + 1, Math.floor(((b + 1) * src.length) / bars))
    let peak = 0
    for (let i = from; i < to && i < src.length; i++) peak = Math.max(peak, Number(src[i]) || 0)
    out.push(peak)
  }
  const top = Math.max(...out)
  return out.map(v => Math.max(0.06, top > 0 ? v / top : 0))
}
