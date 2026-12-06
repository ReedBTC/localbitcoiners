#!/usr/bin/env python3
"""Offline test for nostrify_mentions, the rewrite of a booster's bare
npub1... / nevent1... / naddr1... into a nostr: URI on the note's 💬 line.

It pins the two things that fail silently:

  1. NOTHING INSIDE A LINK IS REWRITTEN. `https://nostr.band/?q=npub1...`
     came out `?q=nostr:npub1...` and `https://njump.me/nevent1...` as
     `.../nostr:nevent1...` until 2026-12-06: the booster's link broken in the
     show's own note.
  2. THE NPUB RULE IS THE SITE'S. The site-signed show note and the bots'
     standalone must read alike, and the site's `normaliseNpubs`
     (assets/js/mention-search.js) is the other copy of this rule. Every npub
     row below was checked against that function at voice-boosts 56cc61e; a
     row that has to change here has to change there.

No network. Run it from anywhere:

    python3 bots/shared/test_mentions.py
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import boost_formatter as bf  # noqa: E402

FAILURES = []

A = bf.hex_to_npub("01" * 32)
B = bf.hex_to_npub("ab" * 32)
URI_A = "nostr:" + A
URI_B = "nostr:" + B
# Shaped like an npub, wrong checksum.
BAD = A[:-1] + ("q" if A[-1] != "q" else "p")
# Not real events; nevent / naddr are matched by shape alone.
NEVENT = "nevent1qqsw3t8xq7zf0hd4l6u5pvq9c2x7gkd0an6j2tm4rehw8y3fs5xdcgpz3mhxue"
NADDR = "naddr1qvzqqqr4gupzpsesv9ek2um5wahhg6twvuhxxmmdqqxnzde3xqmnqvfsxgmr2de"


def check(label, cond):
    print(f"  {'ok  ' if cond else 'FAIL'}  {label}")
    if not cond:
        FAILURES.append(label)


def same(label, text, want):
    got = bf.nostrify_mentions(text)
    check(label, got == want)
    if got != want:
        print(f"        in   {text!r}\n        want {want!r}\n        got  {got!r}")


def kept(label, text):
    same(label, text, text)


def test_links_are_left_as_typed():
    print("nothing inside a link is rewritten")
    kept("an npub in a link's query", f"see https://nostr.band/?q={A}")
    kept("an npub in a link's fragment", f"https://x.com/#{A}")
    kept("an npub in a link's path", f"https://njump.me/{A}")
    kept("an @npub after a link's =", f"see https://x.com/?a=1&p=@{A} ok")
    kept("a nostr: URI in a link's path", f"https://njump.me/{URI_A}")
    kept("an nevent in a link's path", f"https://njump.me/{NEVENT}")
    kept("an naddr in a link's path", f"read https://mynostr.app/{NADDR} tonight")
    kept("HTTP:// in capitals is a link too", f"HTTP://X.COM/?q={A}")
    kept("a link glued to the word before it is a link from its h", f"foohttps://x.com/{A}")
    same("the same npub beside the link is still a mention",
         f"https://x.com/?q={A} and {A}", f"https://x.com/?q={A} and {URI_A}")
    same("an nevent beside the link is still rewritten",
         f"https://njump.me/{NEVENT} {NEVENT}", f"https://njump.me/{NEVENT} nostr:{NEVENT}")
    same("a link ends at the newline",
         f"https://x.com/{A}\n{A}", f"https://x.com/{A}\n{URI_A}")
    # JavaScript's \s takes U+FEFF and not \x1f; Python's is the other way round.
    same("U+FEFF ends a link, as on the site",
         f"https://x.com/﻿{A}", f"https://x.com/﻿{URI_A}")
    kept("\\x1f does not end a link, as on the site", f"https://x.com/\x1f{A}")


def test_npub_lead():
    print("an npub is a mention only where one may stand")
    same("at the start", A, URI_A)
    same("after a space", f"see {A}", f"see {URI_A}")
    same("the @ is dropped", f"see @{A}", f"see {URI_A}")
    same("after a newline", f"thanks\n{A}", f"thanks\n{URI_A}")
    for lead in "([{\"'“‘,;!—–":
        same(f"after {lead!r}", f"x{lead}{A}", f"x{lead}{URI_A}")
    for lead in "./=#?&:@_-*”’)":
        kept(f"not after {lead!r}", f"x{lead}{A}")
    kept("not after a letter", f"reed{A}")
    kept("a link without its scheme", f"nostr.band/?q={A}")
    kept("a profile path without its scheme", f"primal.net/p/{A}")
    kept("an address-shaped reed@npub", f"reed@{A}")
    kept("an existing nostr: URI", f"see {URI_A}")
    same("two in a row", f"{A} {B}", f"{URI_A} {URI_B}")
    same("in brackets", f"({A})", f"({URI_A})")
    same("before a full stop", f"thanks {A}.", f"thanks {URI_A}.")


def test_npub_must_be_one():
    print("a string that begins npub1 is not always an npub")
    kept("a wrong checksum", f"see {BAD}")
    kept("a wrong checksum after @", f"see @{BAD}")
    kept("cut short", f"see {A[:-3]}")
    kept("one character too many", f"see {A}q")
    kept("followed by a letter outside the alphabet", f"see {A}b")
    kept("followed by a digit outside the alphabet", f"see {A}1")
    kept("followed by an underscore", f"see {A}_x")
    kept("followed by an accented letter", f"see {A}é")
    kept("the bare prefix", "my npub1 is on my profile")
    same("capitals are matched and emitted as typed", f"see {A.upper()}", f"see nostr:{A.upper()}")
    mixed = A[:10].upper() + A[10:]
    same("mixed case too, as on the site", f"see {mixed}", f"see nostr:{mixed}")


def test_events_outside_links():
    print("nevent / naddr keep the older rule outside links")
    same("a bare nevent", f"look {NEVENT}", f"look nostr:{NEVENT}")
    same("an @naddr", f"@{NADDR}", f"nostr:{NADDR}")
    kept("already nostr:", f"look nostr:{NEVENT} and nostr:{NADDR}")
    kept("glued to a word", f"x{NEVENT}")
    same("with an npub in the same message",
         f"{A} wrote {NADDR}", f"{URI_A} wrote nostr:{NADDR}")
    check("empty and None pass through",
          bf.nostrify_mentions("") == "" and bf.nostrify_mentions(None) is None)


def test_note_line():
    print("the note's 💬 line")
    info = {"message": f"see https://nostr.band/?q={A} from {A}", "total_sats": 2100,
            "app_name": "Fountain", "sender_npub": None, "sender_name": "tester",
            "source": "fountain_boost", "guests": [], "legs_failed": 0,
            "episode_number": "038", "episode_title": "Local Bitcoiners • Ep. 038",
            "episode_url": "https://localbitcoiners.com/ep038"}
    note = bf.format_note_from_info(info)
    check("the link is as typed and the mention beside it is a URI",
          f"💬 see https://nostr.band/?q={A} from {URI_A}" in note.split("\n"))


def main():
    for t in (test_links_are_left_as_typed, test_npub_lead, test_npub_must_be_one,
              test_events_outside_links, test_note_line):
        t()
        print()
    if FAILURES:
        print(f"{len(FAILURES)} FAILURE(S):")
        for f in FAILURES:
            print(f"  - {f}")
        return 1
    print("all mention checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
