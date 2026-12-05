# OnlyBoosts Boost Bot Engine (Vendored)

`coverage.py` and `boostagram.py` are byte-for-byte copies of
`bots/boostbot/coverage.py` and `bots/boostbot/boostagram.py` from the
OnlyBoosts repository at the commit named in `PIN`. They are not edited here.

They are loaded by `bots/shared/ob_engine.py`, never imported by name (the
names `coverage` and `boostagram` would collide with other packages).

To move the pin: copy both files from the new commit, write the new commit
hash to `PIN`, and run `python3 bots/shared/test_ob_engine.py`. The drift test
compares these copies with `git show <PIN>:bots/boostbot/<file>` in
`~/onlyboosts` and is skipped where that repository is absent.
