/* The player a boost card shows for a link to an audio file: a voice boost's
 * clip on blossom.primal.net, or any .mp3 / .m4a / … someone pasted.
 *
 * A NEW module on purpose (boosts-thread.js and link-preview.js are shared and
 * cached); link-preview.js#buildMediaEl hands it every link that
 * note-media.js#mediaKindOf calls 'audio'. Built for the hosts reading boosts
 * on the show from a browser tab (Reed, 2026-11-28): one big play button, a
 * seek bar that moves smoothly, the time, and a Save button that downloads
 * the file for Riverside's media board.
 *
 * Things that fail silently if missed:
 *   - Nothing is fetched until the card nears the viewport (metadata only, for
 *     the duration) or until play: a wall of cards is not a wall of downloads.
 *   - One clip plays at a time on the page; starting one pauses the last.
 *   - Save fetches the file into a blob first. The `download` attribute is
 *     ignored cross-origin, and a plain link would open the browser's own
 *     player instead of saving. Primal answers with CORS `*`, so the fetch is
 *     allowed; if it fails anyway the file opens in a new tab.
 *   - A clip that will not load (Primal dropped it, a dead host) turns back
 *     into the plain link the note carried, like a dead image does.
 */

const NS = 'http://www.w3.org/2000/svg'
const ICONS = {
  play: 'M7 4.5v15a1 1 0 0 0 1.52.85l12-7.5a1 1 0 0 0 0-1.7l-12-7.5A1 1 0 0 0 7 4.5Z',
  pause: 'M6.7 4h2.6c.66 0 1.2.54 1.2 1.2v13.6c0 .66-.54 1.2-1.2 1.2H6.7c-.66 0-1.2-.54-1.2-1.2V5.2C5.5 4.54 6.04 4 6.7 4Zm8 0h2.6c.66 0 1.2.54 1.2 1.2v13.6c0 .66-.54 1.2-1.2 1.2h-2.6c-.66 0-1.2-.54-1.2-1.2V5.2c0-.66.54-1.2 1.2-1.2Z',
  mic: 'M12 2a3.5 3.5 0 0 0-3.5 3.5v6a3.5 3.5 0 0 0 7 0v-6A3.5 3.5 0 0 0 12 2ZM6.25 11a.75.75 0 0 0-1.5 0 7.25 7.25 0 0 0 6.5 7.21V21h-2.5a.75.75 0 0 0 0 1.5h6.5a.75.75 0 0 0 0-1.5h-2.5v-2.79a7.25 7.25 0 0 0 6.5-7.21.75.75 0 0 0-1.5 0 5.75 5.75 0 0 1-11.5 0Z',
  save: 'M12 3a1 1 0 0 1 1 1v9.59l3.3-3.3a1 1 0 1 1 1.4 1.42l-5 5a1 1 0 0 1-1.4 0l-5-5a1 1 0 1 1 1.4-1.42l3.3 3.3V4a1 1 0 0 1 1-1ZM5 19a1 1 0 0 1 1 1h12a1 1 0 1 1 2 0 2 2 0 0 1-2 2H6a2 2 0 0 1-2-2 1 1 0 0 1 1-1Z',
}

function icon(name, size) {
  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'currentColor')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(NS, 'path')
  path.setAttribute('d', ICONS[name])
  svg.appendChild(path)
  return svg
}

function clock(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

// "voice-boost-2973aed9.mp3" for a Blossom clip (the hash's head), else the
// file's own name.
export function voiceSaveName(url) {
  let name = ''
  try { name = decodeURIComponent(new URL(url).pathname.split('/').pop() || '') } catch {}
  const m = /^([0-9a-f]{64})(\.[a-z0-9]{2,5})$/i.exec(name)
  if (m) return `voice-boost-${m[1].slice(0, 8)}${m[2].toLowerCase()}`
  return name || 'voice-boost.mp3'
}

let playing = null

// Cards are built off-screen and appended later, so the observer is shared and
// created on first use.
let observer = null
function whenNear(el, fn) {
  if (typeof IntersectionObserver === 'undefined') { fn(); return }
  if (!observer) {
    observer = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue
        observer.unobserve(e.target)
        e.target.__lbNear?.()
      }
    }, { rootMargin: '400px 0px' })
  }
  el.__lbNear = fn
  observer.observe(el)
}

