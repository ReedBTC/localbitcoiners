/**
 * EpisodeBoostModal — per-episode multi-leg boost form.
 *
 * Thin wrapper around <MultiLegBoostForm>: owns the modal chrome
 * + the per-episode LNURL prefetch (resolves every recipient's
 * .well-known/lnurlp endpoint in parallel as soon as the modal
 * mounts so payAllLegs can skip its own resolve step at boost time).
 *
 * Per-episode inputs supplied to the shared form:
 *   - splitsBundle from the RSS value block (parsed by index.html
 *     and handed in via the openEpisodeBoost API)
 *   - episodeMeta with the real episode number, title, guid
 *   - no presets (just the custom-amount input)
 *   - share-to-feed copy that mentions the episode
 *   - "Boost Episode" button label
 */

import { useState, useEffect, useMemo } from 'react'
import { fetchLnurlMeta } from '../lib/boostagram.js'
import { lockBodyScroll, unlockBodyScroll } from '../lib/scrollLock.js'
import { useModalTransition } from '../lib/useModalTransition.js'
import MultiLegBoostForm from './MultiLegBoostForm.jsx'
import ConfirmLeaveOverlay from './ConfirmLeaveOverlay.jsx'
import SongChoice from './SongChoice.jsx'
import { combineTimeSplit } from '../lib/songBoost.js'

const EPISODE_SHARE_TAGLINE = 'Posts a kind 1 note to your followers — the episode + your message + a link back here.'

