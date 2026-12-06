/**
 * Bug-report modal (ported from ReedBTC/mynostr).
 *
 * Credit: the bug-report pipeline (modal → dedicated tag-gated relay →
 * polling watcher → GitHub issues) is inspired by Plebeian Market's
 * widget. https://plebeian.market — see lib/bugReport.js for the note.
 *
 * Single textarea pre-seeded with a brief template, plus auto-injected
 * page URL, browser, screen size, timezone, and build mode (pasted into
 * the body so the user can review/edit before sending — we never scrape
 * anything beyond what's visible there). Image attach (drag/paste/click)
 * uploads via the shared Blossom helper and splices a `[image: <url>]`
 * marker into the body.
 *
 * Close is X-only (no backdrop) — matches LB's modal convention so a
 * misclick can't discard a half-typed report. Escape closes it only while
 * it is untouched (below).
 *
 * Opened from a "Report this" link beside an unexpected error (ported from
 * OnlyBoosts, 2026-12-06; assets/js/bug-link.js, components/ReportLink.jsx)
 * it arrives with `context` ({ message, where }): the error leads, and the
 * site version and the recent site log ride in the context block, every
 * captured string scrubbed of secrets because reports are public. The
 * person still reads and edits all of it, and nothing is sent until they
 * press Send.
 */
import { useEffect, useRef, useState } from 'react'
import { lockBodyScroll, unlockBodyScroll } from '../lib/scrollLock.js'
import { uploadToBlossom } from '../lib/blossom.js'
import { publishBugReport } from '../lib/bugReport.js'
import { scrubForReport } from '../../../assets/js/bug-link.js'

const TEMPLATE = `What went wrong:


Steps to reproduce:
1.
2.
3.

What you expected:


What happened instead:


Anything else (optional):

`

/* Opened from a "Report this" link beside an error: the error leads, so the
   watcher's title (the first line that is not a template header) is the
   error itself, and the one question is optional. */
function errorTemplate({ message, where }) {
  const lines = [`Error shown: ${scrubForReport(message)}`]
  if (where) lines.push(`Where: ${where}`)
  return lines.join('\n') + '\n\nWhat you were doing when it appeared (optional):\n\n'
}

/* The site's recent warnings and errors (assets/js/bug-capture.js, already
   scrubbed; scrubbed again here), newest last, capped so a report stays a
   readable note. */
const LOG_CHARS = 3000
function recentLog() {
  let lines = []
  try { lines = Array.isArray(window.__lbLog) ? window.__lbLog.slice() : [] } catch {}
  if (!lines.length) return ''
  const out = []
  let n = 0
  for (const l of lines.reverse()) {
    const s = scrubForReport(l)
    if (n + s.length > LOG_CHARS) break
    out.unshift(s); n += s.length + 1
  }
  return `Recent site log (UTC, newest last):\n${out.join('\n')}\n`
}

function shortNpub(npub) {
  if (!npub || npub.length < 18) return npub || ''
  return npub.slice(0, 12) + '…' + npub.slice(-6)
}

function buildContextBlock() {
  const lines = []
  // Scrubbed too: a wallet or signer that redirects back can leave a
  // connection string in the query.
  try { lines.push(`Page: ${scrubForReport(window.location.href)}`) } catch {}
  try {
    const { width, height } = window.screen || {}
    if (width && height) lines.push(`Screen: ${width}×${height}, viewport ${window.innerWidth}×${window.innerHeight}`)
  } catch {}
  try { lines.push(`Browser: ${navigator.userAgent}`) } catch {}
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (tz) lines.push(`Timezone: ${tz}`)
  } catch {}
  try { lines.push(`Build: ${import.meta.env.MODE}`) } catch {}
  try { if (window.__lbBuild) lines.push(`Site version: ${window.__lbBuild}`) } catch {}
  if (lines.length === 0) return ''
  const log = recentLog()
  return `\n---\n${lines.join('\n')}\n${log ? '\n' + log : ''}`
}

