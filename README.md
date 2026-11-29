# htv

A headless server that scrapes the NHL schedule on onhockey.tv and serves every game to **Jellyfin Live TV** as an M3U tuner plus an XMLTV guide.

- **Scraper:** fetches onhockey.tv's schedule every 5 minutes. Only NHL / NHL Preseason links are used.
- **Link checker:** loads each embed in headless Chromium (Playwright, ads and popups blocked), captures the HLS playlist behind it and confirms it loads. Games on or near the air are rechecked every 3 minutes, the rest every 10.
- **Channels:** one Jellyfin channel per feed/channel of each game (`CHI @ BUF · SN+`, `CHI @ BUF · ESPN+ (away feed)`). A channel is a set of mirrors; the server plays a working one and swaps to another between two playlist polls if it dies, so the player doesn't notice.
- **Guide:** XMLTV with a "starting soon" block before each game, titles that include the channel, and optional matchup thumbnails.
- **Scores:** `CHI @ BUF` names and start times come from the NHL's public API (`api-web.nhle.com`).

## Run it

On an always-on machine at home with Docker (stream hosts often block data-centre IPs). One image runs htv
and its MediaMTX re-streamer; every setting has a built-in default, so the compose file stays short.

```sh
git clone https://github.com/htv-watchy/htv.git && cd htv
cp .env.example .env && sed -i "s/^HTV_TOKEN=.*/HTV_TOKEN=$(openssl rand -hex 32)/" .env   # then review .env
docker compose up -d            # or --build to build this checkout
docker compose logs -f          # `ok` / `fail` per link, `live ok …` per tune-in
```

`.env` holds only what differs per machine: the token, the image, the host address and ports, public
hostnames (`HTV_EDGE_PUBLIC`, WebRTC hosts and STUN servers) and an optional Byparr address. `.env.example`
documents each one, plus how the Watchy clients and the reverse proxy are wired to htv.

