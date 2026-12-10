/**
 * The invoice amount check on the zap and merch paths: `assets/js/bolt11-amount.js`,
 * and the widget's refusal of an invoice with no amount on the boost legs
 * (`login-widget/src/lib/boostagram.js#isAmountlessBolt11`).
 *
 * Run: node scripts/test-bolt11-amount.mjs
 *
 * No network. The invoices are BOLT 11's own test vectors (the amount lives
 * in the human-readable part, so the data part is cut short here):
 *
 *   1. The amount is read off the part before the LAST "1", every multiplier.
 *   2. No amount, an unreadable amount and a non-mainnet invoice read as null,
 *      and the problem line refuses them; only an exact match passes.
 *   3. Both call sites check the invoice before anything is paid.
 *   4. The widget refuses an amountless invoice before its mismatch check.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { invoiceAmountMsats, invoiceAmountProblem } from '../assets/js/bolt11-amount.js'
import { isAmountlessBolt11 } from '../login-widget/src/lib/boostagram.js'

let passed = 0
function ok(label, fn) {
  try { fn(); passed++; console.log(`  ✓ ${label}`) }
  catch (err) { console.error(`  ✗ ${label}\n    ${err.message}`); process.exitCode = 1 }
}

const DATA = '1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpu'
const inv = (hrp) => hrp + DATA

console.log('invoiceAmountMsats')
ok('every multiplier, read off the human-readable part', () => {
  assert.equal(invoiceAmountMsats(inv('lnbc2500u')), 250_000_000)
  assert.equal(invoiceAmountMsats(inv('lnbc20m')), 2_000_000_000)
  assert.equal(invoiceAmountMsats(inv('lnbc210n')), 21_000)
  assert.equal(invoiceAmountMsats(inv('lnbc9678785340p')), 967_878_534)
  assert.equal(invoiceAmountMsats(inv('lnbc1')), 100_000_000_000)
})
ok('the separator is the last "1", so an amount full of ones still reads', () => {
  assert.equal(invoiceAmountMsats(inv('lnbc110n')), 11_000)
  assert.equal(invoiceAmountMsats(inv('lnbc11u')), 1_100_000)
})
ok('case, whitespace and a lightning: prefix do not matter', () => {
  assert.equal(invoiceAmountMsats('  LIGHTNING:' + inv('LNBC210N').toUpperCase() + ' '), 21_000)
})
ok('no amount, unreadable, or not mainnet: null', () => {
  assert.equal(invoiceAmountMsats(inv('lnbc')), null)
  assert.equal(invoiceAmountMsats(inv('lnbc25x')), null)
  assert.equal(invoiceAmountMsats(inv('lnbc015u')), null)
  assert.equal(invoiceAmountMsats(inv('lnbc11p')), null)
  assert.equal(invoiceAmountMsats(inv('lntb20m')), null)
  assert.equal(invoiceAmountMsats(inv('lnbcrt20m')), null)
  assert.equal(invoiceAmountMsats(''), null)
  assert.equal(invoiceAmountMsats(null), null)
  assert.equal(invoiceAmountMsats('lnbc'), null)
})

console.log('invoiceAmountProblem')
ok('an exact match passes', () => {
  assert.equal(invoiceAmountProblem(inv('lnbc210n'), 21_000), null)
})
ok('a larger invoice is refused, and the line says nothing was paid', () => {
  const p = invoiceAmountProblem(inv('lnbc5m'), 21_000)
  assert.equal(p, 'The Lightning invoice asked for 500,000 sats instead of 21, so nothing was paid.')
})
ok('a smaller one too: the figure must be the one asked for', () => {
  assert.match(invoiceAmountProblem(inv('lnbc200n'), 21_000), /asked for 20 sats instead of 21/)
})
ok('no amount or an unreadable one is refused', () => {
  assert.match(invoiceAmountProblem(inv('lnbc'), 21_000), /did not state the 21 sats/)
  assert.match(invoiceAmountProblem('not an invoice', 21_000), /nothing was paid/)
})

console.log('call sites')
const zapSrc = fs.readFileSync(new URL('../assets/js/boost-actions.js', import.meta.url), 'utf8')
const merchSrc = fs.readFileSync(new URL('../assets/js/merch.js', import.meta.url), 'utf8')
ok('the zap checks the invoice against its own msats before any pay call', () => {
  const check = zapSrc.indexOf('invoiceAmountProblem(invoice, msats)')
  assert.ok(check > 0, 'no check')
  for (const pay of ['payInvoiceVerified(invoice', 'sendPayment(invoice', 'return { paid: false, invoice']) {
    const at = zapSrc.indexOf(pay)
    assert.ok(at < 0 || at > check, `${pay} comes before the check`)
  }
})
ok('merch checks the invoice inside fetchInvoice, before it is returned', () => {
  const fn = merchSrc.slice(merchSrc.indexOf('async function fetchInvoice'))
  const check = fn.indexOf('invoiceAmountProblem(res.pr, amountMsat)')
  assert.ok(check > 0, 'no check'); assert.ok(check < fn.indexOf('return { pr: res.pr'))
})

console.log('the widget\'s boost legs')
const bgSrc = fs.readFileSync(new URL('../login-widget/src/lib/boostagram.js', import.meta.url), 'utf8')
ok('isAmountlessBolt11 is true only for "lnbc" with nothing before the separator', () => {
  assert.equal(isAmountlessBolt11(inv('lnbc')), true)
  assert.equal(isAmountlessBolt11(inv('LNBC').toUpperCase()), true)
  assert.equal(isAmountlessBolt11(inv('lnbc1')), false)
  assert.equal(isAmountlessBolt11(inv('lnbc2500u')), false)
  assert.equal(isAmountlessBolt11(''), false)
})
ok('fetchLnurlInvoice refuses an amountless invoice before its mismatch check', () => {
  const fn = bgSrc.slice(bgSrc.indexOf('export async function fetchLnurlInvoice'))
  const refuse = fn.indexOf('isAmountlessBolt11(data.pr)')
  assert.ok(refuse > 0, 'no refusal'); assert.ok(refuse < fn.indexOf('bolt11AmountMsats(data.pr)'))
})

console.log(`\n${passed} passed${process.exitCode ? ', with failures' : ''}`)