export default function BugReportModal({ user, context = null, onClose }) {
  const [initial] = useState(() => (context ? errorTemplate(context) : TEMPLATE) + buildContextBlock())
  const [content, setContent] = useState(initial)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [contactNpub, setContactNpub] = useState('')
  const taRef = useRef(null)

  const isLoggedIn = !!user?.pubkey

  /* Scroll-locked like every other modal here (OnlyBoosts' Coordinator check
     of 2026-11-29 found their copy of this form was not). */
  useEffect(() => {
    lockBodyScroll()
    return () => unlockBodyScroll()
  }, [])
  /* Escape closes the form only while it is untouched: the ✕-only rule
     exists so a stray key cannot discard a half-typed report, and an
     untouched one has nothing to lose. Caught in the capture phase and
     stopped there either way, so the screen under the form (the login
     modal, the nav's Explore menu) does not close on the same key. */
  const untouched = content === initial
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      if (untouched && !submitting && !done) onClose?.()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [untouched, submitting, done, onClose])

  async function handleImageFile(file) {
    if (!file || !file.type?.startsWith('image/')) return
    if (uploading) return
    const MAX_BYTES = 25 * 1024 * 1024
    if (file.size > MAX_BYTES) {
      setError('Image too large (max 25 MB).')
      return
    }
    setUploading(true)
    setError('')
    try {
      // ⚠️ A report from an error is signed by a single-use key (see submit),
      // so its screenshot is too: the member's own key here would tie their
      // npub to the report after all, and prompt a signer that may be what
      // broke (the Coordinator's review, 2026-12-06). Logged out, there is no
      // key but a single-use one.
      const url = await uploadToBlossom(file, { throwaway: !!context || !isLoggedIn })
      const ta = taRef.current
      const insert = `\n[image: ${url}]\n`
      if (ta) {
        const start = ta.selectionStart ?? content.length
        const end   = ta.selectionEnd   ?? content.length
        const next  = content.slice(0, start) + insert + content.slice(end)
        setContent(next)
        requestAnimationFrame(() => {
          ta.focus()
          const pos = start + insert.length
          ta.setSelectionRange(pos, pos)
        })
      } else {
        setContent(c => c + insert)
      }
    } catch (e) {
      setError(e?.message || 'Image upload failed.')
    } finally {
      setUploading(false)
    }
  }

  function onPaste(e) {
    const item = [...(e.clipboardData?.items || [])].find(i => i.type?.startsWith('image/'))
    if (!item) return
    const file = item.getAsFile()
    if (file) {
      e.preventDefault()
      handleImageFile(file)
    }
  }

  function onDrop(e) {
    const file = e.dataTransfer?.files?.[0]
    if (file?.type?.startsWith('image/')) {
      e.preventDefault()
      handleImageFile(file)
    }
  }

  async function handleSubmit() {
    if (submitting) return
    if (!content.trim()) {
      setError('Tell us what went wrong before sending.')
      return
    }
    let finalContent = content
    // Logged-out reporters can optionally attribute an npub for follow-up;
    // logged-in reports are already attributed by their signature.
    if (!isLoggedIn) {
      const np = contactNpub.trim()
      if (np) {
        if (!/^npub1[0-9a-z]{58}$/.test(np)) {
          setError('That doesn’t look like an npub — leave it blank or paste a valid npub1…')
          return
        }
        finalContent = `${content}\n\nContact npub (for follow-up): ${np}`
      }
    }
    /* ⚠️ A REPORT FROM AN ERROR IS SENT WITHOUT A SIGNATURE PROMPT (OnlyBoosts,
       2026-11-29): signed by a single-use key, the member's npub named in the
       text instead, labelled as what it is (anyone could type any npub
       there). With a remote signer the prompt lands on a phone right after
       something broke, and the signer may be what broke. The More menu's
       report still signs with the member's own key. */
    const anonymous = !!context && isLoggedIn
    if (anonymous && user?.npub) finalContent = `${finalContent}\n\nLogged in as (not signed): ${user.npub}`
    setSubmitting(true)
    setError('')
    try {
      await publishBugReport(finalContent, { anonymous })
      setDone(true)
    } catch (e) {
      setError(e?.message || 'Couldn\'t send. Try again in a moment.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <>
      {/* 225/226: above the login modal (210), the meetup modals (200/201),
          the boost progress banner (220) and the sticky nav (100), since the
          form now opens on top of whichever screen the error was on; below
          the toasts (230), which may carry the link that opened it. It sat
          at 70/71, under the nav, which covered its ✕ on a phone. */}
      <div className="fixed inset-0 bg-[var(--scrim,rgba(45,32,16,0.62))] z-[225]" aria-hidden="true" />
      <div
        className="fixed inset-0 z-[226] flex items-center justify-center p-4 sm:p-6"
        role="dialog"
        aria-label="Report a bug"
      >
        <div
          className="bg-[var(--modal-bg,#fbf6ea)] border border-[var(--modal-line,#d4c4a0)] rounded-lg w-full max-w-lg flex flex-col max-h-[90vh] shadow-[0_24px_60px_-12px_rgba(11,58,82,0.28)]"
          onDragOver={e => e.preventDefault()}
          onDrop={onDrop}
        >
          <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--modal-line,#d4c4a0)] shrink-0">
            <h2 className="text-base font-semibold text-[var(--ink,#2d2010)] font-[family-name:var(--font-display,'Playfair_Display',Georgia,serif)]">🐛 Report a bug</h2>
            <button
              onClick={onClose}
              disabled={submitting}
              className="text-[var(--muted,#6b5a3e)] hover:text-[var(--ink,#2d2010)] transition-colors text-lg leading-none disabled:opacity-30"
              aria-label="Close"
            >
              ✕
            </button>
          </div>

          {done ? (
            <div className="px-4 py-8 text-center space-y-4">
              <div className="text-3xl">✅</div>
              <p className="text-sm text-[var(--ink,#2d2010)] font-medium">Report sent.</p>
              <p className="text-xs text-[var(--muted,#6b5a3e)] leading-snug">
                Thanks for reporting! It'll be turned into a GitHub issue shortly. If we need
                clarification we'll DM the npub on the report.
              </p>
              <button
                onClick={onClose}
                className="px-4 py-2 rounded-lg bg-[var(--modal-field,#fffdf7)] hover:bg-[var(--modal-inset,#f1e8d2)] text-sm text-[var(--ink,#2d2010)] transition-colors"
              >
                Done
              </button>
            </div>
          ) : (
            <div className="flex flex-col flex-1 min-h-0">
              <div className="px-4 pt-3 pb-2 text-[11px] text-[var(--muted,#6b5a3e)] leading-snug shrink-0 space-y-1">
                <p>
                  Drag, paste, or click to attach a screenshot. Edit anything below before sending. The page URL,
                  browser, screen size, timezone, site version and recent site log are included, with keys and
                  wallet strings removed.
                </p>
                <p className="text-rose-300/90">
                  ⚠️ Don't paste passwords, private keys (nsec…), or API tokens. Reports are public.
                </p>
              </div>

              {isLoggedIn ? (
                <div className="px-4 pb-2 text-[11px] text-[var(--muted,#6b5a3e)] shrink-0">
                  Reporting as <code className="text-[var(--ink,#2d2010)]">{shortNpub(user.npub)}</code>
                  {context ? ', named in the report; no signature needed' : ''}
                </div>
              ) : (
                <div className="px-4 pb-2 shrink-0">
                  <input
                    type="text"
                    value={contactNpub}
                    onChange={e => { setContactNpub(e.target.value); if (error) setError('') }}
                    placeholder="Your npub (optional — so we can follow up)"
                    spellCheck={false}
                    autoComplete="off"
                    className="w-full bg-[var(--modal-field,#fffdf7)] border border-[var(--modal-line,#d4c4a0)] rounded-lg px-3 py-1.5 text-xs text-[var(--ink,#2d2010)] font-mono focus:outline-none focus:border-[var(--brand,#f7931a)] focus:ring-2 focus:ring-[var(--brand-ring,rgba(247,147,26,0.35))] placeholder:text-[var(--muted,#6b5a3e)]"
                  />
                </div>
              )}

              <div className="flex-1 min-h-0 px-4 pb-3 overflow-y-auto">
                <textarea
                  ref={taRef}
                  value={content}
                  onChange={e => setContent(e.target.value)}
                  onPaste={onPaste}
                  rows={14}
                  spellCheck
                  className="w-full bg-[var(--modal-field,#fffdf7)] border border-[var(--modal-line,#d4c4a0)] rounded-lg px-3 py-2 text-xs text-[var(--ink,#2d2010)] font-mono resize-y focus:outline-none focus:border-[var(--brand,#f7931a)] focus:ring-2 focus:ring-[var(--brand-ring,rgba(247,147,26,0.35))]"
                  placeholder="Describe the bug…"
                />
              </div>

              <div className="px-4 py-3 border-t border-[var(--modal-line,#d4c4a0)] shrink-0 flex items-center gap-2 flex-wrap">
                <label className={`text-xs px-2.5 py-1.5 rounded-lg border border-[var(--modal-line,#d4c4a0)] text-[var(--ink,#2d2010)] hover:bg-[var(--modal-inset,#f1e8d2)] cursor-pointer transition-colors ${uploading ? 'opacity-50 pointer-events-none' : ''}`}>
                  {uploading ? 'Uploading…' : '📎 Attach image'}
                  <input
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={e => {
                      const f = e.target.files?.[0]
                      if (f) handleImageFile(f)
                      e.target.value = ''
                    }}
                  />
                </label>
                <div className="flex-1" />
                {error && (
                  <p className="text-[11px] text-[var(--danger,#b3261e)] w-full sm:w-auto sm:max-w-[20rem] order-3 sm:order-2">
                    {error}
                  </p>
                )}
                <button
                  onClick={handleSubmit}
                  disabled={submitting}
                  className="px-4 py-1.5 rounded-lg bg-[var(--brand-dd,#a85500)] hover:bg-[var(--brand-ddd,#8a4500)] disabled:opacity-40 disabled:cursor-not-allowed text-sm font-medium text-white transition-colors order-2 sm:order-3"
                >
                  {submitting ? 'Sending…' : 'Send report'}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </>
  )
}
