/**
 * The voice message on the show and episode boost forms (MultiLegBoostForm,
 * `allowVoice`). Record up to 3:00 with the time left counting down, or
 * attach an audio file; then listen back, re-record, remove or save a copy.
 * Nothing is uploaded here: the form uploads the clip when Boost is pressed,
 * before any payment, so a clip from a boost that is never sent never leaves
 * the browser (nothing on blossom.primal.net can be deleted afterwards).
 *
 * The parent owns the clip ({ blob, url, seconds, peaks }) and its object
 * URL, because the done screen offers "Save a copy" after this component has
 * unmounted.
 */

import { useState, useRef, useEffect, useCallback } from 'react'
import { startVoiceRecording, encodeVoiceFile, friendlyMicError, voiceRecordingSupported } from '../lib/voiceRecorder.js'
import { VOICE_MAX_SECONDS, formatClock } from '../lib/voiceMessage.js'
import ReportLink from './ReportLink.jsx'

const LIVE_BARS = 48
// The countdown turns amber for the last half minute.
const WARN_SECONDS = 30

function MicIcon({ size = 14 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 2a3.5 3.5 0 0 0-3.5 3.5v6a3.5 3.5 0 0 0 7 0v-6A3.5 3.5 0 0 0 12 2Z" />
      <path d="M6.25 11a.75.75 0 0 0-1.5 0 7.25 7.25 0 0 0 6.5 7.21V21h-2.5a.75.75 0 0 0 0 1.5h6.5a.75.75 0 0 0 0-1.5h-2.5v-2.79a7.25 7.25 0 0 0 6.5-7.21.75.75 0 0 0-1.5 0 5.75 5.75 0 0 1-11.5 0Z" />
    </svg>
  )
}

function PlayIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M7 4.5v15a1 1 0 0 0 1.52.85l12-7.5a1 1 0 0 0 0-1.7l-12-7.5A1 1 0 0 0 7 4.5Z" />
    </svg>
  )
}

function PauseIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="5.5" y="4" width="4.5" height="16" rx="1.2" />
      <rect x="14" y="4" width="4.5" height="16" rx="1.2" />
    </svg>
  )
}

// The review player. A native <audio> under a custom face: play / pause, the
// clip's own waveform filling in as it plays (a range input laid over it does
// the seeking, so touch and keyboard both work), and the time.
function ClipPlayer({ clip }) {
  const audioRef = useRef(null)
  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const duration = clip.seconds

  useEffect(() => {
    const a = audioRef.current
    if (!a) return undefined
    const onTime = () => setTime(a.currentTime)
    const onPlay = () => setPlaying(true)
    const onPause = () => setPlaying(false)
    const onEnded = () => { setPlaying(false); setTime(0) }
    a.addEventListener('timeupdate', onTime)
    a.addEventListener('play', onPlay)
    a.addEventListener('pause', onPause)
    a.addEventListener('ended', onEnded)
    return () => {
      a.removeEventListener('timeupdate', onTime)
      a.removeEventListener('play', onPlay)
      a.removeEventListener('pause', onPause)
      a.removeEventListener('ended', onEnded)
      a.pause()
    }
  }, [clip.url])

  function toggle() {
    const a = audioRef.current
    if (!a) return
    if (a.paused) a.play().catch(() => {})
    else a.pause()
  }

  function seek(value) {
    const a = audioRef.current
    if (!a) return
    a.currentTime = value
    setTime(value)
  }

  const frac = duration > 0 ? Math.min(1, time / duration) : 0
  const bars = clip.peaks || []

  return (
    <div className="flex items-center gap-2.5">
      <audio ref={audioRef} src={clip.url} preload="metadata" className="hidden" />
      <button
        type="button"
        onClick={toggle}
        aria-label={playing ? 'Pause your voice message' : 'Play your voice message'}
        className="shrink-0 w-9 h-9 inline-flex items-center justify-center rounded-full bg-[var(--brand-dd,#a85500)] hover:bg-[var(--brand-ddd,#8a4500)] text-white transition-colors"
      >
        {playing ? <PauseIcon /> : <PlayIcon />}
      </button>
      <div className="relative flex-1 min-w-0 h-8">
        <div className="absolute inset-0 flex items-center gap-[2px]" aria-hidden="true">
          {bars.map((p, i) => (
            <span
              key={i}
              className="flex-1 rounded-full"
              style={{
                height: `${Math.max(12, Math.round(p * 100))}%`,
                background: (i + 0.5) / bars.length <= frac ? 'var(--brand,#f7931a)' : 'var(--modal-line,#d4c4a0)',
              }}
            />
          ))}
        </div>
        <input
          type="range"
          min={0}
          max={duration}
          step={0.1}
          value={Math.min(time, duration)}
          onChange={(e) => seek(Number(e.target.value))}
          aria-label="Position in your voice message"
          className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
        />
      </div>
      <span className="shrink-0 text-[11px] tabular-nums text-[var(--muted,#6b5a3e)]">
        {formatClock(time)} / {formatClock(duration)}
      </span>
    </div>
  )
}

