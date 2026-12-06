/**
 * Multi-leg episode boost orchestrator.
 *
 * Given the recipients pulled from an RSS <podcast:value> block plus a
 * total amount, run N legs sequentially:
 *   1. Compute weight-proportional msats for each recipient.
 *   2. For each leg in order:
 *      a. Resolve the recipient's lud16 → LNURL endpoint (.well-known/lnurlp)
 *         (or skip if the modal pre-fetched the invoice during presign).
 *      b. Request a bolt11 invoice with comment = LocalBitcoinersEpNNN
 *         (skipped for pre-fetched legs).
 *      c. Extract payment_hash from the bolt11.
 *      d. Maybe publish a kind 30078 metadata event:
 *           - Pre-signed event provided → publish that.
 *           - Recipient is in the META_PUBLISH_ALLOWLIST → build + sign
 *             with a single-use burner key, then publish.
 *           - Otherwise → skip the publish entirely. Recipients outside
 *             the allowlist (Fountain, guest personal addresses, etc.)
 *             don't run a bot that watches our boost relays, so the
 *             event would just be relay noise.
 *      e. Pay the invoice via NWC. Wait for completion before starting
 *         the next leg.
 *   3. Per-leg status callback fires after each transition (resolving →
 *      requesting → publishing → paying → paid|failed) so the modal can
 *      render live progress dots.
 *
 * Why sequential: NWC sends one encrypted request per payInvoice over
 * the wallet relay. Five parallel requests created contention in
 * production — a wallet processing a slow leg (e.g. minibits Cashu
 * mint) caused later legs' reply events to time out at the SDK's 60s
 * default. Serializing trades a few seconds of total latency for
 * meaningfully higher reliability. The SDK's `multi_pay_invoice` is
 * not used because the SDK currently fails the whole batch if any
 * single payment fails (per a TODO in the SDK source), which is
 * strictly worse than per-leg error handling.
 *
 * Best-effort semantics:
 *   - Splits aren't atomic in Lightning. If one leg fails (lud16 down,
 *     wallet rejects, relay error), subsequent legs still run. Caller
 *     reports per-leg outcomes and decides whether to surface a retry.
 *   - The whole orchestrator never throws on partial failure; it returns
 *     an array of per-leg results. Throwing would abort the modal and
 *     leave the donor wondering whether anything was paid.
 *
 * Key reuse:
 *   - One burner secret key signs the burner-signed legs of a single
 *     boost session (anonymous boosts, or attributed boosts where the
 *     user-signer fallback fired). This intentionally lets the recipient
 *     bot enumerate "all burner-signed legs of the same boost" by author
 *     pubkey — useful for analytics — without leaking donor identity.
 *   - One UUID4 in boost_session ties legs together for the boost wall's
 *     session-level dedup. Generated here, or injected by the modal's
 *     presign step so a pre-signed event and the eventual payment carry
 *     a matching boost_session tag.
 */

import { generateBurnerKeypair } from './boostagram.js'
import {
  fetchLnurlMeta,
  fetchLnurlInvoice,
  bolt11PaymentHash,
  buildDonationBoostagramTemplate,
  signDonationBoostagramWithUserResilient,
  signDonationBoostagramWithBurner,
  publishSignedBoostagram,
} from './boostagram.js'
import { formatEpisodeComment } from './episodeData.js'
import { shouldPublishMetadata, resolveNodeRecipients } from './recipientOverrides.js'
import { isCleanPaymentDecline } from './utils.js'
import { walletCanKeysend, noteKeysendUnsupported, nodePubkeyOf } from './keysendLookup.js'
import { buildBoostagram, toTlvHex, toWeblnRecords, randomPreimageHex, SHOW_KEYSEND_MESSAGE_BYTES } from './externalBoostagram.js'
import { keysendPaymentHash } from './paymentLookup.js'
import { confirmLegSettled } from './externalBoost.js'
import { FEED_GUID } from './boostagram.js'
import * as nwcLib from './nwc.js'

/**
 * Compute weight-proportional msats for each recipient.
 *
 * Splits in the Podcasting 2.0 spec are weights, not percentages. They
 * usually sum to 100 (the LB feed does), but the spec doesn't require
 * it. We sum the actual weights and apportion proportionally.
 *
 * Each leg's msats is floored to a whole sat (1000-msat boundary). Some
 * LNURL endpoints — Fountain in particular — reject sub-sat amounts
 * with "please specify a valid amount in millisats" even though the
 * amount is technically valid as msats. Whole-sat amounts are
 * universally accepted, so we round at the source.
 *
 * The rounding-loss remainder (also rounded to whole sats) is added to
 * the leg with the largest base share, so smallest-leg recipients
 * (often near LNURL minSendable) aren't squeezed below their floor.
 */
