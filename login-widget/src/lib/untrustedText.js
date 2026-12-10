/**
 * One rule for text a stranger wrote that the show's key will sign.
 *
 * The Primal worm of 2026-12-09 (PrimalHQ/primal-web-app #253) spread through
 * a note token like `javascript:...//HTTPs://player.twitch.tv/abc`: a client's
 * unanchored embed regex took it for a Twitch link and made it an iframe src.
 * The notes /api/sign-boost signs carry a booster's message and name, and the
 * Podcast Boosts note another podcast's titles, under the show's key, so a
 * payload sent with a boost would be republished by us.
 *
 * ⚠️ THIS IS THE JAVASCRIPT COPY OF THE BOTS' RULE
 * (`bots/shared/untrusted_text.py`, whose docstring is the rule). The site's
 * show note and the bots' standalone must read alike, so the two sides apply
 * the same rule, and `scripts/test-untrusted-text.mjs` runs this module
 * against the bots' own vectors (`bots/shared/fixtures/untrusted_text_vectors.json`),
 * never a copy of them. Change one side and change the other.
 *
 * The rule, in order:
 *   1. CR LF, a lone CR, NEL, U+2028 and U+2029 become LF.
 *   2. Invisible and control characters are removed (the class below); TAB
 *      and LF stay, and so do ZWJ/ZWNJ, variation selectors and tag
 *      characters, which joined emoji, Persian and flags need.
 *   3. A single-line field (a name, a title) loses U+1F4F1 (📱, what the
 *      `via` line is parsed by) and has each whitespace run made one space.
 *   4. Scanning left to right, a whole http(s) link is kept as typed; any
 *      other scheme that does not follow a scheme character and is followed
 *      at once by a non-space gets one space after its colon, unless it is
 *      http, https, nostr, lightning or bitcoin.
 *   5. Leading and trailing whitespace is trimmed.
 *   6. A single-line field is cut to its limit in CODE POINTS and trimmed.
 *
 * Every output is a fixed point, which is what the oracle checks: it signs
 * content only when `sanitizeUntrusted(content) === content`.
 *
 * Whitespace is JavaScript's \s, which the Python side spells out as JS_SPACE.
 *
 * ⚠️ NO LOOKBEHIND. The Python regex uses one for step 4; a lookbehind in a
 * JS regex literal is a SyntaxError on Safari before 16.4, which would stop
 * the whole bundle. `neutraliseSchemes` walks the string instead, trying the
 * same two patterns at each position in the same order, which is what
 * Python's `re.sub` does.
 */

const LINE_BREAKS = /\r\n|[\r\u0085\u2028\u2029]/g
const INVISIBLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]+/g
const PHONE = '\u{1F4F1}'
const LINK_AT = /[Hh][Tt][Tt][Pp][Ss]?:\/\/\S+/y
const SCHEME_AT = /[A-Za-z][A-Za-z0-9+.\-]*:(?=\S)/y
const SCHEME_CHAR = /[A-Za-z0-9+.\-]/
const SAFE_SCHEMES = new Set(['http', 'https', 'nostr', 'lightning', 'bitcoin'])

export const SENDER_NAME_CHARS = 40

function neutraliseSchemes(s) {
  let out = ''
  let i = 0
  while (i < s.length) {
    LINK_AT.lastIndex = i
    let m = LINK_AT.exec(s)
    if (m) { out += m[0]; i += m[0].length; continue }
    if (i === 0 || !SCHEME_CHAR.test(s[i - 1])) {
      SCHEME_AT.lastIndex = i
      m = SCHEME_AT.exec(s)
      if (m) {
        out += SAFE_SCHEMES.has(m[0].slice(0, -1).toLowerCase()) ? m[0] : m[0] + ' '
        i += m[0].length
        continue
      }
    }
    out += s[i]
    i++
  }
  return out
}

const trim = (s) => s.replace(/^\s+|\s+$/g, '')

/**
 * The rule above. `singleLine` is for names and titles; `limit` (code points)
 * applies to them only. null and '' come back as ''.
 */
export function sanitizeUntrusted(text, { singleLine = false, limit = null } = {}) {
  let s = String(text ?? '')
  s = s.replace(LINE_BREAKS, '\n')
  s = s.replace(INVISIBLE, '')
  if (singleLine) s = s.split(PHONE).join('').replace(/\s+/g, ' ')
  s = neutraliseSchemes(s)
  s = trim(s)
  if (singleLine && limit) {
    const cps = Array.from(s)
    if (cps.length > limit) s = trim(cps.slice(0, limit).join(''))
  }
  return s
}

/** A booster's display name: one line, 40 code points. */
export function sanitizeName(text) {
  return sanitizeUntrusted(text, { singleLine: true, limit: SENDER_NAME_CHARS })
}
