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

console.log(`\n${passed} passed${process.exitCode ? ', with failures' : ''}`)
