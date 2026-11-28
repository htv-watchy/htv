# htv

A headless server that scrapes the NHL schedule on onhockey.tv and serves every game to **Jellyfin Live TV** as an M3U tuner plus an XMLTV guide.

- **Scraper:** fetches onhockey.tv's schedule every 5 minutes. Only NHL / NHL Preseason links are used.
- **Link checker:** loads each embed in headless Chromium (Playwright, ads and popups blocked), captures the HLS playlist behind it and confirms it loads. Games on or near the air are rechecked every 3 minutes, the rest every 10.
- **Channels:** one Jellyfin channel per feed/channel of each game (`CHI @ BUF · SN+`, `CHI @ BUF · ESPN+ (away feed)`). A channel is a set of mirrors; the server plays a working one and swaps to another between two playlist polls if it dies, so the player doesn't notice.
- **Guide:** XMLTV with a "starting soon" block before each game, titles that include the channel, and optional matchup thumbnails.
- **Scores:** `CHI @ BUF` names and start times come from the NHL's public API (`api-web.nhle.com`).

## Run it

On an always-on machine at home with Docker (stream hosts often block data-centre IPs):

```sh
git clone https://github.com/htv-watchy/htv.git && cd htv
echo "HTV_TOKEN=$(openssl rand -hex 32)" > .env
docker compose up -d --build
docker compose logs -f          # `ok` / `fail` per link, `live ok …` per tune-in
```

### From the published image (no clone, no build)

