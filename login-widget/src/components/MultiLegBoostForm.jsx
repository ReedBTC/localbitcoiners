/**
 * Shared multi-leg boost form — the body that lives inside both the
 * show-boost (BoostModal) and per-episode boost (EpisodeBoostModal)
 * modals. Both flows are 80%+ identical: same amount + anon toggle +
 * message + share-to-feed checkbox + "What to expect" + Boost button,
 * routed through the same presign + submitBoost queue.
 *
 * The wrapper modals own the modal chrome (backdrop, transitions,
 * scroll lock, close X) and pass in the bits that differ:
 *   - episodeMeta — passed verbatim to submitBoost; show uses
 *     `{ number: null, title: '', guid: '', kind: 'show' }`,
 *     episodes use the real RSS metadata.
 *   - splitsBundle — { recipients, totalWeight }; show is hardcoded,
 *     episode is RSS-derived.
 *   - presets — optional [int]; show uses sat presets, episode uses
 *     just the custom-amount input.
 *   - shareTagline — copy for the share-to-feed checkbox subline.
 *   - buttonLabel — "Boost the Show" / "Boost Episode".
 *   - lnurlCache — passed to submitBoost so payAllLegs can skip its
 *     own LNURL meta fetch when the parent modal pre-warmed it.
 *   - subtitle — optional italic line above the form (episode title).
 *   - onCancelled — closes the parent modal; runs the parent's
 *     cancel-flag teardown so a slow signer prompt resolving after
 *     close doesn't queue a boost the user already aborted.
 */

import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react'
import { createPortal } from 'react-dom'
import { isSafeUrl } from '../lib/utils.js'
import {
  SITE_URL,
  buildEpisodeBoostShareTemplate,
  buildShowSiteNoteTemplate,
  signKindOneShareWithUser,
  SHOW_SENDER_NAME_CHARS,
  SHOW_NOTE_MAX_MESSAGE,
} from '../lib/boostagram.js'
import { confirmLegSettled, legIsCheckable } from '../lib/externalBoost.js'
import { signKindOneWithSite } from '../lib/siteSign.js'
import LoginButton from './LoginButton.jsx'
import * as wallet from '../lib/wallet.js'
import { submitBoost } from '../lib/boostQueue.js'
import { setBoostModalProgressVisible } from '../lib/boostModalSignal.js'
import { detectBrowser, detectWalletProvider } from '../lib/clientInfo.js'
import { presignAllowlistedLegs, newBoostSession } from '../lib/payAllLegs.js'
import { shouldPublishMetadata } from '../lib/recipientOverrides.js'
import { walletCanKeysend } from '../lib/keysendLookup.js'
import { paysSong, songLanded, songNeedsKeysend } from '../lib/songBoost.js'
import BoostExpectations from './BoostExpectations.jsx'
import BoostProgressView from './BoostProgressView.jsx'
import VoiceRecorder from './VoiceRecorder.jsx'
import { uploadBlob } from '../lib/blossom.js'
import { composeVoiceMessage, voiceClipHash, voiceFilename, VOICE_URL_LENGTH } from '../lib/voiceMessage.js'
import MentionAutocomplete from './MentionAutocomplete.jsx'
import { createMentionMap, insertMention, mentionedPubkeys, fitEdit, wellFormed } from '../../../assets/js/mention-search.js'
import ReportLink from './ReportLink.jsx'
import GifPicker from './GifPicker.jsx'
import { withGif } from '../lib/gif.js'

const MIN_SATS = 100
const MAX_SATS = 5_000_000
// The message's limit is the show note's (SHOW_NOTE_MAX_MESSAGE, 1,500), the
// shortest place that carries it whole, and it counts EVERYTHING that is
// sent: the words with each mention expanded (69), a GIF's line and a voice
// clip's line (96). Reed, 2026-12-06: count it up the way OnlyBoosts does,
// at 1,500 rather than its 300, since the hosts read boosts off the wall and
// not in Helipad. It was 10,000 without a clip, and the show note dropped
// whatever passed 1,500 (a trailing GIF with it). See `sentLength`.
// The field grows with its text up to this, then scrolls inside itself, so a
// long message (the naddr-interpolated boost-existing-meetup flow) does not
// push the modal arbitrarily tall.
const MESSAGE_MAX_PX = 160
function fitMessageHeight(el) {
  if (!el) return
  el.style.height = 'auto'
  el.style.height = Math.min(el.scrollHeight, MESSAGE_MAX_PX) + 'px'
}
export const DEFAULT_SENDER_NAME = 'A Local Bitcoiner'

