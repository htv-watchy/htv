# htv: notes for Claude Code

A headless Node server (no UI, no client apps) that scrapes NHL streams from onhockey.tv and serves them to **Jellyfin Live TV**. It runs on the owner's home Linux server (zimaboard) in Docker. The user-facing overview is README.md; this file covers what a new session needs.

It used to be an Electron desktop app plus an Android TV app. Both were deleted (see git history before the "headless" commit if you need them); the engine moved from Electron to Playwright's headless Chromium.

## Layout

| File | Role |
|---|---|
| `src/server.js` | Entry point. Scrape every `HTV_REFRESH_MIN`, check links continuously, serve `GET /health`, `/api/streams`, `/api/summary` (Bearer `HTV_TOKEN`), the Jellyfin feeds `/api/m3u`, `/api/xmltv`, `/live/<id>.m3u8`, thumbnails `/logo/AWAY_vs_HOME.png`, and the signed stream proxy `/s/<ctx>/<sig>/<file>?u=`. The `<file>` part is an unsigned name with a media extension (`s.ts`, `s.m3u8`), because ffmpeg (so Jellyfin) refuses HLS segments without one |
| `src/engine.js` | Launches Chromium (Playwright) with one shared browser context, ad blocking (`@ghostery/adblocker-playwright`), `extractVerified()`, `nhlLinks()`; relaunches after a browser crash |
| `src/extractor.js` | Loads an embed in two hidden pages at once (onhockey's wrapper and the bare embed) and captures the first `.m3u8` GET plus the player's request headers |
| `src/proxy.js` | Fetches upstream through the context's request API (shared cookies, captured headers replayed), rewrites playlists, unwraps segments disguised as images (fake WebP/PNG header before the TS packets; ffmpeg can't read those), `probe()` |
| `src/checker.js` | Queue of link checks (`setConcurrency`); hot links (games on/near the air) are rechecked sooner and queued first |
| `src/livetv.js` | M3U and XMLTV: one channel per game + feed/channel pair (id = hash of league/time/game/feed/channel); `hotLinks()`. `condense()` is what the lists show by default (`HTV_CONDENSE=0` or `?all=1` for the raw list): per game a home, an away and a French channel, English first, merging that role's broadcasters' mirrors ordered by `checker.score` (id = game + role). `/live/<id>` resolves condensed ids first, then raw ones |
| `src/byparr.js` | Byparr client shared by the fetches: `fetchPage()` tries a plain request and retries through Byparr when it fails or meets a captcha/Cloudflare page (schedule, NHL API); `solve()` is used by `engine.extractViaByparr` when a link's pages yield no playlist (30 min cooldown per link). Same config as sportsurge (`HTV_BYPARR_URL`/`HTV_BYPARR_TOKEN` or `<data>/byparr.json`). The compose file runs a pinned Byparr container; CI builds it as `ghcr.io/<owner>/htv-byparr` |
| `src/sportsurge.js` | Extra mirrors from v2.sportsurge.net through Byparr (`HTV_BYPARR_URL`/`HTV_BYPARR_TOKEN`, or `<data>/byparr.json`; Cloudflare challenge). Fetches the hockey page and a game's page only within `HTV_SPORTSURGE_LEAD_MIN` of its start, caches them, and never blocks the scrape (returns the cache, refreshes in the background). Replaced GKStreams |
| `src/scraper.js` | Fetches `https://onhockey.tv/schedule_table.php` (cp1251), parses with htmlparser2. Records `{league, game, time, feed, name, channel, link}` |
| `src/warmer.js`, `src/segcache.js` | `HTV_WARM_TEAMS`: keeps the best home and away channel of those teams' games running by polling both MediaMTX servers like a viewer. The segment cache (warm streams only) lets the MPEG-TS and fMP4 pulls share one download. Time window by the clock only: the warmer's pulls set `demand`, which `released` clears |
| `src/stats.js` | NHL API (`api-web.nhle.com/v1/score/now`): `CGY @ EDM` labels and start times. onhockey lists games "away - home" |
| `src/config.js` | The settings schema (every `HTV_*` setting, its group, label, default, validation). Settings live in `<HTV_DATA>/htv-config.json` (mode 600, written by the web UI); env vars override them (`HTV_ENV_OVERRIDES` records which, since start.sh exports every value); `migrate()` copies a first start's non-default env into the file, `importEnvFile()` merges `<data>/import.env` once. `apply()` runs before any other module loads. `node src/config.js --export` feeds start.sh |
| `src/admin.js`, `src/ui/` | The web UI (vanilla JS, no build; Watchy Ice palette, Barlow Condensed + PT Sans bundled, Phosphor icons in `icons.js`) and its `/admin/api/*`: setup wizard, Settings, Status. No token yet = setup mode: a one-time code is printed in the log, only the UI is served, the engine doesn't start. Session cookie = HMAC of the token (or setup code); writes need `X-Htv-Admin: 1`. Saving exits with 75 and start.sh restarts the stack. Figma: LVhT3AtmyO2Yi8ZnhUEbI6, page "Final design" |
| `Dockerfile`, `docker/`, `docker-compose.yml` | Node + Chromium headless shell + pinned MediaMTX 1.15.0 under `tini -g`. No settings in the image (only `HTV_DATA=/data`): defaults are in `src/config.js` (documented in README → Settings; keep the two in step). `docker/start.sh` loops: each run resolves settings via `config.js --export`, writes the MediaMTX configs (MPEG-TS on 8888, fMP4 on 8898) from `HTV_MTX_*` + `HTV_TOKEN`, and stops the container if any process dies (except exit 75 = restart). `docker/healthcheck.js` is the image `HEALTHCHECK`. Compose has no `.env`: literal ports and the volume |

