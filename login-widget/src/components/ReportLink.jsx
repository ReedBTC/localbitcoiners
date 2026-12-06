/**
 * "Report this" beside an error the site did not expect (ported from
 * OnlyBoosts, 2026-12-06). The rule for which errors qualify and the label
 * are the site's own (assets/js/bug-link.js), so a link in the widget and
 * one on a page are one thing; the look is `.lb-report` in styles.css.
 *
 * A click asks index.jsx's bug-report host to open the form with the error
 * filled in (the `lb:bug-report` event), so this needs no import from
 * index.jsx. The form has its own React root, which a crash elsewhere in
 * the widget does not take down. Nothing is sent from here: the form opens,
 * and the person reads, edits and sends it, or closes it.
 *
 * The inline styles are the belt to styles.css's braces: the widget runs
 * without Tailwind's preflight, and a bare <button> otherwise wears the
 * browser's chrome.
 */
import { isReportable, REPORT_LABEL } from '../../../assets/js/bug-link.js'

const BELT = {
  appearance: 'none', background: 'none', border: 0, padding: 0,
  color: 'inherit', fontFamily: 'inherit', cursor: 'pointer', textDecoration: 'underline',
}

export function openReport(message, where = '') {
  try { window.dispatchEvent(new CustomEvent('lb:bug-report', { detail: { message: String(message ?? ''), where } })) } catch {}
}

export default function ReportLink({ message, where = '' }) {
  if (!isReportable(message)) return null
  return (
    <button type="button" className="lb-report" style={BELT} onClick={() => openReport(message, where)}>
      {REPORT_LABEL}
    </button>
  )
}
