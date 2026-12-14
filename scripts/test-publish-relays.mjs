/* Where the site publishes its kind 1 notes, after relay.onlyboosts.social
 * took over the relay half of relay.mynostr.app (2026-12-13).
 *
 * What a change elsewhere would break, held here:
 *   - bug reports go to relay.onlyboosts.social first and relay.mynostr.app
 *     second, both through one explicit relay set, never the pool, and the
 *     built bundle carries the pair;
 *   - every boost note goes to relay.onlyboosts.social first
 *     (SHARE_NOTE_RELAYS), and the two kind 1s that are not boosts (the
 *     calendar announcement, the donation note) leave it out, since its
 *     policy keeps a kind 1 only with a podcast `i` tag and a boost signal;
 *   - it is never in BOOSTAGRAM_RELAYS (the 30078 receipts: it keeps those
 *     only under OnlyBoosts' own `d` names) and never in a read set (it
 *     holds bug reports);
 *   - the two calendar paths await toNostrEvent (async in NDK): un-awaited,
 *     a Promise reached the publisher, which sent nothing (lb-v87 to lb-v128).
 *
 * Run: node scripts/test-publish-relays.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname
const read = (p) => readFileSync(join(ROOT, p), 'utf8')

let failed = 0
let passed = 0
function check(name, fn) {
  try { fn(); passed++; console.log('  ✓', name) }
  catch (e) { failed++; console.log('  ✗', name); console.log('     ', e.message) }
}

const NEW = 'wss://relay.onlyboosts.social'
const OLD = 'wss://relay.mynostr.app'
const listOf = (src, name) => {
  const m = src.match(new RegExp(`const ${name} = \\[([^\\]]*)\\]`))
  assert.ok(m, `${name} not found`)
  return [...m[1].matchAll(/'([^']+)'|(\b[A-Z_]+\b)/g)].map(x => x[1] || x[2])
}

console.log('\nBug reports:')
const bug = read('login-widget/src/lib/bugReport.js')
check('BUG_RELAYS is the new relay, then the old one', () => {
  assert.deepEqual(listOf(bug, 'BUG_RELAYS'), [NEW, OLD])
})
check('published through one explicit relay set, never the pool', () => {
  assert.match(bug, /NDKRelaySet\.fromRelayUrls\(BUG_RELAYS, ndk, false\)/)
  assert.doesNotMatch(bug, /ev\.publish\(\)/)
})
check('the built bundle carries the pair', () => {
  const bundle = read('assets/widgets/login-widget.js')
  assert.ok(bundle.includes(`["${NEW}","${OLD}"]`) || bundle.includes(`['${NEW}','${OLD}']`),
    'rebuild the widget: cd login-widget && npm run build')
})

console.log('\nBoost notes:')
const ba = read('login-widget/src/lib/boostagram.js')
check('SHARE_NOTE_RELAYS starts with the boost-only relay', () => {
  assert.match(ba, new RegExp(`const BOOST_ONLY_RELAY = '${NEW.replace(/\./g, '\\.')}'`))
  assert.equal(listOf(ba, 'SHARE_NOTE_RELAYS')[0], 'BOOST_ONLY_RELAY')
})
check('never in BOOSTAGRAM_RELAYS (the receipts)', () => {
  const list = listOf(ba, 'BOOSTAGRAM_RELAYS')
  assert.ok(!list.includes(NEW) && !list.includes('BOOST_ONLY_RELAY'))
})
check('publishSignedKindOne leaves it out on { boost: false }', () => {
  assert.match(ba, /export async function publishSignedKindOne\(signedEvent, \{ boost = true \} = \{\}\)/)
  assert.match(ba, /boost \? SHARE_NOTE_RELAYS : SHARE_NOTE_RELAYS\.filter\(u => u !== BOOST_ONLY_RELAY\)/)
})
check('the calendar announcement is not a boost', () => {
  assert.match(read('login-widget/src/lib/eventAnnouncement.js'),
    /publishSignedKindOne\(await event\.toNostrEvent\(\), \{ boost: false \}\)/)
})
check('the donation note is not a boost; every other external note is', () => {
  const m = read('login-widget/src/components/ExternalBoostModal.jsx')
  const calls = [...m.matchAll(/publishSignedKindOne\(([^)]*)\)/g)].map(x => x[1])
  assert.equal(calls.length, 2)
  for (const c of calls) assert.match(c, /, \{ boost: !donation \}$/)
})
check('every other caller publishes as a boost (no option)', () => {
  for (const p of ['login-widget/src/lib/boostQueue.js', 'login-widget/src/lib/boostagram.js']) {
    for (const [, args] of read(p).matchAll(/[^.\w]publishSignedKindOne\(([^)]*\)?)\)/g)) {
      assert.doesNotMatch(args, /boost:/, `${p}: ${args}`)
    }
  }
})

console.log('\nRead sets:')
check('neither bug relay is read from', () => {
  for (const p of ['login-widget/src/lib/ndk.js', 'assets/js/boosts-thread.js', 'assets/js/episode-enhance.js',
    'assets/js/merch.js', 'login-widget/src/lib/eventPublish.js']) {
    const s = read(p)
    assert.ok(!s.includes('relay.onlyboosts.social') && !s.includes('wss://relay.mynostr.app'), p)
  }
})

console.log('\nThe calendar paths:')
check('eventPublish awaits the signed event', () => {
  const s = read('login-widget/src/lib/eventPublish.js')
  assert.match(s, /const signed = await event\.toNostrEvent\(\)/)
})
check('no un-awaited toNostrEvent handed to a publisher', () => {
  for (const p of ['login-widget/src/lib/eventPublish.js', 'login-widget/src/lib/eventAnnouncement.js',
    'login-widget/src/lib/boostQueue.js', 'login-widget/src/components/ExternalBoostModal.jsx']) {
    for (const line of read(p).split('\n')) {
      if (/^\s*(\/\/|\*)/.test(line)) continue
      if (/toNostrEvent\(\)/.test(line)) assert.match(line, /await [\w.]*toNostrEvent\(\)/, `${p}: ${line.trim()}`)
    }
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