async function saveClip(url, btn) {
  btn.disabled = true
  try {
    const res = await fetch(url, { mode: 'cors' })
    if (!res.ok) throw new Error(String(res.status))
    const blob = await res.blob()
    const href = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = href
    a.download = voiceSaveName(url)
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(href), 60_000)
  } catch {
    window.open(url, '_blank', 'noopener')
  } finally {
    btn.disabled = false
  }
}

export function buildVoicePlayer(url) {
  const box = document.createElement('span')
  box.className = 'voice-clip'

  const audio = document.createElement('audio')
  audio.preload = 'none'
  audio.src = url

  const play = document.createElement('button')
  play.type = 'button'
  play.className = 'vc-play'
  play.setAttribute('aria-label', 'Play voice message')
  play.appendChild(icon('play', 16))

  const main = document.createElement('span')
  main.className = 'vc-main'
  const head = document.createElement('span')
  head.className = 'vc-head'
  const label = document.createElement('span')
  label.className = 'vc-label'
  label.appendChild(icon('mic', 12))
  label.appendChild(document.createTextNode('Voice message'))
  const time = document.createElement('span')
  time.className = 'vc-time'
  head.append(label, time)

  const track = document.createElement('span')
  track.className = 'vc-track'
  const fill = document.createElement('span')
  fill.className = 'vc-fill'
  const seek = document.createElement('input')
  seek.type = 'range'
  seek.className = 'vc-seek'
  seek.min = '0'
  seek.max = '1000'
  seek.step = '1'
  seek.value = '0'
  seek.setAttribute('aria-label', 'Position in the voice message')
  track.append(fill, seek)
  main.append(head, track)

  const save = document.createElement('button')
  save.type = 'button'
  save.className = 'vc-save'
  save.title = 'Save the voice message'
  save.setAttribute('aria-label', 'Save the voice message')
  save.appendChild(icon('save', 16))

  box.append(play, main, save, audio)

  const duration = () => (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0)
  let started = false
  let frame = 0

  function paint() {
    const d = duration()
    const frac = d ? Math.min(1, audio.currentTime / d) : 0
    fill.style.width = `${(frac * 100).toFixed(2)}%`
    if (document.activeElement !== seek) seek.value = String(Math.round(frac * 1000))
    time.textContent = started ? `${clock(audio.currentTime)} / ${d ? clock(d) : '–:––'}` : (d ? clock(d) : '')
  }

  function tick() {
    paint()
    frame = audio.paused ? 0 : requestAnimationFrame(tick)
  }

  function setPlayingFace(on) {
    play.replaceChildren(icon(on ? 'pause' : 'play', 16))
    play.setAttribute('aria-label', on ? 'Pause voice message' : 'Play voice message')
    box.classList.toggle('is-playing', on)
  }

  play.addEventListener('click', () => {
    if (audio.paused) {
      started = true
      audio.play().catch(() => {})
    } else {
      audio.pause()
    }
  })
  audio.addEventListener('play', () => {
    if (playing && playing !== audio) playing.pause()
    playing = audio
    setPlayingFace(true)
    if (!frame) frame = requestAnimationFrame(tick)
  })
  audio.addEventListener('pause', () => {
    if (playing === audio) playing = null
    setPlayingFace(false)
    paint()
  })
  audio.addEventListener('ended', () => {
    audio.currentTime = 0
    started = false
    paint()
  })
  audio.addEventListener('loadedmetadata', paint)
  audio.addEventListener('durationchange', paint)
  audio.addEventListener('error', () => {
    if (playing === audio) playing = null
    const link = document.createElement('a')
    link.href = url
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    link.textContent = url
    box.replaceWith(link)
  })

  seek.addEventListener('input', () => {
    const d = duration()
    if (!d) return
    started = true
    audio.currentTime = (Number(seek.value) / 1000) * d
    paint()
  })

  save.addEventListener('click', () => saveClip(url, save))

  whenNear(box, () => {
    if (audio.readyState > 0) return
    audio.preload = 'metadata'
    audio.load()
  })

  return box
}
