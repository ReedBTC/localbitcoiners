import { useState, useEffect, useRef } from 'react'
import { NDKNip07Signer, NDKPrivateKeySigner } from '@nostr-dev-kit/ndk'
import { nip19 } from 'nostr-tools'
import { createNostrConnectURI } from 'nostr-tools/nip46'
import { QRCodeSVG } from 'qrcode.react'
import { getNDK, resetNDK, connectAndWait, ensureUserWriteRelays } from '../lib/ndk.js'
import { withTimeout } from '../lib/utils.js'
import { useIsMobile } from '../hooks/useIsMobile.js'
import {
  connectViaBunkerUrl,
  connectViaNostrConnectUri,
  probeRelayReachability,
  generateSecretKey,
  getPublicKey,
  bytesToHex,
  hexToBytes,
} from '../lib/nip46Signer.js'
import {
  saveSession,
  buildExtensionRecord,
  buildNip46Record,
  fetchUserProfile,
} from '../lib/sessionPersistence.js'
import ReportLink from './ReportLink.jsx'

// Mobile NIP-46 flows need to survive tab reloads and WebSocket suspensions
// — user taps a signer app, approves, comes back, but the browser tab was
// reaped or the relay socket was suspended while they were away. If we
// generate a fresh local secret on every mount, the bunker's reply (sent to
// the old #p filter) is invisible to the new subscription.
//
// Persist enough to rebuild the SAME nostrconnect URI: the client secret
// (hex) and the URI string itself (which carries the shared secret, relays,
// and client pubkey). On restore, reuse both so the bunker's already-
// published response event arrives at a filter that matches.
//
// sessionStorage (not localStorage) because the clientSecret is the hex
// secret key of the ephemeral identity and the URI query-string carries the
// handshake secret — both sensitive and only needed for the duration of the
// in-flight login. sessionStorage dies with the tab, which is the right
// lifetime.
const PENDING_NIP46_KEY = 'lb_pending_nip46'
const PENDING_NIP46_MAX_AGE_MS = 10 * 60 * 1000

// Relays advertised inside the nostrconnect:// URI. The signer app publishes
// its connect reply to whichever of these it can reach, so this list is pure
// transport: every entry must complete a TCP/WS handshake AND accept a kind
// 24133 write from an unknown pubkey.
//
// ⚠️ Two independent constraints apply here, and they are easy to confuse:
//
//   1. Coverage. This is NOT a content read set. The relay-coverage
//      measurement behind the lists elsewhere in this repo says nothing about
//      which relay a signer app will choose, so do NOT prune this list
//      against that table.
//   2. Reachability. Coverage being irrelevant does not make a dead host
//      harmless. A relay that will not complete a handshake, or that refuses
//      the write, is useless as transport no matter how good its coverage is,
//      and an unreachable entry listed first is a login that hangs with
//      nothing to show the user.
//
// lb-v50 got (1) right and (2) wrong, which is how relay.nsec.app (connection
// refused on :443) and relay.nostr.band (blackholes the handshake — worse
// than refusing, because callers burn the full timeout) survived here.
//
// All five below were measured on 2026-08-14: WS handshake, a REQ for kind
// 24133, and an accepted kind-24133 publish, two passes each. Re-measure
// before adding or removing an entry; do not add one on reputation.
//
// Dropping relay.nsec.app is safe despite the name: an nsec.app bunker
// publishes to whatever relays the URI advertises and does not require its
// own host in the list, only mutual reachability.
// Amber prompts once per scope it hasn't been granted, and the second
// prompt lands after the user has already tabbed back here, which is
// where a connect appears to hang. Naming both scopes up front lets
// the signer approve them on one screen. A signer that ignores `perms`
// is left exactly where it was, so this cannot regress the handshake.
//
// ⚠️ SIGNING IS ASKED PER KIND, NEVER WHOLESALE (the Coordinator's review
// after the Primal worm, 2026-12-09). A script on the origin can recover a
// NIP-46 session's client secret (its at-rest copy unwraps on the origin), so
// whatever the bunker granted is what such a script could sign. These are the
// kinds the site signs with the member's key: a note (1: replies, the
// booster's own note, a bug report, an event announcement), a legacy DM (4),
// a repost (6) or generic repost (16), a like (7), a gift-wrap seal (13), a
// zap request (9734), a Blossom upload (24242), a boost receipt (30078) and a
// calendar event (31922, 31923). Never a profile, a follow list or a relay
// list. A kind added to the site without being added here is not refused:
// the signer asks the member about it when it first comes up.
const NC_SIGN_KINDS = [1, 4, 6, 7, 13, 16, 9734, 24242, 30078, 31922, 31923]
const NC_PERMS = ['get_public_key', ...NC_SIGN_KINDS.map((k) => `sign_event:${k}`)]

export const NC_RELAYS = [
  'wss://relay.primal.net',
  'wss://relay.ditto.pub',
  'wss://nos.lol',
  'wss://nostr.mom',
  'wss://purplerelay.com',
]

function savePendingNip46(state) {
  try {
    if (!state?.clientSecret || !state?.nostrConnectUri) return
    sessionStorage.setItem(PENDING_NIP46_KEY, JSON.stringify({
      clientSecret: state.clientSecret,
      nostrConnectUri: state.nostrConnectUri,
      createdAt: Date.now(),
    }))
  } catch {}
}

function loadPendingNip46() {
  try {
    const raw = sessionStorage.getItem(PENDING_NIP46_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed?.clientSecret || !parsed?.nostrConnectUri) return null
    if (Date.now() - Number(parsed.createdAt) > PENDING_NIP46_MAX_AGE_MS) {
      sessionStorage.removeItem(PENDING_NIP46_KEY)
      return null
    }
    // A URI cached before NC_RELAYS changed still advertises the old relays.
    // Without this check, a user who retries inside the 10-minute window gets
    // a URI built from the list we just fixed and reproduces the original bug
    // on the first attempt after deploy. Comparing against the live set means
    // no manual key-versioning is needed the next time the list moves.
    //
    // A subset passes on purpose: the reachability preflight can legitimately
    // drop a relay at generation time. Only relays absent from the current
    // set invalidate the record.
    const advertised = pendingUriRelays(parsed.nostrConnectUri)
    if (!advertised.length || !advertised.every(r => NC_RELAYS.includes(r))) {
      sessionStorage.removeItem(PENDING_NIP46_KEY)
      return null
    }
    return parsed
  } catch {
    return null
  }
}