`ghcr.io/htv-watchy/htv:latest` is built by GitHub Actions on every push to `main` (amd64 and arm64). Save this as `docker-compose.yml` in an empty folder and run `docker compose up -d`. There is no `.env`: every setting is written out below, so edit the values in the file. Change `CHANGE_ME` to a long random string in **both** places (htv's `HTV_TOKEN` and the MediaMTX `source:` line; they must match). Needs Docker Compose 2.23.1 or newer.

```yaml
services:
  htv:
    image: ghcr.io/htv-watchy/htv:latest
    container_name: htv-server
    restart: unless-stopped
    depends_on:
      - byparr
    ports:
      - "8787:8787"
    environment:
      HTV_TOKEN: CHANGE_ME                 # required; clients send it as ?token= or a Bearer header
      HTV_PORT: 8787
      HTV_DATA: /data
      HTV_CONCURRENCY: 2                   # link checks at once
      HTV_REFRESH_MIN: 5                   # minutes between schedule scrapes
      # HTV_TEAM: EDM                     # optional: serve just this team (NHL abbreviation); default is every NHL game
      HTV_LEAD_MIN: 30                     # warm window opens this long before puck drop
      HTV_POST_GAME_MIN: 30                # stays warm and listed this long after the game ends
      HTV_GAME_MIN: 210                    # assumed game length (the NHL scoreboard's "final" ends it earlier)
      HTV_DEMAND_MIN: 20                   # a channel someone tuned stays warm this long
      HTV_WARM_LINKS: 3                    # mirrors per channel kept checked while warm (0 = all)
      HTV_IDLE_REFRESH_MIN: 30             # schedule scrape interval when no game is within 3 h
      HTV_PLAYLIST_TIMEOUT_SEC: 6          # slower than this counts as a dead mirror
      HTV_SEGMENT_TIMEOUT_SEC: 12
      HTV_STALL_SEC: 12                    # a playlist frozen this long counts as dead
      HTV_FAIL_BACKOFF_AFTER: 3            # failed checks in a row before a link is skipped for 10, 30, then 60 min
      HTV_FAIL_BACKOFF_MAX_MIN: 60         # longest skip
      HTV_BROWSER_PAGES: 3                 # open pages fetching for stream hosts that refuse plain requests
      HTV_BROWSER_PAGE_IDLE_SEC: 60        # close such a page after this long without requests
      HTV_CHROMIUM_NICE: 15                # link-check browser CPU priority (0 = off)
      HTV_DISABLE_GPU: "1"
      HTV_BLOCK_HEAVY: "1"                 # link checks skip images/fonts/video
      HTV_LOGOS: /logos                    # thumbnail folder (optional, see the volume below)
      HTV_EDGE_PUBLIC: ""                  # public setup: "<source hostname>=<MediaMTX HLS URL>"
      HTV_CONDENSE: 1                      # playlists list one home / away / French channel per game (0 = every broadcaster; ?all=1 per request)
      HTV_BYPARR_URL: http://byparr:8191   # captcha solver, used as a fallback (remove this line and the byparr service to disable)
      # HTV_BYPARR_TOKEN: ""               # only if your Byparr sits behind a token (sent as X-Byparr-Token)
      HTV_BYPARR_CONCURRENCY: 2            # solves at once; use 1 on a small machine (Raspberry Pi)
      HTV_BYPARR_COOLDOWN_MIN: 30          # a link Byparr already tried is left alone this long
    volumes:
      - ./htv-data:/data
      # - ./logos:/logos:ro                # optional AWAY_vs_HOME.png thumbnails
    cpus: 4                                # CPU cap; raise or lower to taste
    cpu_shares: 256
    shm_size: 512m                         # Chromium needs more than Docker's 64 MB default

  byparr:
    image: ghcr.io/htv-watchy/htv-byparr:v3.1.1   # built by the same workflow from the pinned upstream release
    container_name: htv-byparr
    restart: unless-stopped
    shm_size: 512m

  # The one place IPTV apps (TiviMate, VLC) pull from: one pull per channel, shared by all viewers.
  # Playlist for it: http://<host>:8787/api/m3u-edge?token=<HTV_TOKEN>
  mediamtx:
    image: bluenviron/mediamtx:1.15.0      # pinned: newer releases require a session cookie IPTV apps may not send
    container_name: htv-mediamtx
    restart: unless-stopped
    depends_on:
      - htv
    ports:
      - "8888:8888"                        # HLS: http://<host>:8888/ch_<id>/index.m3u8
      - "8889:8889"                        # WebRTC page / signalling
      - "8189:8189/udp"                    # WebRTC media
    configs:
      - source: mediamtx
        target: /mediamtx.yml

configs:
  mediamtx:
    content: |
      logLevel: info
      readTimeout: 30s
      rtsp: no
      rtmp: no
      srt: no
      api: no
      metrics: no
      pprof: no
      playback: no
      hls: yes
      hlsAddress: :8888
      hlsAlwaysRemux: no
      hlsAllowOrigin: '*'
      webrtc: yes
      webrtcAddress: :8889
      webrtcAllowOrigin: '*'
      webrtcLocalUDPAddress: :8189
      webrtcAdditionalHosts: []            # public hostname of the WebRTC page, if exposed: [rtc.example.com]
      paths:
        "~^ch_([0-9a-f]+)$$":
          source: http://htv:8787/live/$$G1.m3u8?token=CHANGE_ME
          sourceOnDemand: yes
          sourceOnDemandStartTimeout: 30s
          sourceOnDemandCloseAfter: 60s
```

(`$$` is how compose writes a literal `$`; leave it.)

#### Adapting this file (for people and agents)

Edit only the values below; leave the structure alone. After editing run `docker compose config -q` to validate, then `docker compose up -d`.

- **Token:** replace `CHANGE_ME` in both places (htv's `HTV_TOKEN` and the MediaMTX `source:` line).
- **Public hostnames:** none are baked in. The server never needs to know its own public name except for the MediaMTX playlist: set `HTV_EDGE_PUBLIC` to `"<hostname clients use for /api/m3u-edge>=<public MediaMTX HLS URL>"` (e.g. `"htv.example.com=https://hls.example.com"`), or leave it empty to use `http://<host>:8888`. Put your own reverse proxy in front of port 8787 (`flush_interval -1` so streams aren't buffered) and, for the edge playlist, of 8888. Point each public hostname's DNS at the machine (DNS-only if it is behind Cloudflare, so video doesn't pass through the proxy). Byparr needs no public name and publishes no port.
- **Byparr:** keep the bundled `byparr` service (default), or use an existing instance by deleting the `byparr` service and `depends_on`, and setting `HTV_BYPARR_URL` (and `HTV_BYPARR_TOKEN` if it needs one) to its address. Alternatively put `{"url": "...", "token": "..."}` in `./htv-data/byparr.json`; the environment variable wins over the file. Remove the variable and the file to run without Byparr (captcha pages are then not retried).
- **Small or ARM machines (Raspberry Pi):** the images are multi-arch. Byparr runs a full browser, so set `HTV_BYPARR_CONCURRENCY: 1`, lower `HTV_CONCURRENCY` and `HTV_BROWSER_PAGES`, and lower `cpus`/`shm_size` only if Docker rejects them.
- **Channel lists:** `/api/m3u`, `/api/m3u-edge` and `/api/xmltv` are condensed by default (one home, away and French channel per game, English first). Channel ids change when the list shape changes, so after switching `HTV_CONDENSE` refresh the tuner and guide in Jellyfin or your IPTV app.
- **Scope:** set `HTV_TEAM` to serve one team; `HTV_LOGOS` and the `./logos` volume are optional.

Without Docker: `npm install && npx playwright-core install chromium && node src/server.js`.

Settings are environment variables (see `docker-compose.yml`): `HTV_TOKEN` (required in compose), `HTV_CONCURRENCY` (links checked at once, default 2), `HTV_REFRESH_MIN` (default 5), `HTV_PORT` (default 8787), SportSurge mirrors (optional): create `<data>/byparr.json` (`./htv-data/byparr.json` in the compose above) with `{"url": "https://your-byparr", "token": "..."}`, or set `HTV_BYPARR_URL` / `HTV_BYPARR_TOKEN`. The site sits behind a Cloudflare challenge, so pages are fetched through your Byparr instance, and only from `HTV_SPORTSURGE_LEAD_MIN` (60) before a game starts, `HTV_DATA` (caches, default `./htv-data`), `HTV_LOGOS` (thumbnail folder, default `<data>/logos`). Failover tuning (all optional): `HTV_PLAYLIST_TIMEOUT_SEC` (6), `HTV_SEGMENT_TIMEOUT_SEC` (12), `HTV_STALL_SEC` (12): how long a mirror may be slow or frozen before a channel switches to another one. Failing links: `HTV_FAIL_BACKOFF_AFTER` (3; after this many failed checks in a row a link is skipped for 10, then 30, then 60 minutes, any success resets it), `HTV_FAIL_BACKOFF_MAX_MIN` (60; longest skip) and `HTV_FAIL_DEMAND_RETRY_SEC` (120; a backed-off link someone is watching is still retried this often). Stream hosts that refuse plain requests but play in the browser are learned automatically and kept in `<data>/browser-hosts.json` (delete the file to relearn). Their playlists (and segments, if those are refused too) are fetched inside a few open browser pages: `HTV_BROWSER_PAGES` (3; most pages kept open, least recently used closed first) and `HTV_BROWSER_PAGE_IDLE_SEC` (60; a page with no request that long is closed). These pages are stubs without a player, so they cost little. Condensed guide: onhockey lists a game under many broadcasters and languages, so `/api/m3u`, `/api/m3u-edge` and `/api/xmltv` show one channel per game and role (home feed, away feed, French). A role merges its English broadcasters' mirrors, ordered by a stability score from the link checks (recent success rate, mid-stream downs and stalls count as failures), so the channel fails over across broadcasters. A role with no English feed falls back to any language so both sides stay covered; TSN / NHL Network style national feeds appear only when a game has no home or no away feed. `?all=1` on a list URL, or `HTV_CONDENSE=0`, brings back the full per-broadcaster list. Captcha pages: the compose file runs a pinned [Byparr](https://github.com/ThePhaseless/Byparr) container (image `ghcr.io/<owner>/htv-byparr`, built by the same GitHub workflow) and sets `HTV_BYPARR_URL`. Any schedule or NHL API fetch that fails or meets a captcha/Cloudflare page is retried through it, and so is a link whose embed page yielded no playlist (it looks for an `.m3u8` in the solved page and reuses the solver's cookies and User-Agent). Settings: `HTV_BYPARR_TIMEOUT_SEC` (60), `HTV_BYPARR_CONCURRENCY` (2), `HTV_BYPARR_COOLDOWN_MIN` (30; a link Byparr already tried is skipped this long). The address can also come from `<data>/byparr.json` (`url`, `token`, sent as `X-Byparr-Token`) or `HTV_BYPARR_TOKEN`, like SportSurge's. Leave it unset to disable. Load tuning: `HTV_CHROMIUM_NICE` (15; link-check browser runs at low CPU priority so it cannot starve the stream proxy, 0 = off) and `HTV_DEMAND_SCOPE` (default: only the tuned channel's mirrors are kept warm; `game` keeps every feed of the tuned game warm, so switching feed is instant but uses far more CPU).

To publish it, put a reverse proxy in front (Caddy: `reverse_proxy 127.0.0.1:8787 { flush_interval -1 }` so streams aren't buffered).

## TiviMate, VLC and browsers (MediaMTX)

A MediaMTX container in the same compose project serves every channel as HLS from one shared pull. Playlist for IPTV apps: `http://<server>:8787/api/m3u-edge?token=<HTV_TOKEN>`. Setup, testing and troubleshooting: [MEDIAMTX.md](MEDIAMTX.md).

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
| `GET /api/m3u`, `/api/xmltv` | the Jellyfin tuner and guide: per game a home, an away and (if any) a French channel, English first (`?all=1` lists every broadcaster) |
| `GET /live/<channel>.m3u8` | a channel's playlist, always from a working mirror |
| `GET /s/…` | the stream proxy; URLs are signed, so players fetch them without the token |
| `GET /logo/AWAY_vs_HOME.png` | thumbnails, no token (Jellyfin fetches them itself) |

Everything but `/health`, `/s/` and `/logo/` needs `Authorization: Bearer <token>` or `?token=<token>`.
