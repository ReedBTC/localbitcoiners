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
 * `password` or `token` label. The bug watcher redacts nsec again on its way
 * to GitHub; this is the first line, not the only one. A new secret shape
 * the site handles goes here, with a case in scripts/test-bug-report.mjs. */
const SECRETS = [
  // nostr+walletconnect://, nostrwalletconnect://, and the percent-encoded
  // form a connection string takes inside another URL (LB, 2026-12-06).
  [/nostr(?:\+|%2B)?walletconnect(?::|%3A)\S+/gi, '[wallet connection]'],
  [/(nostrconnect|bunker):\/\/\S+/gi, '[signer link]'],
  [/\bnsec1[0-9a-z]+/gi, '[private key]'],
  [/\bncryptsec1[0-9a-z]+/gi, '[encrypted key]'],
  [/\bln(bc|tb|bcrt|tbs)[0-9a-z]{20,}/gi, '[invoice]'],
  [/\blnurl1[0-9a-z]{20,}/gi, '[lnurl]'],
  [/\bNostr\s+[A-Za-z0-9+/]{40,}={0,2}/g, 'Nostr [authorization]'],
  [/(?<![0-9a-f])[0-9a-f]{64,}(?![0-9a-f])/gi, '[hex]'],          // after 0x or sk_, and longer runs too
  /* Spaces, commas, a JSON array, a capital first word. Case-sensitive after
     the first word on purpose: with the i flag a capitalised word mid-line
     no longer broke a run and real site lines were eaten (OnlyBoosts'
     "starter wallet open failed The account changed …"). The one blind spot
     is a phrase typed all in capitals. */
  [/\b[A-Za-z][a-z]{2,7}(?:[\s,"']+[a-z]{3,8}){11,23}\b/g, '[word list]'],
  [/\b(secret|client_?secret|private_?key|privkey|preimage|seed|mnemonic|password|passphrase|token)(\s*["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1$2[redacted]'],
]
export function scrubForReport(text) {
  let s = String(text ?? '')
  for (const [re, to] of SECRETS) s = s.replace(re, to)
  return s
}