function pendingUriRelays(uri) {
  try {
    return new URL(uri).searchParams.getAll('relay')
  } catch {
    return []
  }
}

function clearPendingNip46() {
  try { sessionStorage.removeItem(PENDING_NIP46_KEY) } catch {}
}

// Top-level (stable identity) — safe to use as a JSX element type. The
// stateful sections below it are deliberately render *helpers* called as
// `{renderKeySection()}`, NOT components used as `<KeySection />`: an
// arrow component defined inside LoginScreen gets a new function identity
// every render, so React treats it as a different element type and
// unmounts/remounts the whole subtree — which drops input focus (and the
// mobile keyboard) on every keystroke in the nsec/bunker fields. Calling
// them as functions inlines their elements into LoginScreen's own tree,
// so <input> identity is stable across renders.
/**
 * ⚠️ THE RULES WERE WHITE ON A WHITE PANEL, so this rendered as a bare "or"
 * floating between two blocks. The mechanical dark-to-light recolour took the
 * dark theme's `bg-neutral-800` (a line lighter than its page) to
 * `--modal-field`, which on the light theme is the brightest surface there is.
 *
 * It matters more here than the same pattern did in the boost modal, where a
 * divider was removed for reading as a section break: **these three ARE
 * different sections.** An extension, a pasted key and a remote signer are
 * three unrelated ways in, not two halves of one choice, so the break is the
 * information rather than noise.
 */
const Divider = () => (
  <div className="flex items-center gap-3" aria-hidden="true">
    <div className="flex-1 h-px bg-[var(--modal-line,#d4c4a0)]" />
    <span className="text-[10px] uppercase tracking-wider text-[var(--muted,#6b5a3e)]">or</span>
    <div className="flex-1 h-px bg-[var(--modal-line,#d4c4a0)]" />
  </div>
)