What an image can't set stays in `docker-compose.yml`: published ports, the data volume, `shm_size: 512m`
(Chromium needs more than Docker's 64 MB), CPU and memory limits, restart policy, logging. The image has its
own `HEALTHCHECK` (htv's `/health` plus both MediaMTX listeners), so compose needs none.

Without Docker: `npm install && npx playwright-core install chromium && node src/server.js` (MediaMTX is then
yours to run; see MEDIAMTX.md).

To publish it, put a reverse proxy in front (Caddy: `reverse_proxy 127.0.0.1:8787 { flush_interval -1 }` so streams aren't buffered).

## Settings

Every setting is an environment variable with a default baked into the image (`Dockerfile`). Override any of
them in compose (`environment:` → `- HTV_TEAM=EDM`), in `.env` for the pass-through ones listed in
`docker-compose.yml`, or with `docker run -e`. A value set to empty (`HTV_TEAM=`) counts as unset and the
code's own fallback applies. `HTV_TOKEN` has no default and is required; secrets never go in the image.

### htv

| Variable | Default | What it does |
|---|---|---|
| `HTV_TOKEN` | *(none, required)* | Clients send it as `?token=` or `Authorization: Bearer` |
| `HTV_PORT` | `8787` | Port htv listens on inside the container |
| `HTV_HOST` | `0.0.0.0` | Address htv listens on |
| `HTV_DATA` | `/data` | Caches: schedule, ad-block filters, link scores, `browser-hosts.json`, optional `byparr.json` |
| `HTV_LOGOS` | `<data>/logos` | Folder of `AWAY_vs_HOME.png` thumbnails |
| `HTV_TEAM` | *(empty: every team)* | Serve only this NHL team (tricode, e.g. `EDM`) |
| `HTV_CONCURRENCY` | `2` | Links checked at once |
| `HTV_REFRESH_MIN` | `5` | Minutes between schedule scrapes |
| `HTV_IDLE_REFRESH_MIN` | `30` | Scrape interval when no game is within 3 h |
| `HTV_LEAD_MIN` | `30` | Warm window opens this long before puck drop |
| `HTV_POST_GAME_MIN` | `30` | Game stays warm and listed this long after it ends |
| `HTV_GAME_MIN` | `210` | Assumed game length (the NHL's "final" ends it earlier) |
| `HTV_DEMAND_MIN` | `20` | A tuned channel stays warm this long |
| `HTV_DEMAND_SCOPE` | *(empty)* | `game`: keep every feed of a tuned game warm (instant switching, much more CPU) |
| `HTV_WARM_LINKS` | `3` | Mirrors per channel kept checked while warm (`0` = all) |
| `HTV_PLAYLIST_TIMEOUT_SEC` | `3` | A slower playlist fetch counts as a dead mirror |
| `HTV_SEGMENT_TIMEOUT_SEC` | `6` | Same for a segment |
| `HTV_STALL_SEC` | `8` | A playlist frozen this long (or 2.5 × target duration) counts as dead |
| `HTV_FAIL_BACKOFF_AFTER` | `3` | Failed checks in a row before a link is skipped for 10, 30, then up to the max |
| `HTV_FAIL_BACKOFF_MAX_MIN` | `30` | Longest skip |
| `HTV_FAIL_DEMAND_RETRY_SEC` | `120` | A backed-off link someone is watching is still retried this often |
| `HTV_BROWSER_PAGES` | `2` | Open browser pages for stream hosts that refuse plain requests |
| `HTV_BROWSER_PAGE_IDLE_SEC` | `45` | Such a page closes after this long without requests |
| `HTV_CHROMIUM_NICE` | `15` | Link-check browser CPU priority, so it can't starve the stream proxy (`0` = off) |
| `HTV_DISABLE_GPU` | `1` | Start Chromium with `--disable-gpu` (no GPU in the container) |
| `HTV_BLOCK_HEAVY` | `1` | Link checks skip images, fonts and video |
| `HTV_LOG_PAGES` | *(empty)* | `1` logs every page a link check opens |
| `HTV_CONDENSE` | `broadcaster` | Channel list shape: `broadcaster` = one channel per game and English/French broadcaster, mirrors merged; `1` = one home, away and French channel per game; `0` = every raw feed. `?all=1` on a list URL gives the raw list. Ids change with the shape, so refresh Jellyfin / IPTV apps after switching |
| `HTV_MIN_SCORE` | `0.35` | `broadcaster` mode: mirrors scoring below this (0..1) are hidden; a side left with nothing keeps its best broadcaster and re-pings it |
| `HTV_EDGE_PUBLIC` | *(empty)* | `"<hostname>=<public MediaMTX URL>"`, comma-separated: what `/api/m3u-edge` hands a client that reached htv on that name |
| `HTV_EDGE_PORT` | `8888` | Port in LAN edge-playlist URLs (`http://<host>:<port>/ch_<id>/…`); compose sets it to `HTV_HLS_HOST_PORT` |
| `HTV_LIVE_SHARE_MS` | `1500` | Concurrent `/live` polls of one channel within this window share one upstream fetch |
| `HTV_BYPARR_URL` | `http://192.168.2.152:8193` | Byparr / FlareSolverr-style captcha solver, used as a fallback for schedule, NHL API and link pages and for SportSurge. Set empty to use `<data>/byparr.json` or run without |
| `HTV_BYPARR_TOKEN` | *(empty)* | Sent as `X-Byparr-Token` |
| `HTV_BYPARR_TIMEOUT_SEC` | `60` | Per solve |
| `HTV_BYPARR_CONCURRENCY` | `1` | Solves at once |
| `HTV_BYPARR_COOLDOWN_MIN` | `120` | A link Byparr already tried is left alone this long |
| `HTV_SPORTSURGE_LEAD_MIN` | `60` | SportSurge pages are fetched only this long before a game |
| `HTV_SPORTSURGE_REFRESH_MIN` | `30` | SportSurge cache refresh |

### Bundled MediaMTX (1.15.0, pinned)

`docker/start.sh` writes two MediaMTX configs at start, from the variables below plus `HTV_TOKEN` (so the token
is never in the image), and runs both next to htv. If htv or either MediaMTX process exits, the others are
stopped and the container exits non-zero, so `restart: unless-stopped` brings the whole set back.

| Variable | Default | What it does |
|---|---|---|
| `HTV_MEDIAMTX` | `1` | `0` runs htv alone (bring your own MediaMTX) |
| `HTV_MTX_HLS_PORT` | `8888` | MPEG-TS HLS listener (single audio track): `/ch_<id>/index.m3u8` |
| `HTV_MTX_FMP4_PORT` | `8898` | fMP4 HLS listener (multi-audio sources); `0` = don't run it |
| `HTV_MTX_LOG_LEVEL` | `info` | |
| `HTV_MTX_READ_TIMEOUT` | `30s` | htv can take a while to find a mirror on a cold channel |
| `HTV_MTX_SEGMENT_DURATION` | `2s` | `hlsSegmentDuration` |
| `HTV_MTX_SEGMENT_COUNT` | `4` | `hlsSegmentCount` |
| `HTV_MTX_ALLOW_ORIGIN` | `*` | `hlsAllowOrigin` / `webrtcAllowOrigin` |
| `HTV_MTX_ON_DEMAND_START_TIMEOUT` | `30s` | How long the first viewer waits for htv |
| `HTV_MTX_ON_DEMAND_CLOSE_AFTER` | `60s` | Pull stops this long after the last viewer leaves |
| `HTV_MTX_WEBRTC` | `0` | `1` enables WebRTC on the MPEG-TS server (publish 8889 and 8189/udp too) |
| `HTV_MTX_WEBRTC_PORT` | `8889` | WebRTC page / signalling |
| `HTV_MTX_WEBRTC_UDP_PORT` | `8189` | WebRTC media (UDP) |
| `HTV_MTX_WEBRTC_ADDITIONAL_HOSTS` | *(empty)* | Public hostnames/IPs advertised to WebRTC clients, comma-separated |
| `HTV_MTX_WEBRTC_STUN` | *(empty)* | STUN/TURN server URLs, comma-separated |
| `HTV_MTX_CONFIG`, `HTV_MTX_FMP4_CONFIG` | *(empty)* | Path of a mounted `mediamtx.yml` to use instead of the generated one (its `source:` must carry the token itself) |
| `MTX_<KEY>` | | MediaMTX's own overrides (e.g. `MTX_HLSSEGMENTCOUNT=6`), applied on top of either config, to both servers |

Both servers pull each channel on demand from `http://127.0.0.1:<HTV_PORT>/live/<id>.m3u8?token=<HTV_TOKEN>`.
Setup, testing and troubleshooting: [MEDIAMTX.md](MEDIAMTX.md).

## TiviMate, VLC and browsers (MediaMTX)

The bundled MediaMTX serves every channel as HLS from one shared pull. Playlist for IPTV apps: `http://<server>:8787/api/m3u-edge?token=<HTV_TOKEN>`. Setup, testing and troubleshooting: [MEDIAMTX.md](MEDIAMTX.md).

## Jellyfin Live TV

In Jellyfin: **Dashboard → Live TV**.

1. **Tuner devices → +**: type **M3U Tuner**, URL `http://<server>:8787/api/m3u?token=<HTV_TOKEN>`.
2. **TV guide data providers → + → XMLTV**: URL `http://<server>:8787/api/xmltv?token=<HTV_TOKEN>`.
3. In **Scheduled tasks → Refresh Guide**, run it every few hours: the channel list changes as games are added each day.

`<server>` must be an address the Jellyfin container can reach. Channel URLs use whatever address Jellyfin fetched the list from.

### Thumbnails

Put `AWAY_vs_HOME.png` files (NHL tricodes, e.g. `CHI_vs_BUF.png`, 16:9) in the logos folder. Channels with a matching file get it as their image in the channel list and guide; the rest show text.

## Endpoints

| Endpoint | |
|---|---|
| `GET /health` | `{ ok, version }`, no token |
| `GET /api/streams` | the scraped schedule plus `checks: { link: { status, at } }` |
| `GET /api/summary` | flat numbers for dashboards (e.g. a Homepage customapi widget) |
| `GET /api/channels` | per-channel health for the website (status, playable, mirrors, alternates); no mirror URLs |
| `GET /api/m3u`, `/api/xmltv` | the Jellyfin tuner and guide: per game a home, an away and (if any) a French channel, English first (`?all=1` lists every broadcaster) |
| `GET /live/<channel>.m3u8` | a channel's playlist, always from a working mirror |
| `GET /s/…` | the stream proxy; URLs are signed, so players fetch them without the token |
| `GET /logo/AWAY_vs_HOME.png` | thumbnails, no token (Jellyfin fetches them itself) |

Everything but `/health`, `/s/` and `/logo/` needs `Authorization: Bearer <token>` or `?token=<token>`.
