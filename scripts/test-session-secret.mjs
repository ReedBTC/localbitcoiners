// The signer session at rest: the NIP-46 client secret's wrapped copy, and
// the boot path that no longer opens the login modal. Ported from
// OnlyBoosts' test of the same name (their 059d1ab0, 2026-10-29) on
// 2026-12-06.
//
//   node scripts/test-session-secret.mjs
//
// The codec (`wrapSecret` / `unwrapSecret` in login-widget/src/lib/
// secretAtRest.js) is run for real under Node's WebCrypto with a generated
// AES-GCM key: a round trip, the blob carrying no trace of the secret, a
// tampered blob and another key both answering null, a malformed secret
// refused. The browser side (IndexedDB for the key, localStorage for the
// blob) has no Node stand-in, so it and the wiring are held by text scan:
// saveSession stores the copy, clearSession drops it, restoreSession falls
// back to it when the tab's copy is gone (and wraps a pre-existing
// session's secret once its record checks out), the built widget carries
// the storage keys, and the page-load restore's 'permanent' branch passes
// `openLogin: false` and never calls setLoginOpen(true) itself.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(path.join(root, p), 'utf8')
const { wrapSecret, unwrapSecret, readSecret, dropSecret, UNREADABLE_READS, UNREADABLE_SPAN_MS, UNREADABLE_GAP_MS } = await import(path.join(root, 'login-widget/src/lib/secretAtRest.js'))

let n = 0
function test(name, fn) { return Promise.resolve().then(fn).then(() => { n++; console.log('ok', name) }) }

const subtle = globalThis.crypto.subtle
const newKey = () => subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
const secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('')

await test('the codec: a secret round-trips under its key', async () => {
  const key = await newKey()
  const blob = await wrapSecret(secret, key)
  assert.equal(blob.v, 1)
  assert.equal(typeof blob.iv, 'string')
  assert.equal(typeof blob.ct, 'string')
  assert.equal(await unwrapSecret(blob, key), secret)
  // Uppercase in, lowercase out: the key's bytes are what is stored.
  assert.equal(await unwrapSecret(await wrapSecret(secret.toUpperCase(), key), key), secret)
})

await test('the codec: the blob carries no trace of the secret, and two wraps differ', async () => {
  const key = await newKey()
  const a = await wrapSecret(secret, key)
  const b = await wrapSecret(secret, key)
  const text = JSON.stringify(a)
  assert.ok(!text.includes(secret))
  assert.ok(!text.includes(secret.slice(0, 16)))
  assert.notEqual(a.iv, b.iv)
  assert.notEqual(a.ct, b.ct)
})

await test('the codec: a tampered blob, another key, and a foreign shape all answer null', async () => {
  const key = await newKey()
  const other = await newKey()
  const blob = await wrapSecret(secret, key)
  const ct = Buffer.from(blob.ct, 'base64')
  ct[0] ^= 0x01
  assert.equal(await unwrapSecret({ ...blob, ct: ct.toString('base64') }, key), null)
  assert.equal(await unwrapSecret(blob, other), null)
  assert.equal(await unwrapSecret({ ...blob, v: 2 }, key), null)
  assert.equal(await unwrapSecret(null, key), null)
  assert.equal(await unwrapSecret({ v: 1, iv: 'not base64!', ct: blob.ct }, key), null)
})

await test('the codec: only a 64-hex secret is wrapped', async () => {
  const key = await newKey()
  await assert.rejects(wrapSecret('abc', key))
  await assert.rejects(wrapSecret(secret + '00', key))
  await assert.rejects(wrapSecret('', key))
  await assert.rejects(wrapSecret(null, key))
})

