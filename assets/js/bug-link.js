/* The "Report this" link beside an UNEXPECTED error.
 *
 * Ported from OnlyBoosts (their 03b4b713, 6ac384da and 83b71887 of
 * 2026-11-29; Reed's ask there) on 2026-12-06. The bug-report form (the
 * widget's BugReportModal) lives behind More ▾ → Report a bug, and nobody
 * finds it at the moment it matters. So it is offered beside an error the
 * site did not expect, and kept LOW PROFILE: small muted text after the
 * message, never a button that competes with the error or the way out of
 * it. A click opens the same form with the error, the page and the recent
 * site log filled in (bug-capture.js), which the person reads and edits
 * before sending; nothing is sent without their press.
 *
 * ⚠️ ONLY UNEXPECTED ERRORS. An outcome the site expects is not a bug, and a
 * Report link there only invites noise: the person declined a signature,
 * the wallet is short of sats, an address is missing, the clipboard is
 * blocked, a typed value is wrong, the microphone is blocked. `isReportable`
 * is the one rule, a list of those expected shapes; anything else an error
 * surface prints is reportable. A new expected outcome goes in EXPECTED, not
 * in a call site.
 *
 * The click on a page's link is handled by nav.js's delegated
 * `[data-lb-bug-trigger]` listener (on every page), which loads the widget
 * if it has not loaded and calls `LBLogin.openBugReport({ message, where })`.
 * The widget's own surfaces import `isReportable` from here
 * (login-widget/src/components/ReportLink.jsx) and open the form directly.
 *
 * No DOM and no clock at import: the widget bundles this file, and
 * scripts/test-bug-report.mjs imports it in Node.
 */

const EXPECTED = [
  // OnlyBoosts' list.
  /\b(reject|rejected|denied|declined|cancel|cancell?ed|aborted|dismissed)\b/i, // the person said no
  /\bclipboard\b/i,
  /insufficient|not enough (sats|balance|funds)|balance is too low/i,
  /hasn.t set a lightning address|lud06-only/i,
  /no value block|no payable recipients|can.t identify this/i,
  /nothing to (export|repost|write)|no npub for this/i,
  /still connecting/i,
  /wrong password|incorrect password|passwords? (do not|don.t) match|not a valid|doesn.t look like/i,
  /below the minimum|above the maximum|too (small|large) for this/i, // a recipient's own limits
  // This site's own (2026-12-06).
  /minimum boost is|sats per boost|enter a boost amount/i,                         // the amount field
  /wallet not connected|connect a wallet first|paste your nwc/i,                   // no wallet yet
  /storage is full/i,                                                              // the browser's quota
  /no nostr extension detected|needs to approve this site|still waiting on your extension|approval link above/i,
  /please paste your|must start with bunker|must be an nsec|invalid checksum|\binvalid key\b/i, // a typed key or link
  /set to a different account/i,                                                   // the signer switched accounts
  /microphone|under a second|shorter than a second|voice messages are up to|too large for a voice message/i,
  /couldn.t be read as audio|no file was chosen|can.t prepare audio files/i,       // the clip the person chose
  /can.t send keysend payments|doesn.t support keysend/i,                          // the wallet's own limits (2026-12-09)
  /song.s payment details couldn.t be read/i,                                      // a song's feed, not the site
]

/** True for an error message the site did not expect. */
export function isReportable(message) {
  const m = String(message ?? '').trim()
  if (!m) return false
  return !EXPECTED.some((re) => re.test(m))
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ))
}

export const REPORT_LABEL = 'Report this'

/** The link as markup, for a surface that paints with innerHTML. Empty for
 *  an expected outcome. `where` names the surface for the report. */
export function reportButtonHtml(message, where = '') {
  if (!isReportable(message)) return ''
  return `<button type="button" class="lb-report" data-lb-bug-trigger data-bug-msg="${esc(message)}" data-bug-where="${esc(where)}">${REPORT_LABEL}</button>`
}

/** The link as an element (browser only), or null for an expected outcome. */
export function reportButton(message, where = '') {
  if (!isReportable(message)) return null
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'lb-report'
  b.setAttribute('data-lb-bug-trigger', '')
  b.dataset.bugMsg = String(message)
  b.dataset.bugWhere = String(where || '')
  b.textContent = REPORT_LABEL
  return b
}

