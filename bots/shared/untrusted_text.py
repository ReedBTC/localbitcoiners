"""One rule for text a stranger wrote that the show's key will sign.

The Primal worm of 2026-12-09 (PrimalHQ/primal-web-app #253) spread through a
note token like `javascript:...//HTTPs://player.twitch.tv/abc`: a client's
unanchored embed regex took it for a Twitch link and made it an iframe src.
Our notes carry a booster's message, name and more, as typed, under the show's
key, so a payload sent with a boost would be republished by us. This module is
the bots' copy of the rule; the site's show note (login-widget's
buildShowSiteNoteTemplate and /api/sign-boost's validators) applies the same
rule, because that note and the bots' standalone must read alike. Change one
side and change the other; `fixtures/untrusted_text_vectors.json` is the
contract both test against.

The rule, in order:

  1. Line breaks: CR LF, a lone CR, NEL (U+0085), U+2028 and U+2029 become LF.
  2. Invisible and control characters are removed: U+0000-0008, U+000B,
     U+000C, U+000E-001F, U+007F-009F, U+00AD, U+061C, U+180E, U+200B,
     U+200E, U+200F, U+202A-202E, U+2060-2064, U+2066-2069, U+FEFF. TAB and
     LF stay; so do U+200C and U+200D (Persian and joined emoji need them),
     variation selectors and tag characters (flag emoji).
  3. A single-line field (a name) has U+1F4F1 (📱, what the `via` line is
     parsed by) removed and every run of whitespace made one space.
  4. Schemes: scanning left to right, a whole http(s) link (`http://` or
     `https://`, any case, to the next whitespace) is kept as typed; anywhere
     else, a scheme (`[A-Za-z][A-Za-z0-9+.-]*:`) that does not follow one of
     those scheme characters and is followed at once by a character that is
     not whitespace gets one space after its colon unless it is http, https,
     nostr, lightning or bitcoin (any case). `javascript:alert(1)` becomes
     `javascript: alert(1)`, which no linkifier takes for a URL. Measured on
     2026-12-10 over the ledger's 860 messages, this changes none of them.
  5. Leading and trailing whitespace is trimmed.
  6. A single-line field is cut to its limit in code points (never UTF-16
     units) and trimmed again.

The result is a fixed point: sanitizing it again changes nothing, which is
what a validator can check. A length cap on the message is not part of the
rule yet (Reed to decide, 2026-12-10).

Whitespace in steps 3-5 is JavaScript's \\s, spelled out below so the two
sides agree on every character.
"""

import re

JS_SPACE = ('\t\n\x0b\x0c\r \xa0  - '
            '    　﻿')

_LINE_BREAKS = re.compile('\r\n|[\r\x85  ]')
_INVISIBLE = re.compile(
    '[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\xad؜᠎​‎‏'
    '‪-‮⁠-⁤⁦-⁩﻿]+')
_PHONE = '\U0001F4F1'
_SPACE_RUN = re.compile(f'[{JS_SPACE}]+')
_TRIM = re.compile(f'^[{JS_SPACE}]+|[{JS_SPACE}]+$')
_SCHEME_OR_LINK = re.compile(
    f'([Hh][Tt][Tt][Pp][Ss]?://[^{JS_SPACE}]+)'
    f'|(?<![A-Za-z0-9+.\\-])([A-Za-z][A-Za-z0-9+.\\-]*:)(?=[^{JS_SPACE}])')
SAFE_SCHEMES = frozenset({'http', 'https', 'nostr', 'lightning', 'bitcoin'})

SENDER_NAME_CHARS = 40     # the site's SHOW_SENDER_NAME_CHARS
APP_NAME_CHARS = 40
TITLE_CHARS = 200          # the site's MAX_TITLE_LEN


def _neutralise(m):
    link, scheme = m.groups()
    if link or scheme[:-1].lower() in SAFE_SCHEMES:
        return m.group(0)
    return scheme + ' '


def sanitize_untrusted(text, single_line=False, limit=None):
    """Apply the rule above. `single_line` is for names and titles; `limit`
    (code points) only applies to them. None and '' come back as ''."""
    s = str(text or '')
    s = _LINE_BREAKS.sub('\n', s)
    s = _INVISIBLE.sub('', s)
    if single_line:
        s = _SPACE_RUN.sub(' ', s.replace(_PHONE, ''))
    s = _SCHEME_OR_LINK.sub(_neutralise, s)
    s = _TRIM.sub('', s)
    if single_line and limit and len(s) > limit:
        s = _TRIM.sub('', s[:limit])
    return s


def sanitize_name(text):
    """A booster's display name: one line, 40 code points."""
    return sanitize_untrusted(text, single_line=True, limit=SENDER_NAME_CHARS)
