/**
 * The voice-message recorder: microphone → MP3 Blob, and an attached audio
 * file → MP3 Blob. No React here; components/VoiceRecorder.jsx drives it.
 *
 *   mic ─▶ AudioWorklet (voice-capture-worklet.js, audio thread, mono)
 *       ─▶ this module (levels for the meter, the 3:00 cut)
 *       ─▶ Worker (voice-encoder-worker.js + vendored lamejs, 64 kbps MP3)
 *
 * The MP3 is encoded WHILE the person talks, so Stop hands back a finished
 * file at once on any phone, and what the review player plays is byte for
 * byte what gets uploaded and what "Save a copy" saves. An attached file
 * (a Voice Memos .m4a, a WAV) is decoded by the browser and re-encoded the
 * same way, which also strips whatever metadata the file carried.
 *
 * ⚠️ PREVIEWING THE CLIP NEEDS `blob:` IN EVERY PAGE'S CSP media-src. The
 * review player plays an object URL; a page whose policy says only
 * `media-src 'self' https:` refuses it silently. All ten policies carry it
 * (the nine HTML pages and the /ep### head in functions/_middleware.js).
 */
import { VOICE_MAX_SECONDS, VOICE_FILE_SLACK_SECONDS, bucketPeaks, formatClock } from './voiceMessage.js'

// The ?v= changes whenever the worklet's or the worker's messages change: the
// service worker serves /assets/widgets/* stale-while-revalidate, so a cached
// copy of either can otherwise meet a newer widget bundle.
const WORKLET_URL = '/assets/widgets/voice-capture-worklet.js?v=1'
const WORKER_URL = '/assets/widgets/voice-encoder-worker.js?v=1'

// A three-minute WAV at 48 kHz stereo is 35 MB; anything far past that is not
// a three-minute voice message and would only stall the decode.
const MAX_FILE_BYTES = 60 * 1024 * 1024
// How long Stop waits for the worklet to hand over its last partial batch.
const FLUSH_WAIT_MS = 1500

function AudioContextCtor() {
  return typeof window === 'undefined' ? null : (window.AudioContext || window.webkitAudioContext || null)
}

export function voiceRecordingSupported() {
  return typeof window !== 'undefined'
    && !!window.isSecureContext
    && !!navigator.mediaDevices?.getUserMedia
    && !!AudioContextCtor()
    && typeof AudioWorkletNode !== 'undefined'
    && typeof Worker !== 'undefined'
}

class VoiceError extends Error {
  constructor(message) {
    super(message)
    this.name = 'VoiceError'
    this.friendly = true
  }
}

// The words a person sees when the microphone will not start. getUserMedia's
// errors are DOMException names; anything else gets the general line.
export function friendlyMicError(err) {
  if (err?.friendly) return err.message
  switch (err?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Microphone access was blocked. Allow it for this site in your browser’s settings, or attach an audio file instead.'
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No microphone was found. You can attach an audio file instead.'
    case 'NotReadableError':
    case 'AbortError':
      return 'The microphone is busy in another app. Close that app and try again.'
    default:
      return 'Recording couldn’t start in this browser. You can attach an audio file instead.'
  }
}

function startEncoder(sampleRate) {
  const worker = new Worker(WORKER_URL)
  let settle
  const done = new Promise((resolve, reject) => { settle = { resolve, reject } })
  done.catch(() => {})   // a cancelled recording is nobody's unhandled rejection
  worker.onmessage = (e) => {
    const m = e.data || {}
    if (m.type === 'mp3') {
      settle.resolve(new Blob([m.buffer], { type: 'audio/mpeg' }))
      worker.terminate()
    } else if (m.type === 'error') {
      settle.reject(new VoiceError('Your clip couldn’t be converted to MP3. Try recording again.'))
      worker.terminate()
    }
  }
  worker.onerror = () => {
    settle.reject(new VoiceError('The recorder couldn’t load. Check your connection and try again.'))
    worker.terminate()
  }
  worker.postMessage({ type: 'init', sampleRate })
  return {
    // Transfers the samples' buffer: the caller must not touch it afterwards.
    push(samples) { worker.postMessage({ type: 'pcm', samples }, [samples.buffer]) },
    finish() { worker.postMessage({ type: 'finish' }); return done },
    abort() { worker.terminate(); settle.reject(new VoiceError('cancelled')) },
  }
}

function peakOf(samples) {
  let peak = 0
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] < 0 ? -samples[i] : samples[i]
    if (v > peak) peak = v
  }
  return peak
}

/**
 * Start recording.
 *
 * ⚠️ CALL IT FROM THE CLICK HANDLER ITSELF, NOT AFTER AN AWAIT. iOS lets a
 * page start audio only inside the person's gesture, so the AudioContext is
 * created and resumed before the first await here.
 *
 * Returns { result, stop, cancel }:
 *   result  Promise<{ blob, seconds, peaks }>, settling when the recording
 *           ends: Stop, the limit, the microphone going away (another app, a
 *           locked screen) or cancel(), which rejects it.
 *   stop()  ends the recording and keeps it.
 *   cancel() ends it and throws it away; the microphone is released either way.
 *
 * onProgress({ seconds, level }) fires about twelve times a second.
 */
