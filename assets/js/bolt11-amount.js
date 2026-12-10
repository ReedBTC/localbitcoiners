/* What a Lightning invoice demands, read off its bolt11 human-readable part.
 * Pure, no DOM.
 *
 * ⚠️ THE INVOICE MUST DEMAND WHAT WE ASKED FOR (the Coordinator's review after
 * the Primal worm, 2026-12-09). A zap and a merch checkout ask a stranger's
 * LNURL endpoint for an invoice of a stated amount and hand whatever comes
 * back to the wallet, which pays the bolt11's figure, silently over NWC. A
 * note author controls their own lud16 and a seller their own, so a 21-sat
 * zap answered with a 500,000-sat invoice would be paid in full. LUD-06 asks
 * the wallet to check this; the boost legs do (the widget's
 * boostagram.js#fetchLnurlInvoice), and these pages now do too.
 *
 * Stricter than the widget's reader on purpose: an invoice with no amount, or
 * one this cannot read, is refused here rather than allowed through, since an
 * LNURL-pay invoice always carries the amount it was asked for.
 *
 * The human-readable part is everything before the LAST "1": bech32's data
 * part never contains one. Mainnet only (`lnbc`); this site pays nothing else.
 */

/** The invoice's amount in millisats, or null (no amount, unreadable, not mainnet). */
export function invoiceAmountMsats(invoice) {
  const s = String(invoice || '').trim().toLowerCase().replace(/^lightning:/, '')
  const sep = s.lastIndexOf('1')
  if (sep < 4) return null
  const m = /^lnbc(\d+)([munp]?)$/.exec(s.slice(0, sep))
  if (!m || /^0/.test(m[1])) return null
  const value = Number(m[1])
  if (!Number.isSafeInteger(value) || value <= 0) return null
  // 1 BTC = 1e11 msat; the multiplier scales the value down from whole bitcoin.
  let msats
  switch (m[2]) {
    case 'm': msats = value * 1e8; break
    case 'u': msats = value * 1e5; break
    case 'n': msats = value * 100; break
    // pico-bitcoin is finer than a msat, so it must be a multiple of 10.
    case 'p': msats = value % 10 === 0 ? value / 10 : null; break
    default:  msats = value * 1e11
  }
  return Number.isSafeInteger(msats) ? msats : null
}

/**
 * null when `invoice` demands exactly `expectedMsats`, else the sentence to
 * show: nothing has been paid when this is said.
 */
export function invoiceAmountProblem(invoice, expectedMsats) {
  const got = invoiceAmountMsats(invoice)
  if (got === expectedMsats) return null
  const want = Math.round(expectedMsats / 1000).toLocaleString('en-US')
  if (got === null) return `The Lightning invoice did not state the ${want} sats asked for, so nothing was paid.`
  const have = (got / 1000).toLocaleString('en-US', { maximumFractionDigits: 3 })
  return `The Lightning invoice asked for ${have} sats instead of ${want}, so nothing was paid.`
}
