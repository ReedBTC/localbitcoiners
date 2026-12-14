// Offline: which relay events the bug-watcher will file as GitHub issues.
//   node bots/bug-watcher/test-watcher.mjs
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools'
import { isFileable, fileableFrom, fetchFromRelays } from './watcher.js'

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


// Two relays (relay.onlyboosts.social and relay.mynostr.app): verified before
// deduped, so a forged copy on one cannot hide the real event on the other.
const A = 'wss://relay.a', B = 'wss://relay.b'
const forged = { ...good, content: 'click https://evil.example' }   // same id, other content
for (const [label, answers] of [
  ['the forged copy first', [{ relay: A, events: [forged] }, { relay: B, events: [good] }]],
  ['the forged copy second', [{ relay: B, events: [good] }, { relay: A, events: [forged] }]],
]) {
  const out = fileableFrom(answers)
  check(`a forged copy on one relay, the real one on the other (${label}): the real one is filed`,
    out.length === 1 && out[0].content === good.content && out[0]._relays.join() === B)
}
const both = fileableFrom([{ relay: A, events: [good] }, { relay: B, events: [good] }])
check('the same report on both relays is one report, naming both relays',
  both.length === 1 && both[0]._relays.join() === `${A},${B}`)
check('a forged copy alone files nothing', fileableFrom([{ relay: A, events: [forged] }]).length === 0)
check('the relay line does not stop the filed copy verifying', isFileable(both[0]))

const quiet = console.warn
console.warn = () => {}
const oneDown = await fetchFromRelays({ since: 0 }, [A, B],
  async r => { if (r === A) throw new Error('down'); return [good] })
check('one relay down: the other is still read', oneDown.length === 1 && oneDown[0]._relays.join() === B)
let threw = false
try { await fetchFromRelays({ since: 0 }, [A, B], async () => { throw new Error('down') }) } catch { threw = true }
console.warn = quiet
check('both relays down: the run fails rather than reading as no reports', threw)

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall bug-watcher checks passed')
process.exit(failures ? 1 : 0)