export async function startVoiceRecording({ maxSeconds = VOICE_MAX_SECONDS, onProgress } = {}) {
  const Ctor = AudioContextCtor()
  if (!voiceRecordingSupported()) throw new VoiceError(friendlyMicError(null))
  const ctx = new Ctor()
  const resumed = ctx.resume ? ctx.resume().catch(() => {}) : Promise.resolve()

  let stream = null
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    })
    await resumed
    if (ctx.state === 'suspended') await ctx.resume()
    await ctx.audioWorklet.addModule(WORKLET_URL)
  } catch (e) {
    stream?.getTracks().forEach(t => t.stop())
    ctx.close().catch(() => {})
    throw e
  }

  const rate = ctx.sampleRate
  const maxSamples = Math.round(maxSeconds * rate)
  const encoder = startEncoder(rate)
  const source = ctx.createMediaStreamSource(stream)
  const node = new AudioWorkletNode(ctx, 'lb-voice-capture', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
  })
  // A worklet is only guaranteed to run when it reaches the destination, so it
  // does, through a gain of zero: nothing is heard, everything is captured.
  const mute = ctx.createGain()
  mute.gain.value = 0
  source.connect(node)
  node.connect(mute)
  mute.connect(ctx.destination)

  let samples = 0
  const levels = []
  let ended = false
  let stopping = null
  let workletFlushed
  const flushed = new Promise(r => { workletFlushed = r })
  let settleResult
  const result = new Promise((resolve, reject) => { settleResult = { resolve, reject } })
  result.catch(() => {})

  function teardown() {
    try { source.disconnect() } catch {}
    try { node.disconnect() } catch {}
    try { mute.disconnect() } catch {}
    stream.getTracks().forEach(t => t.stop())
    ctx.close().catch(() => {})
  }

  function stop() {
    if (stopping) return stopping
    stopping = (async () => {
      try { node.port.postMessage({ type: 'stop' }) } catch {}
      await Promise.race([flushed, new Promise(r => setTimeout(r, FLUSH_WAIT_MS))])
      ended = true
      teardown()
      const blob = await encoder.finish()
      return { blob, seconds: samples / rate, peaks: bucketPeaks(levels) }
    })()
    stopping.then(settleResult.resolve, settleResult.reject)
    return stopping
  }

  function cancel() {
    if (ended) return
    ended = true
    stopping = stopping || Promise.resolve()
    teardown()
    encoder.abort()
    settleResult.reject(new VoiceError('cancelled'))
  }

  node.port.onmessage = (e) => {
    const m = e.data || {}
    if (m.type === 'done') { workletFlushed(); return }
    if (m.type !== 'pcm' || ended || samples >= maxSamples) return
    let chunk = m.samples
    if (samples + chunk.length > maxSamples) chunk = chunk.slice(0, maxSamples - samples)
    samples += chunk.length
    const level = peakOf(chunk)
    levels.push(level)
    encoder.push(chunk)
    try { onProgress?.({ seconds: samples / rate, level }) } catch {}
    if (samples >= maxSamples) stop()
  }

  // The microphone can go away under us: another app takes it, the person
  // locks the screen, Safari interrupts the audio session. Keep what was
  // recorded rather than leaving a recorder that silently stopped hearing.
  stream.getAudioTracks().forEach(t => { t.onended = () => { if (!stopping) stop() } })
  ctx.onstatechange = () => {
    if (!stopping && ctx.state !== 'running') stop()
  }

  return { result, stop, cancel }
}

function decodeAudio(ctx, buffer) {
  return new Promise((resolve, reject) => {
    // Older Safari only has the callback form; newer browsers return a promise.
    const p = ctx.decodeAudioData(buffer, resolve, reject)
    if (p && typeof p.then === 'function') p.then(resolve, reject)
  })
}

/**
 * An attached audio file → the same { blob, seconds, peaks } a recording
 * gives. Refuses anything that is not audio the browser can decode, and
 * anything longer than the limit.
 */
export async function encodeVoiceFile(file, { maxSeconds = VOICE_MAX_SECONDS } = {}) {
  if (!file) throw new VoiceError('No file was chosen.')
  if (file.size > MAX_FILE_BYTES) {
    throw new VoiceError(`That file is too large for a voice message (up to ${formatClock(maxSeconds)}).`)
  }
  const Ctor = AudioContextCtor()
  if (!Ctor || typeof Worker === 'undefined') {
    throw new VoiceError('This browser can’t prepare audio files. Try another browser.')
  }
  const ctx = new Ctor()
  let audio
  try {
    audio = await decodeAudio(ctx, await file.arrayBuffer())
  } catch {
    throw new VoiceError('That file couldn’t be read as audio. Try an MP3, M4A or WAV file.')
  } finally {
    ctx.close().catch(() => {})
  }
  if (audio.duration > maxSeconds + VOICE_FILE_SLACK_SECONDS) {
    throw new VoiceError(`That file runs ${formatClock(audio.duration)}. Voice messages are up to ${formatClock(maxSeconds)}.`)
  }
  if (audio.duration < 1) throw new VoiceError('That file is shorter than a second.')

  const rate = audio.sampleRate
  const n = Math.min(audio.length, Math.round(maxSeconds * rate))
  const mono = new Float32Array(n)
  const channels = audio.numberOfChannels
  for (let c = 0; c < channels; c++) {
    const data = audio.getChannelData(c)
    for (let i = 0; i < n; i++) mono[i] += data[i] / channels
  }
  const BATCH = 4096
  const levels = []
  for (let i = 0; i < n; i += BATCH) levels.push(peakOf(mono.subarray(i, i + BATCH)))

  const encoder = startEncoder(rate)
  const PART = BATCH * 32
  for (let i = 0; i < n; i += PART) encoder.push(mono.slice(i, i + PART))
  const blob = await encoder.finish()
  return { blob, seconds: n / rate, peaks: bucketPeaks(levels) }
}
