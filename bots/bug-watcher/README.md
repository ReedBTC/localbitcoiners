# Bug-relay watcher (localbitcoiners)

Ported from `ReedBTC/mynostr`'s `scripts/bug-watcher`. Polls
`wss://relay.onlyboosts.social` and `wss://relay.mynostr.app` every 10
minutes for kind-1 events tagged
`["t", "localbitcoiners-alpha"]` and opens one GitHub issue per new
report in **`ReedBTC/localbitcoiners`** (labels `bug` + `from-relay`).

> **Credit:** the architecture (in-app modal → dedicated tag-gated relay
> → poller → GitHub issues, no backend) is inspired by
> [Plebeian Market](https://plebeian.market)'s bug-report tooling.

## How it fits together

- **Website side** (already shipped): the "Report a bug" item in the
  More ▾ dropdown opens a modal that signs a kind-1 note tagged
  `['t','localbitcoiners-alpha']` + `['client','localbitcoiners']` and
  publishes it to the bug relays. See `login-widget/src/lib/bugReport.js`.
- **Relays** (PREREQUISITE): each relay's strfry write-policy must accept
  the literal tag `localbitcoiners-alpha` with `client=localbitcoiners`.
  `relay.onlyboosts.social` took over the relay half of `relay.mynostr.app`
  on 2026-12-13 (its policy is OnlyBoosts' `relay/policy/policy.py`); both
  are read until the old one is retired.
- **This watcher** (server side): turns those relay events into issues.
  Every event is verified (id and signature) before the two relays'
  answers are deduped by id, so a forged copy on one relay cannot hide
  the genuine report on the other; one relay down is a warning, both
  down fails the run.

## Config

All site-specific values are in the `CONFIG` object at the top of
`watcher.js`: `relays`, `tag` (`localbitcoiners-alpha`), `repo`
(`ReedBTC/localbitcoiners`), `labels`. Nothing else needs editing.

## Requirements

- `node` (any recent LTS) with **`nostr-tools`** resolvable from this
  folder (the only npm dep). e.g. `npm i nostr-tools` in the repo root,
  or point `NODE_PATH` at an existing install.
- The `gh` CLI authenticated with write access to `ReedBTC/localbitcoiners`.

## Install (Ubuntu, user-mode systemd)

```bash
# Adjust the WorkingDirectory/ExecStart paths in the .service file first
# to wherever this repo lives on the server.
mkdir -p ~/.config/systemd/user
cp bots/bug-watcher/systemd/localbitcoiners-bug-watcher.service ~/.config/systemd/user/
cp bots/bug-watcher/systemd/localbitcoiners-bug-watcher.timer   ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now localbitcoiners-bug-watcher.timer
loginctl enable-linger "$USER"   # keep the timer alive without a GUI session
```

## First run (seeding)

On the very first run `state/seen.json` doesn't exist: the watcher
fetches the last 30 days of tagged events, marks them all as
already-handled, and exits **without** creating issues — so existing
test reports don't backfill as fresh issues. `state/` is gitignored.

## Verify / manual one-shot

```bash
systemctl --user list-timers | grep localbitcoiners
journalctl --user -u localbitcoiners-bug-watcher -f
systemctl --user start localbitcoiners-bug-watcher.service   # run now
```