function distributeMsats(totalMsats, recipients, totalWeight) {
  const legs = recipients.map((r, i) => {
    const share = (totalMsats * r.splitWeight) / totalWeight
    return {
      recipient: r,
      index: i,
      msats: Math.floor(share / 1000) * 1000,
    }
  })
  const distributed = legs.reduce((acc, l) => acc + l.msats, 0)
  const remainder = Math.floor((totalMsats - distributed) / 1000) * 1000
  if (remainder > 0 && legs.length > 0) {
    let maxIdx = 0
    for (let i = 1; i < legs.length; i++) {
      if (legs[i].msats > legs[maxIdx].msats) maxIdx = i
    }
    legs[maxIdx].msats += remainder
  }
  return legs
}

/** Generate a UUID4 we can use for the boost_session tag. */
export function newBoostSession() {
  return uuid4()
}

function uuid4() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  // Fallback for ancient environments — not worth the bytes for production
  // but the dev server might run somewhere that doesn't have it.
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`
}

// Translate a raw wallet error into a short, donor-facing line. Keeps the
// terse SDK strings out of the UI and caps length so a stringified error
// object can't blow out the row.
function friendlyPayError(msg) {
  if (!msg) return 'Payment failed.'
  if (/rejected|denied|declined/i.test(msg)) return 'Payment declined in your wallet.'
  if (/insufficient|not enough|no funds|balance too low/i.test(msg)) return 'Not enough balance in your wallet.'
  if (/expired/i.test(msg)) return 'The invoice expired before it could be paid.'
  if (/no route|route not found|unable to find route/i.test(msg)) return 'No payment route to this recipient.'
  return msg.length > 140 ? msg.slice(0, 140) + '…' : msg
}

const STATUSES = {
  PENDING: 'pending',
  RESOLVING: 'resolving',     // fetching lnurl metadata
  REQUESTING: 'requesting',   // requesting invoice
  PUBLISHING: 'publishing',   // publishing kind 30078
  PAYING: 'paying',           // payInvoice in flight
  PAID: 'paid',
  FAILED: 'failed',
  UNCERTAIN: 'uncertain',     // pay attempt gave no clean preimage AND we
                              // couldn't confirm settlement — may have paid
}

/** Build the per-leg extraTags shared between the presign step and the
 *  inline burner-signed publish. Centralized so the two paths stay in
 *  sync; if the bot ever cares about a new tag, add it here once.
 *
 *  `amountTotalMsats` is the donor's full boost total to REPORT, which is
 *  distinct from `totalMsats` (the amount actually distributed across this
 *  run's legs) on a retry: a retry pays only the failed leg's share but must
 *  still report the parent boost's total. When omitted it falls back to
 *  `totalMsats`, so a normal (non-retry) boost is unchanged. */
function buildLegExtraTags({ episodeMeta, boostSession, legIndex, legCount, totalMsats, amountTotalMsats }) {
  return [
    ['episode', String(episodeMeta?.number ?? '')],
    ['episode_title', episodeMeta?.title || ''],
    ['item_guid', episodeMeta?.guid || ''],
    ['show', 'Local Bitcoiners'],
    ['boost_session', boostSession],
    ['leg', `${legIndex + 1}/${legCount}`],
    // Donor's full intended total (msats) for the WHOLE boost, stamped on
    // every leg. The per-leg `amount` tag is only this leg's share; this lets
    // a recipient bot recover the donor's intended total from any single leg
    // it sees — published before payment, so it's reliable even when the
    // post-payment boost_receipt (which also carries actual-paid) is lost.
    // On a retry this is the PARENT total, not the retried leg's share, so the
    // bot can tie the retry back to the original boost's true total.
    ['amount_total', String(amountTotalMsats ?? totalMsats ?? 0)],
  ]
}

/**
 * Run a single leg end-to-end. Reports status via `onStatus(legIndex, patch)`.
 * Returns the leg result (resolved or failed) — never throws.
 *
 * `prefetched`, when supplied, lets the caller skip the LNURL+invoice
 * round-trip and the metadata sign: the modal already did both during
 * its presign step. Shape: `{ invoice, signedEvent }`.
 */
/**
 * Pay a type=node leg as a real keysend carrying the boostagram in TLV
 * 7629169 — Helipad's tier one. Mirrors `payKeysendLeg` in externalBoost.js;
 * restated here because that one is welded to the external modal's ctx shape
 * and status vocabulary, and this is a money path where an import that almost
 * fits is worse than twenty explicit lines.
 *
 * ⚠️ THE STATUS RULES ARE THE 0b RULES. A preimage is PAID. No preimage with
 * no clean decline is UNCERTAIN unless the WALLET says otherwise: keysend has
 * no LUD-21 verify URL, so since 2026-09-04 the leg asks the wallet by payment
 * hash (paymentLookup.js via confirmLegSettled) — a settled answer is PAID, an
 * explicit failed answer is FAILED, and anything short of those keeps it
 * UNCERTAIN, since a FAILED that is not the wallet's own word would invite the
 * double-paying retry. A clean decline is FAILED. A capability error latches
 * `noteKeysendUnsupported`, so the retry this FAILED leg offers re-enters
 * runLeg with the latch set and takes the lnaddress fallback instead.
 *
 * The payment hash is sha256(preimage), computed up front so the receipt's
 * per-leg row carries it (an empty payment_hash reads downstream as "wallet
 * never contacted" — see the boost-receipt forensics convention) and so a
 * reply that never arrives still leaves something to look up.
 *
 * ⚠️ THE WALLET GETS A PUBKEY, NEVER THE PUBLISHED STRING. A value block's
 * node address may be the node's whole connection string (see nodePubkeyOf);
 * the leg keeps reporting under the address as published, and only the
 * destination handed to the wallet is trimmed. Nothing has been asked of a
 * wallet when that check fails, so it is a clean FAILED.
 */
const KEYSEND_UNSUPPORTED_RE = /not.?(supported|implemented)|unsupported|unknown.?method|method.?not.?found|NOT_IMPLEMENTED/i

async function payNodeLegViaKeysend({ leg, update, baseResult, wallet, episodeMeta, boostSession, totalMsats, message, wireSenderName, pageUrl }) {
  const pubkey = nodePubkeyOf(leg.recipient.address)
  if (!pubkey) {
    update({
      status: STATUSES.FAILED,
      error: `This recipient’s node address isn’t a valid pubkey (${String(leg.recipient.address || '').slice(0, 24)}…).`,
    })
    return { ...baseResult }
  }
  const epNum = episodeMeta?.number != null ? String(episodeMeta.number) : ''
  const boostagram = buildBoostagram({
    legMsats: leg.msats,
    totalMsats,
    message: (message || '').trim(),
    senderName: wireSenderName || '',
    showTitle: 'Local Bitcoiners',
    episodeTitle: episodeMeta?.title || '',
    podcastGuid: FEED_GUID,
    itemGuid: episodeMeta?.guid || '',
    url: epNum ? `https://localbitcoiners.com/ep${epNum.padStart(3, '0')}` : (pageUrl || 'https://localbitcoiners.com'),
    recipientName: leg.recipient.name || '',
    boostUuid: boostSession || '',
    messageBytes: SHOW_KEYSEND_MESSAGE_BYTES,
  })
  const preimage = randomPreimageHex()
  let hash = null
  try { hash = await keysendPaymentHash(preimage) } catch { /* subtle unavailable — the leg still pays, the row just has no hash */ }
  if (hash) update({ paymentHash: hash })
  // The wallet this run was handed is the one asked about the hash; WebLN
  // carries no lookup and the leg then rests where it always did.
  const lookup = typeof wallet?.lookupPayment === 'function' ? wallet.lookupPayment : null
  const askWallet = () => (hash
    ? confirmLegSettled({ paymentHash: hash }, { deadlineMs: 8000, intervalMs: 1500, lookup })
    : Promise.resolve('unknown'))

  update({ status: STATUSES.PAYING })
  try {
    if (wallet?.kind === 'nwc') {
      const client = nwcLib.getClient()
      let res = null
      let payError = null
      try {
        res = await client.payKeysend({
          amount: leg.msats,                 // msats
          pubkey,                            // node pubkey, bare (nodePubkeyOf)
          preimage,
          tlv_records: toTlvHex(boostagram, leg.recipient),
        })
      } catch (e) { payError = e }
      if (res?.preimage) { update({ status: STATUSES.PAID }); return { ...baseResult } }
      if (payError) {
        const msg = String(payError?.message || payError)
        if (KEYSEND_UNSUPPORTED_RE.test(msg)) noteKeysendUnsupported()
        if (isCleanPaymentDecline(msg) || KEYSEND_UNSUPPORTED_RE.test(msg)) {
          update({ status: STATUSES.FAILED, error: friendlyPayError(msg) || 'This keysend was declined by your wallet.' })
          return { ...baseResult }
        }
      }
      // No preimage in hand — a reply timeout, an unreadable reply, or none at
      // all. Ask the wallet: it settled it, it failed it, or it is still going.
      const settled = await askWallet()
      if (settled === 'settled') { update({ status: STATUSES.PAID }); return { ...baseResult } }
      if (settled === 'failed') { update({ status: STATUSES.FAILED, error: 'Your wallet reports this payment failed.' }); return { ...baseResult } }
      update({ status: STATUSES.UNCERTAIN, error: 'Couldn’t confirm this keysend. Check your wallet before retrying — it may have already gone through.' })
      return { ...baseResult }
    }
    if (typeof window === 'undefined' || typeof window.webln?.keysend !== 'function') {
      throw new Error('keysend not supported')
    }
    const res = await window.webln.keysend({
      destination: pubkey,
      amount: Math.max(1, Math.round(leg.msats / 1000)),   // WebLN takes SATS
      customRecords: toWeblnRecords(boostagram, leg.recipient),
    })
    if (res?.preimage) { update({ status: STATUSES.PAID }); return { ...baseResult } }
    update({ status: STATUSES.UNCERTAIN, error: 'Couldn’t confirm this keysend — check your wallet before retrying.' })
    return { ...baseResult }
  } catch (e) {
    const msg = String(e?.message || e)
    if (KEYSEND_UNSUPPORTED_RE.test(msg)) noteKeysendUnsupported()
    if (isCleanPaymentDecline(msg) || KEYSEND_UNSUPPORTED_RE.test(msg)) {
      update({ status: STATUSES.FAILED, error: friendlyPayError(msg) || 'This keysend was declined by your wallet.' })
      return { ...baseResult }
    }
    update({ status: STATUSES.UNCERTAIN, error: 'Couldn’t confirm this keysend. Check your wallet before retrying — it may have already gone through.' })
    return { ...baseResult }
  }
}

