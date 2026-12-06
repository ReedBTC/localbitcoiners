# Local Bitcoiners — Nostr Bots

Automated Nostr publishing bots that monitor Lightning payments to the Local
Bitcoiners podcast (and localbitcoiners.com) via [Alby Hub], then publish
formatted kind-1 notes to Nostr crediting the senders.

[Alby Hub]: https://albyhub.com

## What's here

| Bot | Purpose | Schedule |
|---|---|---|
| `boost-publisher/` | Posts a show note for every incoming boost (Fountain BOLT11, keysend, website V4V 2.0, Castamatic and others), with NIP-73 tags only when no other note of the boost is on Nostr, and keeps the boost wall file | every 10 min |
| `clips-publisher/` | Publishes a daily episode clip pulled from `data/clips.csv` | weekdays, 1 PM ET |
| `boost-leaders/` | Leaderboard: who has boosted the most distinct episodes | manual |
| `top-boosts/` | Leaderboard: biggest single boosts of all time | manual |
| `weekly-recap/` | Leaderboard: most-sat episodes (a.k.a. "episodesats") | manual |
| `profiles/` | Resolves a kind-0 for every npub the site displays into `data/profiles.json` | daily, 09:45 UTC |

The three leaderboards are typically fired together via `run-leaderboards.sh`
about an hour before the weekly Local Bitcoiners recording.

## Architecture

```
bots/
├── shared/
│   ├── nostr_utils.py         # bech32, NIP-01 signing, relay publish, follow lists
│   ├── boost_formatter.py     # the classifier — turns an Alby tx into a typed boost
│   ├── seed_episode_ids.py    # one-time bootstrap for the episode-id cache
│   └── ob_boostbot/           # OnlyBoosts' decision engine, vendored at a pinned commit
├── boost-publisher/           # one bot per directory
│   ├── local_bitcoiners_boostbot.py   # the live boost bot (since 2026-12-05)
│   ├── local_bitcoiners_boosts.py     # the publisher it replaced, kept as the rollback
│   ├── boost_wall.py                  # the boost wall's record shape and save path
│   └── build_boost_wall.py            # the daily rebuild
├── boost-leaders/
├── top-boosts/
├── profiles/                  # read-only: caches kind-0s, publishes nothing
├── ...
└── run-leaderboards.sh        # fires all three leaderboards in sequence
```

Every bot:

1. Pages through Alby Hub's `/api/transactions` since its last-processed
   timestamp.
2. Hands each tx to `classify_lb_tx()`, which figures out what kind of
   boost/donation it is and pulls in the metadata (Fountain message, sender
   npub from V4V 2.0 kind-30078 events, Podcast Index episode title, etc).
3. Formats a kind-1 note and publishes it via `publish_to_nostr()`.
4. Saves its progress to a per-bot state file (`state.json` or
   `last_seen.txt` next to the script — gitignored).

State files are intentionally per-bot rather than centralized so each bot's
incremental progress is independent.

## Setup

The bots assume:

- Python 3.10+
- `requests`, `websocket-client`, `pynostr`, `bech32` (`pip install ...`)
- An Alby Hub instance reachable on the LAN with an app token
- A `~/.config/nostr-bots/credentials.env` file (outside this repo) with at
  minimum:

  ```
  ALBY_HUB_URL=https://your-alby-hub.local
  ALBY_TOKEN=...
  NSEC_LOCAL_BITCOINERS=nsec1...
  LOCAL_BITCOINERS_INDEX_KEY=...      # Podcast Index, optional
  LOCAL_BITCOINERS_INDEX_SECRET=...
  TOR_PROXY=socks5h://127.0.0.1:9050  # only if your LND is on an onion
  ```

- An optional `~/.config/nostr-bots/sender_overrides.json` for manually
  attributing keysend boosts to npubs when the sender confirms one
  out-of-band:

  ```json
  { "Some Person": "npub1..." }
  ```

Bot scripts are designed to find their `shared/` dependencies relative to
their own location, so anywhere you clone the repo will work — no path
edits required.

## Running

Each bot is a standalone script. Manually:

```bash
python3 bots/top-boosts/local_bitcoiners_topboosts.py
```

In production, every bot has a paired `systemd` service + timer that
defines its working directory and schedule. The unit files aren't part of
this repo (they live in `/etc/systemd/system/` on the deployment machine).

