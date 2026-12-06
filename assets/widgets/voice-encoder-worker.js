/* The voice-message recorder's encoder (lib/voiceRecorder.js in the login
 * widget starts it as a dedicated Worker).
 *
 * It turns mono Float32 samples into a 64 kbps mono MP3 while the person is
 * still talking, so the clip is ready the moment they press Stop however slow
 * the phone is, and the page's own thread never carries the encode. An
 * attached file goes through the same path after the page has decoded it.
 *
 * Protocol (kept small and stable: a cached copy of this file can meet a
 * newer widget bundle; the URL carries a ?v= that changes when it does):
 *   page → worker  { type: 'init', sampleRate }       once, first
 *   page → worker  { type: 'pcm', samples }            Float32Array, mono
 *   page → worker  { type: 'finish' }                  last
 *   worker → page  { type: 'mp3', buffer }             the whole file
 *   worker → page  { type: 'error', message }
 */

importScripts('/assets/widgets/lamejs.js')

const KBPS = 64
// The rates an MP3 can carry. A microphone running at anything else (96 kHz
// interfaces exist) is resampled to 48 kHz.
const MP3_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000]

let encoder = null
let inRate = 0
let outRate = 0
let chunks = []
// Linear-resampler state carried across batches: the position of the next
// output sample in input-sample units, and the batch's last input sample.
let pos = 0
let prev = 0

function toInt16(f32) {
  const out = new Int16Array(f32.length)
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]))
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff
  }
  return out
}

function resample(input) {
  if (inRate === outRate) return input
  const step = inRate / outRate
  const out = []
  // Index -1 is the previous batch's last sample, so interpolation is
  // continuous across the batch boundary.
  while (pos < input.length - 1) {
    const i = Math.floor(pos)
    const frac = pos - i
    const a = i < 0 ? prev : input[i]
    const b = input[i + 1]
    out.push(a + (b - a) * frac)
    pos += step
  }
  pos -= input.length
  prev = input[input.length - 1]
  return Float32Array.from(out)
}

function push(bytes) {
  if (bytes && bytes.length) chunks.push(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length).slice())
}

self.onmessage = (e) => {
  const msg = e.data || {}
  try {
    if (msg.type === 'init') {
      inRate = Math.round(Number(msg.sampleRate) || 48000)
      outRate = MP3_RATES.includes(inRate) ? inRate : 48000
      encoder = new lamejs.Mp3Encoder(1, outRate, KBPS)
      chunks = []
      pos = 0
      prev = 0
    } else if (msg.type === 'pcm') {
      if (!encoder) throw new Error('encoder not started')
      const samples = resample(msg.samples)
      if (samples.length) push(encoder.encodeBuffer(toInt16(samples)))
    } else if (msg.type === 'finish') {
      if (!encoder) throw new Error('encoder not started')
      push(encoder.flush())
      const total = chunks.reduce((n, c) => n + c.length, 0)
      const out = new Uint8Array(total)
      let at = 0
      for (const c of chunks) { out.set(c, at); at += c.length }
      chunks = []
      encoder = null
      self.postMessage({ type: 'mp3', buffer: out.buffer }, [out.buffer])
    }
  } catch (err) {
    self.postMessage({ type: 'error', message: String((err && err.message) || err) })
  }
}
