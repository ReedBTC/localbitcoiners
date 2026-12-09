/**
 * SongChoice — "the episode or the song" at the top of the episode boost form.
 *
 * Reed, 2026-12-09: "since not many people come to our site to listen … in the
 * boost modal we just ask them if they want to boost the episode (normal
 * episode splits) or the song (the value time split for the song)." So the
 * player is never read: the booster picks. Shown only when the episode's value
 * block has a window naming a song (`/api/song`); the episode is the default.
 *
 * A song whose value block could not be read (its feed down, Podcast Index
 * silent) is shown and cannot be picked, with the reason, rather than hidden:
 * the booster can see there is a song and that the episode still works.
 */

function clock(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}

function pctText(n) {
  const v = Number(n)
  return Number.isInteger(v) ? String(v) : v.toFixed(1).replace(/\.0$/, '')
}

const ON = 'bg-[var(--brand-tint,rgba(247,147,26,0.14))] border-[var(--brand,#f7931a)] text-[var(--brand-dd,#a85500)] font-semibold'
const OFF = 'bg-[var(--modal-field,#fffdf7)] border-[var(--modal-line,#d4c4a0)] text-[var(--muted,#6b5a3e)] hover:text-[var(--ink,#2d2010)] hover:border-[var(--brand,#f7931a)]'

export default function SongChoice({ songs, pick, onPick, disabled = false }) {
  if (!Array.isArray(songs) || songs.length === 0) return null
  const chosen = pick ? songs.find((s) => s.itemGuid === pick) : null
  const unreadable = songs.filter((s) => !s.value)

  let detail
  if (chosen) {
    const name = chosen.title ? `“${chosen.title}”` : 'The song'
    const by = chosen.artist ? ` by ${chosen.artist}` : ''
    const showPct = 100 - Number(chosen.pct)
    detail = `${name}${by}, played at ${clock(chosen.start)}. ${pctText(chosen.pct)}% goes to the artist`
      + (showPct > 0 ? ` and ${pctText(showPct)}% to the show, as the episode's feed sets it.` : ', as the episode\'s feed sets it.')
  } else {
    detail = 'Pays the episode\'s normal splits.'
  }

  return (
    <div>
      <label className="block text-xs text-[var(--muted,#6b5a3e)] mb-1.5">What to boost</label>
      <div className="flex flex-wrap gap-2 text-xs" role="radiogroup" aria-label="What to boost">
        <button
          type="button"
          role="radio"
          aria-checked={!chosen}
          disabled={disabled}
          onClick={() => onPick('')}
          className={`flex-1 min-w-[8rem] py-3 px-3 rounded-md border transition-colors ${!chosen ? ON : OFF}`}
        >
          The episode
        </button>
        {songs.map((s) => (
          <button
            key={s.itemGuid}
            type="button"
            role="radio"
            aria-checked={pick === s.itemGuid}
            disabled={disabled || !s.value}
            onClick={() => onPick(s.itemGuid)}
            className={`flex-1 min-w-[8rem] py-3 px-3 rounded-md border transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${pick === s.itemGuid ? ON : OFF}`}
          >
            <span className="block truncate">♪ {s.title || 'The song'}</span>
          </button>
        ))}
      </div>
      <p className="mt-1.5 text-[10px] text-[var(--muted,#6b5a3e)] leading-snug">{detail}</p>
      {unreadable.length > 0 && (
        <p className="mt-1 text-[10px] text-[var(--muted,#6b5a3e)] leading-snug">
          {unreadable.length === 1 ? 'The song’s payment details couldn’t be read right now, so it can’t be boosted.' : 'Some songs’ payment details couldn’t be read right now, so they can’t be boosted.'}
          {' '}The episode can.
        </p>
      )}
    </div>
  )
}