## How a tune works (the part that matters most)

`/live/<id>.m3u8` does not redirect. It serves the playlist itself, so Jellyfin's ffmpeg keeps polling it and the server can swap a dead mirror between polls: `current` (channel -> mirror) is tried first, then recent captures from the checker (probed), then a fresh extraction of up to 3 links. A master playlist is flattened to its best variant, and `#EXT-X-MEDIA-SEQUENCE` is renumbered so it never goes backwards across a swap. A failed playlist or segment (after one retry on 5xx) marks the mirror down (`down <link>` in the log). Failover is meant to be fast: a playlist fetch over `HTV_PLAYLIST_TIMEOUT_SEC` (6) or a segment fetch over `HTV_SEGMENT_TIMEOUT_SEC` (12) counts as dead, and a request that never reached the mirror (timeout, reset: proxy tags it `X-Htv-Fetch-Error`) is not retried. A mirror that still answers 200 but whose playlist stops advancing (same media sequence and newest segment for max(`HTV_STALL_SEC` (12), 2.5 x target duration)) is marked down too (`stall <link>` in the log; `livetv.stalled`). The channel then switches on the next playlist poll. When every mirror of the channel is down, it borrows the mirrors of the game's other broadcasts in `livetv.failoverOrder`: the same side first (home stays home, away stays away, a national feed counts for both; same language first; a side-less language feed keeps its language), then the best of the rest, so a single-broadcast game takes whatever works (`live ok … (switched to <broadcaster>)` in the log). `channels.json` `alternates` use the same order, which is what watchy-web's client-side switch walks.

## Conventions

- CommonJS, no build step. Match the existing style: short comments that explain *why*.
- Only NHL and NHL Preseason links are used (`engine.NHL_LEAGUES`), and, if `HTV_TEAM` is set (default: unset = every team, `stats.isTeamGame`), only that team: the scraper and sportsurge drop every other game before anything is checked or served.
- CPU: nothing is checked outside the warm window (`HTV_LEAD_MIN` before a game to `HTV_POST_GAME_MIN` after its end, or a tuned channel; `livetv.phase()` decides, and the playlist and guide drop games past it); the scrape slows to `HTV_IDLE_REFRESH_MIN` when no game is within 3 h; warm channels check only their best `HTV_WARM_LINKS` mirrors.
- Commit messages end with a `Co-Authored-By:` line.

## Running and testing

```sh
npm install && npx playwright-core install chromium
HTV_TOKEN=t HTV_PORT=8788 HTV_DATA=/tmp/htvdata node src/server.js
curl "localhost:8788/api/m3u?token=t"
ffmpeg -i "http://localhost:8788/live/<id>.m3u8?token=t" -t 10 -c copy -f null -   # what Jellyfin does
```

- `npm test` runs the unit tests (node:test). `npm run test:ui` types into every input of the setup wizard and Settings in headless Chromium (needs a Chromium; `HTV_TEST_CHROMIUM` for a path): run it after UI changes, since a re-render on input loses the cursor. Verify streaming with ffmpeg against `/live/…`, the server log (`ok`/`fail` per link, `live ok …` per tune), and for Jellyfin itself `docker exec jellyfin /usr/lib/jellyfin-ffmpeg/ffmpeg …` on the server.
- Deploy: `git push`, then on the zimaboard `cd /mnt/nvme/htv && git pull && docker compose up -d --build` (`ssh mfan@zimaboard` works non-interactively; see memory).

## Server

Public at `https://htv.fenna.tech` through Caddy on the host (`/etc/caddy/Caddyfile`, which also serves Jellyfin and Seerr; no passwordless sudo, so ask the owner to restart it; `reload` once panicked, `restart` is safer). DNS on Cloudflare, DNS-only so video doesn't go through Cloudflare's proxy. Thumbnails live in `/mnt/nvme/htv-data/logos` (992 files, `AWAY_vs_HOME.png`).

**Load.** Chromium (link checks) and the stream proxy share one container. `engine.js` starts the browser through a `nice -n HTV_CHROMIUM_NICE` wrapper around the headless shell (the image has only the shell, not full Chromium), and tuning a channel warms only that channel's mirrors (`HTV_DEMAND_SCOPE=game` for the whole game). Both exist because a round of checks made live segments arrive late and the player buffered.