/* ⚠️ A REPORT IS PUBLIC: it is a note on relay.onlyboosts.social and
 * relay.mynostr.app and an issue on the public GitHub repository. So what is captured is scrubbed of every
 * secret shape this site handles before it reaches the form, and the person
 * still sees all of it before sending: a wallet connection string in any of
 * its spellings (it carries the wallet's secret), a remote signer's link, a
 * private or encrypted key, a Lightning invoice, an LNURL (a withdraw link
 * is a bearer claim on money), a Blossom upload's `Nostr …` authorisation,
 * any run of 64 or more hex digits (a key, a preimage and an id look alike),
 * a word list the length of a recovery phrase, and the value after a
 * `secret`, `clientSecret`, `privateKey`, `preimage`, `seed`, `mnemonic`,
 * `password` or `token` label. Then what identifies a person or a machine
 * rather than unlocking anything: an email address (its name; the domain is
 * kept, it is often the clue) and an IP address. The bug watcher redacts
 * nsec again on its way to GitHub; this is the first line, not the only
 * one. A new secret shape the site handles goes here, with a case in
 * scripts/test-bug-report.mjs.
 *
 * ⚠️ THE TEXT IS PERCENT-DECODED FIRST, UNTIL IT STOPS CHANGING (the
 * Coordinator's reviews, 2026-12-06; it was twice). A signer link inside another URL, or in a `[tag]` log line,
 * arrives as `bunker%3A%2F%2F…%26secret%3D…`, and the patterns below
 * matched only its hex: the `secret=` went out whole. Decoding first lets
 * every pattern see the plain form; twice covers a link encoded into a link.
 * Each run of `%XX` is decoded on its own, so a malformed one stays as it is
 * rather than failing the whole text. */
/* Between the words of a recovery phrase: spaces, commas or quotes, and
   (the Coordinator's review, 2026-12-06) a + or - joining them, or the
   numbering a phrase is often written with ("1. abandon 2) ability", or a
   bare number starting each line). Mid-line, numbering counts only with its
   stop or bracket, so a log line with bare counts between its words ("relay
   2 timeout then 3 retry") is not a phrase. */
const WORD_SEP = `(?:[\\s,"'+-]+(?:\\d{1,2}[.):][\\s,"'+-]*)?|[ \\t\\r,"'+-]*\\n\\s*\\d{1,2}[.):]?[ \\t,"'+-]+)`
// A run that starts right after "/" or "-" is a URL path or the middle of a
// slug, not a phrase (`/episodes/why-local-bitcoin-meetups-matter-…`).
const WORD_START = `(?<![\\/\\w-])`

/* A labelled secret (the Coordinator's reviews, 2026-12-06: `access_token=`,
   `"secretKey":"…"`, `nwcSecret=`, escaped JSON and `"hunter 2"` all went
   out whole). The label is a name with a secret word as one of its parts,
   however it is joined (`client_secret`, `clientSecret`, `nwcSecret`,
   `x-api-key`, `2fa_secret`, fused `accesstoken`); a `key` counts only
   beside a word that makes it private and never in a `pub…` name, so
   `pubkey`, `publicKey` and `keysend` stay. A name that only describes a
   secret stays too (`hasSecret`, `readSecret`, `maxTokens`, `token_type`),
   and so does a value of true, false, null or a bare number: those are the
   login diagnostics a report needs. The separator is whatever a log line, a
   query string or JSON (escaped or not) puts there, a line break after it
   included, and the value runs to its closing quote when quoted (to the end
   of the line when that quote never comes), to its matching bracket when it
   is an array or an object, else to the next space, comma, brace, quote,
   backslash or `&`. A label that is not a secret is stepped over, never its
   value, so a secret inside it (`url=…?token=…`) is still found. */
const SECRET_WORDS = new Set(['secret', 'secrets', 'token', 'tokens', 'password', 'passwords', 'passwd', 'pwd',
  'passphrase', 'preimage', 'preimages', 'mnemonic', 'privkey', 'nsec', 'credential', 'credentials', 'seed', 'seedphrase'])
const FUSED_WORDS = ['secret', 'token', 'password', 'passphrase', 'preimage', 'mnemonic', 'phrase']
const FUSED_HEADS = new Set(['client', 'access', 'refresh', 'api', 'auth', 'nwc', 'session', 'bearer', 'id', 'csrf', 'app',
  'private', 'wallet', 'recovery', 'master', 'shared', 'bot', 'user', 'seed', 'backup', 'signer', 'bunker'])
const KEY_QUALIFIER = new Set(['private', 'priv', 'secret', 'api', 'nwc', 'client', 'signing', 'sk', 'access', 'auth',
  'session', 'wallet', 'master', 'encryption', 'shared', 'conversation'])
const PHRASE_QUALIFIER = new Set(['seed', 'recovery', 'backup', 'secret', 'wallet', 'mnemonic'])
const DESCRIBES_HEAD = new Set(['has', 'is', 'read', 'get', 'set', 'max', 'min', 'num', 'count', 'total', 'use', 'should',
  'can', 'needs', 'show', 'store', 'drop', 'clear', 'wrap', 'unwrap', 'no', 'with', 'without', 'missing', 'valid', 'invalid'])
