/**
 * What `window.LBLogin` gives a page (the Coordinator's review after the
 * Primal worm, 2026-12-09): `login-widget/src/index.jsx`, the pages that call
 * it, and the NIP-46 permissions in `components/LoginScreen.jsx`.
 *
 * Run: node scripts/test-widget-api.mjs
 *
 * No network; reads source. Any script on the origin can reach the global, so:
 *
 *   1. It has no getNDK, and getUser / onChange hand out a plain copy
 *      (publicUser), never the NDKUser, whose `.ndk.signer` holds the key.
 *   2. signEvent (and so signAndPublish) refuses any kind outside
 *      PAGE_SIGN_KINDS before it looks at anything else, and every kind a
 *      page signs is in it.
 *   3. Pages reach getNDK only as the fallback for a cached older widget.
 *   4. A remote signer is asked for `sign_event:<kind>`, never `sign_event`
 *      wholesale, and the list covers every kind the site signs.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'

let passed = 0
function ok(label, fn) {
  try { fn(); passed++; console.log(`  ✓ ${label}`) }
  catch (err) { console.error(`  ✗ ${label}\n    ${err.message}`); process.exitCode = 1 }
}
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const index = read('login-widget/src/index.jsx')
const api = index.slice(index.indexOf('const api = {'), index.indexOf('\nif (typeof window'))
const setsOf = (src, name) => {
  const m = new RegExp(`const ${name} = (?:new Set\\()?\\[([0-9, ]+)\\]`).exec(src)
  assert.ok(m, `${name} not found`)
  return new Set(m[1].split(',').map((x) => Number(x.trim())))
}
const PAGE_KINDS = setsOf(index, 'PAGE_SIGN_KINDS')

console.log('the global')
ok('getNDK on the API object only throws (one release, for a cached page script)', () => {
  const defs = [...api.matchAll(/^\s*(?:async\s+)?getNDK\s*\(\)\s*\{(.*)$/gm)]
  assert.equal(defs.length, 1)
  assert.match(defs[0][1], /^\s*throw new Error\('This page is out of date\. Reload it and try again\.'\) \},?$/)
})
ok('getUser and the page listeners get publicUser, a frozen plain copy', () => {
  assert.match(api, /getUser\(\) \{ return publicUser\(currentUser\) \|\| null \}/)
  assert.match(index, /const shared = publicUser\(currentUser\)\s*\n\s*for \(const fn of pageListeners\) \{\s*\n\s*try \{ fn\(shared\) \}/)
  assert.match(api, /onChange\(fn\) \{\s*\n\s*pageListeners\.add\(fn\)/)
  assert.match(index, /return Object\.freeze\(\{ pubkey: u\.pubkey, npub: u\.npub, profile: Object\.freeze\(profile\) \}\)/)
})
ok('the widget\'s own components keep the real user (useSharedUser)', () => {
  assert.match(index, /for \(const fn of listeners\) \{\s*\n\s*try \{ fn\(currentUser\) \}/)
  const hook = index.slice(index.indexOf('function useSharedUser()'))
  assert.match(hook.slice(0, 300), /listeners\.add\(fn\)/)
  assert.ok(!/pageListeners/.test(hook.slice(0, 300)))
})
ok('signEvent refuses a kind outside PAGE_SIGN_KINDS first', () => {
  const body = api.slice(api.indexOf('async signEvent(template) {'))
  const firstLine = body.split('\n')[1]
  assert.match(firstLine, /if \(!PAGE_SIGN_KINDS\.has\(template\?\.kind\)\) throw/)
  assert.match(api, /async signAndPublish\(template\) \{\s*\n\s*const signed = await this\.signEvent\(template\)/)
})
ok('no profile, follow list or relay list in PAGE_SIGN_KINDS', () => {
  for (const k of [0, 3, 10002, 5]) assert.ok(!PAGE_KINDS.has(k), `kind ${k}`)
})

console.log('the pages')
const pages = fs.readdirSync(new URL('../assets/js/', import.meta.url)).filter((f) => f.endsWith('.js')).map((f) => [`assets/js/${f}`, read(`assets/js/${f}`)])
for (const f of fs.readdirSync(new URL('../', import.meta.url)).filter((f) => f.endsWith('.html'))) pages.push([f, read(f)])
ok('every kind a page signs through the API is allowed', () => {
  let seen = 0
  for (const [file, src] of pages) {
    for (const m of src.matchAll(/LBLogin\??\.(?:signEvent|signAndPublish)\(\{\s*kind:\s*([^,\n]+)/g)) {
      // Every number in the kind expression ('kind === 1 ? 6 : 16' names 1, 6, 16).
      const kinds = (m[1].match(/\b\d+\b/g) || []).map(Number)
      assert.ok(kinds.length, `${file}: kind not a literal (${m[1].trim()})`)
      for (const k of kinds) assert.ok(PAGE_KINDS.has(k), `${file}: kind ${k} (${m[1].trim()})`)
      seen++
    }
  }
  assert.ok(seen >= 7, `only ${seen} page sign calls found`)
})
ok('getNDK appears only as the cached-widget fallback', () => {
  for (const [file, src] of pages) {
    for (const m of src.matchAll(/getNDK/g)) {
      const line = src.slice(src.lastIndexOf('\n', m.index) + 1, src.indexOf('\n', m.index))
      if (/^\s*(\/\/|\*)/.test(line)) continue
      assert.match(line, /const ndk = api\?\.getNDK\?\.\(\)/, `${file}: ${line.trim()}`)
    }
  }
})

console.log('the remote signer')
const login = read('login-widget/src/components/LoginScreen.jsx')
ok('permissions are sign_event:<kind>, never sign_event wholesale', () => {
  assert.match(login, /const NC_PERMS = \['get_public_key', \.\.\.NC_SIGN_KINDS\.map\(\(k\) => `sign_event:\$\{k\}`\)\]/)
  assert.ok(!/'sign_event'/.test(login))
})
ok('the list covers every kind the pages sign and the widget\'s own flows', () => {
  const nc = setsOf(login, 'NC_SIGN_KINDS')
  for (const k of PAGE_KINDS) assert.ok(nc.has(k), `page kind ${k}`)
  for (const k of [1, 24242, 30078, 31922, 31923]) assert.ok(nc.has(k), `widget kind ${k}`)
  for (const k of [0, 3, 10002]) assert.ok(!nc.has(k), `kind ${k}`)
})

console.log(`\n${passed} passed${process.exitCode ? ', with failures' : ''}`)
