/* Stats page — "Biggest Boosts" feed.
 *
 * Fetches the boost wall (same fetch + render path as /boosts.html and the
 * episode pages) and renders the biggest boosts largest-first: the top
 * TOP_MONTH of the last MONTH_WINDOW_DAYS days (33, not 30 — see the range
 * comment below), or the top TOP_ALL of all time. Replies to those boosts
 * are not shown. The sat amount is the wall record's. Since 2026-12-05 this
 * includes the boosts with no note on Nostr (ledger cards), which had their
 * own "Biggest Pre-Nostr Boosts" section before.
 *
 * Hooks the shared boost-actions module in so every card gets the same
 * Reply/Repost/Like/Zap bar /boosts.html shows.
 */
import {
  fetchBoostThread,
  renderNoteCard,
  getBoostMeta,
} from '/assets/js/boosts-thread.js'
import { boostSatsOf, boostTimeOf } from '/assets/js/boost-record.js'
import { configureBoostActions } from '/assets/js/boost-actions.js'

// How many notes each range shows: five either way. No sat floor, so a
// quiet month still has a top five.
const TOP_MONTH = 5
const TOP_ALL = 5

// 1M / All. The show reads the last month's biggest boosts off the air, so
// that is the default; All is a click away. Applied on the note's
// created_at, which is when the bot published the boost.
//
// The 1M window is deliberately 33 days, not 30 — an easter egg (33 sats,
// 33/33/34 split, 33-day feature life). Do not "fix" it to 30. The subline
// states the real 33 days (Reed's call, 2026-09-01); the range pill's own
// label and tooltip still read "Last 30 days", which is the pill's shorthand
// for the 1M bucket and is intentionally left alone. This applies only to
// this section; every other 1M on the site is 30 days.
const RANGES = [['1m', '1M', 'Last 30 days'], ['all', 'All', 'All time']]
const MONTH_WINDOW_DAYS = 33
let range = '1m'
function topN() { return range === '1m' ? TOP_MONTH : TOP_ALL }
function rangeStart() { return range === '1m' ? Date.now() / 1000 - MONTH_WINDOW_DAYS * 86400 : -Infinity }

function mountRangeControl(onPick) {
  const host = document.querySelector('[data-boosts-controls]')
  if (!host) return
  host.innerHTML = ''
  const wrap = document.createElement('div')
  wrap.className = 'pcast-range'
  wrap.setAttribute('role', 'group')
  wrap.setAttribute('aria-label', 'Time range')
  const btns = RANGES.map(([key, label, title]) => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'pcast-range-btn'
    btn.textContent = label
    btn.title = title
    btn.addEventListener('click', () => { setActive(key); onPick(key) })
    wrap.appendChild(btn)
    return btn
  })
  function setActive(key) {
    btns.forEach((el, i) => {
      const on = RANGES[i][0] === key
      el.classList.toggle('is-active', on)
      el.setAttribute('aria-pressed', on ? 'true' : 'false')
    })
  }
  setActive(range)
  host.appendChild(wrap)
}

function updateSub() {
  const sub = document.querySelector('[data-boosts-sub]')
  if (!sub) return
  sub.textContent = range === '1m'
    ? 'The ' + TOP_MONTH + ' biggest boosts of the last ' + MONTH_WINDOW_DAYS + ' days'
    : 'The ' + TOP_ALL + ' biggest boosts of all time'
}

;(async function init() {
  const container = document.querySelector('[data-stats-boosts]')
  if (!container) return

  const result = await fetchBoostThread().catch((e) => {
    console.warn('[stats-boosts] thread fetch failed', e)
    return null
  })

  if (!result || result.error || !result.rootEvent) {
    container.innerHTML =
      '<p class="stats-error">Couldn\'t load boosts right now — try again later.</p>'
    return
  }

  // Register the action bar BEFORE the first paint so every card we
  // render below picks it up (same ordering ep-boosts.js relies on).
  configureBoostActions({
    rootEvent: result.rootEvent,
    childrenOf: result.childrenOf,
    rerender: () => repaint(result.rootEvent, result.childrenOf, container),
  })
  mountRangeControl((key) => {
    range = key
    repaint(result.rootEvent, result.childrenOf, container)
  })
  repaint(result.rootEvent, result.childrenOf, container)
})().catch((err) => {
  console.error('[stats-boosts] init failed', err)
})

// Sats off the wall record first, else parsed from the bot note's "💰 N
// sats" line (a megathread note without a record). Non-boost notes
// (human replies posted straight to the root) have neither and resolve to
// 0, so they fall below the threshold. The card may show the booster's own
// note, which carries no amount; never read the shown note's text.
function boostSats(ev) { return boostSatsOf(ev, getBoostMeta(ev.id)) }
function boostTime(ev) { return boostTimeOf(ev, getBoostMeta(ev.id)) }

function repaint(rootEvent, childrenOf, container) {
  updateSub()
  const start = rangeStart()
  const anchors = (childrenOf.get(rootEvent.id) || [])
    .filter((ev) => {
      if (boostTime(ev) < start) return false
      return boostSats(ev) > 0   // boosts only; human replies carry no sats
    })
    .sort((a, b) => (boostSats(b) - boostSats(a)) || (boostTime(b) - boostTime(a)))
    .slice(0, topN())

  container.innerHTML = ''
  if (!anchors.length) {
    container.innerHTML = '<p class="stats-error">' + (range === '1m'
      ? 'No boosts in the last 30 days.'
      : 'No boosts yet.') + '</p>'
    return
  }

  // Anchors render largest-first as cards.
  const ul = document.createElement('ul')
  ul.className = 'note-list'
  for (const ev of anchors) {
    const li = document.createElement('li')
    li.appendChild(renderNoteCard(ev))
    ul.appendChild(li)
  }
  container.appendChild(ul)
}