const DESCRIBES_TAIL = new Set(['type', 'types', 'count', 'length', 'len', 'size', 'ttl', 'expires', 'expiry', 'kind', 'format', 'state', 'status'])
const labelParts = (label) => label.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[\s_-]+/).filter(Boolean)
// A phrase's label (`mnemonic:`, `seed=`, `passphrase:`): its unquoted value
// is the rest of the line, words and all, since a value cut at the first
// space left eleven of twelve words (the Coordinator's re-check, 2026-12-06).
const PHRASE_PARTS = new Set(['seed', 'seeds', 'mnemonic', 'passphrase', 'phrase', 'seedphrase', 'words'])
// A password's label: a value of digits alone is still a password.
const PASSWORD_PARTS = new Set(['password', 'passwords', 'passwd', 'pwd', 'passphrase'])
function isSecretLabel(label) {
  const parts = labelParts(label)
  if (parts.length > 1 && (DESCRIBES_HEAD.has(parts[0]) || DESCRIBES_TAIL.has(parts[parts.length - 1]))) return false
  const pub = parts.some((p) => p.startsWith('pub'))
  return parts.some((p, i) =>
    SECRET_WORDS.has(p) ||
    FUSED_WORDS.some((w) => p.length > w.length && (p.endsWith(w) || p.endsWith(`${w}s`)) && FUSED_HEADS.has(p.slice(0, p.lastIndexOf(w)))) ||
    (p === 'phrase' && parts.some((q, j) => j !== i && PHRASE_QUALIFIER.has(q))) ||
    (!pub && p === 'key' && parts.some((q, j) => j !== i && KEY_QUALIFIER.has(q))) ||
    (!pub && p.length > 3 && p.endsWith('key') && KEY_QUALIFIER.has(p.slice(0, -3))))
}
const LABELLED_SRC = `(?<![A-Za-z0-9_])([A-Za-z0-9_][A-Za-z0-9_-]{0,63})(\\\\?["']?[ \\t]*[:=]\\s*)` +
  `(?:(\\\\?")((?:(?!\\\\?").)*)(\\\\?")?|(\\\\?')((?:(?!\\\\?').)*)(\\\\?')?|([\\[{])|([^\\s"',}&\\\\\\[{]+))`
