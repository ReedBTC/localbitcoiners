// The NIP-46 client secret AT REST, so a phone stays logged in.
//
// Ported from OnlyBoosts (their 059d1ab0 of 2026-10-29, with the
// transaction fix of their 2026-11-28 onboarding commit), which took the
// session split from this site in the first place.
//
// A remote-signer login (Amber, nsec.app, any bunker) is two halves: the
// bunker pointer and user pubkey, in localStorage, and the local client's
// hex private key, which lived in sessionStorage only. That split was a
// deliberate defence: an exfiltrated localStorage dump could not reconnect
// to the bunker without the secret. Its cost was paid on phones, where the
// browser throws sessionStorage away whenever it evicts the tab (and an
// installed PWA starts a fresh session on every open). Every return then
// found a record with no secret, called it unrestorable, logged the member
// out, wiped their saved wallet connection with it, and opened the login
// modal unasked.
//
// So the secret now has an at-rest copy, wrapped: AES-GCM under a key
// generated NON-EXTRACTABLE by WebCrypto and held in IndexedDB, the one
// place a browser will keep a CryptoKey without ever handing its bytes to
// script. The ciphertext goes in localStorage beside the record. What that
// buys, stated plainly: a localStorage dump is still useless on its own, and
// so is an IndexedDB dump (the key's bytes are not readable, and a copied
// CryptoKey object does not leave the profile that made it). What it does
// not buy: a script running live on this origin (XSS, a hostile extension)
// can call unwrap exactly as this module does. That was already true of the
// sessionStorage copy while the tab lived, so the exposure is the same
// class over a longer window, which is the trade a persistent login is.
//
// The module touches no global at import time, imports nothing, and every
// storage call is best effort: no IndexedDB or no WebCrypto (an old WebView,
// a private window that refuses the database) leaves the behaviour exactly
// as it was, a session that lasts the tab. `wrapSecret` and `unwrapSecret`
// take the key as an argument so the codec is testable without a browser
// (scripts/test-session-secret.mjs).

const DB_NAME = 'lb_keys'
const DB_STORE = 'keys'
const WRAP_KEY_ID = 'nip46-wrap-v1'
const BLOB_KEY = 'lb_nostr_nip46_secret_v1'
const HEX64 = /^[0-9a-f]{64}$/i

function subtle() {
  const c = globalThis.crypto
  return c && c.subtle ? c.subtle : null
}

function b64(bytes) {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s)
}
function unb64(s) {
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
function hexToBytes(hex) {
  const out = new Uint8Array(32)
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}
function bytesToHex(bytes) {
  let s = ''
  for (const b of bytes) s += b.toString(16).padStart(2, '0')
  return s
}

/** Encrypt a 64-hex secret under an AES-GCM CryptoKey. Returns the blob
 *  stored at rest, `{ v, iv, ct }` with the two byte fields base64. Throws
 *  on a malformed secret rather than storing something that is not one. */
export async function wrapSecret(hex, key) {
  if (!HEX64.test(hex || '')) throw new Error('secret must be 64 hex characters')
  const s = subtle()
  if (!s) throw new Error('WebCrypto unavailable')
  const iv = new Uint8Array(12)
  globalThis.crypto.getRandomValues(iv)
  const ct = await s.encrypt({ name: 'AES-GCM', iv }, key, hexToBytes(hex.toLowerCase()))
  return { v: 1, iv: b64(iv), ct: b64(new Uint8Array(ct)) }
}

/** The secret back out of a blob, or null for anything that does not
 *  decrypt to a 32-byte key under this key: a tampered blob, another
 *  profile's blob, a shape this version does not know. */
export async function unwrapSecret(blob, key) {
  try {
    if (!blob || blob.v !== 1 || typeof blob.iv !== 'string' || typeof blob.ct !== 'string') return null
    const s = subtle()
    if (!s) return null
    const pt = await s.decrypt({ name: 'AES-GCM', iv: unb64(blob.iv) }, key, unb64(blob.ct))
    const bytes = new Uint8Array(pt)
    return bytes.length === 32 ? bytesToHex(bytes) : null
  } catch {
    return null
  }
}

// ── The browser side: the key in IndexedDB, the blob in localStorage ────

function idbRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'))
  })
}

function openDb() {
  const idb = globalThis.indexedDB
  if (!idb) return Promise.reject(new Error('IndexedDB unavailable'))
  return new Promise((resolve, reject) => {
    let req
    try { req = idb.open(DB_NAME, 1) } catch (e) { reject(e); return }
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'))
    req.onblocked = () => reject(new Error('IndexedDB open blocked'))
  })
}

/** The wrapping key, made on first use. The get and the put share one
 *  readwrite transaction, so two tabs racing to create it cannot each
 *  wrap a secret under a key the other then overwrites.
 *
 *  ⚠️ THE CANDIDATE KEY IS MADE BEFORE THE TRANSACTION OPENS. IndexedDB
 *  commits a transaction once a turn of the event loop passes with no
 *  request pending, and a WebCrypto promise settles on a later turn, so
 *  awaiting `generateKey` between the get and the put could, by the spec,
 *  land the put on a finished transaction and throw. Chromium tolerates it;
 *  Safari, the engine a phone login meets most, is not promised to. So
 *  nothing but IndexedDB requests is awaited inside the transaction, and the
 *  completion handlers are attached before the first request. The unused
 *  candidate costs one key generation. (OnlyBoosts found this on 2026-11-28.) */
