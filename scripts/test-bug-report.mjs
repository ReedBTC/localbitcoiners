/* The "Report this" link beside an unexpected error. Ported from
 * OnlyBoosts' test of the same name (their 03b4b713, 6ac384da and 83b71887
 * of 2026-11-29) on 2026-12-06, with this site's own cases added.
 *
 * What a change elsewhere would break, held here:
 *   - the rule: an expected outcome (the person said no, short of sats, a
 *     blocked clipboard, a wrong typed value, an amount out of range, a
 *     blocked microphone) offers no link; anything else does;
 *   - the scrub: every secret shape the site handles is gone from what a
 *     report carries (wallet connection strings in every spelling, signer
 *     links, private and encrypted keys, invoices, LNURLs, a Blossom
 *     upload's authorisation, bare 64-digit hex, recovery-phrase-length word
 *     lists, labelled secrets), and ordinary text is left alone;
 *   - the capture: only the site's own tagged warnings and errors, plus
 *     uncaught errors, are kept, scrubbed, capped at thirty lines, and the
 *     site version is read off the service worker's cache names;
 *   - the wiring: nav.js loads the capture and passes the error into the
 *     form, the site's boost-card toast and Podcast Boosts toast carry the
 *     link, the feeds' and the homepage rails' failures do, every widget
 *     error line in the login, wallet and boost screens does, and the error
 *     toasts and the crash screen do;
 *   - the form: an error report leads with the error, carries the site
 *     version and the log, and is signed by a single-use key with the
 *     member's npub in the text, never by a signer prompt; it sits above
 *     every other modal and the nav, and Escape closes it only untouched.
 *
 * Run: node scripts/test-bug-report.mjs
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

const bl = await import('../assets/js/bug-link.js')

console.log('\nWhich errors offer the link:')
check('an unexpected failure is reportable', () => {
  for (const m of ['Renote failed: no relay answered', 'Couldn’t load boost splits — please try again in a moment.',
    'Boost is unavailable right now.', 'The wallet did not return an invoice. Try again.',
    'A screen stopped working (ExternalBoostModal): x is not defined',
    // This site's own.
    'Something went wrong preparing your boost — try again in a moment.',
    'Couldn\'t start your boost — please try again.',
    'Your voice message couldn’t be uploaded (Blossom upload failed (500)). Nothing was paid. Press Boost to try again, or remove the clip to boost without it.',
    'Your clip couldn’t be converted to MP3. Try recording again.',
    'Couldn\'t deliver your boost. Check that your wallet is connected and has a balance.',
    'Session expired — please sign in again.',
    'Bunker login failed: relay connection lost',
    'Invalid keysend destination',
    'Couldn’t load events. Something went wrong reaching the relays — please try again later.',
    'Couldn’t load episodes right now.']) assert.equal(bl.isReportable(m), true, m)
})
check('an expected outcome is not', () => {
  for (const m of ['Like failed: User rejected the request', 'Copy failed — clipboard blocked', 'Insufficient balance',
    'This episode has no value block to boost.', 'This user hasn\'t set a Lightning address', 'Your signer is still connecting. Try again in a moment.',
    'That doesn’t look like an npub — leave it blank or paste a valid npub1…', 'Wrong password', 'Signing was cancelled', '', null,
    // This site's own (2026-12-06).
    'Minimum boost is 100 sats (covers splits + fees).', 'Minimum boost is 10 sats.', 'Max 1,000,000 sats per boost.',
    'Wallet not connected — press Boost again to connect one.', 'Paste your NWC connection string above.',
    'Browser storage is full — wallet won\'t persist across reloads. Free up storage and reconnect to fix.',
    'No Nostr extension detected. Supported: Alby, nos2x, keys.band, Nostore.',
    'Please paste your nsec key.', 'Connection string must start with bunker://', 'Input must be an nsec private key.',
    'Invalid checksum in nsec1qqqq: expected "abcdef"',
    'Your signer is set to a different account. Please sign in again.',
    'Microphone access was blocked. Allow it for this site in your browser’s settings, or attach an audio file instead.',
    'No microphone was found. You can attach an audio file instead.', 'That recording was under a second. Try again.',
    'That file runs 4:12. Voice messages are up to 3:00.', 'That file couldn’t be read as audio. Try an MP3, M4A or WAV file.'])
    assert.equal(bl.isReportable(m), false, String(m))
})
check('the link is escaped markup, or nothing', () => {
  assert.equal(bl.reportButtonHtml('Renote failed: <b>"x"</b>', 'Boost menu'),
    '<button type="button" class="lb-report" data-lb-bug-trigger data-bug-msg="Renote failed: &lt;b&gt;&quot;x&quot;&lt;/b&gt;" data-bug-where="Boost menu">Report this</button>')
  assert.equal(bl.reportButtonHtml('Insufficient balance'), '')
})

console.log('\nThe scrub:')
check('every secret shape is removed', () => {
  const hex = '3a87a19c801d57111b0905569225d2b20b39d154fc93bef5a8f2860c409b84d9'
  const s = bl.scrubForReport(`nostr+walletconnect://${hex}?relay=wss%3A%2F%2Fr&secret=${hex} nostrconnect://${hex}?secret=a bunker://x?secret=b ` +
    'nsec1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq ncryptsec1qqqqqqqqqqqqqqqqqqqqqq ' +
    'lnbc10u1pjxyzqqqqqqqqqqqqqqqqqqqqqqqq lntbs1qqqqqqqqqqqqqqqqqqqqqqqqqqq ' + hex + ' ' +
    'abandon ability able about above absent absorb abstract absurd abuse access accident ' +
    '{"preimage":"00ff"} password=hunter2 token: abc seed=xyz')
  for (const bad of [hex, 'walletconnect://', 'nostrconnect://', 'bunker://', 'nsec1', 'ncryptsec1', 'lnbc10u', 'lntbs1', 'abandon ability', '00ff', 'hunter2', 'abc', 'xyz'])
    assert.ok(!s.includes(bad), `${bad} survived: ${s}`)
  for (const mark of ['[wallet connection]', '[signer link]', '[private key]', '[encrypted key]', '[invoice]', '[hex]', '[word list]', '[redacted]']) assert.ok(s.includes(mark), mark)
})
check('this site\'s own shapes (2026-12-06): every spelling of a wallet connection, an LNURL, a Blossom authorisation, a client secret, an nsec inside a decode error', () => {
  const sec = 'f'.repeat(30) + 'a1b2'
  const cases = [
    [`nostrwalletconnect://abcd?relay=wss://r&secret=${sec}`, 'nostrwalletconnect'],
    [`NOSTR+WALLETCONNECT://abcd?secret=${sec}`, 'WALLETCONNECT'],
    [`https://x.example/connect?uri=nostr%2Bwalletconnect%3A%2F%2Fabcd%3Fsecret%3D${sec}`, 'walletconnect'],
    [`nostr+walletconnect:abcd?secret=${sec}`, 'walletconnect'],
    ['LNURL1DP68GURN8GHJ7MRWW4EXCTNXD9SHG6NPVCHXXMMD9AKXUATJDSKHQCTE8AEK2UMND9HKU0TZXQ6NJVPS', 'DP68GURN8GHJ7'],
    ['lnurl1dp68gurn8ghj7mrww4exctnxd9shg6npvchxxmmd9akxuatjdskhqcte8aek2umnd9hku0tzxq6njvps', 'dp68gurn8ghj7'],
    [`Authorization: Nostr ${Buffer.from('{"kind":24242,"content":"Upload voice boost","sig":"' + sec + '"}').toString('base64')}`, 'eyJraW5k'],
    [`{"clientSecret":"${sec}","method":"nip46"}`, sec],
    [`client_secret=${sec}`, sec],
    [`privateKey: ${sec}`, sec],
    ['Invalid checksum in nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5: expected "abcdef"', 'vl029mgpspedva04g'],
    ['UPPERCASE INVOICE LNBC2500U1PVJLUEZPP5QQQSYQCYQ5RQWZQFQQQSYQCYQ5RQWZQFQQQSYQCYQ5RQWZQFQYPQDQ5XYSXXATSYP3K7ENXV4JSXQZPU', 'PVJLUEZPP5'],
  ]
  for (const [text, bit] of cases) {
    const out = bl.scrubForReport(text)
    assert.ok(!out.includes(bit), `${bit} survived: ${out}`)
  }
})
check('the Coordinator\'s gaps (OnlyBoosts, 2026-11-29): hex after 0x or sk_ or longer than 64, word lists with commas, in JSON or capitalised', () => {
  const hex = 'ab'.repeat(32)
  for (const t of [`0x${hex}`, `sk_${hex}`, `${hex}cd`, `url?k=${hex}&x=1`]) assert.ok(!bl.scrubForReport(t).includes(hex.slice(0, 40)), t)
  const words = 'abandon ability able about above absent absorb abstract absurd abuse access accident'.split(' ')
  for (const t of [words.join(', '), JSON.stringify(words), 'Abandon ' + words.slice(1).join(' '), words.join('\n')])
    assert.ok(!/abandon|ability|accident/i.test(bl.scrubForReport(t)), t)
})
check('the Coordinator\'s battery (LB, 2026-12-06): encoded signer links, addresses, IPs, a phrase in any one case', () => {
  const hex = 'ab'.repeat(32)
  for (const t of [
    `https://x.app/?u=bunker%3A%2F%2F${hex}%3Frelay%3Dwss%3A%2F%2Fr.example%26secret%3Dshortsecret99`,
    `[lb-login] nostrconnect%3A%2F%2F${hex}%3Frelay%3Dwss%253A%252F%252Fr.example%26secret%3Dshortsecret99`,
    `twice: bunker%253A%252F%252F${hex}%253Fsecret%253Dshortsecret99`,
  ]) {
    const out = bl.scrubForReport(t)
    assert.ok(!out.includes('shortsecret99') && out.includes('[signer link]'), out)
  }
  const mail = bl.scrubForReport('contact reed@example.com about it')
  assert.ok(!mail.includes('reed@') && mail.includes('[address]@example.com'), mail)
  const ip = bl.scrubForReport('fetch http://192.168.1.2:4848/api failed; also 10.0.0.7 and [fe80::1]:80 and 2001:db8:85a3:0:0:8a2e:370:7334')
  assert.ok(!/192\.168|10\.0\.0\.7|fe80|2001:db8/.test(ip), ip)
  for (const phrase of [
    'Abandon Ability Able About Above Absent Absorb Abstract Absurd Abuse Access Accident',
    'ABANDON ABILITY ABLE ABOUT ABOVE ABSENT ABSORB ABSTRACT ABSURD ABUSE ACCESS ACCIDENT',
  ]) assert.ok(!bl.scrubForReport(phrase).includes('Abandon') && !bl.scrubForReport(phrase).includes('ABANDON'), phrase)
  // A stray or broken escape is left as it is, not a failure.
  assert.equal(bl.scrubForReport('50% done, %ZZ and %E2%82'), '50% done, %ZZ and %E2%82')
})

check('the Coordinator\'s follow-up f (LB, 2026-12-06): any secret label, quoted, escaped or in a URL; three encodings; phrases joined or numbered', () => {
  const cases = [
    ['access_token=abc123def&x=1', 'abc123def', 'access_token=[redacted]&x=1'],
    ['{"secretKey":"s3cr3tvalue"}', 's3cr3tvalue', '{"secretKey":"[redacted]"}'],
    ['nwcSecret=zzzq9', 'zzzq9', 'nwcSecret=[redacted]'],
    ['{\\"clientSecret\\":\\"esc4ped\\"}', 'esc4ped', '{\\"clientSecret\\":\\"[redacted]\\"}'],
    ['password: "hunter 2" next', 'hunter', 'password: "[redacted]" next'],
    ["passphrase='two words'", 'two words', "passphrase='[redacted]'"],
    ['x-api-key: k3yk3y', 'k3yk3y', 'x-api-key: [redacted]'],
    ['refresh_token=r3fr3sh', 'r3fr3sh', 'refresh_token=[redacted]'],
    ['Authorization: Bearer abcdefghijklmnop', 'abcdefghijklmnop', 'Authorization: Bearer [token]'],
    ['url=https://x.example/cb?access_token=leak99&y=2', 'leak99', 'url=https://x.example/cb?access_token=[redacted]&y=2'],
    ['cut off {"secretKey":"abc def', 'abc def', 'cut off {"secretKey":"[redacted]'],
  ]
  for (const [text, bit, want] of cases) {
    const out = bl.scrubForReport(text)
    assert.ok(!out.includes(bit), `${bit} survived: ${out}`)
    assert.equal(out, want)
  }
  const thrice = encodeURIComponent(encodeURIComponent(encodeURIComponent(`bunker://${'ab'.repeat(32)}?secret=shortsecret99`)))
  assert.equal(bl.scrubForReport(`see ${thrice}`), 'see [signer link]')
  const words = 'abandon ability able about above absent absorb abstract absurd abuse access accident'.split(' ')
  for (const t of [words.join('+'), words.join('-'), words.map((w, i) => `${i + 1}. ${w}`).join(' '),
    words.map((w, i) => `${i + 1}) ${w}`).join('\n'), words.map((w, i) => `${i + 1}: ${w}`).join(' ')]) {
    assert.ok(!/abandon|ability|accident/.test(bl.scrubForReport(t)), t)
  }
  // Names that are not secrets stay, and so do their values.
  for (const ok of ['pubkey=npub1xyz keysend=yes publicKey: npub1q', '{ commentAllowed: 255, descriptor: null, comment: "LocalBitcoinersEp039" }',
    'status: 404, method: nip46, relay: wss://relay.example', 'key frames: 12, monkey=3']) {
    assert.equal(bl.scrubForReport(ok), ok, ok)
  }
})

check('the Coordinator\'s re-check of f (LB, 2026-12-06): encoded delimiters, arrays, a line break, any-case credentials, more labels, and no new blanks', () => {
  const cases = [
    ['password=p%40ss%2Cw0rd', 'password=[redacted]'],
    ['token=ab%20cdef', 'token=[redacted]'],
    ['"tokens":["abc123","def456"] next', '"tokens":[redacted] next'],
    ['cfg={"secret":{"a":"b"}} after', 'cfg={"secret":[redacted]} after'],
    ['password:\n  hunter2', 'password:\n  [redacted]'],
    ['authorization: bearer abcdefgh12345', 'authorization: bearer [token]'],
    ['Authorization: Basic dXNlcjpwYXNz', 'Authorization: Basic [token]'],
    ['publishToken=pt123 pubkey_secret=ps456 _token=u789 2fa_secret=tf000', 'publishToken=[redacted] pubkey_secret=[redacted] _token=[redacted] 2fa_secret=[redacted]'],
    // A phrase's unquoted value is the rest of its line (the second re-check).
    ['seedphrase=sp111 and more\nrecovery_phrase="rp 222" accesstoken=f1 clientsecret=f2 secretkey=f3',
      'seedphrase=[redacted]\nrecovery_phrase="[redacted]" accesstoken=[redacted] clientsecret=[redacted] secretkey=[redacted]'],
  ]
  for (const [text, want] of cases) assert.equal(bl.scrubForReport(text), want)
  for (const ok of [
    '/episodes/why-local-bitcoin-meetups-matter-more-than-ever-for-your-town-and-state-today',
    'step 1 failed relay 2 timeout then 3 retry while 4 waiting for 5 network and 6 later then 7 again',
    'hasSecret: false, readSecret: transient, maxTokens: 300, token_type: bearer, insecure=false, tokens: 5',
    'basic instructions here', 'phrase: hello world',
  ]) assert.equal(bl.scrubForReport(ok), ok, ok)
})

check('the Coordinator\'s second re-check (LB, 2026-12-06): a labelled phrase whole, a number that is a password, quoted brackets, an empty value', () => {
  const words = 'abandon ability able about above absent absorb abstract absurd abuse access accident'
  for (const t of [`mnemonic: ${words}`, `seed=${words}`, `passphrase: ${words}`, `"mnemonic": ${words}`, `recovery_phrase=${words.split(' ').slice(0, 6).join(' ')}`]) {
    const out = bl.scrubForReport(t)
    for (const w of words.split(' ')) assert.ok(!new RegExp(`\\b${w}\\b`).test(out), `${w} survived: ${out}`)
  }
  assert.equal(bl.scrubForReport('password=123456'), 'password=[redacted]')
  assert.equal(bl.scrubForReport('password: 12345678'), 'password: [redacted]')
  assert.equal(bl.scrubForReport('pwd: 0000'), 'pwd: [redacted]')
  assert.equal(bl.scrubForReport('{"secrets":{"a":"x}yLEAKY"}} after'), '{"secrets":[redacted]} after')
  assert.equal(bl.scrubForReport('token:\npassword: hunter2'), 'token:\npassword: [redacted]')
  // The third re-check: a value on the next line that only looks like a label
  // is still the value, and a phrase numbered one word per line is a phrase.
  assert.equal(bl.scrubForReport('token:\n  dGVzdHRva2VuMTIz=='), 'token:\n  [redacted]')
  assert.equal(bl.scrubForReport('secret:\n  abc:def'), 'secret:\n  [redacted]')
  for (const t of [words.split(' ').map((w, i) => `${i + 1} ${w}`).join('\n'), words.split(' ').map((w, i) => `${i + 1}\t${w}`).join('\r\n')]) {
    assert.ok(!/abandon|ability|accident/.test(bl.scrubForReport(t)), t)
  }
  const steps = 'step 1 failed relay 2 timeout then 3 retry while 4 waiting for 5 network and 6 later then 7 again'
  assert.equal(bl.scrubForReport(steps), steps, 'bare counts mid-line are not numbering')
  assert.equal(bl.scrubForReport('tokens: 5, maxTokens: 300, hasSecret: false'), 'tokens: 5, maxTokens: 300, hasSecret: false')
})

check('ordinary text is left alone', () => {
  // A Lightning address loses its name and keeps its provider (an address
  // and an email look alike); the rest of the line stands.
  const t = '[lb-boost] leg 2/4 rev@getalby.com → failed (Their Lightning provider said: route not found) npub1abc'
  assert.equal(bl.scrubForReport(t), t.replace('rev@getalby.com', '[address]@getalby.com'))
  for (const ok of ['Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36', 'at 04:17:28 the leg settled', 'std::string, ::before']) {
    assert.equal(bl.scrubForReport(ok), ok, 'a browser version, a clock and C++/CSS are not addresses')
  }
  const line = '12:01:02 warn [lb] boost presign threw unexpectedly The account changed while the wallet was opening.'
  assert.equal(bl.scrubForReport(line), line, 'a capitalised word mid-line breaks a run (the Coordinator\'s re-check)')
  const copy = 'Your voice message couldn’t be uploaded (Blossom upload failed (500)). Nothing was paid. Press Boost to try again, or remove the clip to boost without it.'
  assert.equal(bl.scrubForReport(copy), copy, 'the site\'s own error copy survives')
  const words = 'abandon ability able about above absent absorb abstract absurd abuse access accident acid acoustic acquire across act action actor actress actual adapt add addict'.split(' ')
  assert.ok(!bl.scrubForReport(words.join(' ')).includes('abandon'), 'twenty-four words')
})

console.log('\nThe capture:')
{
  const listeners = {}
  const log = []
  const origWarn = console.warn, origError = console.error
  console.warn = (...a) => log.push(['warn', a]); console.error = (...a) => log.push(['error', a])
  globalThis.window = { addEventListener: (k, fn) => { listeners[k] = fn } }
  globalThis.location = { origin: 'https://localbitcoiners.com' }
  const hadCaches = 'caches' in globalThis
  globalThis.caches = { keys: async () => ['lb-v112-static', 'lb-v112-html', 'lb-v113-static', 'other-cache'] }
  await import('../assets/js/bug-capture.js')
  await new Promise((r) => setTimeout(r, 0))
  console.warn('[lb] modal', 'boost', new Error('nsec1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq'))
  console.warn('a library line, not the site\'s')
  console.error('[lb] modal render error', { a: 1 })
  listeners.error({ message: 'x is not defined', filename: 'https://localbitcoiners.com/assets/js/a.js', lineno: 7 })
  listeners.unhandledrejection({ reason: new Error('nostr+walletconnect://abc?secret=1') })
  const buf = window.__lbLog
  /* A key straddling a 200-character cut: scrubbed whole, then the line is
     cut (OnlyBoosts' Coordinator check, 2026-11-29). */
  const key = 'cd'.repeat(32)
  console.warn('[t] body', { a: 'x'.repeat(157), k: key })
  const straddle = window.__lbLog[window.__lbLog.length - 1]
  for (let i = 0; i < 40; i++) console.warn(`[t] line ${i}`)
  console.warn = origWarn; console.error = origError
  if (!hadCaches) delete globalThis.caches
  check('an object is scrubbed before it is cut, so a key past the cut cannot leave a piece behind', () => {
    assert.ok(straddle.includes('[hex]') && !/(cd){8}/.test(straddle), straddle)
  })
  check('the site\'s tagged lines and uncaught errors are kept, scrubbed; a library\'s line is not; the original console still prints', () => {
    const early = buf.join('\n')
    assert.ok(!early.includes('nsec1') && !early.includes('walletconnect://'))
    assert.equal(log.length, 44, 'every call reached the console')
  })
  check('thirty lines, newest last, each stamped and levelled', () => {
    assert.equal(buf.length, 30)
    assert.match(buf[29], /^\d\d:\d\d:\d\d warn \[t\] line 39$/)
    assert.ok(!buf.some((l) => l.includes('library line')))
  })
  check('the site version is the service worker\'s, read off its cache names, newest first', () => {
    assert.equal(window.__lbBuild, 'lb-v113, lb-v112')
  })
}