// A value that says nothing secret: a flag, an absence, a small count. Never
// for a password's label, where "123456" is the password.
const PLAIN_VALUE = /^(?:true|false|null|undefined|-?\d{1,4})$/i
// Where an array or object value that opens at `from` ends: its matching
// bracket, else the end of the line. A bracket inside a quoted string does
// not count (`{"a":"x}y…"}`).
function bracketEnd(text, from) {
  const stack = []
  for (let i = from; i < text.length; i++) {
    const c = text[i]
    if (c === '\n') return i
    if (c === '"' || c === "'") {
      let j = i + 1
      while (j < text.length && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1
      if (j >= text.length || text[j] === '\n') return Math.min(j, text.length)
      i = j
      continue
    }
    if (c === '[' || c === '{') stack.push(c === '[' ? ']' : '}')
    else if (c === ']' || c === '}') {
      if (stack.pop() !== c) return i
      if (!stack.length) return i + 1
    }
  }
  return text.length
}
function scrubLabelled(text) {
  const re = new RegExp(LABELLED_SRC, 'g')
  let out = '', last = 0, m
  while ((m = re.exec(text))) {
    const [whole, label, sep, dq, , dqEnd, sq, , sqEnd, open, bare] = m
    const parts = labelParts(label)
    const skip = !isSecretLabel(label) ||
      (bare && PLAIN_VALUE.test(bare) && !parts.some((p) => PASSWORD_PARTS.has(p))) ||
      // An empty value at the end of its line: what follows the line break
      // is the next label, not this one's value (`token:\npassword: x`).
      // A label's separator is followed by a space or the line's end; a
      // value's (base64 padding, `abc:def`) is not.
      (bare && sep.includes('\n') && /^[\w-]+[:=](?=\s|$)/.test(bare))
    if (skip) { re.lastIndex = m.index + label.length; continue }
    let end = m.index + whole.length
    let value
    const from = m.index + label.length + sep.length
    if (open) {
      end = bracketEnd(text, from)
      value = '[redacted]'
    } else if (bare && parts.some((p) => PHRASE_PARTS.has(p) || p.endsWith('phrase'))) {
      const nl = text.indexOf('\n', from)
      end = nl < 0 ? text.length : nl
      value = '[redacted]'
    } else {
      value = dq ? `${dq}[redacted]${dqEnd || ''}` : sq ? `${sq}[redacted]${sqEnd || ''}` : '[redacted]'
    }
    out += text.slice(last, m.index) + label + sep + value
    last = end
    re.lastIndex = end
  }
  return out + text.slice(last)
}

/* A recovery phrase: twelve to twenty-four words of three to eight letters,
   in each of the three ways one is written: lower case (a capital first word
   allowed), Title Case, and capitals. Each run must keep ONE case on
   purpose: with the i flag a capitalised word mid-line no longer broke a
   run and real site lines were eaten (OnlyBoosts' "starter wallet open
   failed The account changed …"), while a site line of twelve Title Case
   or capitalised words does not occur. The blind spot left is a phrase that
   mixes them word by word. */
const WORD_LISTS = [
  [new RegExp(`${WORD_START}\\b[A-Za-z][a-z]{2,7}(?:${WORD_SEP}[a-z]{3,8}){11,23}\\b`, 'g'), '[word list]'],
  [new RegExp(`${WORD_START}\\b[A-Z][a-z]{2,7}(?:${WORD_SEP}[A-Z][a-z]{2,7}){11,23}\\b`, 'g'), '[word list]'],
  [new RegExp(`${WORD_START}\\b[A-Z]{3,8}(?:${WORD_SEP}[A-Z]{3,8}){11,23}\\b`, 'g'), '[word list]'],
]

const SECRETS = [
  // nostr+walletconnect://, nostrwalletconnect://, and the percent-encoded
  // form a connection string takes inside another URL (LB, 2026-12-06).
  [/nostr(?:\+|%2B)?walletconnect(?::|%3A)\S+/gi, '[wallet connection]'],
  [/(nostrconnect|bunker)(?::|%3A)(?:\/\/|%2F%2F)\S+/gi, '[signer link]'],
  [/\bnsec1[0-9a-z]+/gi, '[private key]'],
  [/\bncryptsec1[0-9a-z]+/gi, '[encrypted key]'],
  [/\bln(bc|tb|bcrt|tbs)[0-9a-z]{20,}/gi, '[invoice]'],
  [/\blnurl1[0-9a-z]{20,}/gi, '[lnurl]'],
  [/\bNostr\s+[A-Za-z0-9+/]{40,}={0,2}/g, 'Nostr [authorization]'],
  [/(?<![0-9a-f])[0-9a-f]{64,}(?![0-9a-f])/gi, '[hex]'],          // after 0x or sk_, and longer runs too
  // A recovery phrase (WORD_LISTS), before the labels: see scrubForReport.
  ...WORD_LISTS,
  scrubLabelled,
  // An Authorization header's credentials, in any case. Basic's must have a
  // digit, a capital or a symbol in it (base64 does), so "basic
  // instructions" stays; nothing ordinary follows "bearer".
  [/\b(Bearer|bearer|BEARER)\s+[A-Za-z0-9._~+/-]{8,}=*/g, '$1 [token]'],
  [/\b(Basic|basic|BASIC)\s+(?=[A-Za-z0-9._~+/-]*[0-9A-Z._~+/])[A-Za-z0-9._~+/-]{8,}=*/g, '$1 [token]'],
  // An email address: the name goes, the domain stays. A Lightning address
  // has the same shape and goes the same way; the domain is the useful part.
  [/(?<![\w.+-])[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})\b/g, '[address]@$1'],
  // IPv4, with its port. Not a browser version: "Chrome/120.0.0.0" follows
  // a letter and a slash, a host follows "//", a space or the start.
  [/(?<![\w.]|[A-Za-z]\/)(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\w.])(?::\d{1,5})?/g, '[ip]'],
  // IPv6: eight groups, or a run with "::" in it. A clock ("04:17:28") has
  // neither.
  [/(?<![\w:])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?|::[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})(?![\w:])/gi, '[ip]'],
]

/* `%XX` runs decoded, each on its own, left as they are when they do not
 * decode (a stray `%` or a broken UTF-8 sequence). */
function percentDecode(s) {
  return s.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try { return decodeURIComponent(run) } catch { return run }
  })
}

export function scrubForReport(text) {
  // Decoded until it stops changing, at most four times: a value encoded
  // three times went out whole when it was decoded twice (the Coordinator's
  // review, 2026-12-06).
  // A labelled value is scrubbed before decoding as well as after: decoding
  // turns `%2C`, `%20` or `%26` inside it into the very characters that end
  // it (`password=p%40ss%2Cw0rd` left `,w0rd`).
  // The word lists go first in that raw pass too, or a labelled phrase lost
  // its first word to the label and kept eleven, one short of a list.
  let s = String(text ?? '')
  for (const [re, to] of WORD_LISTS) s = s.replace(re, to)
  s = scrubLabelled(s)
  for (let i = 0; i < 4; i++) {
    const next = percentDecode(s)
    if (next === s) break
    s = next
  }
  for (const rule of SECRETS) s = typeof rule === 'function' ? rule(s) : s.replace(rule[0], rule[1])
  return s
}
