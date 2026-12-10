// Offline: which relay events the bug-watcher will file as GitHub issues.
//   node bots/bug-watcher/test-watcher.mjs
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools'
import { isFileable } from './watcher.js'

let failures = 0
const check = (label, ok) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}`); if (!ok) failures++ }

const sk = generateSecretKey()
const make = (over = {}) => finalizeEvent({ kind: 1, created_at: 1765000000,
  tags: [['t', 'localbitcoiners-alpha']], content: 'the boost button does nothing', ...over }, sk)

const good = make()
check('a signed kind 1 with our tag is filed', isFileable(good))
check('naming someone else as the author is refused',
  !isFileable({ ...good, pubkey: getPublicKey(generateSecretKey()) }))
check('changed content is refused', !isFileable({ ...good, content: 'something else' }))
check('a made-up id is refused', !isFileable({ ...good, id: '00'.repeat(32) }))
check('a made-up signature is refused', !isFileable({ ...good, sig: '00'.repeat(64) }))
check('no signature is refused', !isFileable({ ...good, sig: undefined }))
check('another kind is refused, signed or not', !isFileable(make({ kind: 30023 })))
check('without our tag it is refused', !isFileable(make({ tags: [['t', 'mynostr-alpha']] })))
check('garbage is refused', !isFileable(null) && !isFileable({}) && !isFileable({ kind: 1, tags: 'x' }))

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall bug-watcher checks passed')
process.exit(failures ? 1 : 0)