await test('the module imports nothing and touches no global at import time', () => {
  const raw = read('login-widget/src/lib/secretAtRest.js')
  assert.ok(!/^\s*import\s/m.test(raw), 'secretAtRest.js must import nothing')
  // Every reference to the two browser stores is inside a function body
  // (comments off first: the header names both stores in prose).
  const src = raw.replace(/\/\*[^]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  for (const g of ['indexedDB', 'localStorage']) {
    for (const m of src.matchAll(new RegExp(`\\b${g}\\b`, 'g'))) {
      const before = src.slice(0, m.index)
      const depth = (before.match(/\{/g) || []).length - (before.match(/\}/g) || []).length
      assert.ok(depth > 0, `${g} referenced at top level`)
    }
  }
})

await test('the wrapping key: nothing but IndexedDB requests is awaited inside its transaction', () => {
  const src = read('login-widget/src/lib/secretAtRest.js')
  const fn = src.slice(src.indexOf('async function wrappingKey('), src.indexOf('export async function storeSecret'))
  // The candidate key is generated before the transaction opens …
  assert.ok(fn.indexOf('generateKey(') < fn.indexOf('db.transaction('), 'generateKey runs before the transaction')
  // … and the completion handlers are attached before the first request.
  assert.ok(fn.indexOf('tx.oncomplete') < fn.indexOf('store.get('), 'completion handlers first')
  const inside = fn.slice(fn.indexOf('db.transaction('), fn.indexOf('await done'))
  assert.ok(!/generateKey|subtle\(\)|encrypt\(/.test(inside), 'no WebCrypto call inside the transaction')
})

await test('the session wiring: save stores the copy, clear drops it, restore falls back to it', () => {
  const src = read('login-widget/src/lib/sessionPersistence.js')
  assert.match(src, /import \{ storeSecret, readSecret, dropSecret, hasSecret \} from '\.\/secretAtRest\.js'/)
  const save = src.slice(src.indexOf('export function saveSession'), src.indexOf('export function loadSession'))
  assert.match(save, /storeSecret\(clientSecret, \(\) => isSavedNip46\(stripped\)\)/)
  const clear = src.slice(src.indexOf('export function clearSession'), src.indexOf('export function saveProfile'))
  assert.match(clear, /dropSecret\(\)/)
  const nip46 = src.slice(src.indexOf("if (record.method === 'nip46') {"), src.indexOf("return { kind: 'permanent' }\n}"))
  assert.match(nip46, /clientSecret = await readSecret\(\)/)
  // The fallback runs only when the tab's copy is missing, and a missing
  // at-rest copy is still 'permanent'.
  // A read that could not look is 'transient', so the copy survives it.
  assert.match(nip46, /if \(!isHex64\(clientSecret\)\) \{\s*\n[^]*?try \{ clientSecret = await readSecret\(\) \} catch \(e\) \{ return \{ kind: e\?\.giveUp \? 'permanent' : 'transient' \} \}\s*\n\s*if \(!isHex64\(clientSecret\)\) return \{ kind: 'permanent' \}/)
  // sessionStorage is re-seeded from it.
  assert.match(nip46, /sessionStorage\.setItem\(NIP46_SECRET_KEY, clientSecret\)/)
})

await test('a session saved before the at-rest copy existed is wrapped on restore, after its record checks', () => {
  const src = read('login-widget/src/lib/sessionPersistence.js')
  const nip46 = src.slice(src.indexOf("if (record.method === 'nip46') {"), src.indexOf("return { kind: 'permanent' }\n}"))
  const backfill = nip46.indexOf('if (!hasSecret()) storeSecret(clientSecret, () => isSavedNip46(record))')
  assert.ok(backfill > 0, 'the backfill is there')
  // After every check that can answer 'permanent', so a record about to be
  // cleared is not re-armed with a fresh at-rest copy.
  const lastPermanent = nip46.lastIndexOf("return { kind: 'permanent' }")
  assert.ok(backfill > lastPermanent, 'the backfill follows the last permanent check')
  assert.ok(backfill < nip46.indexOf('restoreFromSession('), 'and precedes the signer')
})

await test('a read that could not look throws; no copy, or one that does not parse, is null', async () => {
  const store = new Map()
  const saved = { ls: globalThis.localStorage, idb: globalThis.indexedDB }
  globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) }
  try {
    delete globalThis.indexedDB
    assert.equal(await readSecret(), null, 'no copy')
    store.set('lb_nostr_nip46_secret_v1', 'not json')
    assert.equal(await readSecret(), null, 'a copy that does not parse')
    store.set('lb_nostr_nip46_secret_v1', JSON.stringify({ v: 1, iv: 'AAAA', ct: 'AAAA' }))
    await assert.rejects(readSecret(), /IndexedDB unavailable/, 'IndexedDB failing is not "no copy"')
  } finally {
    if (saved.ls === undefined) delete globalThis.localStorage; else globalThis.localStorage = saved.ls
    if (saved.idb !== undefined) globalThis.indexedDB = saved.idb
  }
})

await test('a read that fails every time for an hour gives up; any read that looks starts over', async () => {
  const store = new Map()
  const saved = { ls: globalThis.localStorage, idb: globalThis.indexedDB, now: Date.now }
  globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) }
  let clock = 1_800_000_000_000
  Date.now = () => clock
  const blob = JSON.stringify({ v: 1, iv: 'AAAA', ct: 'AAAA' })
  const giveUp = async () => { try { await readSecret(); return 'read' } catch (e) { return !!e.giveUp } }
  try {
    assert.equal(UNREADABLE_READS, 3)
    assert.equal(UNREADABLE_SPAN_MS, 3_600_000)
    delete globalThis.indexedDB
    store.set('lb_nostr_nip46_secret_v1', blob)
    // A burst of reloads inside the hour never gives up, however many.
    for (let i = 0; i < 10; i++) { assert.equal(await giveUp(), false, `burst ${i}`); clock += 60_000 }
    clock += UNREADABLE_SPAN_MS
    assert.equal(await giveUp(), true, 'three or more in a row over an hour')
    // A read that could look (here: no copy at all) clears the count.
    store.delete('lb_nostr_nip46_secret_v1')
    assert.equal(await readSecret(), null)
    store.set('lb_nostr_nip46_secret_v1', blob)
    assert.equal(await giveUp(), false, 'counted from the start again')
    clock += 2 * UNREADABLE_SPAN_MS
    assert.equal(await giveUp(), false, 'two failures are not three')
    assert.equal(await giveUp(), true)
    // A failure more than a day after the last starts the count over, so
    // three brief failures days apart never drop a good copy.
    dropSecret()
    store.set('lb_nostr_nip46_secret_v1', blob)
    for (let i = 0; i < 4; i++) { assert.equal(await giveUp(), false, `day ${i}`); clock += UNREADABLE_GAP_MS + 1 }
    // A drop (a logout) clears it too.
    dropSecret()
    store.set('lb_nostr_nip46_secret_v1', blob)
    assert.equal(await giveUp(), false)
  } finally {
    Date.now = saved.now
    if (saved.ls === undefined) delete globalThis.localStorage; else globalThis.localStorage = saved.ls
    if (saved.idb !== undefined) globalThis.indexedDB = saved.idb
  }
})