async function runLeg({
  leg,
  comment,
  donorNpub,
  pageUrl,
  episodeMeta,
  boostSession,
  legCount,
  totalMsats,
  amountTotalMsats,   // parent boost total to REPORT (defaults to totalMsats)
  burnerSk,
  wallet,        // { kind, payInvoice } — NWC client or WebLN adapter
  message,
  wireSenderName,
  lnurlCache,
  onStatus,
  prefetched,   // optional { invoice, signedEvent }
}) {
  const baseResult = {
    index: leg.index,
    recipient: leg.recipient,
    msats: leg.msats,
    status: STATUSES.PENDING,
    error: null,
    paymentHash: null,
    eventId: null,
    metadataPublished: false,
    // LUD-21 verify URL for this leg's invoice, when the endpoint provides
    // one. Used to confirm settlement after an ambiguous pay attempt, and
    // carried into legStates so a retry can check before re-paying.
    verifyUrl: prefetched?.verify || null,
  }

  function update(patch) {
    Object.assign(baseResult, patch)
    onStatus?.(leg.index, { ...baseResult })
  }

  // Unpayable leg (a type=node recipient we couldn't redirect to a Lightning
  // address). Fail it honestly without attempting LNURL/payment/metadata —
  // its msats are simply not sent. Its weight still counted in distributeMsats,
  // so the payable legs keep their true proportional share (no silent
  // redistribution); the donor just isn't charged for this leg.
  if (leg.recipient?.unpayable) {
    update({
      status: STATUSES.FAILED,
      error: leg.recipient.unpayableReason || 'This recipient can\'t be paid from the browser.',
    })
    return { ...baseResult }
  }

  // ── A type=node recipient: a real keysend, decided at pay time ──────────
  //
  // These legs used to be resolved before the form ever rendered: a kind-0
  // relay lookup mapped the node to a guest's Lightning address or marked the
  // leg unpayable, which cost 5–10 seconds of "Preparing recipients…" and
  // then skipped the leg anyway for most wallets. The OnlyBoosts port brought
  // the whole keysend stack (walletCanKeysend, the TLV boostagram, NWC
  // pay_keysend / WebLN keysend), so the decision now happens HERE, where the
  // wallet is finally known:
  //
  //   1. Wallet can keysend → pay the node directly, boostagram in TLV
  //      7629169, which is Helipad's tier one.
  //   2. It can't → the old guest-lnaddress resolution, for this leg only.
  //   3. Neither → the leg fails with the old honest message.
  //
  // Order matters: the capability answer is cached per session, the kind-0
  // lookup costs a relay round-trip, and a keysend-capable wallet never pays
  // that cost.
  if (leg.recipient?.type === 'node') {
    let canKeysend = false
    try { canKeysend = await walletCanKeysend() } catch {}
    if (canKeysend) {
      return await payNodeLegViaKeysend({
        leg, update, baseResult, wallet, episodeMeta, boostSession,
        totalMsats: amountTotalMsats ?? totalMsats, message, wireSenderName, pageUrl,
      })
    }
    update({ status: STATUSES.RESOLVING })
    let fallback = null
    try {
      const [resolved] = await resolveNodeRecipients([leg.recipient], episodeMeta?.guests || [])
      if (resolved && !resolved.unpayable && resolved.type === 'lnaddress') fallback = resolved
    } catch {}
    if (!fallback) {
      update({
        status: STATUSES.FAILED,
        error: 'Your wallet can\'t send keysend payments, and this recipient has no Lightning address to fall back to — those sats weren\'t sent.',
      })
      return { ...baseResult }
    }
    // Fall through to the invoice path against the resolved address. The
    // leg keeps reporting under the recipient the value block published.
    leg = { ...leg, recipient: fallback }
    baseResult.recipient = fallback
  }

  try {
    update({ status: STATUSES.RESOLVING })

    let invoice = prefetched?.invoice || null

    if (!invoice) {
      // Prefer the modal's prefetched LNURL meta over a fresh fetch. The
      // modal kicks off all resolves in parallel on mount, so by boost
      // time most legs already have their metadata in hand. Cache miss
      // (or null = previous fetch failed) falls through to a live fetch.
      let meta = lnurlCache?.[leg.recipient.address] || null
      if (!meta) {
        meta = await fetchLnurlMeta(leg.recipient.address)
      }

      // Per-leg minSendable check. If our weighted msats fall below this
      // recipient's minimum, we have to fail this leg early — no graceful
      // recovery available without changing the total amount, which is
      // the donor's call. Surface a clear message so the modal can show
      // "this leg's minimum is X sats; bump your boost".
      if (typeof meta.minSendable === 'number' && leg.msats < meta.minSendable) {
        const minSats = Math.ceil(meta.minSendable / 1000)
        throw new Error(`This leg requires at least ${minSats.toLocaleString()} sats — bump the boost amount.`)
      }
      if (typeof meta.maxSendable === 'number' && leg.msats > meta.maxSendable) {
        const maxSats = Math.floor(meta.maxSendable / 1000)
        throw new Error(`This leg accepts at most ${maxSats.toLocaleString()} sats per payment.`)
      }

      // Trim comment if the LNURL endpoint advertises a shorter limit.
      // commentAllowed=0 means comments are not supported; we skip rather
      // than send a comment the endpoint will refuse on. The bot can still
      // pick this boost up via the kind 30078 lookup keyed on payment_hash;
      // it just won't have the LocalBitcoinersEp prefix as a fast filter.
      const allowed = meta.commentAllowed || 0
      const sendComment = allowed > 0 ? comment.slice(0, allowed) : ''

      update({ status: STATUSES.REQUESTING })
      const { pr, verify } = await fetchLnurlInvoice(meta.callback, leg.msats, sendComment, leg.recipient.address)
      invoice = pr
      if (verify) update({ verifyUrl: verify })
    }

    const paymentHash = bolt11PaymentHash(invoice)
    if (!paymentHash) {
      // V4V 2.0 spec requirement: don't publish a kind 30078 with a
      // placeholder d-tag. If we can't decode the payment_hash, we have
      // to abort this leg — the metadata event would be orphaned and no
      // recipient bot could ever match it.
      throw new Error('Couldn\'t parse the invoice — leg aborted to avoid an orphan boost record.')
    }
    update({ paymentHash })

    // ── kind 30078 publish step ──
    // Three branches:
    //   1. Pre-signed event from presign → publish it as-is.
    //   2. No pre-signed event but recipient is in the LB bot allowlist
    //      → build + burner-sign + publish (the anon-mode path, or the
    //      attributed-mode-with-no-presign edge).
    //   3. Recipient outside the allowlist → skip publish entirely. The
    //      payment still happens; we just don't litter relays with a
    //      metadata event no bot will read.
    if (prefetched?.signedEvent) {
      update({ status: STATUSES.PUBLISHING })
      const { eventId, published } = await publishSignedBoostagram(prefetched.signedEvent)
      update({ eventId, metadataPublished: !!published })
    } else if (shouldPublishMetadata(leg.recipient.address)) {
      update({ status: STATUSES.PUBLISHING })
      const extraTags = buildLegExtraTags({
        episodeMeta, boostSession, legIndex: leg.index, legCount, totalMsats, amountTotalMsats,
      })
      // Attributed donor with no presigned event for this leg. Reaching
      // here does NOT mean the signer failed — the common cause is a
      // transient LNURL/invoice hiccup during presign, which skips the
      // leg's presign entry entirely and costs the donor their
      // attribution even though their signer was healthy the whole time.
      // So try the real signer once more before conceding: it's the same
      // session presign used, and recovering here is the difference
      // between a named boost and an unexplained "Anon" in the feed.
      //
      // Falling back to the burner still STRIPS the npub from `sender`.
      // A burner key can't cryptographically vouch for a user identity,
      // so claiming one would let any client publish receipts under
      // arbitrary npubs. Anon mode (donorNpub === '') never attempts the
      // user signer at all — going anonymous there is the donor's choice.
      let signed = null
      if (donorNpub) {
        try {
          signed = await signDonationBoostagramWithUserResilient(
            buildDonationBoostagramTemplate({
              paymentHash,
              donorNpub,
              recipientLud16: leg.recipient.address,
              amountMsats: leg.msats,
              message: message || '',
              pageUrl,
              extraTags,
            })
          )
        } catch (e) {
          console.warn('[lb] inline re-sign failed for', leg.recipient.address, e?.message || e)
        }
      }
      if (!signed) {
        const template = buildDonationBoostagramTemplate({
          paymentHash,
          donorNpub: '',
          recipientLud16: leg.recipient.address,
          amountMsats: leg.msats,
          message: message || '',
          pageUrl,
          extraTags,
        })
        signed = signDonationBoostagramWithBurner(template, burnerSk)
      }
      const { eventId, published } = await publishSignedBoostagram(signed)
      update({ eventId, metadataPublished: !!published })
    }
    // else: deliberately no metadata publish — leg pays without a 30078.

    update({ status: STATUSES.PAYING })
    // Hand the bolt11 to the active wallet adapter. NWC routes through an
    // encrypted wallet-relay round-trip (SDK enforces a 60s reply-timeout
    // ceiling); WebLN goes straight to the browser extension.
    //
    // CRITICAL: a missing or late preimage does NOT mean the payment failed.
    // With NWC the payment can settle on Lightning while the wallet's reply
    // event (which carries the preimage) times out or is lost over the relay.
    // So an ambiguous pay outcome is NEVER marked FAILED without first
    // confirming settlement out-of-band via the LUD-21 verify URL. Otherwise
    // we'd tell the donor "nothing was charged" and invite a double-paying
    // retry — exactly the bug this replaces.
    let preimage = null
    let payError = null
    try {
      const payRes = await wallet.payInvoice({ invoice })
      preimage = payRes?.preimage || null
    } catch (e) {
      payError = e
    }

    if (preimage) {
      update({ status: STATUSES.PAID })
      return { ...baseResult }
    }

    // No clean preimage. A *clean decline* (user rejected the prompt,
    // insufficient balance, expired invoice, no route) means the payment
    // definitively never left the wallet → safe to fail without a verify
    // round-trip. Anything else (timeout, lost reply, no-preimage,
    // generic error) is ambiguous.
    const payMsg = String(payError?.message || payError || '')
    if (isCleanPaymentDecline(payMsg)) {
      update({ status: STATUSES.FAILED, error: friendlyPayError(payMsg) })
      return { ...baseResult }
    }

    // Ambiguous — confirm settlement before deciding anything. Two sources
    // under one deadline: the wallet's own record by payment hash (NIP-47
    // lookup, paymentLookup.js — since 2026-09-04) and the recipient's LUD-21
    // verify URL, first definite answer winning.
    const settlement = await confirmLegSettled(
      { paymentHash, verifyUrl: baseResult.verifyUrl },
      { deadlineMs: 8000, intervalMs: 1500, lookup: typeof wallet?.lookupPayment === 'function' ? wallet.lookupPayment : null },
    )
    if (settlement === 'settled') {
      update({ status: STATUSES.PAID })
      return { ...baseResult }
    }
    // 'failed' is the wallet stating, in so many words, that the sats never
    // left — the standing a clean decline has, and the only way an ambiguous
    // leg becomes FAILED. It is never inferred (see classifyLookup).
    if (settlement === 'failed') {
      update({ status: STATUSES.FAILED, error: 'Your wallet reports this payment failed.' })
      return { ...baseResult }
    }
    // 'unknown' — everything that is not a definite answer. The verify URL
    // may be missing or unreachable, the wallet may lack the lookup, or LUD-21
    // may simply still be answering `settled: false` on an invoice that has
    // not landed YET. ⚠️ Those are not distinguishable and must not be treated
    // as failure: see the warning over confirmInvoiceSettled for the boost
    // this cost. No "wallet wasn't charged", no auto-retry.
    update({
      status: STATUSES.UNCERTAIN,
      error: 'Couldn’t confirm this payment. Check your wallet before retrying — it may have already gone through.',
    })
    return { ...baseResult }
  } catch (e) {
    // Pre-payment failures (LNURL resolve, invoice fetch, metadata publish,
    // below-min) land here — these are definitively not-paid, so FAILED.
    update({ status: STATUSES.FAILED, error: e?.message || String(e) })
    return { ...baseResult }
  }
}