export default function VoiceRecorder({ clip, onChange, filename, disabled = false, onBusyChange }) {
  const [phase, setPhase] = useState('idle')   // 'idle' | 'starting' | 'recording' | 'finishing'
  const [error, setError] = useState('')
  const [elapsed, setElapsed] = useState(0)
  const [live, setLive] = useState([])
  const recRef = useRef(null)
  const fileRef = useRef(null)
  const mountedRef = useRef(true)
  const [canRecord] = useState(() => voiceRecordingSupported())

  // Closing the modal mid-recording releases the microphone.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      recRef.current?.cancel()
      recRef.current = null
    }
  }, [])

  useEffect(() => { onBusyChange?.(phase !== 'idle') }, [phase, onBusyChange])

  const accept = useCallback((res) => {
    if (!res || res.seconds < 1) {
      setError('That recording was under a second. Try again.')
      return
    }
    onChange({ blob: res.blob, url: URL.createObjectURL(res.blob), seconds: res.seconds, peaks: res.peaks })
  }, [onChange])

  // ⚠️ startVoiceRecording runs inside this click, before any await: iOS
  // only lets audio start within the person's gesture.
  function startRecording() {
    if (disabled || phase !== 'idle') return
    setError('')
    setElapsed(0)
    setLive([])
    // ⚠️ THE CLIP ALREADY MADE STAYS UNTIL A NEW ONE REPLACES IT (`accept`).
    // Removing it here lost it to a microphone that then failed to start
    // (the Coordinator's review, 2026-12-06). Boost is disabled while this
    // runs, so the old clip cannot leave with a payment meanwhile.
    setPhase('starting')
    startVoiceRecording({
      onProgress: ({ seconds, level }) => {
        if (!mountedRef.current) return
        setElapsed(seconds)
        setLive(prev => {
          const next = prev.length >= LIVE_BARS ? prev.slice(1) : prev.slice()
          next.push(level)
          return next
        })
      },
    })
      .then((rec) => {
        if (!mountedRef.current) { rec.cancel(); return null }
        recRef.current = rec
        setPhase('recording')
        return rec.result
      })
      .then((res) => {
        recRef.current = null
        if (!res || !mountedRef.current) return
        setPhase('idle')
        accept(res)
      })
      .catch((e) => {
        recRef.current = null
        if (!mountedRef.current) return
        setPhase('idle')
        if (e?.message !== 'cancelled') setError(friendlyMicError(e))
      })
  }

  function stopRecording() {
    const rec = recRef.current
    if (!rec) return
    setPhase('finishing')
    rec.stop()
  }

  async function onFile(e) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file || disabled || phase !== 'idle') return
    setError('')
    // As in startRecording: the old clip stays until this one is accepted.
    setPhase('finishing')
    try {
      const res = await encodeVoiceFile(file)
      if (!mountedRef.current) return
      setPhase('idle')
      accept(res)
    } catch (err) {
      if (!mountedRef.current) return
      setPhase('idle')
      setError(err?.friendly ? err.message : 'That file couldn’t be prepared. Try another one.')
    }
  }

  const left = Math.max(0, VOICE_MAX_SECONDS - elapsed)
  // Ceil, so the clock shows 3:00 at the start and reaches 0:00 only at the
  // cut, the way a countdown reads.
  const leftShown = formatClock(Math.ceil(left))
  const warn = left <= WARN_SECONDS

  const pillBtn = 'no-underline inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md border border-[var(--modal-line,#d4c4a0)] bg-[var(--modal-field,#fffdf7)] text-[11px] text-[var(--ink,#2d2010)] hover:border-[var(--brand,#f7931a)] disabled:opacity-40 disabled:cursor-not-allowed transition-colors'

  return (
    <div>
      <label className="block text-xs text-[var(--muted,#6b5a3e)] mb-1.5">Voice message (optional)</label>
      <input ref={fileRef} type="file" accept="audio/*" className="hidden" onChange={onFile} />

      {clip && phase === 'idle' && (
        <div className="rounded-lg border border-[var(--modal-line,#d4c4a0)] bg-[var(--modal-inset,#f1e8d2)] p-3 space-y-2.5">
          <ClipPlayer clip={clip} />
          <div className="flex flex-wrap gap-1.5">
            <button type="button" onClick={startRecording} disabled={disabled || !canRecord} className={pillBtn}>
              <MicIcon size={12} /> Re-record
            </button>
            <button type="button" onClick={() => onChange(null)} disabled={disabled} className={pillBtn}>
              Remove
            </button>
            <a href={clip.url} download={filename} className={pillBtn}>
              Save a copy
            </a>
          </div>
          <p className="text-[10px] text-[var(--muted,#6b5a3e)] leading-snug">
            When you boost, this clip is uploaded to blossom.primal.net. Anyone with the link can play it, and it can’t be deleted afterwards.
          </p>
        </div>
      )}

      {!clip && phase === 'idle' && (
        <>
          {canRecord && (
            <button
              type="button"
              onClick={startRecording}
              disabled={disabled}
              className="w-full inline-flex items-center justify-center gap-2 py-2.5 rounded-lg border border-dashed border-[var(--modal-line,#d4c4a0)] bg-[var(--modal-field,#fffdf7)] text-sm text-[var(--ink,#2d2010)] hover:border-[var(--brand,#f7931a)] hover:text-[var(--brand-dd,#a85500)] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              <MicIcon /> Record a voice message
            </button>
          )}
          <p className="mt-1.5 text-[10px] text-[var(--muted,#6b5a3e)] leading-snug">
            {canRecord ? `Up to ${formatClock(VOICE_MAX_SECONDS)}. You can listen back before you send it. ` : `This browser can’t record here; you can attach a recording of up to ${formatClock(VOICE_MAX_SECONDS)}. `}
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              disabled={disabled}
              className="underline underline-offset-2 hover:text-[var(--ink,#2d2010)] disabled:opacity-40"
            >
              {canRecord ? 'Attach an audio file instead' : 'Attach an audio file'}
            </button>
          </p>
        </>
      )}

      {(phase === 'starting' || phase === 'recording') && (
        <div className="rounded-lg border border-[var(--brand,#f7931a)] bg-[var(--modal-field,#fffdf7)] p-3 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 text-xs text-[var(--ink,#2d2010)]">
              <span className={`inline-block w-2 h-2 rounded-full bg-[var(--danger,#b3261e)] ${phase === 'recording' ? 'animate-pulse' : 'opacity-40'}`} aria-hidden="true" />
              {phase === 'recording' ? 'Recording' : 'Starting the microphone…'}
            </span>
            <span
              role="timer"
              aria-label={`${leftShown} left`}
              className={`font-mono text-2xl leading-none tabular-nums ${warn ? 'text-[var(--brand-d,#d97b0e)]' : 'text-[var(--ink,#2d2010)]'}`}
            >
              {leftShown}
              <span className="ml-1 font-sans text-[10px] text-[var(--muted,#6b5a3e)]">left</span>
            </span>
          </div>
          <div className="h-7 flex items-center gap-[2px]" aria-hidden="true">
            {Array.from({ length: LIVE_BARS }, (_, i) => {
              const level = live[i - (LIVE_BARS - live.length)]
              const h = level == null ? 8 : Math.max(8, Math.min(100, Math.round(Math.sqrt(level) * 110)))
              return (
                <span
                  key={i}
                  className="flex-1 rounded-full"
                  style={{ height: `${h}%`, background: level == null ? 'var(--modal-line,#d4c4a0)' : 'var(--brand,#f7931a)' }}
                />
              )
            })}
          </div>
          <button
            type="button"
            onClick={stopRecording}
            disabled={phase !== 'recording'}
            className="w-full inline-flex items-center justify-center gap-2 py-2.5 rounded-lg bg-[var(--ink,#2d2010)] hover:opacity-90 disabled:opacity-40 text-sm font-medium text-white transition-opacity"
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3" /></svg>
            Stop recording
          </button>
        </div>
      )}

      {phase === 'finishing' && (
        <p className="text-xs text-[var(--brand-d,#d97b0e)] flex items-center gap-1.5 py-2">
          <span className="inline-block w-1.5 h-1.5 rounded-full bg-[var(--brand,#f7931a)] animate-pulse" aria-hidden="true" />
          Finishing your clip…
        </p>
      )}

      {error && <p className="mt-1.5 text-xs text-[var(--danger,#b3261e)]">{error}<ReportLink message={error} where="Voice message" /></p>}
    </div>
  )
}