Every bot supports a `DRY_RUN = True` flag near the top of its file. In
dry-run mode, the bot does everything except sign and publish — it writes
the unsigned event JSON to `bots/dry-run/` (gitignored) so you can preview
what would have been published. **Always start a new bot or a new code
path with `DRY_RUN = True` and only flip to `False` once you've reviewed
the dry-run output**, since Nostr publishes can't be undone.

## The boost wall (`data/boost_wall.json`)

The boost page reads one static file rather than Nostr.
`data/boost_wall.json` holds one record per boost, and a record is one of
three kinds:

- **Show note**: the show's signed kind-1 for the boost (a reply in the old
  megathread for boosts before 2026-12-05, a top-level note since), with the
  booster's own note beside it when one exists. The site shows the booster's
  note when the record has one.
- **Booster's note alone**: the booster's signed kind-1, for a boost the
  show never posted a note for.
- **Ledger alone**: no note at all; the amount, time, episode and message
  come from the sats ledger, and the site prints "Not on Nostr".

Every record carries the payment context (sats, episode, app, sender), and
the site still verifies every signature client-side.

Two writers, one shape (`boost-publisher/boost_wall.py`):

- `local_bitcoiners_boostbot.py` adds or updates the record for each boost
  as it handles it, then pushes the file to the VPS.
- `build_boost_wall.py` runs daily. It reconciles the file against the
  relays and the ledger, attaches a booster's note that arrived late, and
  gives every boost in the ledger a record. It publishes nothing.

The file has one invariant: no payment sits on two records and no booster's
note sits on two records. `save_wall` refuses to write a file that breaks
it, and the bot exits non-zero so the failure opens an issue.

```bash
python3 bots/boost-publisher/build_boost_wall.py --dry-run   # report only
python3 bots/boost-publisher/build_boost_wall.py --push      # rebuild + ship
```

The file is gitignored and served from the VPS via `functions/api/boost-wall.js`,
the same path `community_boosts.json` uses (an unrelated dataset — that one
is *other* podcasts' boosts for the /feeds tab).

## The profile cache (`data/profiles.json`)

Once the wall stopped costing a thread query, resolving names and avatars
became the slowest thing on the page — one batched profile call plus a relay
ladder, repeated on the boost wall, /supporters, /stats and the homepage.
`profiles/` resolves that set once a night instead.

The npub set is derived, not configured: senders from `data/sats.csv`, senders
*and* `nostr:npub1…` mentions from `data/boost_wall.json`, show guests from the
RSS `[guests: …]` marker, and the two hand-maintained rosters (co-hosts, coding
contributors) imported from `follow-packs`. A new supporter is therefore covered
by the next run with nothing to redeploy.

Coverage is why it queries two sources. Relays alone reach ~95% of the set, and
partial coverage is worth nothing here — the browser call it replaces is one
batched round trip, so anything less than complete leaves the live ladder in
place. Primal's cache holds most of the stragglers, taking it to 152/153; the
last one has no kind-0 anywhere, and is omitted rather than written blank so the
site can tell "unknown" from "deliberately empty".

```bash
python3 bots/profiles/local_bitcoiners_profiles.py --dry-run    # resolve + report
python3 bots/profiles/local_bitcoiners_profiles.py --push       # rebuild + ship
python3 bots/profiles/local_bitcoiners_profiles.py --no-primal  # relays only (~95%)
```

Gitignored and served from the VPS, same path as the boost wall. Every event is
signature-verified before it goes in, and the raw signed kind-0 ships alongside
the parsed fields so the site can check rather than trust it.

## Forking for your own podcast

These bots are heavily tailored to the Local Bitcoiners RSS feed and
website, but the structure is reusable. The main things you'd want to
change:

- The classifier logic in `shared/boost_formatter.py` (Fountain regexes,
  `LB_DONATION_APP_IDS`, the per-source split divisors).
- The note-formatting templates in each bot.
- The `COLLECTOR_EVENT_ID` constants in the leaderboard bots (they reply
  under long-running collector notes you've published).
- The hardcoded host npubs and sender overrides.

PRs welcome — particularly anything that makes the classifier more
podcast-agnostic or improves the V4V 2.0 donation handling.