async function wrappingKey(create) {
  const s = subtle()
  if (!s) throw new Error('WebCrypto unavailable')
  const candidate = create
    ? await s.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    : null
  const db = await openDb()
  try {
    const tx = db.transaction(DB_STORE, create ? 'readwrite' : 'readonly')
    const done = new Promise((resolve, reject) => {
      tx.oncomplete = resolve
      tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'))
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'))
    })
    const store = tx.objectStore(DB_STORE)
    let key = await idbRequest(store.get(WRAP_KEY_ID))
    if (!key && candidate) {
      key = candidate
      await idbRequest(store.put(candidate, WRAP_KEY_ID))
    }
    await done
    return key || null
  } finally {
    try { db.close() } catch {}
  }
}

// Bumped by every store and every drop. A store writes only while it is
// still the latest thing to touch the copy (see storeSecret).
let generation = 0

// ⚠️ A READ THAT NEVER SUCCEEDS MUST END SOMEWHERE (the Coordinator's review,
// 2026-12-06). A read that could not look is `transient`, so a passing
// failure keeps a good copy; but a browser whose IndexedDB fails EVERY time
// left a returning visitor looking logged in on every visit, and only a
// third tap that needed a signature ended it. So those failures are counted
// across page loads, and after UNREADABLE_READS in a row spread over at
// least UNREADABLE_SPAN_MS the throw says to give up (`giveUp`), which the
// restore answers `permanent`. An hour, so a burst of reloads during one
// passing failure never reaches it. Any read that could look, any store and
// any drop clears the count, and a failure more than UNREADABLE_GAP_MS after
// the last one starts it over (the Coordinator's re-check: nothing else
// clears a lone failure from days ago, and three brief ones a week apart
// must not drop a good copy). A visitor whose IndexedDB always fails but
// who comes back only once a day is never given up on; a sign-gated tap
// still ends that stub, as before.
const UNREADABLE_KEY = 'lb_nostr_nip46_unreadable_v1'
export const UNREADABLE_READS = 3
export const UNREADABLE_SPAN_MS = 60 * 60 * 1000
export const UNREADABLE_GAP_MS = 24 * 60 * 60 * 1000
function clearUnreadable() {
  try { localStorage.removeItem(UNREADABLE_KEY) } catch {}
}
function noteUnreadable(now) {
  let streak = null
  try { streak = JSON.parse(localStorage.getItem(UNREADABLE_KEY) || 'null') } catch {}
  const prevFirst = Number(streak?.first), prevLast = Number(streak?.last ?? streak?.first)
  const fresh = !(prevFirst > 0 && prevFirst <= now && prevLast >= prevFirst && prevLast <= now && now - prevLast <= UNREADABLE_GAP_MS)
  const first = fresh ? now : prevFirst
  const count = fresh ? 1 : (Number(streak?.count) > 0 ? Number(streak.count) : 0) + 1
  try { localStorage.setItem(UNREADABLE_KEY, JSON.stringify({ first, last: now, count })) } catch {}
  return count >= UNREADABLE_READS && now - first >= UNREADABLE_SPAN_MS
}

/** Keep the secret at rest. Best effort: a browser that refuses either
 *  store leaves no copy, and the session lasts the tab as it used to.
 *
 *  ⚠️ A LATE WRITE MUST NOT OUTLIVE A LOGOUT (the Coordinator's review,
 *  2026-12-06). The callers do not wait for this, and the wrap takes a few
 *  turns; a logout in between, in this tab or another, used to be followed
 *  by the write, leaving the client secret at rest after the member had
 *  logged out. So the write happens only if no drop and no later store has
 *  run since this one began, and `stillWanted()` (the caller's own check
 *  that the saved session is still the one this secret belongs to, read
 *  from localStorage, which another tab's logout clears) still answers
 *  true. The check and the write are one synchronous step. */
export async function storeSecret(hex, stillWanted) {
  const mine = ++generation
  try {
    const key = await wrappingKey(true)
    if (!key) return false
    const blob = await wrapSecret(hex, key)
    if (mine !== generation) return false
    if (typeof stillWanted === 'function' && !stillWanted()) return false
    localStorage.setItem(BLOB_KEY, JSON.stringify(blob))
    clearUnreadable()
    return true
  } catch {
    return false
  }
}

/** The secret from its at-rest copy; null when there is no copy or it does
 *  not open (a tampered blob, another profile's, a wrapping key the browser
 *  has since cleared).
 *
 *  ⚠️ IT THROWS WHEN IT COULD NOT LOOK (the Coordinator's review,
 *  2026-12-06). IndexedDB failing to open or a transaction failing (iOS
 *  answers "connection lost" now and then), or WebCrypto missing, says
 *  nothing about the copy; null there made the restore answer `permanent`,
 *  and the logout that follows deleted a good copy. The caller turns a
 *  throw into `transient`, or `permanent` when it carries `giveUp` (a read
 *  that has failed every time for an hour; see UNREADABLE_READS). */
export async function readSecret() {
  let raw = null
  try { raw = localStorage.getItem(BLOB_KEY) } catch { return null }
  if (!raw) { clearUnreadable(); return null }
  let blob
  try { blob = JSON.parse(raw) } catch { return null }
  let key
  try {
    key = await wrappingKey(false)
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e))
    err.giveUp = noteUnreadable(Date.now())
    throw err
  }
  clearUnreadable()
  if (!key) return null
  return unwrapSecret(blob, key)
}

/** Is there an at-rest copy (without trying to open it)? */
export function hasSecret() {
  try { return !!localStorage.getItem(BLOB_KEY) } catch { return false }
}

/** Forget the at-rest copy. The wrapping key stays; it is useless without
 *  a blob and the next login reuses it. */
export function dropSecret() {
  generation++
  try { localStorage.removeItem(BLOB_KEY) } catch {}
  clearUnreadable()
}
