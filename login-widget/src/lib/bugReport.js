/**
 * Bug-report publisher (ported from ReedBTC/mynostr).
 *
 * Credit: the whole pipeline (frontend modal → dedicated tag-gated relay
 * → polling watcher → GitHub issues, no backend service) is inspired by
 * Plebeian Market's bug-report widget. https://plebeian.market — thanks
 * to that team for the pattern.
 *
 * LB's bug-report channel is a pair of tag-gated relays (`BUG_RELAYS`):
 * relay.onlyboosts.social, which took over the relay half of
 * relay.mynostr.app on 2026-12-13, then relay.mynostr.app itself until that
 * relay is shut down. Each accepts a kind 1 only with
 * `["client", "localbitcoiners"]` and the literal
 * `["t", "localbitcoiners-alpha"]` (their strfry write-policy plugins), and
 * the bug watcher reads both and dedupes by id. Reports are kind 1 notes
 * signed by the user's logged-in key, published *only* to those relays —
 * never to outbox, never to the pool. Isolation is the whole point: bug
 * reports don't pollute the user's feed and don't land on third-party
 * indexers.
 *
 * Anti-pattern reminders (don't break these):
 *   - DO NOT publish() through the pool. Use the explicit relay set.
 *   - DO NOT add a bug relay to the user's read pool — reports leak.
 *   - DO NOT change the `t` or `client` tag without coordinating both
 *     relays' write-policy plugins (they require the literal strings) AND
 *     the bug-watcher filter.
 */
import { NDKEvent, NDKRelaySet, NDKPrivateKeySigner } from '@nostr-dev-kit/ndk'
import { getNDK, signWithTimeout } from './ndk.js'
import { withTimeout } from './utils.js'

export const BUG_RELAYS = ['wss://relay.onlyboosts.social', 'wss://relay.mynostr.app']
export const BUG_TAG   = 'localbitcoiners-alpha'

const PUBLISH_TIMEOUT_MS = 10_000

/**
 * Sign + publish a bug report. The modal passes the full text (it already
 * injected browser/page context, and any optional contact npub, into the
 * body for the user to review).
 *
 * Signs with the logged-in user's key when available (so the watcher
 * attributes the issue to their real npub); otherwise signs with a
 * single-use throwaway key so a logged-OUT user can still report — the
 * relays gate on the tags, not the signer. One relay accepting is enough.
 * Throws on signer failure, both relays rejecting, or 10s timeout — the
 * modal surfaces the message inline.
 *
 * `anonymous` forces the throwaway key for a logged-in user too: a report
 * opened from a "Report this" link beside an error names the npub in its
 * text instead of asking the signer, which may be what just broke
 * (BugReportModal, ported from OnlyBoosts 2026-12-06).
 */
export async function publishBugReport(content, { anonymous = false } = {}) {
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('Bug report is empty.')
  }
  const ndk = getNDK()

  const ev = new NDKEvent(ndk)
  ev.kind    = 1
  ev.content = content
  ev.tags    = [['t', BUG_TAG], ['client', 'localbitcoiners']]

  if (ndk?.signer && !anonymous) {
    await signWithTimeout(ev)
  } else {
    // Anonymous report — a fresh throwaway key, never persisted.
    await ev.sign(NDKPrivateKeySigner.generate())
  }

  const relaySet = NDKRelaySet.fromRelayUrls(BUG_RELAYS, ndk, false)
  const publishedTo = await withTimeout(
    ev.publish(relaySet),
    PUBLISH_TIMEOUT_MS,
    'Bug-report relay didn\'t respond. Try again in a moment.',
  )

  // An empty accept-set covers several failure modes (rate-limited, wrong
  // tag, transient connect failure, malformed reject); NDK doesn't surface
  // the per-relay OK reason, so keep the message neutral.
  if (!publishedTo || publishedTo.size === 0) {
    throw new Error('Relay didn\'t accept the report. Try again in a moment, or check your network.')
  }
  return { id: ev.id }
}