export default function EpisodeBoostModal({
  user,
  onClose,
  onRequestSignIn,
  onRequestWallet,
  episode,        // { number, title, guid }
  splitsBundle,   // { recipients, totalWeight, source }
}) {
  const { visible, requestClose } = useModalTransition(onClose)

  // Close guard: while legs are in flight, intercept the ✕ with a
  // confirm step instead of closing outright. Reported up from the form.
  const [boostState, setBoostState] = useState(null)
  const [confirmLeave, setConfirmLeave] = useState(false)
  useEffect(() => {
    if (!boostState?.active) setConfirmLeave(false)
  }, [boostState])
  const guardedClose = () => {
    if (boostState?.active) setConfirmLeave(true)
    else requestClose()
  }

  // ⚠️ type=node recipients are NOT resolved here any more. They used to be
  // mapped to a guest's Lightning address (or marked unpayable) behind a
  // kind-0 relay lookup that held the whole form on "Preparing recipients…"
  // for seconds and then skipped the leg for most wallets anyway. Since the
  // OnlyBoosts port the wallet can keysend, so the decision belongs at pay
  // time, where the wallet is known: payAllLegs pays the node directly when
  // it can, falls back to the guest lnaddress when it can't, and fails the
  // leg honestly otherwise. The form therefore renders immediately.
  const resolvedBundle = splitsBundle || null

  // The songs this episode plays that a boost can pay (Reed, 2026-12-09: the
  // booster picks the episode or the song; the player is never read). Read
  // once when the modal opens and frozen there: the window, its share and the
  // song's block come from the feeds now, and the screen, the splits and the
  // pre-signed note then all describe what gets paid. A failed lookup is no
  // choice, and the episode boosts as it always has.
  const [songs, setSongs] = useState(null)
  const [pick, setPick] = useState('')
  useEffect(() => {
    const guid = String(episode?.guid || '').trim()
    if (!guid) { setSongs([]); return }
    let cancelled = false
    fetch(`/api/song?episode=${encodeURIComponent(guid)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (!cancelled) setSongs(Array.isArray(j?.songs) ? j.songs : []) })
      .catch(() => { if (!cancelled) setSongs([]) })
    return () => { cancelled = true }
  }, [episode?.guid])
  const song = pick ? (songs || []).find((s) => s.itemGuid === pick && s.value) || null : null
  // One payment, two blocks: the song's at its share, the show's at the rest.
  const songBundle = useMemo(
    () => (song && resolvedBundle ? combineTimeSplit(resolvedBundle, song.value, song.pct) : null),
    [song, resolvedBundle],
  )
  const boostBundle = songBundle || resolvedBundle
  // The song rides the boost as `episodeMeta.song`: payAllLegs, the receipts
  // and both notes read it there (songBoost.js has the contract).
  const boostEpisode = useMemo(() => (songBundle
    ? {
        ...episode,
        song: {
          feedGuid: song.feedGuid, itemGuid: song.itemGuid, pct: song.pct, start: song.start,
          line: song.line || '', title: song.title || '', artist: song.artist || '',
        },
      }
    : episode), [songBundle, song, episode])

  // Resolve every payable recipient's LNURL endpoint in parallel as soon as
  // the resolved bundle is ready. By the time the user finishes typing the
  // amount, every leg's metadata is cached and the orchestrator can skip its
  // own resolve step. Unpayable (skipped node) legs have no LNURL endpoint.
  const [lnurlCache, setLnurlCache] = useState({})
  useEffect(() => {
    const recipients = resolvedBundle?.recipients
    if (!Array.isArray(recipients) || recipients.length === 0) return
    let cancelled = false
    const next = {}
    Promise.all(recipients.map(async (r) => {
      if (!r?.address || r.unpayable || r.type === 'node') return
      try {
        next[r.address] = await fetchLnurlMeta(r.address)
      } catch {
        next[r.address] = null
      }
    })).then(() => {
      if (!cancelled) setLnurlCache(next)
    })
    return () => { cancelled = true }
  }, [resolvedBundle?.recipients])

  // Scroll lock + Esc-to-close intentionally NOT bound (X is the
  // only close path so a misclick doesn't lose typed input).
  useEffect(() => {
    lockBodyScroll()
    return () => unlockBodyScroll()
  }, [])

  const epLabel = episode?.number ? `Ep. ${String(episode.number).padStart(3, '0')}` : 'Episode'
  const headerTitle = songBundle ? '⚡ Boost Song' : `⚡ Boost ${epLabel}`

  // The GIF picker lies over this card (MultiLegBoostForm portals it here),
  // and while it is open the header and the body under it are `inert`. An
  // empty string, because React 18 drops a boolean on an attribute it does
  // not know. BoostModal does the same.
  const [card, setCard] = useState(null)
  const [overlayOpen, setOverlayOpen] = useState(false)
  const inert = overlayOpen ? '' : undefined

  return (
    <>
      <div
        className={`fixed inset-0 bg-[var(--scrim,rgba(45,32,16,0.62))] z-[70] transition-opacity duration-200 ${visible ? 'opacity-100' : 'opacity-0'}`}
        aria-hidden="true"
      />

      <div
        className="fixed inset-0 z-[71] flex items-center justify-center p-3 sm:p-4 overflow-hidden"
        role="dialog"
        aria-label={headerTitle}
      >
        <div ref={setCard} className={`relative bg-[var(--modal-bg,#fbf6ea)] border border-[var(--modal-line,#d4c4a0)] rounded-lg w-full max-w-lg max-h-[calc(100dvh-1.5rem)] sm:max-h-[calc(100dvh-2rem)] flex flex-col shadow-[0_24px_60px_-12px_rgba(45,32,16,0.35),0_0_0_1px_rgba(45,32,16,0.06)] transition-[opacity,transform] duration-200 ${visible ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-2'} ${overlayOpen ? 'min-h-[min(36rem,calc(100dvh-1.5rem))]' : ''}`}>
          <div inert={inert} className="flex items-center justify-between px-4 sm:px-6 py-4 border-b border-[var(--modal-line,#d4c4a0)] shrink-0">
            <h2 className="text-base font-semibold text-[var(--ink,#2d2010)] font-[family-name:var(--font-display,'Playfair_Display',Georgia,serif)]">{headerTitle}</h2>
            <button
              onClick={guardedClose}
              className="text-[var(--muted,#6b5a3e)] hover:text-[var(--ink,#2d2010)] transition-colors text-lg leading-none"
              aria-label="Close"
            >
              ✕
            </button>
          </div>

          <div inert={inert} className="px-4 sm:px-6 py-5 space-y-4 flex-1 min-h-0 overflow-y-auto">
            {resolvedBundle ? (
              <MultiLegBoostForm
                user={user}
                splitsBundle={boostBundle}
                episodeMeta={boostEpisode}
                presets={[420, 2100, 3333, 6969]}
                shareTagline={EPISODE_SHARE_TAGLINE}
                buttonLabel={songBundle ? 'Boost Song' : 'Boost Episode'}
                lead={<SongChoice songs={songs} pick={song ? pick : ''} onPick={setPick} />}
                lnurlCache={lnurlCache}
                subtitle={episode?.title || null}
                onCancelled={requestClose}
                onBoostState={setBoostState}
                onRequestSignIn={onRequestSignIn}
                onRequestWallet={onRequestWallet}
                allowVoice
                allowGif
                overlayHost={card}
                onOverlayChange={setOverlayOpen}
              />
            ) : (
              <p className="text-sm text-[var(--muted,#6b5a3e)]">Preparing recipients…</p>
            )}
          </div>

          {confirmLeave && boostState?.active && (
            <ConfirmLeaveOverlay
              paid={boostState.paid}
              total={boostState.total}
              onStay={() => setConfirmLeave(false)}
              onLeave={requestClose}
            />
          )}
        </div>
      </div>
    </>
  )
}
