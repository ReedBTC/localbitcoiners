/* The voice-message recorder's capture stage (lib/voiceRecorder.js in the
 * login widget loads it with audioWorklet.addModule).
 *
 * It runs on the audio thread, so a busy page can delay what it posts but can
 * never make it drop samples, which is the reason it is a worklet rather than
 * a ScriptProcessorNode. It does one thing: mix the microphone down to mono
 * and hand the samples to the page in batches of BATCH frames, transferring
 * each buffer rather than copying it. Encoding happens in
 * voice-encoder-worker.js; nothing heavy may run here.
 *
 * Messages from the page: { type: 'stop' } posts what is left in the batch,
 * then { type: 'done' }, and the processor ends.
 */

const BATCH = 4096

class LbVoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.buf = new Float32Array(BATCH)
    this.len = 0
    this.stopped = false
    this.port.onmessage = (e) => {
      if (e.data && e.data.type === 'stop' && !this.stopped) {
        this.stopped = true
        this.flush()
        this.port.postMessage({ type: 'done' })
      }
    }
  }

  flush() {
    if (!this.len) return
    const out = this.buf.slice(0, this.len)
    this.port.postMessage({ type: 'pcm', samples: out }, [out.buffer])
    this.len = 0
  }

  process(inputs) {
    if (this.stopped) return false
    const input = inputs[0]
    if (!input || !input.length) return true
    const channels = input.length
    const frames = input[0].length
    for (let i = 0; i < frames; i++) {
      let s = 0
      for (let c = 0; c < channels; c++) s += input[c][i]
      this.buf[this.len++] = s / channels
      if (this.len === BATCH) {
        this.port.postMessage({ type: 'pcm', samples: this.buf }, [this.buf.buffer])
        this.buf = new Float32Array(BATCH)
        this.len = 0
      }
    }
    return true
  }
}

registerProcessor('lb-voice-capture', LbVoiceCapture)