await test('a late wrap never outlives a logout or a newer login', () => {
  const src = read('login-widget/src/lib/secretAtRest.js')
  const store = src.slice(src.indexOf('export async function storeSecret'), src.indexOf('export async function readSecret'))
  assert.match(store, /const mine = \+\+generation/)
  const write = store.indexOf('localStorage.setItem(BLOB_KEY')
  assert.ok(store.indexOf('if (mine !== generation) return false') < write, 'the generation is checked before the write')
  assert.ok(store.indexOf("if (typeof stillWanted === 'function' && !stillWanted()) return false") < write, 'and the caller\'s own check')
  // Nothing awaited between the checks and the write: one synchronous step.
  assert.ok(!/await/.test(store.slice(store.indexOf('if (mine !== generation)'), write)))
  const drop = src.slice(src.indexOf('export function dropSecret'))
  assert.match(drop, /generation\+\+/)
  const read_ = src.slice(src.indexOf('export async function readSecret'), src.indexOf('export function hasSecret'))
  assert.ok(!/try \{\s*const key = await wrappingKey/.test(read_), 'wrappingKey is not swallowed')
  const sp = read('login-widget/src/lib/sessionPersistence.js')
  const check = sp.slice(sp.indexOf('function isSavedNip46('), sp.indexOf('export function loadSession'))
  assert.match(check, /localStorage\.getItem\(SESSION_KEY\)/)
  assert.match(check, /cur\.userPubkey === record\?\.userPubkey/)
})

await test('the boot path logs out quietly; the modal opens behind a tap only', () => {
  const src = read('login-widget/src/index.jsx')
  const fn = src.slice(src.indexOf('function forceLogoutWithMessage('), src.indexOf('function ensureRealRestore'))
  assert.match(fn, /function forceLogoutWithMessage\(message, \{ openLogin = true \} = \{\}\)/)
  assert.match(fn, /if \(openLogin\) setLoginOpen\(true\)/)
  assert.ok(!/^\s*setLoginOpen\(true\)/m.test(fn), 'the modal must be behind the flag')
  // A quiet logout is an info toast, which carries no Report link.
  assert.match(fn, /kind: openLogin \? 'error' : 'info'/)
  const boot = src.slice(src.indexOf('Kick off async session restore'), src.indexOf('getUser() {'))
  assert.match(boot, /forceLogoutWithMessage\([^)]*\{ openLogin: false \}\)/)
  assert.ok(!boot.includes('setLoginOpen(true)'), 'the boot path must not open the login modal')
  // The toast names the nav's own control, which on this site is "Log in".
  assert.ok(boot.includes('Use Log in at the top when you need it.'))
  // The gesture-backed callers still open it.
  const demand = src.slice(src.indexOf('function ensureRealRestore'), src.indexOf('function ensureSignerVerified'))
  assert.match(demand, /forceLogoutWithMessage\('[^']+'\)/)
  assert.ok(!demand.includes('openLogin: false'))
  const verify = src.slice(src.indexOf('async function ensureSignerVerified'), src.indexOf('function handleWalletGateFailure'))
  assert.match(verify, /forceLogoutWithMessage\('[^']+'\)/)
})

await test('the built widget carries the at-rest copy (rebuild after a src edit)', () => {
  const built = read('assets/widgets/login-widget.js')
  assert.ok(built.includes('lb_nostr_nip46_secret_v1'), 'blob key in the bundle')
  assert.ok(built.includes('lb_keys'), 'key database in the bundle')
  assert.ok(built.includes('Use Log in at the top when you need it.'), 'the quiet logout toast')
  assert.ok(!built.includes('Saved session was invalid'), 'the old boot-path message is gone')
})

console.log(`\n${n} passed`)