export default function MultiLegBoostForm({
  user,
  splitsBundle,
  episodeMeta,
  presets = null,
  shareTagline,
  buttonLabel,
  lnurlCache = {},
  subtitle = null,
  // The episode form's "Boost Song" buttons, one per song the episode plays
  // that a boost can pay (EpisodeBoostModal builds them from /api/song):
  //   [{ key, label, bundle, meta, note, available }]
  // `bundle` and `meta` replace splitsBundle and episodeMeta for a boost
  // started from that button; `meta.song` is what the money path reads.
  songPlans = [],
  defaultMessage = '',
  // Who the free-text message is addressed to. The default names the show
  // because the episode flow is this form's usual host; the site-tip wrapper
  // overrides it, where there is no show and the note goes to Local Bitcoiners.
  messagePlaceholder = 'Leave a note for the show + guests. Type @ to mention someone.',
  onCancelled,
  // Phase 2 of the OnlyBoosts port: there is no login gate in front of this
  // form any more, so it needs a way to OFFER a login (the checkout-skin
  // LoginButton beside the From field) and to ASK for a wallet at the press.
  onRequestSignIn,
  onRequestWallet,
  // Reports the in-modal boost lifecycle up to the wrapper so it can
  // guard its close button: null when idle/settled, or
  // { active: true, paid, total } while legs are still in flight.
  onBoostState,
  // Fires once when the boost settles, with the payAllLegs summary
  // ({ anySucceeded, allSucceeded, anyUncertain, legs, ... }). Optional —
  // only the show-boost host wires it, to signal "this npub just boosted"
  // so the community-status chip can flip to its pending-member state.
  onSettled,
  // The voice message (components/VoiceRecorder.jsx). Show and episode boosts
  // only (Reed, 2026-11-28): the Feature boost leaves it off.
  allowVoice = false,
  // The GIF picker (components/GifPicker.jsx, 2026-12-06), on the same boosts
  // as the voice message. It lies over the wrapper's whole card, which this
  // form cannot reach from inside the card's scrolling body: `overlayHost` is
  // that card's element (the picker is portalled into it) and
  // `onOverlayChange(open)` tells the wrapper to make its header and body
  // `inert` while the picker is open. Without a host there is no button.
  allowGif = false,
  overlayHost = null,
  onOverlayChange,
}) {
  // Cancellation flag for the presign step. Set true when the form's
  // parent begins to close so a slow signer prompt that resolves after
  // close doesn't queue a boost the user already aborted. Ref so async
  // closures see the latest value across awaits.
  const cancelledRef = useRef(false)
  useEffect(() => () => { cancelledRef.current = true }, [])
  const cancelAndClose = useCallback(() => {
    cancelledRef.current = true
    onCancelled?.()
  }, [onCancelled])

  const donorNpub = user?.npub || ''
  const profile = user?.profile

  const [walletStatus, setWalletStatus] = useState(() => wallet.getStatus())
  useEffect(() => wallet.onChange(setWalletStatus), [])

  // Ships EMPTY, with the presets beside it (OnlyBoosts' call, carried over):
  // a prefilled 1000 is a number nobody chose and a donor in a hurry sends it
  // by accident.
  const [amount, setAmount] = useState('')
  // `defaultMessage` is used by the /newevent composer to prefill an
  // announcement boostagram. Re-seeded if the prop changes (e.g. the
  // host opens a new boost session with different prefill text).
  const [message, setMessage] = useState(defaultMessage || '')
  useEffect(() => {
    if (defaultMessage) setMessage(defaultMessage)
  }, [defaultMessage])
  const [anonymous, setAnonymous] = useState(false)
  const [error, setError] = useState('')

  // The recorded clip, { blob, url, seconds, peaks }. This form owns its
  // object URL, not the recorder, because the done screen still offers "Save a
  // copy" after the recorder has unmounted; it is revoked when the clip is
  // replaced or removed and when the modal closes.
  const [voiceClip, setVoiceClipState] = useState(null)
  const voiceClipRef = useRef(null)
  const setVoiceClip = useCallback((next) => {
    const prev = voiceClipRef.current
    if (prev?.url && prev.url !== next?.url) URL.revokeObjectURL(prev.url)
    voiceClipRef.current = next
    setVoiceClipState(next)
  }, [])
  useEffect(() => () => {
    if (voiceClipRef.current?.url) URL.revokeObjectURL(voiceClipRef.current.url)
  }, [])
  const [voiceBusy, setVoiceBusy] = useState(false)
  // The clip's Blossom URL once uploaded, keyed by the blob, so pressing Boost
  // again after a failure later in the press does not upload it twice.
  const voiceUploadRef = useRef(null)
  // The message as the initial run sent it (the clip's link included), which
  // a single-leg retry must report unchanged.
  const sentMessageRef = useRef('')

  /**
   * @mentions (OnlyBoosts' feature, ported 2026-12-06 on Reed's ask). The
   * field shows `@RevHodl`; everything the boost sends carries
   * `nostr:npub1…`, the NIP-27 form every Nostr client and Helipad render as a
   * mention. `mentionMapRef` holds the labels picked from the menu and
   * `expandedMessage` is the only form of the message anything below reads:
   * the keysend TLV, the 30078 receipts, the show note the site signs, the
   * booster's own note and a retry's `sentMessageRef`. A note that says
   * `@RevHodl` would publish fine and mention nobody, which is why
   * `scripts/test-mentions.mjs` holds those reads by text scan.
   *
   * ⚠️ THE LIMIT IS MEASURED ON THE EXPANDED TEXT. A mention is 69 characters
   * on the wire (`nostr:` + the npub) against a label of a few in the field,
   * so `onMessageChange` refuses an edit whose expansion would not fit and a
   * pick that would not fit is declined with a line under the field, never
   * inserted and cut: half an npub names nobody. `maxLength` stays on the
   * field as an outer bound only (the expansion is never shorter than the
   * field), so a long paste is still trimmed the way it always was.
   *
   * The `p` tags a mention earns go on the booster's own note alone (the
   * donor route). The show note the site signs carries the mention as text
   * and no `p`; the signing oracle refuses one.
   */
  const mentionMapRef = useRef(null)
  if (!mentionMapRef.current) mentionMapRef.current = createMentionMap()
  const messageRef = useRef(null)
  const [caret, setCaret] = useState(0)
  const [mentionNotice, setMentionNotice] = useState('')
  /**
   * The GIF picked for this boost (`GifPicker.jsx`, OnlyBoosts' feature,
   * ported 2026-12-06), or null.
   *
   * ⚠️ IT IS PART OF THE MESSAGE, NOT A FIELD BESIDE IT. `withGif` puts its
   * link on a line of its own after the expanded words, and that one string is
   * `expandedMessage`, so the TLV, the receipts, the show note, the donor's
   * note and a retry carry it with no change of their own. The voice clip's
   * link is composed after it at the press (words, GIF, clip). The link counts
   * toward `messageLimit` like every other character: a pick that does not
   * fit is declined with a line under the field, and an edit or a mention
   * that would push the whole past the limit is refused as before. The object
   * itself is kept only for the preview under the field; no `imeta` is
   * written anywhere.
   */
  const [gif, setGif] = useState(null)
  const [gifOpen, setGifOpen] = useState(false)
  const gifButtonRef = useRef(null)
  // Through `wellFormed`: no half of an emoji ever reaches a payment or a note.
  const expandedMessage = useMemo(() => wellFormed(withGif(mentionMapRef.current.expand(message), gif?.url)), [message, gif])
  const messageLimit = SHOW_NOTE_MAX_MESSAGE
  const hasClip = !!(allowVoice && voiceClip)
  // What a composed body (expanded words and the GIF's line) costs once the
  // voice clip's line is added at the press (`composeVoiceMessage`): the
  // counter, the field, a mention and a GIF are all held to this, on the
  // trimmed body, since that is what is sent.
  const sentLength = useCallback(
    (body) => body.length + (hasClip ? (body.trim() ? 1 : 0) + VOICE_URL_LENGTH : 0),
    [hasClip],
  )
  const usedChars = sentLength(expandedMessage.trim())
  // A clip attached to words already near the limit: the press keeps the clip
  // and cuts the words (`composeVoiceMessage`), so say so before it happens.
  const overNotice = usedChars > messageLimit
    ? `${(usedChars - messageLimit).toLocaleString('en-US')} over: the end of your words will be cut to make room for the voice message.`
    : ''
  // A clip attached or removed changes the count, so a "Cut to fit" or
  // "No room" line from before it no longer describes the field.
  useEffect(() => { setMentionNotice('') }, [hasClip])
  // What the link costs out of the limit: its own characters, and the line
  // break when there are words above it.
  const gifChars = gif ? expandedMessage.length - withGif(mentionMapRef.current.expand(message), '').length : 0
  // A deletion is always taken, so a text already over the limit (a clip
  // attached after it was written) can still be shortened; an insertion that
  // does not fit is cut to fit, with a line saying so (`fitEdit`).
  function onMessageChange(e) {
    const ta = e.target
    setCaret(ta.selectionStart)
    const limit = messageLimit.toLocaleString('en-US')
    const fit = fitEdit(message, ta.value, messageLimit, (t) => sentLength(withGif(mentionMapRef.current.expand(t), gif?.url).trim()))
    if (!fit) {
      setMentionNotice(`The message is at its ${limit}-character limit.`)
      return
    }
    setMessage(fit.text)
    setMentionNotice(fit.cut ? `Cut to fit: the message takes up to ${limit} characters.` : '')
    fitMessageHeight(ta)
    if (fit.caret != null) {
      requestAnimationFrame(() => {
        const el = messageRef.current
        if (el) { el.setSelectionRange(fit.caret, fit.caret); fitMessageHeight(el) }
      })
      setCaret(fit.caret)
    }
  }
  const isMentionPicked = useCallback((label) => mentionMapRef.current.has(label), [])
  const onMentionPick = useCallback((profile, range) => {
    const map = mentionMapRef.current
    // On trial until it fits: a declined pick must leave no label in the map
    // (createMentionMap), or a later `@name` typed by hand becomes a mention.
    const { label, expand } = map.trial(profile)
    const { text, caret: nextCaret } = insertMention(message, range, label)
    if (sentLength(withGif(expand(text), gif?.url).trim()) > messageLimit) {
      // `nostr:` + a 63-character npub, which is what every copy of the
      // message carries.
      setMentionNotice(`No room for @${label}: a mention takes 69 of the ${messageLimit.toLocaleString('en-US')} characters.`)
      return
    }
    map.label(profile)
    setMessage(text)
    setCaret(nextCaret)
    setMentionNotice('')
    requestAnimationFrame(() => {
      const ta = messageRef.current
      if (ta) { ta.focus(); ta.setSelectionRange(nextCaret, nextCaret); fitMessageHeight(ta) }
    })
  }, [message, messageLimit, gif, sentLength])
  // Focus goes back to the button the picker was opened from, on a pick and
  // on a cancel alike; the form under the picker is inert until then.
  function closeGifPicker() {
    setGifOpen(false)
    requestAnimationFrame(() => gifButtonRef.current?.focus())
  }
  function onGifPick(picked) {
    const words = mentionMapRef.current.expand(message)
    const whole = sentLength(withGif(words, picked.url).trim())
    if (whole > messageLimit) {
      setMentionNotice(`No room for that GIF: its link takes ${whole - sentLength(withGif(words, '').trim())} of the ${messageLimit.toLocaleString('en-US')} characters. Shorten the message and pick it again.`)
    } else {
      setGif(picked)
      setMentionNotice('')
    }
    closeGifPicker()
  }

  /**
   * ⚠️ ANONYMOUS AND PRIVATE ARE DIFFERENT ANSWERS TO DIFFERENT QUESTIONS
   * (OnlyBoosts' D12, carried over whole). Anonymous is about whose name is
   * on the boost: not the donor's npub, and optionally a name they type
   * instead. Private is about whether a Nostr note exists at all. So an
   * anonymous boost is STILL PUBLISHED, by the show's own key through
   * /api/sign-boost, with no npub on it; only the checkbox reaches "no note".
   *
   * `usingProfile` is the one question both derivations hang off, and the two
   * ways it can be false (pressed Anon, or signed out) behave identically.
   *
   * ⚠️ THERE IS NO "no note" OUTCOME ON THIS FORM, DELIBERATELY, and that is
   * where it departs from the community-feed modal. Reed's call, 2026-08-24:
   * every boost the show receives is published by the boost publisher anyway
   * (the bots claim any boost no note covers), so a checkbox here would
   * promise a privacy the pipeline does not provide. The community-feed modal
   * keeps its opt-out control because those boosts are not ours to publish.
   *
   *   | Boost as   | Who signs the note                            |
   *   | Yourself   | the donor's own npub, pre-signed at the press |
   *   | Anon/out   | the show key, after the legs settle           |
   *
   * Two derivations stand beside each other and neither may absorb the other:
   * `senderNpub` is the BOOSTAGRAM's answer (the 30078 `sender`, the bots'
   * 👤 line) and `noteRoute` is who signs the kind 1.
   */
  const signedIn = !!donorNpub
  const usingProfile = signedIn && !anonymous
  const [nameInput, setNameInput] = useState('')
  // ⚠️ A BLANK "From" IS REPLACED, NOT OMITTED. It fills the receipt's
  // sender_name and the site-signed note's 👤 line, so a boost with nobody's
  // name on it presents as one consistent thing everywhere it lands, and it
  // names the audience rather than a person, so it discloses nothing.
  const senderName = usingProfile ? '' : (nameInput.trim() || DEFAULT_SENDER_NAME)
  // What a keysend leg's TLV boostagram calls the sender (Helipad's "from"
  // line): the profile's display name when the profile is in use, else the
  // typed name / its default. Display only, never an identity claim.
  const wireSenderName = usingProfile
    ? (profile?.displayName || profile?.name || '')
    : senderName
  const noteRoute = usingProfile ? 'donor' : 'bot'
  // Kept for BoostExpectations' copy, which still speaks in these terms.
  const shareToFeed = true
  const canShareToFeed = true

  /**
   * The wallet gate is BEHIND the Boost button (OnlyBoosts' D13). The form
   * opens without a wallet; pressing Boost with none asks for one, and the
   * resume is the `walletStatus` effect below seeing a connection arrive —
   * never a callback and never a pendingAction, which would re-enter the
   * opener and mount a second modal over this one.
   */
  const [awaitingWallet, setAwaitingWallet] = useState(false)
  const payStartedRef = useRef(false)
  // The episode meta the last run paid under (a song boost's carries `song`),
  // and the plan the last press chose (the wallet resume pays that one).
  const runMetaRef = useRef(null)
  const pressedPlanRef = useRef(null)
  const [pressedKey, setPressedKey] = useState('episode')

  const [prepareLabel, setPrepareLabel] = useState('')

  // Boost progress lifecycle. 'form' shows the inputs; after the user
  // hits Boost we flip to 'sending' (live per-leg progress) and then
  // 'done' (success/partial/failed summary). The boost itself runs in
  // boostQueue regardless of this state, so unmounting mid-send is safe.
  const [phase, setPhase] = useState('form')          // 'form' | 'sending' | 'done'
  const [legStates, setLegStates] = useState([])      // per-recipient onStatus payloads
  const [result, setResult] = useState(null)          // final payAllLegs result
  // Recipients + sats for the CURRENT run. Usually the full splitsBundle,
  // but a retry runs only the failed subset — so the progress view reads
  // these rather than splitsBundle/amount directly.
  const [progressRecipients, setProgressRecipients] = useState([])
  const [progressTotalSats, setProgressTotalSats] = useState(0)

  // Merge a per-leg status update from payAllLegs into legStates by index.
  // Guarded on cancelledRef so a status arriving after the modal closes
  // (background queue still running) doesn't setState on an unmounted tree.
  const handleLegStatus = useCallback((index, legState) => {
    if (cancelledRef.current) return
    setLegStates(prev => {
      const next = prev.slice()
      next[index] = legState
      return next
    })
  }, [])

  // Report active/settled state up to the wrapper for its close guard.
  // Deduped via a ref so we only push (→ re-render the wrapper) when the
  // active flag or paid count actually changes, not on every per-leg
  // status tick — that churn is what made the modal feel jittery.
  const lastReportedRef = useRef(null)
  useEffect(() => {
    if (!onBoostState) return
    let next = null
    if (phase === 'sending') {
      const paid = legStates.filter(l => l?.status === 'paid').length
      next = { active: true, paid, total: legStates.length }
    }
    const prev = lastReportedRef.current
    const unchanged = (!prev && !next) ||
      (prev && next && prev.active === next.active &&
        prev.paid === next.paid && prev.total === next.total)
    if (unchanged) return
    lastReportedRef.current = next
    onBoostState(next)
  }, [phase, legStates, onBoostState])

  // Tell the top-of-page banner to stand down while this progress view is
  // up (it's the primary surface now). progressVisible is a boolean so
  // the sending→done transition doesn't re-toggle it; cleanup on unmount
  // flips it back so the banner can take over if the user force-closes.
  const progressVisible = phase !== 'form'
  useEffect(() => {
    setBoostModalProgressVisible(progressVisible)
    return () => setBoostModalProgressVisible(false)
  }, [progressVisible])

  // The GIF picker belongs to the form and to nothing after it: once a
  // payment starts the message is spent, and the card must never sit inert
  // under it. The wrapper hears every change, and `false` on the way out.
  // ⚠️ A LAYOUT EFFECT, NOT A PASSIVE ONE. The wrapper's `inert` has to be
  // off before the frame in which `closeGifPicker` hands focus back to the
  // GIF button; a passive effect runs after that frame, the focus lands on an
  // inert button and is lost to <body> (seen in a headless browser).
  const pickingGif = allowGif && !!overlayHost && gifOpen && phase === 'form'
  useLayoutEffect(() => {
    onOverlayChange?.(pickingGif)
  }, [pickingGif, onOverlayChange])
  useLayoutEffect(() => () => onOverlayChange?.(false), [onOverlayChange])

  const allowlistedCount = (splitsBundle?.recipients || [])
    .filter(r => r?.address && shouldPublishMetadata(r.address))
    .length

  // Core boost runner, shared by the initial boost and the retry-failed
  // path. Presigns (signer prompts) for any allowlisted legs in THIS run's
  // recipient set, optionally signs the share-to-feed note, then hands off
  // to the background queue and flips the modal into its live progress
  // view. Caller is responsible for amount validation.
  async function runBoost({ recipients, totalWeight, totalSats, includeShare, meta = episodeMeta }) {
    if (!wallet.isReady()) {
      setError('Wallet not connected — press Boost again to connect one.')
      return
    }
    setError('')
    // ⚠️ A SONG PAID BY KEYSEND NEEDS A WALLET THAT CAN SEND ONE, and there is
    // no Lightning address to fall back to (Wavlake's block is one node). The
    // song's share is most of the boost, so a wallet that cannot keysend is
    // told before anything is paid, rather than landing the show's few percent.
    if (includeShare && songNeedsKeysend(recipients)) {
      let canKeysend = false
      try { canKeysend = await walletCanKeysend() } catch {}
      if (!canKeysend) {
        setError('Your wallet can’t send keysend payments, which is how the song’s artist is paid. Nothing was paid. Boost the episode instead, or connect a wallet that supports keysend.')
        return
      }
    }
    payStartedRef.current = true
    // The retry reports under the plan this run paid (a song boost's retry
    // still names the song in its leg's 30078).
    runMetaRef.current = meta

    // ⚠️ THE EXPANDED MESSAGE, never the field (see `expandedMessage`).
    let trimmedMessage = expandedMessage.trim()
    const senderNpub = usingProfile ? donorNpub : ''
    const allowlisted = (recipients || [])
      .filter(r => r?.address && shouldPublishMetadata(r.address))
      .length
    // One session id for the whole boost, minted HERE rather than inside
    // payAllLegs: the donor's kind 1 share note is signed before any payment
    // runs, and it has to carry the same boost_session as the receipt for the
    // two to be recognizable as one boost.
    const boostSession = newBoostSession()
    // What the receipt reports when no note is published. The queue replaces
    // it with the real outcome whenever a signed note exists. Anything but
    // 'published' tells the bots no donor note is coming (onlyboosts_coverage
    // .decide), so 'declined' on a private boost is what lets the bot's own
    // note claim the boost, and 'failed' on a site-sign failure does the same.
    const shareStatus = !includeShare ? ''
      : noteRoute === 'bot' ? 'failed'      // replaced by 'published' on success
      : 'unavailable'   // donor route; survives only a signer failure

    let presigned = null
    let signedKindOne = null
    try {
      // ⚠️ THE CLIP IS UPLOADED BEFORE ANY PAYMENT, because its link rides in
      // the message, and the message leaves with the payment (the keysend TLV,
      // the receipt). A failed upload stops the press with nothing paid. It is
      // signed by the booster's own key only when they boost as themselves;
      // Anon and logged-out boosts use a throwaway key, so the upload carries
      // no npub the boost itself does not.
      const clip = allowVoice && includeShare ? voiceClipRef.current : null
      if (clip) {
        let clipUrl = voiceUploadRef.current?.blob === clip.blob ? voiceUploadRef.current.url : ''
        if (!clipUrl) {
          setPrepareLabel(usingProfile
            ? 'Uploading your voice message (approve it in your signer if asked)…'
            : 'Uploading your voice message…')
          try {
            const { url, sha256 } = await uploadBlob(clip.blob, { throwaway: !usingProfile, content: 'Upload voice boost' })
            if (voiceClipHash(url) !== sha256) throw new Error('the server answered with an unexpected address')
            clipUrl = url
            voiceUploadRef.current = { blob: clip.blob, url }
          } catch (e) {
            console.warn('[lb] voice upload failed', e?.message || e)
            setError(`Your voice message couldn’t be uploaded (${e?.message || 'unknown error'}). Nothing was paid. Press Boost to try again, or remove the clip to boost without it.`)
            return
          }
          if (cancelledRef.current) return
        }
        // Mentions are expanded BEFORE this, so the cut that makes room for
        // the link measures the published text and keeps every mention whole.
        trimmedMessage = composeVoiceMessage(trimmedMessage, clipUrl)
      }
      sentMessageRef.current = trimmedMessage

      if (senderNpub && allowlisted > 0) {
        setPrepareLabel(allowlisted === 1
          ? 'Approve the boost receipt in your signer…'
          : `Approve ${allowlisted} boost receipts in your signer…`)
        presigned = await presignAllowlistedLegs({
          recipients,
          totalWeight,
          totalMsats: totalSats * 1000,
          message: trimmedMessage,
          donorNpub: senderNpub,
          pageUrl: SITE_URL,
          episodeMeta: meta,
          lnurlCache,
          boostSession,
        })
        if (cancelledRef.current) return
      }

      // Share-to-feed only on the initial boost, never on a retry — the
      // donor already (maybe) posted their note; a retry of a failed leg
      // shouldn't double-post to their feed. Donor route only: the site
      // route signs AFTER the legs settle (signNoteAfterSettle below), so
      // the note can report what actually landed.
      if (includeShare && noteRoute === 'donor') {
        setPrepareLabel('Approve the share post in your signer…')
        try {
          // buildEpisodeBoostShareTemplate handles missing episode
          // fields gracefully (no "Ep. N" suffix when number is null
          // / no title block when empty), so a single template
          // function works for both the show and per-episode flows.
          const template = buildEpisodeBoostShareTemplate({
            amountSats: totalSats,
            message: trimmedMessage,
            episode: meta,
            pageUrl: SITE_URL,
            boostSession,
            // The booster signs this note, so it tags whoever the message
            // mentions. Read off the composed text, so a mention the voice
            // clip's cut dropped is not tagged.
            mentionPubkeys: mentionedPubkeys(trimmedMessage),
            // Signed before payment, so it names the song the run pays; the
            // queue withholds it if no song leg lands (boostQueue.js).
            song: paysSong(recipients) ? meta?.song || null : null,
          })
          signedKindOne = await signKindOneShareWithUser(template)
        } catch (e) {
          // Don't kill the boost — the user wanted to share, but if
          // their signer rejected/timed out we just skip the share
          // quietly. The boost itself still goes through.
          console.warn('[lb] boost share-to-feed sign failed', e?.message || e)
        }
        if (cancelledRef.current) return
      }
    } catch (e) {
      console.warn('[lb] boost presign threw unexpectedly', e?.message || e)
      setError('Something went wrong preparing your boost — try again in a moment.')
      return
    } finally {
      setPrepareLabel('')
    }

    // Seed this run's progress: one 'pending' row per recipient so the
    // view renders the full split immediately, before onStatus arrives.
    setResult(null)
    setProgressRecipients(recipients)
    setProgressTotalSats(totalSats)
    setLegStates((recipients || []).map(() => ({ status: 'pending', msats: null })))

    // The site-signed route: the show key signs the bots' standalone note for
    // a boost with no npub on it, once at least one leg has paid. Built from
    // the settled legs so the 💰 line is the figure that landed, never the
    // figure intended. `/api/sign-boost` validates the exact shape and the
    // browser publishes it; the receipt then carries share_status=published
    // and the note id, which is what stops the bots claiming the same boost.
    const signNoteAfterSettle = (includeShare && noteRoute === 'bot')
      ? async (result) => {
          // The headline is the sats that LANDED: paid plus uncertain, the
          // same credit-uncertain-as-paid policy the receipts and the bots
          // apply. legsFailed is confirmed-failed only — an uncertain leg may
          // yet settle, and the note must never claim a failure it can't
          // prove.
          const legs = result?.legs || []
          const landedMsats = legs
            .filter(l => l?.status === 'paid' || l?.status === 'uncertain')
            .reduce((n, l) => n + (Number(l.msats) || 0), 0)
          const paidSats = Math.max(1, Math.round(landedMsats / 1000))
          const legsFailed = legs.filter(l => l?.status === 'failed').length
          const template = buildShowSiteNoteTemplate({
            paidSats,
            intendedSats: totalSats,
            legsFailed,
            message: trimmedMessage,
            senderName,
            episode: meta,
            pageUrl: SITE_URL,
            boostSession: result?.boostSession || boostSession,
            // Built after settlement: it names the song only if a leg paying
            // it landed, the decision the receipt follows too.
            song: meta?.song && songLanded(legs) ? meta.song : null,
          })
          return signKindOneWithSite(template)
        }
      : null

    const handle = submitBoost({
      episode: meta,
      splits: { recipients, totalWeight },
      totalSats,
      boostSession,
      message: trimmedMessage,
      donorNpub: senderNpub,
      lnurlCache,
      wallet: wallet.getActiveWallet(),
      presigned,
      signedKindOne,
      signNoteAfterSettle,
      shareStatus,
      senderName,
      wireSenderName,
      onStatus: handleLegStatus,
      clientInfo: {
        walletProvider: detectWalletProvider({ kind: walletStatus.kind, alias: walletStatus.alias }),
        browser: detectBrowser(),
      },
    })

    // Null only on defensive validation failure inside the queue (the
    // checks above should already cover it) — stay where we are.
    if (!handle) {
      setError('Couldn\'t start your boost — please try again.')
      return
    }

    // Stay open and show live progress instead of closing. The boost runs
    // in the background queue, so even if the user force-closes the modal
    // it keeps paying (banner + dropdown take over).
    setPhase('sending')
    handle.settled.then((r) => {
      if (cancelledRef.current) return
      setResult(r)
      setPhase('done')
      try { onSettled?.(r) } catch {}
    })
  }

  // The plan a press boosts: the episode's splits, or a song's (songPlans).
  // Remembered for the wallet resume below, which must pay what was pressed.
  const episodePlan = { key: 'episode', bundle: splitsBundle, meta: episodeMeta }

  async function handleBoost(plan = episodePlan) {
    setError('')
    pressedPlanRef.current = plan
    setPressedKey(plan.key)
    const sats = parseInt(amount, 10)
    if (!Number.isFinite(sats) || sats < MIN_SATS) {
      setError(`Minimum boost is ${MIN_SATS} sats (covers splits + fees).`)
      return
    }
    if (sats > MAX_SATS) {
      setError(`Max ${MAX_SATS.toLocaleString()} sats per boost — split a larger gift across multiple boosts.`)
      return
    }
    if (!wallet.isReady()) {
      // Fire and forget. It either unlocks a remembered wallet (in which case
      // the effect below picks the boost straight back up), opens the connect
      // modal, or reports a stalled extension in a toast. Its promise is
      // deliberately not the resume signal: a second path into runBoost would
      // be a second way to pay twice.
      setAwaitingWallet(true)
      try { await onRequestWallet?.() } catch {}
      return
    }
    await runBoost({
      recipients: plan.bundle.recipients,
      totalWeight: plan.bundle.totalWeight,
      totalSats: sats,
      includeShare: true,
      meta: plan.meta,
    })
  }

  // The resume. Keyed on the wallet actually being connected rather than on
  // whatever `onRequestWallet` reported, so a connection made in the connect
  // modal, an at-rest unlock and a wallet connected in another tab all land
  // the same way.
  //
  // ⚠️ A RECORDING OR THE GIF PICKER CALLS IT OFF (the Coordinator's review,
  // 2026-12-06). The connect modal can be closed, or the wallet connected in
  // another tab, while the person records a clip or picks a GIF, and a
  // resume then would pay with the message as it stood: no clip, the
  // recording cancelled under them. The press that asked for the wallet was
  // for the boost before they changed it, so they press Boost again.
  useEffect(() => {
    if (!awaitingWallet) return
    if (voiceBusy || gifOpen) { setAwaitingWallet(false); return }
    if (!walletStatus.connected) return
    if (phase !== 'form' || payStartedRef.current) return
    setAwaitingWallet(false)
    const sats = parseInt(amount, 10)
    if (!Number.isFinite(sats) || sats < MIN_SATS || sats > MAX_SATS) return
    const plan = pressedPlanRef.current || episodePlan
    runBoost({
      recipients: plan.bundle.recipients,
      totalWeight: plan.bundle.totalWeight,
      totalSats: sats,
      includeShare: true,
      meta: plan.meta,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [awaitingWallet, walletStatus.connected, phase, voiceBusy, gifOpen])

  // Retry a SINGLE leg, in place — the modal stays on the done view and only
  // that row re-runs. Handles both 'failed' (confirmed not paid) and
  // 'uncertain' (settlement unknown) legs.
  //
  // A retry pays ONLY the failed leg's own share (never re-charges the full
  // boost — that would re-trigger the double-spend guard below), but it must
  // still REPORT the parent boost's identity so the record isn't orphaned:
  //   - it reuses the original boost's session id (result.boostSession), so
  //     the retried leg's 30078 ties back to the parent boost, and
  //   - it stamps the parent's full total (progressTotalSats, the amount the
  //     donor actually boosted) as amount_total — not the leg's own share.
  // The bot keys reconciliation on the shared session and reports the true
  // total. See the boostQueue/payAllLegs `amountTotalSats`/`boostSession`
  // params for how the leg-share-paid vs parent-total-reported split flows.
  async function handleRetryLeg(index) {
    const recipient = progressRecipients[index]
    const current = legStates[index]
    if (!recipient || (current?.status !== 'failed' && current?.status !== 'uncertain')) return
    // Unpayable (skipped keysend-node) legs can never succeed from the
    // browser — retrying would just instantly re-fail. No-op.
    if (recipient.unpayable) return

    // Amount to actually PAY this run: the failed leg's own share.
    const legSats = Math.max(1, Math.round((current?.msats || 0) / 1000))
    // Parent boost identity to REPORT. progressTotalSats is the donor's full
    // boost total (set on the initial run and never overwritten by a retry);
    // result.boostSession is the session every original leg was tagged with.
    // Fall back gracefully if the initial result is somehow missing.
    const parentTotalSats = Math.max(legSats, Math.round(progressTotalSats || 0))
    const parentSession = result?.boostSession || null
    const totalWeight = recipient.splitWeight || 1
    // Route this single-leg run's status (leg index 0) back onto the
    // original row so the existing done view updates in place.
    const onStatus = (_i, ls) => handleLegStatus(index, ls)

    // Optimistic flip so the Retry button is replaced by a spinner instantly.
    handleLegStatus(index, { ...current, status: 'resolving', error: null })

    // SAFETY: never re-pay a leg that may have already settled — this is the
    // guard against the double-spend a blind retry would cause.
    //   - 'failed' legs are already confirmed not-paid, so re-pay is safe; we
    //     still verify when we can, as a bonus catch.
    //   - 'uncertain' legs MUST be confirmed unpaid before re-paying. If we
    //     can't confirm (nothing to ask, or it stays unknown), we refuse to
    //     re-pay and tell the donor to check their wallet.
    // Two things can be asked (legIsCheckable): the wallet, by payment hash,
    // and the invoice's LUD-21 verify URL. Only the wallet can answer
    // 'failed', and only in so many words — that is the one answer that makes
    // re-paying an uncertain leg safe.
    const canVerify = legIsCheckable(current)
    if (canVerify) {
      const settlement = await confirmLegSettled(current, { deadlineMs: 8000, intervalMs: 1500 })
      if (cancelledRef.current) return
      if (settlement === 'settled') {
        handleLegStatus(index, { ...current, status: 'paid', error: null })
        return
      }
      if (settlement !== 'failed' && current.status === 'uncertain') {
        handleLegStatus(index, {
          ...current,
          status: 'uncertain',
          error: 'Still couldn’t confirm this one. Check your wallet directly before retrying — it may have already paid.',
        })
        return
      }
      // 'failed' (the wallet's own word), or unknown on a confirmed-failed leg → safe to re-pay.
    } else if (current.status === 'uncertain') {
      // No way to confirm an unconfirmed leg — never auto re-pay it.
      handleLegStatus(index, {
        ...current,
        status: 'uncertain',
        error: 'Can’t confirm this payment automatically. Check your wallet directly — it may have already gone through.',
      })
      return
    }

    if (!wallet.isReady()) {
      handleLegStatus(index, { ...current, status: 'failed', error: 'wallet not connected' })
      return
    }

    const senderNpub = usingProfile ? donorNpub : ''
    let presigned = null
    try {
      if (senderNpub && shouldPublishMetadata(recipient.address)) {
        presigned = await presignAllowlistedLegs({
          recipients: [recipient],
          totalWeight,
          totalMsats: legSats * 1000,          // distribute = this leg's share
          amountTotalMsats: parentTotalSats * 1000,  // report = parent total
          boostSession: parentSession || undefined,  // reuse the parent session
          message: sentMessageRef.current || expandedMessage.trim(),
          donorNpub: senderNpub,
          pageUrl: SITE_URL,
          episodeMeta: runMetaRef.current || episodeMeta,
          lnurlCache,
        })
        if (cancelledRef.current) return
      }
    } catch (e) {
      // Presign failed — payAllLegs will burner-sign the metadata instead.
      console.warn('[lb] retry presign failed', e?.message || e)
    }

    const handle = submitBoost({
      episode: runMetaRef.current || episodeMeta,
      splits: { recipients: [recipient], totalWeight },
      totalSats: legSats,                 // pay only this leg's share
      amountTotalSats: parentTotalSats,   // but report the parent boost total
      boostSession: parentSession || undefined,   // under the parent session
      message: sentMessageRef.current || expandedMessage.trim(),
      donorNpub: senderNpub,
      lnurlCache,
      wallet: wallet.getActiveWallet(),
      presigned,
      signedKindOne: null,
      senderName,
      wireSenderName,
      onStatus,
      clientInfo: {
        walletProvider: detectWalletProvider({ kind: walletStatus.kind, alias: walletStatus.alias }),
        browser: detectBrowser(),
      },
    })
    // onStatus drives the row to its terminal state; no need to await.
    if (!handle) {
      handleLegStatus(index, { ...current, status: 'failed', error: 'could not start retry' })
    }
  }

  const splitsCount = splitsBundle?.recipients?.length || 0

  // Once the boost is in flight, the form is replaced by the live
  // progress view (sending → done). Done closes the modal.
  if (phase !== 'form') {
    return (
      <BoostProgressView
        recipients={progressRecipients}
        totalSats={progressTotalSats}
        legStates={legStates}
        phase={phase}
        result={result}
        onDone={cancelAndClose}
        onRetryLeg={handleRetryLeg}
        voiceCopy={voiceClip && voiceUploadRef.current?.blob === voiceClip.blob ? { url: voiceClip.url, filename: voiceFilename(episodeMeta?.number) } : null}
      />
    )
  }

  return (
    <>
      {subtitle && (
        <p className="text-xs text-[var(--muted,#6b5a3e)] italic leading-snug">
          "{subtitle}"
        </p>
      )}


      <div>
        <label className="block text-xs text-[var(--muted,#6b5a3e)] mb-1.5">Amount (sats)</label>
        {presets && presets.length > 0 && (
          <div className="flex gap-1.5 mb-2">
            {presets.map(p => (
              <button
                key={p}
                onClick={() => setAmount(String(p))}
                className={`flex-1 text-xs py-2 rounded-lg border transition-colors ${
                  amount === String(p)
                    ? 'border-[var(--brand,#f7931a)] text-[var(--brand-d,#d97b0e)] bg-[var(--brand-tint,rgba(247,147,26,0.14))]'
                    : 'border-[var(--modal-line,#d4c4a0)] text-[var(--muted,#6b5a3e)] hover:border-[var(--brand,#f7931a)] hover:text-[var(--ink,#2d2010)]'
                }`}
              >
                {p.toLocaleString()}
              </button>
            ))}
          </div>
        )}
        <input
          type="number"
          min={MIN_SATS}
          max={MAX_SATS}
          value={amount}
          onChange={e => setAmount(e.target.value)}
          className="w-full bg-[var(--modal-field,#fffdf7)] border border-[var(--modal-line,#d4c4a0)] rounded-lg px-3 py-2 text-sm text-[var(--ink,#2d2010)] focus:outline-none focus:border-[var(--brand,#f7931a)] focus:ring-2 focus:ring-[var(--brand-ring,rgba(247,147,26,0.35))]"
          placeholder={presets ? 'Custom amount' : `${MIN_SATS} minimum`}
        />
        <p className="mt-1 text-[10px] text-[var(--muted,#6b5a3e)]">
          {MIN_SATS} sat minimum (covers splits + fees).
          Splits across {splitsCount} {splitsCount === 1 ? 'recipient' : 'recipients'}.
        </p>
      </div>

      {/* ⚠️ THE IDENTITY TOGGLE EXISTS ONLY WHEN THERE IS AN IDENTITY. Signed
          out, the "Yourself" row does not arise and the From field stands
          alone with a login offer beside it. Vocabulary is deliberate: "From"
          and "Log in", never anything about keys — this may be someone's
          first contact with Nostr and they need not know that is what it is. */}
      {signedIn && (
        <div>
          <label className="block text-xs text-[var(--muted,#6b5a3e)] mb-1.5">Boost as</label>
          <div className="flex gap-2 text-xs">
            <button
              type="button"
              onClick={() => setAnonymous(false)}
              className={`flex-1 flex items-center justify-center gap-1.5 py-3 px-3 rounded-md border transition-colors ${
                !anonymous
                  ? 'bg-[var(--brand-tint,rgba(247,147,26,0.14))] border-[var(--brand,#f7931a)] text-[var(--brand-dd,#a85500)] font-semibold'
                  : 'bg-[var(--modal-field,#fffdf7)] border-[var(--modal-line,#d4c4a0)] text-[var(--muted,#6b5a3e)] hover:text-[var(--ink,#2d2010)] hover:border-[var(--brand,#f7931a)]'
              }`}
              aria-pressed={!anonymous}
            >
              {profile?.image && isSafeUrl(profile.image) && (
                <img src={profile.image} alt="" className="w-4 h-4 rounded-full object-cover" onError={e => { e.target.style.display = 'none' }} />
              )}
              <span className="truncate max-w-[140px]">
                {profile?.displayName || profile?.name || 'Your npub'}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setAnonymous(true)}
              className={`flex-1 py-3 px-3 rounded-md border transition-colors ${
                anonymous
                  ? 'bg-[var(--brand-tint,rgba(247,147,26,0.14))] border-[var(--brand,#f7931a)] text-[var(--brand-dd,#a85500)] font-semibold'
                  : 'bg-[var(--modal-field,#fffdf7)] border-[var(--modal-line,#d4c4a0)] text-[var(--muted,#6b5a3e)] hover:text-[var(--ink,#2d2010)] hover:border-[var(--brand,#f7931a)]'
              }`}
              aria-pressed={anonymous}
            >
              Anon
            </button>
          </div>
          {/* M16 honest disclosure: anon hides the donor npub but the
              burner key signing every leg of one boost is the same key,
              so observers can correlate "all legs of this anonymous
              boost" by burner pubkey + boost_session UUID. Surfaced
              here so users aren't misled by the "Anon" label. */}
          {anonymous && (
            <p className="mt-1.5 text-[10px] text-[var(--muted,#6b5a3e)] leading-snug">
              Anon keeps your account off the boost. Observers can still
              correlate the legs of one boost together (shared burner key +
              session ID).
            </p>
          )}
        </div>
      )}

      {/* ⚠️ THE TWO ATTRIBUTION ROUTES ARE EXCLUSIVE AND THE FORM SHOWS IT.
          The name field is rendered when the profile is not in use — so a
          signed-in donor who pressed Anon gets it too — and is ABSENT rather
          than disabled otherwise: a typed name beside a signed-in identity
          would be a second identity claim on one note. */}
      {!usingProfile && (
        <div>
          <label htmlFor="lb-boost-from" className="block text-xs text-[var(--muted,#6b5a3e)] mb-1.5">From</label>
          <div className="flex items-stretch gap-2.5">
            {/* Every attribute here is a password-manager opt-out, and
                autoComplete="off" alone is not one. */}
            {/* ⚠️ A TEXTAREA, NOT AN INPUT, AND THAT IS THE WHOLE FIX. This
                field sits beside a button that says "Log in", which is exactly
                the shape a password manager reads as a username box, and
                LastPass kept offering to fill it through every opt-out
                attribute (autoComplete="off", data-lpignore, data-1p-ignore).
                Managers never attach to a textarea. rows=1, no resize, Enter
                swallowed and newlines stripped, so it behaves as one line. */}
            <textarea
              id="lb-boost-from"
              rows={1}
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value.replace(/[\r\n]+/g, ' ').slice(0, SHOW_SENDER_NAME_CHARS))}
              onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault() }}
              maxLength={SHOW_SENDER_NAME_CHARS}
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              data-lpignore="true"
              data-1p-ignore=""
              data-bwignore="true"
              data-form-type="other"
              className="flex-1 min-w-0 bg-[var(--modal-field,#fffdf7)] border border-[var(--modal-line,#d4c4a0)] rounded-lg px-3 py-2.5 text-sm text-[var(--ink,#2d2010)] leading-tight resize-none overflow-hidden whitespace-nowrap focus:outline-none focus:border-[var(--brand,#f7931a)] focus:ring-2 focus:ring-[var(--brand-ring,rgba(247,147,26,0.35))]"
              placeholder={DEFAULT_SENDER_NAME}
            />
            {!signedIn && onRequestSignIn && (
              <>
                <span className="self-center text-[10px] uppercase tracking-wider text-[var(--muted,#6b5a3e)] shrink-0" aria-hidden="true">or</span>
                <LoginButton variant="checkout" onClick={onRequestSignIn} className="shrink-0" />
              </>
            )}
          </div>
          <p className="mt-1.5 text-[10px] text-[var(--muted,#6b5a3e)] leading-snug">
            Left blank, boosts are sent as “{DEFAULT_SENDER_NAME}”.
          </p>
        </div>
      )}

      <div>
        <label htmlFor="lb-boost-message" className="block text-xs text-[var(--muted,#6b5a3e)] mb-1.5">Message (optional)</label>
        {/* `relative` is the @mention menu's anchor; the menu hangs under the
            field and over the rows below it. */}
        <div className="relative">
          <textarea
            id="lb-boost-message"
            ref={messageRef}
            value={message}
            onChange={onMessageChange}
            onClick={(e) => setCaret(e.target.selectionStart)}
            onKeyUp={(e) => { if (/^Arrow|^Home$|^End$/.test(e.key)) setCaret(e.target.selectionStart) }}
            rows={4}
            maxLength={messageLimit}
            className="block w-full bg-[var(--modal-field,#fffdf7)] border border-[var(--modal-line,#d4c4a0)] rounded-lg px-3 py-2 text-sm text-[var(--ink,#2d2010)] focus:outline-none focus:border-[var(--brand,#f7931a)] focus:ring-2 focus:ring-[var(--brand-ring,rgba(247,147,26,0.35))] resize-none max-h-40 overflow-y-auto leading-relaxed"
            placeholder={messagePlaceholder}
          />
          <MentionAutocomplete textareaRef={messageRef} value={message} caret={caret} onPick={onMentionPick} isPicked={isMentionPicked} />
        </div>
        {/* The notice is always rendered (empty when there is none) so the
            live region exists before the notice arrives and a screen reader
            announces it. The GIF button sits beside it and the counter at the
            right, OnlyBoosts' places. */}
        <div className="mt-1 flex items-baseline justify-between gap-3">
          <div className="min-w-0 flex items-baseline gap-2">
            {allowGif && overlayHost && (
              <button ref={gifButtonRef} type="button" onClick={() => setGifOpen(true)} disabled={!!prepareLabel}
                aria-label={gif ? 'Change the GIF' : 'Add a GIF'}
                className="shrink-0 px-2 py-0.5 rounded-md border border-[var(--modal-line,#d4c4a0)] text-[11px] font-semibold tracking-wide text-[var(--muted,#6b5a3e)] hover:text-[var(--ink,#2d2010)] hover:border-[var(--brand,#f7931a)] disabled:opacity-40 disabled:cursor-not-allowed transition-colors">GIF</button>
            )}
            <p className="min-w-0 text-[10px] text-[var(--muted,#6b5a3e)] leading-snug" aria-live="polite">{mentionNotice || overNotice}</p>
          </div>
          {/* Everything that is sent, as the show note counts it: mentions
              expanded, the GIF's line and the voice clip's. Over the limit
              only when a clip was attached to words already near it. */}
          <p className={`text-[10px] text-right shrink-0 ${usedChars > messageLimit ? 'text-[var(--danger,#b3261e)]' : 'text-[var(--muted,#6b5a3e)]'}`}>{usedChars.toLocaleString('en-US')}/{messageLimit.toLocaleString('en-US')}</p>
        </div>
        {/* One animated <img>, the small preview and never the original file
            (often megabytes). The grid's rule against animated images is
            about hundreds of them. */}
        {gif && (
          <div className="mt-2 flex items-center gap-3">
            <img src={gif.animated || gif.still || gif.url} alt={gif.title || 'The GIF you picked'}
              className="h-20 w-auto max-w-[9rem] rounded-lg object-cover bg-[var(--modal-inset,#f1e8d2)]" />
            <div className="min-w-0 text-[11px] text-[var(--muted,#6b5a3e)] leading-snug">
              <p>The GIF is sent as a link on its own line after your words, and takes {gifChars} of the {messageLimit.toLocaleString('en-US')} characters.</p>
              <button type="button" onClick={() => { setGif(null); setMentionNotice('') }} disabled={!!prepareLabel}
                className="mt-1 underline text-[var(--brand-d,#d97b0e)] hover:text-[var(--ink,#2d2010)] disabled:opacity-40">Remove the GIF</button>
            </div>
          </div>
        )}
      </div>

      {allowVoice && (
        <VoiceRecorder
          clip={voiceClip}
          onChange={setVoiceClip}
          filename={voiceFilename(episodeMeta?.number)}
          disabled={!!prepareLabel}
          onBusyChange={setVoiceBusy}
        />
      )}


      <BoostExpectations
        walletKind={walletStatus.kind}
        anonymous={!usingProfile}
        allowlistedCount={allowlistedCount}
        shareToFeed={shareToFeed}
        canShareToFeed={canShareToFeed}
        splitsCount={splitsCount}
      />

      {/* `remembered` is not `connected`: a saved NWC blob or an enabled
          extension engages on the first press, so a returning user is one
          press from paying and the line is withheld for them entirely. */}
      {!walletStatus.connected && (awaitingWallet || !walletStatus.remembered) && (
        <p className="text-[10px] text-[var(--muted,#6b5a3e)] leading-snug text-center">
          {awaitingWallet
            ? 'Waiting for a wallet. Connect one and this boost sends itself.'
            : 'No wallet connected yet. We\u2019ll ask for one when you press Boost.'}
        </p>
      )}

      {error && <p className="text-xs text-[var(--danger,#b3261e)]">{error}<ReportLink message={error} where={episodeMeta?.number ? `Ep. ${episodeMeta.number} boost` : 'Show boost'} /></p>}

      {prepareLabel && (
        <p className="text-xs text-[var(--brand-d,#d97b0e)] flex items-center gap-1.5">
          <span className="inline-block w-1.5 h-1.5 rounded-full bg-[var(--brand,#f7931a)] animate-pulse" aria-hidden="true" />
          {prepareLabel}
        </p>
      )}

      {/* Boost Episode, and beside it a Boost Song per song the episode plays
          (Reed, 2026-12-09: the choice is the button, not a toggle above the
          form). The song's division is stated under the pair. */}
      <div>
      <div className={songPlans.length ? 'flex flex-wrap gap-2' : ''}>
        {[{ ...episodePlan, label: buttonLabel, available: true }, ...songPlans].map((plan) => (
          <button
            key={plan.key}
            onClick={() => handleBoost(plan)}
            disabled={!!prepareLabel || voiceBusy || !plan.available}
            className={`${songPlans.length ? 'flex-1 min-w-[9rem]' : 'w-full'} inline-flex items-center justify-center gap-2 py-3 rounded-lg bg-[var(--brand-dd,#a85500)] hover:bg-[var(--brand-ddd,#8a4500)] disabled:opacity-40 disabled:cursor-not-allowed text-sm font-medium text-white transition-colors`}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path fillRule="evenodd" d="M14.615 1.595a.75.75 0 0 1 .359.852L12.982 9.75h7.268a.75.75 0 0 1 .548 1.262l-10.5 11.25a.75.75 0 0 1-1.272-.71l1.992-7.302H3.75a.75.75 0 0 1-.548-1.262l10.5-11.25a.75.75 0 0 1 .913-.143Z" clipRule="evenodd"/>
            </svg>
            {prepareLabel && pressedKey === plan.key ? 'Preparing boost…' : plan.label}
          </button>
        ))}
      </div>
      {songPlans.map((plan) => plan.note && (
        <p key={`${plan.key}-note`} className="mt-1.5 text-[10px] text-[var(--muted,#6b5a3e)] leading-snug">{plan.note}</p>
      ))}
      </div>

      {/* ⚠️ PORTALLED INTO THE WRAPPER'S CARD, NOT RENDERED HERE. This form
          lives inside the card's scrolling body, which the wrapper makes
          `inert` while the picker is open; a picker inside it would be inert
          too. The card is already inside `.lb-w` and the modal's stacking,
          so this is not a page-level portal and needs no wrapper of its own. */}
      {pickingGif && createPortal(<GifPicker onPick={onGifPick} onClose={closeGifPicker} />, overlayHost)}
    </>
  )
}