console.log('\nThe wiring:')
check('nav.js loads the capture first and passes the error into the form', () => {
  const nav = read('assets/js/nav.js')
  assert.ok(nav.indexOf("cap.src = '/assets/js/bug-capture.js'") > 0, 'the capture is loaded')
  assert.ok(nav.indexOf("cap.type = 'module'") > 0, 'as a module script, not import(), so an old browser keeps the nav')
  assert.ok(!/\bimport\(/.test(nav.replace(/^\s*\/\/.*$/gm, '')), 'no import() in a classic script')
  assert.ok(nav.indexOf("cap.src = '/assets/js/bug-capture.js'") < nav.indexOf("details.nav-more[open]"), 'before anything else')
  assert.ok(nav.includes("t.hasAttribute('data-bug-msg')") && nav.includes('window.LBLogin.openBugReport(ctx)'))
})
check('the site toasts carry the link on an error, and stay up longer for it', () => {
  const a = read('assets/js/boost-actions.js'), b = read('assets/js/feeds-podcasts.js')
  assert.ok(a.includes("const report = isError ? reportButton(text, 'Boost note menu') : null") && a.includes('report ? 6000 : 3000'))
  assert.ok(b.includes("const report = isError ? reportButton(msg, 'Podcast Boosts feed') : null") && b.includes('report ? 6000 : 2200'))
})
check('the inline failures offer it: the feeds\' "Couldn\'t load" placeholders and the homepage rails', () => {
  for (const f of ['feeds', 'feeds-articles', 'feeds-podcasts'])
    assert.ok(/const rb = \/\^Couldn\[’'\]t load\/\.test\(title\) \? reportButton\(/.test(read(`assets/js/${f}.js`)), f)
  assert.ok(read('assets/js/home-rails.js').includes('const rb = reportButton(text, `Homepage rail: '))
})
check('every site module imports bug-link.js by its absolute path; the capture and the widget relative', () => {
  for (const f of ['boost-actions', 'feeds', 'feeds-articles', 'feeds-podcasts', 'home-rails'])
    assert.ok(read(`assets/js/${f}.js`).includes("import { reportButton } from '/assets/js/bug-link.js'"), f)
  assert.ok(read('assets/js/bug-capture.js').includes("import { scrubForReport } from './bug-link.js'"))
  assert.ok(read('login-widget/src/components/ReportLink.jsx').includes("from '../../../assets/js/bug-link.js'"))
  assert.ok(read('login-widget/src/components/BugReportModal.jsx').includes("import { scrubForReport } from '../../../assets/js/bug-link.js'"))
})
check('every widget error line on the login, wallet and boost screens carries it, and the toasts and the crash screen', () => {
  const want = { LoginScreen: 1, WalletConnectModal: 1, ExternalBoostModal: 2, MultiLegBoostForm: 1, VoiceRecorder: 1, ToastHost: 1, ModalErrorBoundary: 1 }
  for (const [f, n] of Object.entries(want)) {
    const src = read(`login-widget/src/components/${f}.jsx`)
    assert.equal((src.match(/<ReportLink\b/g) || []).length, n, f)
    assert.ok(src.includes("import ReportLink from './ReportLink.jsx'"), `${f} imports it`)
  }
  // The two boost forms' own error lines, specifically.
  assert.ok(read('login-widget/src/components/MultiLegBoostForm.jsx').includes('{error}<ReportLink message={error}'))
  assert.ok(read('login-widget/src/components/ExternalBoostModal.jsx').includes('{error}<ReportLink message={error} where="Podcast boost" />'))
  assert.ok(read('login-widget/src/components/ExternalBoostModal.jsx').includes('{shareError}<ReportLink message={shareError}'))
  // Only an error toast offers it.
  assert.ok(read('login-widget/src/components/ToastHost.jsx').includes("t.kind === 'error' && ("))
})
check('the form: the error leads, the log and version ride along, an error report needs no signature', () => {
  const m = read('login-widget/src/components/BugReportModal.jsx')
  assert.ok(m.includes('(context ? errorTemplate(context) : TEMPLATE) + buildContextBlock()'))
  assert.ok(m.includes('Error shown: ${scrubForReport(message)}') && m.includes('Site version: ${window.__lbBuild}') && m.includes('Recent site log (UTC, newest last)'))
  assert.ok(m.includes('window.__lbLog') && m.includes('const s = scrubForReport(l)'), 'the log is scrubbed again in the form')
  assert.ok(m.includes('Page: ${scrubForReport(window.location.href)}'), 'the page URL is scrubbed too')
  assert.ok(m.includes('const anonymous = !!context && isLoggedIn') && m.includes('Logged in as (not signed): ${user.npub}') && m.includes('publishBugReport(finalContent, { anonymous })'))
  // Its screenshot too: a single-use key, never the member's signer.
  assert.ok(m.includes('uploadToBlossom(file, { throwaway: !!context || !isLoggedIn })'))
  assert.ok(read('login-widget/src/lib/bugReport.js').includes('if (ndk?.signer && !anonymous) {'))
  const i = read('login-widget/src/index.jsx')
  assert.ok(i.includes("window.addEventListener('lb:bug-report'") && i.includes('context={state.message ? state : null}'))
  assert.ok(i.includes('openBugReport(ctx) {'))
  // Nothing in the link or the host sends: the only publish is the form's own Send.
  assert.ok(!read('login-widget/src/components/ReportLink.jsx').includes('publishBugReport'))
  assert.equal((m.match(/publishBugReport\(/g) || []).length, 1, 'one publish, in handleSubmit')
  assert.ok(m.indexOf('publishBugReport(finalContent') > m.indexOf('async function handleSubmit'))
})
check('the form sits above every other modal and the nav, is scroll-locked, and Escape closes it only while untouched', () => {
  const m = read('login-widget/src/components/BugReportModal.jsx')
  assert.ok(m.includes("import { lockBodyScroll, unlockBodyScroll } from '../lib/scrollLock.js'") && /useEffect\(\(\) => \{\n    lockBodyScroll\(\)\n    return \(\) => unlockBodyScroll\(\)\n  \}, \[\]\)/.test(m))
  assert.ok(m.includes('z-[225]') && m.includes('z-[226]') && !m.includes('z-[71]'))
  // Above the login modal (210) and the meetup modals (200/201), under the toasts (230).
  assert.ok(read('login-widget/src/components/LoginModal.jsx').includes('z-[210]'))
  assert.ok(read('login-widget/src/components/ToastHost.jsx').includes('z-[230]'))
  assert.ok(m.includes("if (untouched && !submitting && !done) onClose?.()") && m.includes('e.stopPropagation()') && m.includes("document.addEventListener('keydown', onKey, true)"), 'the top layer alone')
})
check('an error toast stays up longer, and the quiet logout is not an error', () => {
  const t = read('login-widget/src/lib/toast.js')
  assert.ok(t.includes("durationMs = kind === 'error' ? ERROR_DURATION_MS : DEFAULT_DURATION_MS, where = ''"))
})
check('the look is low profile and a hidden toast\'s link takes no clicks', () => {
  const css = read('assets/css/theme.css')
  assert.ok(/\.lb-report \{[^}]*opacity: 0\.72;[^}]*text-decoration: underline;/.test(css))
  assert.ok(css.includes('.lb-toast:not(.show) .lb-report, .pcast-toast:not(.is-visible) .lb-report { pointer-events: none; visibility: hidden; }'), 'out of the tab order too')
  const rule = css.slice(css.indexOf('.lb-report {'))
  assert.ok(!/var\(/.test(rule), 'no var() in the link\'s rules')
})
check('the built widget carries all of it (rebuild after a src edit)', () => {
  const w = read('assets/widgets/login-widget.js')
  for (const s of ['lb:bug-report', 'Logged in as (not signed)', 'Recent site log (UTC, newest last)', 'lb-report', 'A screen stopped working', '[wallet connection]']) assert.ok(w.includes(s), s)
})

console.log(failed ? `\n${failed} check(s) failed` : `\n${passed} passed`)
process.exit(failed ? 1 : 0)