export default function LoginScreen({ onLogin, embedded = false }) {
  const isMobile = useIsMobile()
  const [nsecValue, setNsecValue] = useState('')
  const [bunkerValue, setBunkerValue] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  // Mid-flow loading sub-state — tells the user *what* we're waiting on.
  // Especially valuable for the extension flow on mobile where a permission
  // popup may have appeared in a place the user can't easily see (Firefox
  // Android tucks them under the menu).
  const [loadingStep, setLoadingStep] = useState('')
  const [hasExtension, setHasExtension] = useState(false)
  const [ncTab, setNcTab] = useState(null) // 'qr' | 'paste' — set after mount based on device
  const [qrUri, setQrUri] = useState(null)
  const [qrWaiting, setQrWaiting] = useState(false)
  // What the QR flow is actually waiting on. The bunker-paste path has had a
  // stage label for a while; the QR path showed an undifferentiated "Waiting
  // for signer..." for up to five minutes, which is indistinguishable from
  // broken. Empty string falls back to that generic label.
  const [qrStatus, setQrStatus] = useState('')
  const [copied, setCopied] = useState(false)
  // Bunker/NIP-46 can request user-approval via a web URL (nsec.app etc).
  // On mobile, window.open from an async callback is blocked by popup blockers,
  // so we surface the URL in the UI for the user to tap manually. The *user
  // gesture* of tapping the rendered link bypasses the blocker.
  const [authUrl, setAuthUrl] = useState(null)
  const qrSignerRef = useRef(null)
  // Bus the active QR flow listens to for "resubscribe now" signals.
  // Fired by the visibilitychange handler when the tab returns from
  // background — tears down the bunker-reply WebSocket pool and rebuilds
  // it, in case the OS killed the original sockets.
  const qrResubscribeBusRef = useRef(null)
  // "Did your approval seem to get lost?" prompt visibility.
  // Set when, after a tab-return resubscribe on mobile, the bunker still
  // hasn't replied within ~10s — the irrecoverable ephemeral-event case
  // (NIP-46 24133 isn't retained by relays per NIP-01). User taps Retry
  // to start a fresh URI + fresh approval.
  const [qrStuckPrompt, setQrStuckPrompt] = useState(false)
  const qrStuckTimerRef = useRef(null)
  // Token for the extension-detection poll so a competing login flow can abort it.
  const extPollTokenRef = useRef({ aborted: true })

  function abortExtensionPoll() {
    extPollTokenRef.current.aborted = true
  }

  useEffect(() => {
    if (window.nostr) { setHasExtension(true); return }
    const interval = setInterval(() => {
      if (window.nostr) { setHasExtension(true); clearInterval(interval) }
    }, 100)
    const timeout = setTimeout(() => clearInterval(interval), 3000)
    return () => { clearInterval(interval); clearTimeout(timeout) }
  }, [])

  // Default Nostr Connect tab based on device
  useEffect(() => {
    setNcTab(isMobile ? 'paste' : 'qr')
  }, [isMobile])

  // Auto-start the QR flow ONLY on mobile — pre-generating the
  // nostrconnect:// URI so the first tap of "Open in Signer App"
  // navigates immediately instead of stalling on link generation.
  useEffect(() => {
    if (isMobile) startQrFlow()
    return () => {
      if (qrSignerRef.current) {
        try { qrSignerRef.current.abort?.() } catch {}
        qrSignerRef.current = null
      }
    }
  }, [isMobile]) // eslint-disable-line react-hooks/exhaustive-deps

  // Mobile NIP-46 recovery. Background tabs on iOS Safari / Chrome iOS
  // get their WebSockets killed within ~30s. The bunker's reply (kind
  // 24133) is ephemeral so any reply that arrived while we were
  // suspended is gone from the relay — but the bunker may still be
  // online and willing to retry on reconnect, OR the user may need to
  // re-approve. Two-stage recovery on visibility resume:
  //
  //   1. Fire 'resubscribe' on the active flow's bus → connectViaNostr-
  //      ConnectUri rebuilds its pool with fresh sockets.
  //   2. Arm a 10s timer. If still waiting at the end, surface a "Did
  //      your approval get lost?" retry prompt.
  useEffect(() => {
    function onVis() {
      if (document.visibilityState !== 'visible') return
      if (!qrWaiting) return
      if (qrResubscribeBusRef.current) {
        try {
          qrResubscribeBusRef.current.dispatchEvent(new Event('resubscribe'))
        } catch {}
      }
      if (qrStuckTimerRef.current) clearTimeout(qrStuckTimerRef.current)
      // 5s on mobile (was 10s) — when the user comes back from the signer
      // app and we haven't received the response, it's almost always
      // because the OS killed the WebSocket while they were tabbed away
      // and the bunker's reply landed on a now-dead socket. Faster prompt
      // = faster path to "fresh URI, try once more" recovery.
      const stuckDelay = isMobile ? 5000 : 10000
      qrStuckTimerRef.current = setTimeout(() => {
        qrStuckTimerRef.current = null
        if (qrSignerRef.current && qrWaiting) {
          setQrStuckPrompt(true)
        }
      }, stuckDelay)
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [qrWaiting, isMobile])

  function cancelActiveQrFlow() {
    if (qrSignerRef.current) {
      try { qrSignerRef.current.abort?.() } catch {}
      qrSignerRef.current = null
    }
    setQrWaiting(false)
    setQrStatus('')
    clearPendingNip46()
    abortExtensionPoll()
  }

  // Detect Firefox WebExtensions message-channel errors that fire when the
  // extension opened a permission popup but the user hasn't tapped it yet.
  // Once the user approves the origin, subsequent calls succeed silently.
  function isExtensionApprovalPendingError(msg) {
    return /onMessage listener went out of scope|message channel closed|Receiving end does not exist/i.test(msg || '')
  }

  // The actual NIP-07 handshake. Pulled out of loginWithExtension so we
  // can call it twice for the auto-retry on the "approval pending" error.
  async function performExtensionLogin() {
    resetNDK()
    const signer = new NDKNip07Signer()
    const ndk = getNDK()
    ndk.signer = signer
    setLoadingStep('Approve in your extension…')
    // 60s ceiling because mobile users may have to dig through a menu
    // to find the extension's approval popup (Firefox Android tucks it
    // under the main menu). The timeout is only hit on failure, so a
    // longer ceiling doesn't slow down the happy path.
    await withTimeout(signer.blockUntilReady(), 60000, '__timeout__')
    setLoadingStep('Connecting to relays…')
    await connectAndWait(ndk)
    const pubkey = await signer.user()
    await ensureUserWriteRelays(ndk, pubkey.pubkey)
    const user = await fetchUserProfile(ndk, pubkey.pubkey)
    saveSession(buildExtensionRecord(pubkey.pubkey))
    return user
  }

  async function loginWithExtension() {
    setError('')
    setLoading(true)
    setLoadingStep('Looking for your extension…')
    const token = { aborted: false }
    extPollTokenRef.current = token
    // 3000ms (was 1500) — content-script injection on mobile (especially
    // Firefox Android with nos2x-fox) can take 2–3s on slow devices, and
    // bailing too early gave a misleading "no extension detected" error
    // even when the extension was installed and working.
    if (!window.nostr) {
      const start = Date.now()
      while (!window.nostr && !token.aborted && Date.now() - start < 3000) {
        await new Promise(r => setTimeout(r, 100))
      }
    }
    if (token.aborted) { setLoading(false); setLoadingStep(''); return }
    if (!window.nostr) {
      const insecureOrigin = typeof window !== 'undefined'
        && window.location?.protocol === 'http:'
        && window.location?.hostname !== 'localhost'
        && window.location?.hostname !== '127.0.0.1'
      const base = 'No Nostr extension detected. Supported: Alby, nos2x, keys.band, Nostore.'
      const originHint = insecureOrigin
        ? ' If you have one installed, this page origin may not be permitted — try http://localhost instead of a LAN IP, or use HTTPS.'
        : ''
      setError(base + originHint)
      setLoading(false)
      setLoadingStep('')
      return
    }
    try {
      const user = await performExtensionLogin()
      onLogin(user)
    } catch (err) {
      const msg = err?.message || 'unknown error'
      if (msg === '__timeout__') {
        setError('Extension did not respond in time. If you are using keys.band, open the extension and approve this site first, then try again.')
      } else if (isExtensionApprovalPendingError(msg)) {
        // First attempt failed because of the message-channel race. Show
        // the helpful prompt, then auto-retry once after a 5s delay —
        // that's typically enough time for the user to find and tap the
        // approval popup. If THAT fails, we keep the error and let the
        // user retry manually.
        setLoadingStep('Waiting for extension approval…')
        setError('Your extension needs to approve this site. Open the extension (Firefox menu → Extensions → nos2x / Alby / etc.), tap Allow on the pending prompt — we\'ll retry automatically.')
        await new Promise(r => setTimeout(r, 5000))
        try {
          const user = await performExtensionLogin()
          setError('')
          onLogin(user)
        } catch (retryErr) {
          const retryMsg = retryErr?.message || 'unknown error'
          if (isExtensionApprovalPendingError(retryMsg)) {
            setError('Still waiting on your extension. Open it, tap Allow on the pending prompt for this site, then click Login again.')
          } else if (retryMsg === '__timeout__') {
            setError('Extension did not respond in time. Try opening the extension manually and approving this site, then click Login again.')
          } else {
            setError('Extension login failed: ' + retryMsg)
          }
        }
      } else {
        setError('Extension login failed: ' + msg)
      }
    } finally {
      setLoading(false)
      setLoadingStep('')
    }
  }

  async function loginWithKey() {
    setError('')
    cancelActiveQrFlow()
    // Lowercase the value before bech32 decode. Bech32 is case-sensitive
    // in the sense that mixed-case strings are invalid — and iOS likes
    // to capitalize the first character of pasted text, producing
    // "Nsec1..." which fails decode with a confusing "Invalid checksum".
    // All-lowercase is what nip19.decode wants.
    const val = nsecValue.trim().toLowerCase()
    if (!val) {
      setError('Please paste your nsec key.')
      return
    }
    setLoading(true)
    try {
      resetNDK()
      const decoded = nip19.decode(val)
      const ndk = getNDK()

      if (decoded.type !== 'nsec') {
        throw new Error('Input must be an nsec private key.')
      }

      const signer = new NDKPrivateKeySigner(decoded.data)
      ndk.signer = signer
      await connectAndWait(ndk)
      const ndkUser = await signer.user()
      await ensureUserWriteRelays(ndk, ndkUser.pubkey)
      const user = await fetchUserProfile(ndk, ndkUser.pubkey)
      // nsec is in-memory only — intentionally not persisted.
      onLogin(user)
    } catch (err) {
      setError(err.message || 'Invalid key.')
    } finally {
      setLoading(false)
      setNsecValue('')
    }
  }

  function switchNcTab(tab) {
    if (qrSignerRef.current) {
      try { qrSignerRef.current.abort?.() } catch {}
      try { qrSignerRef.current.close?.() } catch {}
      qrSignerRef.current = null
    }
    setQrUri(null)
    setQrWaiting(false)
    setQrStatus('')
    setError('')
    clearPendingNip46()
    setNcTab(tab)
  }

  async function startQrFlow() {
    setError('')
    setQrStuckPrompt(false)
    if (qrStuckTimerRef.current) {
      clearTimeout(qrStuckTimerRef.current)
      qrStuckTimerRef.current = null
    }
    setQrWaiting(true)
    const aborter = new AbortController()
    const resubscribeBus = new EventTarget()
    qrResubscribeBusRef.current = resubscribeBus
    const handle = { abort: () => aborter.abort(), close: () => aborter.abort() }
    qrSignerRef.current = handle
    try {
      const ndk = getNDK()
      await connectAndWait(ndk)

      // Reuse the saved secret + URI if we published one recently.
      let clientSecretKey
      let clientSecret
      let nostrConnectUri
      const pending = loadPendingNip46()
      if (pending) {
        try {
          clientSecretKey = hexToBytes(pending.clientSecret)
          clientSecret = pending.clientSecret
          nostrConnectUri = pending.nostrConnectUri
        } catch {
          clearPendingNip46()
        }
      }
      if (!clientSecretKey) {
        // Advertise only relays that answer right now. Costs at most the
        // preflight budget before the QR appears and removes the failure mode
        // where the signer picks a dead relay out of the URI and the user
        // waits out the whole timeout for a reply that can never arrive.
        setQrStatus('Checking signer relays…')
        const live = await probeRelayReachability(NC_RELAYS)
        if (aborter.signal.aborted) return
        // Fall back to the full list rather than block login on a strict
        // budget: one slow-but-live relay still beats refusing to start. But
        // zero reachable relays is a real, reportable failure, and saying so
        // in seconds is the entire point of this preflight.
        if (!live.length) {
          throw new Error(
            'Could not reach any signer relay. Check your internet connection and try again.'
          )
        }
        const relays = live.length >= 2 ? live : NC_RELAYS

        clientSecretKey = generateSecretKey()
        clientSecret = bytesToHex(clientSecretKey)
        const clientPubkey = getPublicKey(clientSecretKey)
        const secretBytes = new Uint8Array(16)
        crypto.getRandomValues(secretBytes)
        const secret = bytesToHex(secretBytes)
        nostrConnectUri = createNostrConnectURI({
          clientPubkey,
          relays,
          perms: NC_PERMS,
          secret,
          name: 'Local Bitcoiners',
          url: 'https://localbitcoiners.com',
        })
        savePendingNip46({ clientSecret, nostrConnectUri })
      }
      setQrStatus('')
      setQrUri(nostrConnectUri)

      const signer = await connectViaNostrConnectUri({
        ndk,
        connectionUri: nostrConnectUri,
        clientSecretKey,
        signal: aborter.signal,
        resubscribeBus,
        onAuthUrl: (url) => {
          try {
            const parsed = new URL(url)
            if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return
            if (!isMobile) {
              window.open(url, '_blank', 'width=600,height=700,noopener,noreferrer')
            }
            setAuthUrl(url)
          } catch {}
        },
        // Mirrors the bunker-paste path's stage labels. 'waiting' means our
        // subscription is live and the ball is in the user's court;
        // 'get_public_key' is the second Amber prompt users routinely miss
        // because they've already switched back to the browser.
        onStage: (stage) => {
          if (stage === 'waiting') {
            setQrStatus('Waiting for you to approve in your signer app…')
          } else if (stage === 'get_public_key') {
            setQrStatus('Approved — waiting for your signer to send your pubkey (check for a SECOND prompt)')
          }
        },
        // 180s, down from 300s, matching the bunker path. The ceiling is
        // generous because the wait is on a human tabbing into a signer app;
        // what made five minutes intolerable was the silence, not the length,
        // and the stage labels above are the actual fix for that.
        timeoutMs: 180000,
      })

      if (qrSignerRef.current !== handle) {
        try { await signer.close() } catch {}
        return
      }
      qrSignerRef.current = signer
      qrResubscribeBusRef.current = null
      setQrStuckPrompt(false)
      if (qrStuckTimerRef.current) {
        clearTimeout(qrStuckTimerRef.current)
        qrStuckTimerRef.current = null
      }

      setQrWaiting(false)
      setQrStatus('')
      setLoading(true)
      ndk.signer = signer
      await connectAndWait(ndk)
      await ensureUserWriteRelays(ndk, signer.pubkey)
      const user = await fetchUserProfile(ndk, signer.pubkey)
      const nip46Record = buildNip46Record({
        clientSecret,
        bunkerPointer: signer.bunkerPointer,
        userPubkey: signer.pubkey,
      })
      if (nip46Record) saveSession(nip46Record)
      clearPendingNip46()
      onLogin(user)
    } catch (err) {
      if (qrSignerRef.current !== handle) return
      setQrWaiting(false)
      setQrStatus('')
      qrResubscribeBusRef.current = null
      if (qrStuckTimerRef.current) {
        clearTimeout(qrStuckTimerRef.current)
        qrStuckTimerRef.current = null
      }
      const msg = err?.message || 'unknown error'
      // The preflight message is already written for the user and names the
      // actual cause; prefixing it with "QR login failed" would bury that.
      setError(/signer relay/i.test(msg) ? msg : 'QR login failed: ' + msg)
    } finally {
      setLoading(false)
    }
  }

  function cancelQrFlow() {
    if (qrSignerRef.current) {
      try { qrSignerRef.current.abort?.() } catch {}
      try { qrSignerRef.current.close?.() } catch {}
      qrSignerRef.current = null
    }
    qrResubscribeBusRef.current = null
    if (qrStuckTimerRef.current) {
      clearTimeout(qrStuckTimerRef.current)
      qrStuckTimerRef.current = null
    }
    setQrStuckPrompt(false)
    setQrUri(null)
    setQrWaiting(false)
    setQrStatus('')
    setError('')
    clearPendingNip46()
    startQrFlow()
  }

  async function copyQrUri() {
    if (!qrUri) return
    try {
      await navigator.clipboard.writeText(qrUri)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setError('Could not access the clipboard — select and copy manually.')
    }
  }

  // No openInSignerApp() function — the "Open in Signer App" button is
  // rendered as an actual <a href={qrUri}> below. Anchor taps register as
  // genuine user gestures with the browser, so iOS Safari and Firefox
  // Android won't silently no-op the navigation the way they sometimes
  // do for `window.location.href = scheme://...` from a button onClick.

  async function loginWithBunker() {
    setError('')
    setAuthUrl(null)
    cancelActiveQrFlow()
    const token = bunkerValue.trim()
    if (!token) {
      setError('Please paste your bunker:// connection string.')
      return
    }
    if (!token.startsWith('bunker://')) {
      setError('Connection string must start with bunker://')
      return
    }
    setLoading(true)
    setLoadingStep('Sending connect request…')
    let authRequested = false
    const clientSecretKey = generateSecretKey()
    const clientSecret = bytesToHex(clientSecretKey)
    try {
      resetNDK()
      const ndk = getNDK()
      const signer = await connectViaBunkerUrl({
        ndk,
        bunkerUrl: token,
        clientSecretKey,
        onAuthUrl: (url) => {
          authRequested = true
          try {
            const parsed = new URL(url)
            if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return
            setAuthUrl(url)
            if (!isMobile) {
              try { window.open(url, '_blank', 'width=600,height=700,noopener,noreferrer') } catch {}
            }
          } catch {}
        },
        // Stage labels distinguish "waiting on connect ack" (first
        // Amber prompt) from "waiting on get_public_key ack" (often a
        // SECOND Amber prompt that users miss because they returned
        // to the browser after approving the first one). Without this,
        // a stuck second-prompt looks identical to a stuck connect.
        onStage: (stage) => {
          if (stage === 'connect') {
            setLoadingStep('Waiting for approval in your signer app…')
          } else if (stage === 'get_public_key') {
            setLoadingStep('Got connect ack — waiting for read-pubkey approval (check your signer for a SECOND prompt)')
          }
        },
        timeoutMs: 180000,
      })
      setLoadingStep('Connecting to relays…')
      ndk.signer = signer
      await connectAndWait(ndk)
      await ensureUserWriteRelays(ndk, signer.pubkey)
      const user = await fetchUserProfile(ndk, signer.pubkey)
      const nip46Record = buildNip46Record({
        clientSecret,
        bunkerPointer: signer.bunkerPointer,
        userPubkey: signer.pubkey,
      })
      if (nip46Record) saveSession(nip46Record)
      onLogin(user)
    } catch (err) {
      const msg = err?.message || 'unknown error'
      if (/return the user pubkey/i.test(msg)) {
        // Specific failure: connect succeeded (we'd have errored on
        // bs.connect() otherwise) but get_public_key never returned.
        // 95% of the time this is "user didn't see the second prompt
        // in their signer app". Tell them exactly what to look for.
        setError('Connect was acknowledged, but the signer didn\'t return your pubkey. Open your signer app — there\'s usually a SECOND prompt asking to read your pubkey. Approve it, then try again.')
      } else if (/timeout|did not/i.test(msg)) {
        setError(authRequested
          ? 'Bunker requested approval but never completed. Tap the approval link above, then try again.'
          : 'Bunker did not respond in time. Check that the connection string is valid and the bunker is online.')
      } else {
        setError('Bunker login failed: ' + msg)
      }
    } finally {
      setLoading(false)
      setLoadingStep('')
      setBunkerValue('')
      setAuthUrl(null)
    }
  }

  // ─── Shared render helpers (see the note above Divider — these must be
  // called as functions, never used as JSX element types) ─────────────────

  const renderKeySection = () => (
    <div className="space-y-3">
      <div className="space-y-1">
        <label htmlFor="nsec-input" className="block text-sm text-[var(--muted,#6b5a3e)]">
          {isMobile ? 'Paste your nsec' : 'Private key (nsec)'}
        </label>
        <input
          id="nsec-input"
          type="password"
          value={nsecValue}
          onChange={e => setNsecValue(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && loginWithKey()}
          placeholder="nsec1..."
          autoComplete="off"
          spellCheck={false}
          inputMode="text"
          autoCapitalize="none"
          autoCorrect="off"
          className="w-full px-4 py-3 rounded-lg bg-[var(--modal-field,#fffdf7)] border border-[var(--modal-line,#d4c4a0)] text-[var(--ink,#2d2010)] placeholder-[var(--muted,#6b5a3e)] focus:outline-none focus:border-[var(--brand,#f7931a)] focus:ring-2 focus:ring-[var(--brand-ring,rgba(247,147,26,0.35))] font-mono text-sm"
          aria-label="Nostr nsec input"
        />
      </div>

      {/* ⚠️ NOT `--warn`. This is reassurance — nothing is stored, nothing can
          leak — and in warning colour it read as an error the reader had
          caused. Warn is UNCERTAIN and danger is FAILED on the boost path, and
          spending either on a calm fact is what makes them stop meaning
          anything. Muted, in an inset panel, is what a footnote looks like. */}
      <p className="text-xs text-[var(--muted,#6b5a3e)] leading-relaxed rounded-lg bg-[var(--modal-inset,#f1e8d2)] px-3 py-2">
        Your key is held in memory only and cleared when you close this page. Never stored.
      </p>

      <button
        onClick={loginWithKey}
        disabled={loading || !nsecValue.trim()}
        className="w-full py-3 px-4 rounded-lg bg-[var(--modal-inset,#f1e8d2)] hover:bg-[var(--brand-tint,rgba(247,147,26,0.14))] text-[var(--brand-dd,#a85500)] font-semibold transition-colors border border-[var(--brand,#f7931a)] disabled:opacity-40 disabled:cursor-not-allowed"
      >
        {loading ? 'Connecting...' : 'Login with Key'}
      </button>
    </div>
  )

  const renderExtensionSection = () => (
    <div className="space-y-3">
      <button
        onClick={loginWithExtension}
        disabled={loading}
        className="w-full py-3 px-4 rounded-lg bg-[var(--brand-dd,#a85500)] hover:bg-[var(--brand-ddd,#8a4500)] disabled:opacity-40 disabled:cursor-not-allowed text-white font-medium transition-colors"
      >
        {loading ? 'Connecting...' : 'Login with Extension'}
      </button>
      {/* Loading sub-state — visible only during an extension login.
          Tells the user *what* we're waiting on, especially valuable
          on mobile where the extension's permission popup may not be
          obvious (Firefox Android tucks them under the menu). */}
      {loading && loadingStep && (
        <p className="text-xs text-[var(--brand-d,#d97b0e)] flex items-center gap-1.5 justify-center">
          <span className="inline-block w-1.5 h-1.5 rounded-full bg-[var(--brand,#f7931a)] animate-pulse" />
          {loadingStep}
        </p>
      )}
      {!hasExtension && !isMobile && (
        <p className="text-xs text-[var(--muted,#6b5a3e)] text-center">
          Works with Alby, nos2x, Nostore, keys.band, and other NIP-07 extensions.
        </p>
      )}
    </div>
  )

  const renderNostrConnectSection = () => (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-sm text-[var(--muted,#6b5a3e)]">Nostr Connect</span>
        {!isMobile && (
          <div className="flex rounded-md overflow-hidden border border-[var(--modal-line,#d4c4a0)] text-xs">
            <button
              onClick={() => switchNcTab('qr')}
              className={`px-3 py-1.5 transition-colors ${ncTab === 'qr' ? 'bg-[var(--brand-dd,#a85500)] text-white font-semibold' : 'bg-[var(--modal-field,#fffdf7)] text-[var(--muted,#6b5a3e)] hover:text-[var(--ink,#2d2010)]'}`}
            >
              Scan QR
            </button>
            <button
              onClick={() => switchNcTab('paste')}
              className={`px-3 py-1.5 transition-colors border-l border-[var(--modal-line,#d4c4a0)] ${ncTab === 'paste' ? 'bg-[var(--brand-dd,#a85500)] text-white font-semibold' : 'bg-[var(--modal-field,#fffdf7)] text-[var(--muted,#6b5a3e)] hover:text-[var(--ink,#2d2010)]'}`}
            >
              Paste string
            </button>
          </div>
        )}
      </div>

      {/* Mobile: signer app launch + paste input. The launch is an actual
          <a href> so the browser treats the tap as a real user gesture —
          this avoids silent no-ops on iOS Safari / Firefox Android that
          can happen when navigating to a custom scheme via window.location
          from a button's onClick. While the URI is still being generated
          we render a disabled-style button as a placeholder. */}
      {isMobile && (
        <div className="space-y-3">
          {qrUri ? (
            <a
              href={qrUri}
              className="w-full py-3 px-4 rounded-lg bg-[var(--brand-dd,#a85500)] hover:bg-[var(--brand-ddd,#8a4500)] text-white font-medium transition-colors flex items-center justify-center gap-2"
              style={{ textDecoration: 'none' }}
              aria-label="Open in signer app"
            >
              Open in Signer App
            </a>
          ) : (
            <button
              type="button"
              disabled
              className="w-full py-3 px-4 rounded-lg bg-[var(--brand-dd,#a85500)] opacity-40 cursor-not-allowed text-white font-medium flex items-center justify-center gap-2"
            >
              <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
            </button>
          )}
          {qrUri && (
            <button
              onClick={copyQrUri}
              disabled={loading}
              className="w-full py-2 px-4 rounded-lg bg-[var(--modal-field,#fffdf7)] hover:bg-[var(--modal-inset,#f1e8d2)] disabled:opacity-40 disabled:cursor-not-allowed text-[var(--ink,#2d2010)] text-xs border border-[var(--modal-line,#d4c4a0)] transition-colors"
            >
              {copied ? 'Copied!' : 'Copy connection link'}
            </button>
          )}
          {/* Not gated on qrUri: the reachability preflight runs before the
              URI exists, and that window is exactly when the user would
              otherwise be staring at an unlabelled spinner. */}
          {qrWaiting && !qrStuckPrompt && (
            <div className="flex items-start justify-center gap-2 text-xs text-[var(--muted,#6b5a3e)] text-center leading-snug">
              <span className="inline-block w-2 h-2 rounded-full bg-[var(--brand,#f7931a)] animate-pulse flex-shrink-0 mt-1" />
              <span>{qrStatus || 'Waiting for signer...'}</span>
            </div>
          )}

          {qrWaiting && qrUri && qrStuckPrompt && (
            <div className="space-y-2 px-3 py-2.5 rounded-lg border border-[#d8a76a] bg-[rgba(180,83,9,0.08)]">
              <p className="text-xs text-[var(--warn,#7a5c00)] leading-snug">
                Didn't see your approval. Mobile can drop the connection
                while you're in the signer — try again with a fresh
                connection link.
              </p>
              <button
                type="button"
                onClick={cancelQrFlow}
                className="w-full py-1.5 px-3 rounded-lg text-xs bg-[var(--warn,#7a5c00)] hover:bg-[#96490a] text-white transition-colors"
              >
                Try again
              </button>
            </div>
          )}

          <p className="text-xs text-[var(--muted,#6b5a3e)] text-center">
            Your phone will open whichever signer app claimed the nostrconnect link. Using a different signer? Copy the link above and paste it in.
          </p>

          {/* Amber-specific guidance. Amber on Android frequently fails on
              the first connect because (a) the user has to find the
              Approve button in Amber, return here, and the OS may have
              killed our WebSocket meanwhile, and (b) Amber may prompt a
              second time for the get_public_key permission scope. The
              recommended fallback (the bunker:// URL flow below) avoids
              all of this — Amber generates a stable URL with the user's
              pubkey already embedded, no relay round-trip handshake. */}
          <div className="rounded-md border border-[var(--modal-line,#d4c4a0)] bg-[var(--modal-inset,#f1e8d2)] px-3 py-2 text-[11px] text-[var(--muted,#6b5a3e)] leading-relaxed">
            <strong className="text-[var(--ink,#2d2010)]">Amber on Android?</strong> If login gets stuck, tap "Open in Signer App" again — Amber will remember your approval and reconnect quickly. Still stuck? Use the <strong>bunker URL</strong> option below instead: in Amber, go to Settings → Connected Apps → Generate bunker URL, then paste it here. That path is more reliable on mobile.
          </div>

          <div className="flex items-center gap-3">
            <div className="flex-1 h-px bg-[var(--modal-field,#fffdf7)]" />
            <span className="text-xs text-[var(--muted,#6b5a3e)]">or paste a bunker string</span>
            <div className="flex-1 h-px bg-[var(--modal-field,#fffdf7)]" />
          </div>

          <div className="space-y-2">
            <input
              id="bunker-input-mobile"
              type="password"
              value={bunkerValue}
              onChange={e => setBunkerValue(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && loginWithBunker()}
              placeholder="bunker://..."
              autoComplete="off"
              spellCheck={false}
              inputMode="text"
              autoCapitalize="none"
              autoCorrect="off"
              className="w-full px-4 py-3 rounded-lg bg-[var(--modal-field,#fffdf7)] border border-[var(--modal-line,#d4c4a0)] text-[var(--ink,#2d2010)] placeholder-[var(--muted,#6b5a3e)] focus:outline-none focus:border-[var(--brand,#f7931a)] focus:ring-2 focus:ring-[var(--brand-ring,rgba(247,147,26,0.35))] font-mono text-sm"
            />
            <button
              onClick={loginWithBunker}
              disabled={loading || !bunkerValue.trim()}
              className="w-full py-3 px-4 rounded-lg bg-[var(--modal-field,#fffdf7)] hover:bg-[var(--modal-inset,#f1e8d2)] disabled:opacity-40 disabled:cursor-not-allowed text-[var(--ink,#2d2010)] font-medium transition-colors border border-[var(--modal-line,#d4c4a0)]"
            >
              {loading ? 'Connecting...' : 'Connect'}
            </button>
            {/* Stage label during bunker URL connect. Amber on Android
                often shows TWO permission prompts in sequence (connect,
                then get_public_key). Without a stage label, the second
                one is invisible to the user — they think login is stuck
                when really there's a prompt waiting in their signer. */}
            {loading && loadingStep && (
              <p className="text-xs text-[var(--brand-d,#d97b0e)] flex items-center gap-1.5 leading-snug">
                <span className="inline-block w-1.5 h-1.5 rounded-full bg-[var(--brand,#f7931a)] animate-pulse flex-shrink-0 mt-0.5" />
                <span>{loadingStep}</span>
              </p>
            )}
          </div>
        </div>
      )}

      {/* Desktop: QR code tab */}
      {!isMobile && ncTab === 'qr' && (
        <div className="space-y-3">
          {qrWaiting && qrUri ? (
            <>
              <div className="flex flex-col items-center gap-3 py-2">
                <div className="p-3 bg-white rounded-lg">
                  <QRCodeSVG value={qrUri} size={200} />
                </div>
                <p className="text-xs text-[var(--muted,#6b5a3e)] text-center">
                  Scan with Amber, Primal, or any NIP-46 signer app
                </p>
                <div className="flex gap-2 w-full">
                  <button
                    onClick={copyQrUri}
                    className="flex-1 py-2 px-3 rounded-lg bg-[var(--modal-field,#fffdf7)] hover:bg-[var(--modal-inset,#f1e8d2)] text-[var(--ink,#2d2010)] text-xs border border-[var(--modal-line,#d4c4a0)] transition-colors"
                  >
                    {copied ? 'Copied!' : 'Copy link'}
                  </button>
                  <button
                    onClick={cancelQrFlow}
                    className="flex-1 py-2 px-3 rounded-lg bg-[var(--modal-field,#fffdf7)] hover:bg-[var(--modal-inset,#f1e8d2)] text-[var(--ink,#2d2010)] text-xs border border-[var(--modal-line,#d4c4a0)] transition-colors"
                  >
                    Refresh QR
                  </button>
                </div>
                {!qrStuckPrompt && (
                  <div className="flex items-start gap-2 text-xs text-[var(--muted,#6b5a3e)] text-center leading-snug">
                    <span className="inline-block w-2 h-2 rounded-full bg-[var(--brand,#f7931a)] animate-pulse flex-shrink-0 mt-1" />
                    <span>{qrStatus || 'Waiting for signer to connect...'}</span>
                  </div>
                )}
                {qrStuckPrompt && (
                  <div className="w-full space-y-2 px-3 py-2.5 rounded-lg border border-[#d8a76a] bg-[rgba(180,83,9,0.08)]">
                    <p className="text-xs text-[var(--warn,#7a5c00)] leading-snug">
                      Didn't see your approval. The connection may have
                      been dropped while you were in the signer — try
                      again with a fresh QR.
                    </p>
                    <button
                      type="button"
                      onClick={cancelQrFlow}
                      className="w-full py-1.5 px-3 rounded-lg text-xs bg-[var(--warn,#7a5c00)] hover:bg-[#96490a] text-white transition-colors"
                    >
                      Try again
                    </button>
                  </div>
                )}
              </div>
            </>
          ) : qrWaiting ? (
            <div className="flex flex-col items-center py-4">
              <div className="w-8 h-8 border-2 border-[var(--brand,#f7931a)] border-t-transparent rounded-full animate-spin" />
              <p className="text-xs text-[var(--muted,#6b5a3e)] mt-2 text-center leading-snug">{qrStatus || 'Generating QR...'}</p>
            </div>
          ) : (
            <div className="flex flex-col items-center py-4 gap-2">
              <button
                type="button"
                onClick={startQrFlow}
                className="py-2 px-4 text-sm rounded-lg bg-[var(--modal-inset,#f1e8d2)] hover:bg-[var(--brand-tint,rgba(247,147,26,0.14))] text-[var(--brand-dd,#a85500)] font-semibold transition-colors border border-[var(--brand,#f7931a)]"
              >
                Generate QR code
              </button>
              <p className="text-[11px] text-[var(--muted,#6b5a3e)] text-center max-w-[260px]">
                Click to open a one-time NIP-46 signer invite.
              </p>
            </div>
          )}
        </div>
      )}

      {/* Desktop: paste bunker string tab */}
      {!isMobile && ncTab === 'paste' && (
        <div className="space-y-3">
          <div className="space-y-1">
            <label htmlFor="bunker-input" className="block text-xs text-[var(--muted,#6b5a3e)]">
              Paste your bunker:// connection string
            </label>
            <input
              id="bunker-input"
              type="password"
              value={bunkerValue}
              onChange={e => setBunkerValue(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && loginWithBunker()}
              placeholder="bunker://..."
              autoComplete="off"
              spellCheck={false}
              inputMode="text"
              autoCapitalize="none"
              autoCorrect="off"
              className="w-full px-4 py-3 rounded-lg bg-[var(--modal-field,#fffdf7)] border border-[var(--modal-line,#d4c4a0)] text-[var(--ink,#2d2010)] placeholder-[var(--muted,#6b5a3e)] focus:outline-none focus:border-[var(--brand,#f7931a)] focus:ring-2 focus:ring-[var(--brand-ring,rgba(247,147,26,0.35))] font-mono text-sm"
            />
          </div>
          <p className="text-xs text-[var(--muted,#6b5a3e)] leading-relaxed">
            Generate a connection string from Nsec.app or any NIP-46 bunker, then paste it here.
          </p>
          <button
            onClick={loginWithBunker}
            disabled={loading || !bunkerValue.trim()}
            className="w-full py-3 px-4 rounded-lg bg-[var(--modal-field,#fffdf7)] hover:bg-[var(--modal-inset,#f1e8d2)] disabled:opacity-40 disabled:cursor-not-allowed text-[var(--ink,#2d2010)] font-medium transition-colors border border-[var(--modal-line,#d4c4a0)]"
          >
            {loading ? 'Connecting...' : 'Login with Bunker'}
          </button>
          {loading && loadingStep && (
            <p className="text-xs text-[var(--brand-d,#d97b0e)] flex items-center gap-1.5 leading-snug">
              <span className="inline-block w-1.5 h-1.5 rounded-full bg-[var(--brand,#f7931a)] animate-pulse flex-shrink-0 mt-0.5" />
              <span>{loadingStep}</span>
            </p>
          )}
        </div>
      )}
    </div>
  )

  // ─── Render ─────────────────────────────────────────────────────────────────

  const outerClass = embedded
    ? 'flex flex-col items-center px-4'
    : 'flex flex-col items-center justify-center min-h-screen px-4'

  return (
    <div className={outerClass}>
      <div className="w-full max-w-md space-y-6">

        {/* Logo */}
        <div className="text-center">
          <img src="/assets/LocalBitcoiners.png" alt="Local Bitcoiners" className="h-14 w-14 mx-auto rounded-full" />
          {/* The reader pressed a button reading "Log in", so this says the
              same thing. The methods below still name themselves honestly —
              extension, key, Nostr Connect — because those ARE what they are;
              the vocabulary rule is about the way in, not about hiding the
              mechanism from someone already looking at it. */}
          <h2 className="mt-3 text-lg font-semibold text-[var(--ink,#2d2010)] font-[family-name:var(--font-display,'Playfair_Display',Georgia,serif)]">Log in to Local Bitcoiners</h2>
        </div>

        {isMobile ? (
          <>
            {hasExtension && (
              <>
                {renderExtensionSection()}
                <Divider />
              </>
            )}
            {renderKeySection()}
            <Divider />
            {renderNostrConnectSection()}
          </>
        ) : (
          <>
            {renderExtensionSection()}
            <Divider />
            {renderKeySection()}
            <Divider />
            {renderNostrConnectSection()}
          </>
        )}

        {/* Bunker requested web approval — surface the URL as a real <a>
            so mobile popup blockers don't eat it. */}
        {authUrl && (
          <div className="rounded-lg border border-[var(--brand,#f7931a)] bg-[var(--brand-tint,rgba(247,147,26,0.14))] p-3 text-center space-y-2">
            <p className="text-xs text-[var(--brand-dd,#a85500)]">
              Your bunker is asking you to approve this connection.
            </p>
            <a
              href={authUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-block w-full py-2 px-4 rounded-lg bg-[var(--brand-d,#d97b0e)] hover:bg-[var(--brand-dd,#a85500)] text-white text-sm font-medium transition-colors"
            >
              Open approval page
            </a>
            <p className="text-[11px] text-[var(--muted,#6b5a3e)] leading-relaxed">
              Approve in the new tab, then return here. Login finishes automatically.
            </p>
          </div>
        )}

        {/* Error display */}
        {error && (
          <p className="text-sm text-[var(--danger,#b3261e)] text-center" role="alert">
            {error}<ReportLink message={error} where="Log in" />
          </p>
        )}
      </div>
    </div>
  )
}