/**
 * Pre-resolve LNURL + fetch invoice + sign kind 30078 for every
 * recipient in the META_PUBLISH_ALLOWLIST. Called by the boost modal
 * before submitBoost so the user-signer prompts happen while the modal
 * is still open (rather than as a surprise after it closes).
 *
 * If the user's signer rejects or times out for any leg, that leg
 * falls back to a burner-signed event so the boost still goes through.
 * If LNURL or invoice fetch fails for a leg, the leg is omitted from
 * the presigned map — payAllLegs will fall through to its legacy
 * resolve+invoice path and either succeed or fail loudly there.
 *
 * Anon mode (donorNpub === '') skips presign entirely; the legacy
 * burner path inside payAllLegs handles allowlisted legs in that case.
 *
 * Returns:
 *   {
 *     boostSession: string,                  // shared by every event in the boost
 *     byAddress: { [address]: { invoice, signedEvent } },
 *   }
 *
 * Never throws — best-effort. A return value of `{ boostSession,
 * byAddress: {} }` is valid (e.g. anon mode, or all presign attempts
 * fell through) and instructs payAllLegs to handle every leg via the
 * legacy path.
 */
export async function presignAllowlistedLegs({
  recipients,
  totalWeight,
  totalMsats,
  amountTotalMsats,   // parent total to REPORT; defaults to totalMsats (non-retry)
  message,
  donorNpub,
  pageUrl,
  episodeMeta,
  lnurlCache,
  boostSession: reuseSession,   // retry threads the parent session in to reuse it
}) {
  // Reuse the caller's session on a retry so the retried leg's 30078 ties back
  // to the original boost; mint a fresh one for a first-time boost.
  const boostSession = reuseSession || uuid4()
  const byAddress = {}

  if (!Array.isArray(recipients) || recipients.length === 0) {
    return { boostSession, byAddress }
  }
  if (!donorNpub) {
    // No signer to attribute to — payAllLegs handles allowlisted legs
    // with its inline burner path.
    return { boostSession, byAddress }
  }

  const legs = distributeMsats(totalMsats, recipients, totalWeight)
  const comment = formatEpisodeComment(episodeMeta?.number)
  // Lazy-init: only allocated on the first user-sign failure that
  // needs a burner-fallback receipt. The happy path (every legacy
  // signer round-trip succeeds) skips the allocation + the zero-out
  // entirely. Captured in the `finally` via closure so the cleanup
  // path doesn't have to know whether allocation happened.
  let burnerSk = null

  try {
    for (const leg of legs) {
      const r = leg.recipient
      if (!r?.address) continue
      if (!shouldPublishMetadata(r.address)) continue

      try {
        let meta = lnurlCache?.[r.address] || null
        if (!meta) meta = await fetchLnurlMeta(r.address)
        if (typeof meta.minSendable === 'number' && leg.msats < meta.minSendable) continue
        if (typeof meta.maxSendable === 'number' && leg.msats > meta.maxSendable) continue
        const allowed = meta.commentAllowed || 0
        const sendComment = allowed > 0 ? comment.slice(0, allowed) : ''

        const { pr, verify } = await fetchLnurlInvoice(meta.callback, leg.msats, sendComment, r.address)
        const paymentHash = bolt11PaymentHash(pr)
        if (!paymentHash) continue

        const extraTags = buildLegExtraTags({
          episodeMeta, boostSession, legIndex: leg.index, legCount: legs.length, totalMsats, amountTotalMsats,
        })
        const userTemplate = buildDonationBoostagramTemplate({
          paymentHash,
          donorNpub,
          recipientLud16: r.address,
          amountMsats: leg.msats,
          message: message || '',
          pageUrl,
          extraTags,
        })

        let signedEvent = null
        try {
          // Resilient sign: retries transient signer rejects (e.g. a
          // NIP-07 extension throttling under rapid back-to-back boosts)
          // before conceding. Without the retry a single hiccup dropped
          // the boost to the anonymous burner path below and lost the
          // logged-in donor's attribution.
          signedEvent = await signDonationBoostagramWithUserResilient(userTemplate)
        } catch (e) {
          // Burner fallback: signer genuinely unavailable (every retry
          // failed, or a slow timeout / bunker non-approval). The receipt
          // becomes effectively anonymous — we strip the donor's npub
          // from the `sender` tag because a burner key can't
          // cryptographically vouch for it, and keeping the npub here
          // would let any client with a hostile signer publish events
          // claiming arbitrary identities. The boost itself still goes
          // through; the bot just sees an anon receipt.
          console.warn('[lb] presign user-sign failed for', r.address, e?.message || e)
          if (!burnerSk) burnerSk = generateBurnerKeypair().sk
          const burnerTemplate = buildDonationBoostagramTemplate({
            paymentHash,
            donorNpub: '',
            recipientLud16: r.address,
            amountMsats: leg.msats,
            message: message || '',
            pageUrl,
            extraTags,
          })
          signedEvent = signDonationBoostagramWithBurner(burnerTemplate, burnerSk)
        }

        byAddress[r.address] = { invoice: pr, signedEvent, verify: verify || null }
      } catch (e) {
        // LNURL or invoice fetch failed for this leg. Skip the presign
        // entry and let payAllLegs's legacy path retry the network
        // round-trip — it'll either succeed or fail with the same
        // kind of error visible to the donor.
        console.warn('[lb] presign skipped for', r.address, e?.message || e)
      }
    }
  } finally {
    if (burnerSk) burnerSk.fill(0)
  }

  return { boostSession, byAddress }
}

