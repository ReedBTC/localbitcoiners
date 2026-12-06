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

/* ⚠️ A REPORT IS PUBLIC: it is a note on relay.mynostr.app and an issue on
 * the public GitHub repository. So what is captured is scrubbed of every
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
 * ⚠️ THE TEXT IS PERCENT-DECODED FIRST, TWICE (the Coordinator's review,
 * 2026-12-06). A signer link inside another URL, or in a `[tag]` log line,
 * arrives as `bunker%3A%2F%2F…%26secret%3D…`, and the patterns below
 * matched only its hex: the `secret=` went out whole. Decoding first lets
 * every pattern see the plain form; twice covers a link encoded into a link.
 * Each run of `%XX` is decoded on its own, so a malformed one stays as it is
 * rather than failing the whole text. */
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
  /* A recovery phrase: twelve to twenty-four words of three to eight letters
     with spaces, commas or quotes between, in each of the three ways one is
     written: lower case (a capital first word allowed), Title Case, and
     capitals. Each run must keep ONE case on purpose: with the i flag a
     capitalised word mid-line no longer broke a run and real site lines
     were eaten (OnlyBoosts' "starter wallet open failed The account changed
     …"), while a site line of twelve Title Case or capitalised words does
     not occur. The blind spot left is a phrase that mixes them word by word. */
  [/\b[A-Za-z][a-z]{2,7}(?:[\s,"']+[a-z]{3,8}){11,23}\b/g, '[word list]'],
  [/\b[A-Z][a-z]{2,7}(?:[\s,"']+[A-Z][a-z]{2,7}){11,23}\b/g, '[word list]'],
  [/\b[A-Z]{3,8}(?:[\s,"']+[A-Z]{3,8}){11,23}\b/g, '[word list]'],
  [/\b(secret|client_?secret|private_?key|privkey|preimage|seed|mnemonic|password|passphrase|token)(\s*["']?\s*[:=]\s*["']?)[^\s"',}&]+/gi, '$1$2[redacted]'],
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
  let s = percentDecode(percentDecode(String(text ?? '')))
  for (const [re, to] of SECRETS) s = s.replace(re, to)
  return s
}
