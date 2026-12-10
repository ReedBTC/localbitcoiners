/**
 * The site's copy of the untrusted-text rule:
 * `login-widget/src/lib/untrustedText.js`, run against the BOTS' vectors.
 *
 * Run: node scripts/test-untrusted-text.mjs
 *
 * No network. The vectors are `bots/shared/fixtures/untrusted_text_vectors.json`,
 * the contract `bots/shared/untrusted_text.py` tests against too, read where
 * the bots keep it and never copied: the site's show note and the bots'
 * standalone must apply one rule. `LB_UNTRUSTED_VECTORS` names another path
 * (a bots worktree) while the file is not yet on this branch.
 *
 *   1. Every vector: `message` through sanitizeUntrusted, `name` through
 *      sanitizeName, the output exactly the bots'.
 *   2. Every output is a fixed point (what the oracle checks).
 *   3. The built edge signer exports the same functions, so the oracle runs
 *      this rule and no third copy of it.
 *   4. No lookbehind in the module (a SyntaxError on Safari before 16.4).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { sanitizeUntrusted, sanitizeName } from '../login-widget/src/lib/untrustedText.js'

let passed = 0
function ok(label, fn) {
  try { fn(); passed++; console.log(`  ✓ ${label}`) }
  catch (err) { console.error(`  ✗ ${label}\n    ${err.message}`); process.exitCode = 1 }
}

const repoPath = new URL('../bots/shared/fixtures/untrusted_text_vectors.json', import.meta.url)
const path = process.env.LB_UNTRUSTED_VECTORS || repoPath
if (!fs.existsSync(path)) {
  console.error(`  ✗ the bots' vectors are missing (${path}); merge the bots side first or set LB_UNTRUSTED_VECTORS`)
  process.exit(1)
}
const { vectors } = JSON.parse(fs.readFileSync(path, 'utf8'))
const run = (v) => (v.field === 'name' ? sanitizeName(v.input) : sanitizeUntrusted(v.input))

console.log(`the bots' vectors (${vectors.length})`)
ok('there are vectors for both fields', () => {
  assert.ok(vectors.some((v) => v.field === 'message')); assert.ok(vectors.some((v) => v.field === 'name'))
})
for (const v of vectors) {
  ok(`${v.field}: ${v.why}`, () => {
    assert.equal(run(v), v.output)
    assert.equal(run({ ...v, input: v.output }), v.output, 'not a fixed point')
  })
}

console.log('the edge signer and the module')
ok('the built edge signer exports the rule the oracle imports', () => {
  const src = fs.readFileSync(new URL('../functions/_shared/nostr-sign.js', import.meta.url), 'utf8')
  assert.match(src, /sanitizeUntrusted/); assert.match(src, /sanitizeName/)
  const oracle = fs.readFileSync(new URL('../functions/api/sign-boost.js', import.meta.url), 'utf8')
  assert.match(oracle, /import \{[^}]*sanitizeUntrusted[^}]*\} from '\.\.\/_shared\/nostr-sign\.js'/)
})
ok('no lookbehind in the widget\'s copy', () => {
  const src = fs.readFileSync(new URL('../login-widget/src/lib/untrustedText.js', import.meta.url), 'utf8')
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  assert.ok(!/\(\?<[!=]/.test(code))
})

console.log('where the site applies it beyond the message and the name')
const { songLine, songReceiptTags } = await import('../login-widget/src/lib/songBoost.js')
const { buildShowSiteNoteTemplate } = await import('../login-widget/src/lib/boostagram.js')
const SONG = { feedGuid: 'f', itemGuid: 'i', pct: 97 }
ok('the song text is one line of 200 code points, in the 🎵 line and remote_title alike (songs.song_line)', () => {
  const song = { ...SONG, line: 'javascript:x\nBitcoin\u202e Money' }
  assert.equal(songLine(song), '🎵 javascript: x Bitcoin Money')
  assert.deepEqual(songReceiptTags(song).find((t) => t[0] === 'remote_title'), ['remote_title', 'javascript: x Bitcoin Money'])
  const long = songLine({ ...SONG, line: '🎉'.repeat(250) })
  assert.equal(Array.from(long).length, 2 + 200)
})
ok('the episode title is one line, cut at 199 code points and an ellipsis past 200', () => {
  const note = (title) => buildShowSiteNoteTemplate({ paidSats: 1, message: 'hi', senderName: 'x', episode: { number: 1, title }, pageUrl: 'https://localbitcoiners.com' }).content
  const line = (c) => c.split('\n').find((l) => l.startsWith('🎙️ '))
  assert.equal(line(note('A\nB vbscript:x')), '🎙️ A B vbscript: x')
  const cut = line(note('🎉'.repeat(201))).slice('🎙️ '.length)
  assert.equal(Array.from(cut).length, 200); assert.ok(cut.endsWith('…'))
  assert.equal(line(note('🎉'.repeat(200))).slice('🎙️ '.length), '🎉'.repeat(200))
})
ok('a word ending in a colon at the cut is defused against the ellipsis, so the oracle signs it', () => {
  // The Coordinator's predeploy reproduction, 2026-12-10.
  const title = 'x'.repeat(192) + ' Guest: Alice and Bob'
  const t = buildShowSiteNoteTemplate({ paidSats: 1, message: 'hi', senderName: 'x', episode: { number: 1, title }, pageUrl: 'https://localbitcoiners.com' })
  const l = t.content.split('\n').find((x) => x.startsWith('🎙️ '))
  assert.ok(l.endsWith('Guest: …'), l.slice(-20))
  assert.equal(sanitizeUntrusted(t.content), t.content)
})

console.log(`\n${passed} passed${process.exitCode ? ', with failures' : ''}`)