/**
 * Run a full multi-leg boost. Returns an array of per-leg results in
 * input order — same length as `recipients`. Never throws.
 *
 * @param {object} params
 * @param {Array<{name:string,address:string,splitWeight:number}>} params.recipients
 * @param {number} params.totalWeight
 * @param {number} params.totalMsats           Total amount in millisats; floored
 *                                             into per-leg shares by weight.
 * @param {number} [params.amountTotalMsats]   Parent boost total to REPORT on
 *                                             the 30078s. Defaults to totalMsats;
 *                                             set only on a retry, where the leg
 *                                             share paid ≠ the parent total.
 * @param {string} [params.boostSession]       Reuse this session id instead of
 *                                             minting one — a retry threads the
 *                                             original boost's session in so its
 *                                             leg ties back to the parent.
 * @param {string} params.message              Donor's message; copied verbatim
 *                                             into every leg's kind 30078 content.
 * @param {string} params.donorNpub            Donor's npub for the sender tag,
 *                                             or '' for anonymous.
 * @param {string} params.pageUrl              Site root URL for the url tag.
 * @param {{number:number,title:string,guid:string}} params.episodeMeta
 * @param {{kind:string,payInvoice:Function}} params.wallet
 *        Active wallet adapter (NWC client or WebLN). Must expose
 *        payInvoice({ invoice }) → { preimage }.
 * @param {function} [params.onStatus]         (legIndex, legState) — fires
 *                                             on every per-leg state change.
 * @param {{boostSession:string, byAddress:object}} [params.presigned]
 *        Optional pre-signed events + pre-fetched invoices, produced by
 *        `presignAllowlistedLegs`. Each entry's invoice replaces the
 *        per-leg LNURL+invoice round-trip; each signedEvent replaces
 *        the burner-signed metadata publish.
 * @returns {Promise<{
 *   boostSession: string,
 *   legs: Array<{
 *     index: number,
 *     recipient: object,
 *     msats: number,
 *     status: string,
 *     error: ?string,
 *     paymentHash: ?string,
 *     eventId: ?string,
 *     metadataPublished: boolean,
 *   }>,
 *   anySucceeded: boolean,
 *   allSucceeded: boolean,
 *   anyUncertain: boolean,
 * }>}
 */
