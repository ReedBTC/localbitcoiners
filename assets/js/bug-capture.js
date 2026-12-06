/* The recent site log a bug report carries. Ported from OnlyBoosts (their
 * 03b4b713 / 6ac384da of 2026-11-29; Reed's ask there: a report should
 * capture what the browser and the console can tell us, without the person
 * having to) on 2026-12-06. Loaded on every page by nav.js, as early as it
 * can be.
 *
 * WHAT IS KEPT, AND WHY ONLY THAT: the site's OWN warnings and errors (the
 * lines its code tags `[lb] …`, `[lb-boost] …`, `[lb-webln] …`,
 * `[feeds] …`), every uncaught error and unhandled rejection, the last
 * LOG_MAX of them, each scrubbed by bug-link.js's `scrubForReport` and cut
 * to LINE_MAX characters. Third-party libraries' logging is left out on
 * purpose: the wallet and signer libraries are the code most likely to
 * print something secret, and the site's own lines are the ones a fix
 * needs. The buffer is `window.__lbLog`, which the widget's report form
 * reads; it never leaves the browser except inside a report the person
 * sends.
 *
 * THE SITE VERSION is the service worker's VERSION (sw.js), read off the
 * names of the caches it keeps (`lb-v112-static`, …), into
 * `window.__lbBuild`. That is the version whose cached assets this page is
 * running, which is the number a report needs; this site stamps no version
 * into asset URLs. It is read at load and again once a worker is active,
 * so a first visit has the line too unless the form opens before then.
 *
 * ⚠️ WRAPPING console.warn AND console.error MOVES THEIR SOURCE LINK. In the
 * DevTools console a site warning now names this file as its origin; the
 * caller is one click away in the message's expandable stack trace. That
 * is the cost of reading the console at all, and console.log is not
 * wrapped.
 */
import { scrubForReport } from './bug-link.js'

const LOG_MAX = 30
const LINE_MAX = 300

/* Bounded but NOT cut to the line's length here: record() scrubs first and
   cuts after, or a key under an unlabelled field could be cut below the
   scrub's 64 digits and pass (OnlyBoosts' Coordinator check, 2026-11-29). */
function argText(a) {
  if (a instanceof Error) return `${a.name}: ${a.message}`
  if (typeof a === 'string') return a
  try { return JSON.stringify(a)?.slice(0, 4000) ?? String(a) } catch { return String(a) }
}

function record(level, text) {
  const log = window.__lbLog
  const line = `${new Date().toISOString().slice(11, 19)} ${level} ${scrubForReport(text).replace(/\s+/g, ' ').slice(0, LINE_MAX)}`
  log.push(line)
  if (log.length > LOG_MAX) log.splice(0, log.length - LOG_MAX)
}

function readVersion() {
  try {
    const c = globalThis.caches
    if (!c || typeof c.keys !== 'function') return
    c.keys().then((keys) => {
      const seen = new Set()
      for (const k of keys || []) {
        const m = /^(lb-v(\d+))-/.exec(String(k))
        if (m) seen.add(m[1])
      }
      const num = (v) => Number(v.slice(4)) || 0
      if (seen.size) window.__lbBuild = [...seen].sort((a, b) => num(b) - num(a)).join(', ')
    }).catch(() => {})
  } catch {}
}

if (!window.__lbLog) {
  window.__lbLog = []
  window.__lbBuild = ''
  readVersion()
  // A first visit has no caches until the worker installs; read again once
  // one is active.
  try { navigator.serviceWorker?.ready?.then(readVersion).catch(() => {}) } catch {}
  for (const level of ['warn', 'error']) {
    const orig = console[level]
    if (typeof orig !== 'function') continue
    console[level] = function (...args) {
      try { if (typeof args[0] === 'string' && /^\[[\w:.\/-]+\]/.test(args[0])) record(level, args.map(argText).join(' ')) } catch {}
      return orig.apply(this, args)
    }
  }
  window.addEventListener('error', (e) => {
    try {
      const where = e.filename ? ` (${String(e.filename).replace(location.origin, '')}:${e.lineno})` : ''
      record('uncaught', `${e.message || argText(e.error)}${where}`)
    } catch {}
  })
  window.addEventListener('unhandledrejection', (e) => {
    try { record('unhandled', argText(e.reason)) } catch {}
  })
}