export async function payAllLegs({
  recipients,
  totalWeight,
  totalMsats,
  amountTotalMsats,   // parent boost total to REPORT; defaults to totalMsats.
                      // Differs from totalMsats only on a retry (leg share paid,
                      // parent total reported).
  message,
  donorNpub,
  pageUrl,
  episodeMeta,
  wallet,
  lnurlCache,
  onStatus,
  presigned,
  boostSession: reuseSession,   // retry reuses the original boost's session id
  wireSenderName = '',   // display name for the keysend TLV boostagram (typed name,
                          // or the signed-in profile's); never an identity claim
}) {
  // Session precedence: a presigned bundle already carries the session it
  // stamped on its events, so honor that first; otherwise reuse an explicitly
  // threaded session (retry); otherwise mint a fresh one.
  const boostSession = presigned?.boostSession || reuseSession || uuid4()
  // What we REPORT as the boost total. On a normal boost this equals the
  // distributed total; on a retry it's the parent total, kept distinct from
  // the leg share actually being paid this run.
  const reportTotalMsats = amountTotalMsats ?? totalMsats
  const burnerSk = generateBurnerKeypair().sk
  const legs = distributeMsats(totalMsats, recipients, totalWeight)
  const comment = formatEpisodeComment(episodeMeta?.number)
  const presignByAddress = presigned?.byAddress || {}

  const results = []
  try {
    for (const leg of legs) {
      // eslint-disable-next-line no-await-in-loop -- intentional serialization
      const r = await runLeg({
        leg,
        comment,
        donorNpub,
        pageUrl,
        episodeMeta,
        boostSession,
        legCount: legs.length,
        totalMsats,
        amountTotalMsats: reportTotalMsats,
        burnerSk,
        wallet,
        message,
        wireSenderName,
        lnurlCache,
        onStatus,
        prefetched: presignByAddress[leg.recipient?.address] || null,
      })
      results.push(r)
    }
  } finally {
    // Burner key never leaves this function. Zero before returning so
    // memory dumps post-boost don't reveal it.
    if (burnerSk) burnerSk.fill(0)
  }

  const anySucceeded = results.some(r => r.status === STATUSES.PAID)
  const allSucceeded = results.every(r => r.status === STATUSES.PAID)
  const anyUncertain = results.some(r => r.status === STATUSES.UNCERTAIN)

  return { boostSession, legs: results, anySucceeded, allSucceeded, anyUncertain }
}
