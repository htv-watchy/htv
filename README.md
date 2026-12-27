# htv

A headless server you run at home that finds each day's NHL games, checks every stream link and serves the
working ones as an IPTV playlist and TV guide: for **Jellyfin Live TV**, IPTV apps such as TiviMate and VLC,
and the [Watchy](https://github.com/htv-watchy) apps. One Docker image, set up from a web page.

📖 Docs: **[Run htv](https://htv.zuxi.me/server/htv/)** and [Jellyfin and IPTV apps](https://htv.zuxi.me/server/clients/) on htv.zuxi.me.

## What it does

- **Scraper:** fetches the schedule from onhockey.tv (and SportSurge) every 5 minutes. Only NHL / NHL Preseason links are used.
- **Link checker:** loads each embed in headless Chromium (Playwright, ads and popups blocked), captures the HLS playlist behind it and confirms it loads. Games on or near the air are rechecked every 3 minutes, the rest every 10.
- **Channels:** one Jellyfin channel per feed/channel of each game (`CHI @ BUF · SN+`, `CHI @ BUF · ESPN+ (away feed)`). A channel is a set of mirrors; the server plays a working one and swaps to another between two playlist polls if it dies, so the player doesn't notice.
- **Guide:** XMLTV with a "starting soon" block before each game, titles that include the channel, and optional matchup thumbnails.
- **Scores:** `CHI @ BUF` names and start times come from the NHL's public API (`api-web.nhle.com`).

## Run it

On an always-on machine at home with Docker (stream hosts often block data-centre IPs). One image runs htv
and its MediaMTX re-streamer. No `.env` file: settings are made in htv's web UI and saved in the data volume.

```yaml
# docker-compose.yml (the one in this repo is the same, with comments)
services:
  htv:
    image: ghcr.io/htv-watchy/htv:latest
    container_name: htv-server
    restart: unless-stopped
    ports:
      - "8787:8787"   # htv: web UI, playlists, guide, /live
      - "8888:8888"   # MediaMTX HLS (MPEG-TS)
      - "8898:8898"   # MediaMTX HLS (fMP4)
    volumes:
      - ./htv-data:/data
    shm_size: 512m    # Chromium needs more than Docker's 64 MB default
```

```sh
docker compose up -d
docker logs htv-server          # prints a one-time setup code
```

Open `http://<server>:8787/` and enter the setup code. The setup wizard (Access, Network, Sources, Streaming,
Review) creates the access token and saves everything to `htv-data/htv-config.json`; htv then restarts with
it, which takes a few seconds. Until it is set up, htv serves only that page: feeds answer 503 and no link is
checked. Afterwards the same address shows **Status** (htv, MediaMTX, Byparr, schedule, link checks, recent
log) and **Settings** (every setting below, searchable). Sign in with the access token. Saving a change
restarts htv inside the container (exit code 75, which `docker/start.sh` treats as "start again"), so
nothing on the host has to run.

What an image can't set stays in `docker-compose.yml`: published host ports and address (for example
`"127.0.0.1:8787:8787"` behind a reverse proxy on the same host), the data volume, `shm_size`, CPU and
memory limits, restart policy, logging. The web UI's ports are the container side: if you change one, change
the matching `ports:` line. The image has its own `HEALTHCHECK` (htv's `/health` plus both MediaMTX
listeners), so compose needs none.

Without Docker: `npm install && npx playwright-core install chromium && node src/server.js` (MediaMTX is then
yours to run; see MEDIAMTX.md). Settings go to `./htv-data/htv-config.json`.

To publish it, put a reverse proxy in front (Caddy: `reverse_proxy 127.0.0.1:8787 { flush_interval -1 }` so streams aren't buffered).

## Settings

Each setting has a default (`src/config.js`). The web UI saves the ones you change to
`<HTV_DATA>/htv-config.json` (mode 600: it holds the token and any secrets, so keep the volume private;
never put it in an image). An environment variable with the same name still wins over the saved value
(`docker run -e HTV_TEAM=EDM`, or compose `environment:`), and the web UI shows that setting as locked.
A value set to empty (`HTV_TEAM=`) counts as unset and the code's own fallback applies.

**Upgrading from a `.env` setup.** On the first start of an image with the web UI, if there is no
`htv-config.json` yet, every `HTV_*` value the container was started with that differs from the default
(token included) is copied into it, so the old compose with its `.env` works unchanged and nothing has to be
re-entered. To move to the lean compose in one step instead, copy the old `.env` to `htv-data/import.env`
before starting: its `HTV_*` values are merged into the saved settings at the next start (the old
`HTV_HLS_HOST_PORT` becomes `HTV_EDGE_PORT`, as the old compose did) and the file is renamed
`import.env.imported`. Values for other services in that file (a reverse proxy's `SECRET`, `HOST`, and the
like) are ignored; keep them where those services read them.

### htv

| Variable | Default | What it does |
|---|---|---|
| `HTV_TOKEN` | *(none: set in the setup wizard)* | Clients send it as `?token=` or `Authorization: Bearer`. Also signs you in to the web UI |
| `HTV_PORT` | `8787` | Port htv listens on inside the container |
| `HTV_HOST` | `0.0.0.0` | Address htv listens on inside the container (Settings → Advanced). Keep `0.0.0.0` in Docker; an address the container doesn't have is refused by the web UI, and htv falls back to `0.0.0.0` with a log line |
| `HTV_DATA` | `/data` | The settings file and caches (set by the image, not editable in the web UI): schedule, ad-block filters, link scores, `browser-hosts.json`, optional `byparr.json`, optional `webp-decoder.wasm` (unscrambles some mirrors' WebP segments; not included, see `src/webpts.js`) |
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
| `HTV_WARM_TEAMS` | *(empty: off)* | Teams whose games keep two streams running, tricodes separated by commas (`EDM`). See [Streams kept running](#streams-kept-running) |
| `HTV_PLAYLIST_TIMEOUT_SEC` | `3` | A slower playlist fetch counts as a dead mirror |
| `HTV_SEGMENT_TIMEOUT_SEC` | `6` | Same for a segment |
| `HTV_STALL_SEC` | `8` | A playlist frozen this long (or 2.5 × target duration) counts as dead |
| `HTV_PACE_MIN_SEC` | `2` | New segments are listed on a steady beat at least this far behind the mirror, so a segment posted late doesn't make MediaMTX restart the stream |
| `HTV_PACE_MAX_SEC` | `5` | The most that cushion grows for a mirror that posts in bursts (sized from its measured lateness; such mirrors also rank lower). `0` turns it off |
| `HTV_FAIL_BACKOFF_AFTER` | `3` | Failed checks in a row before a link is skipped for 10, 30, then up to the max |
| `HTV_FAIL_BACKOFF_MAX_MIN` | `30` | Longest skip |
| `HTV_FAIL_DEMAND_RETRY_SEC` | `120` | A backed-off link someone is watching is still retried this often |
| `HTV_BROWSER_PAGES` | `2` | Open browser pages for stream hosts that refuse plain requests |
| `HTV_BROWSER_PAGE_IDLE_SEC` | `45` | Such a page closes after this long without requests |
| `HTV_CHROMIUM_NICE` | `15` | Link-check browser CPU priority, so it can't starve the stream proxy (`0` = off) |
| `HTV_CHROMIUM_RECYCLE_MB` | `1024` | Close and relaunch the browser when its processes use more than this, once nothing has used it for 10 min (a playing stream's cookies live in it). `0` = off |
| `HTV_CHROMIUM_MAX_AGE_H` | `24` | Same, after the browser has run this long. `0` = off |
| `HTV_DISABLE_GPU` | `1` | Start Chromium with `--disable-gpu` (no GPU in the container) |
| `HTV_BLOCK_HEAVY` | `1` | Link checks skip images, fonts and video |
| `HTV_LOG_PAGES` | *(empty)* | `1` logs every page a link check opens |
| `HTV_CONDENSE` | `broadcaster` | Channel list shape: `broadcaster` = one channel per game and English/French broadcaster, mirrors merged; `1` = one home, away and French channel per game; `0` = every raw feed. `?all=1` on a list URL gives the raw list. Ids change with the shape, so refresh Jellyfin / IPTV apps after switching |
| `HTV_MIN_SCORE` | `0.35` | `broadcaster` mode: mirrors scoring below this (0..1) are hidden; a side left with nothing keeps its best broadcaster and re-pings it |
| `HTV_EDGE_PUBLIC` | *(empty)* | `"<hostname>=<public MediaMTX URL>"`, comma-separated: what `/api/m3u-edge` hands a client that reached htv on that name |
| `HTV_EDGE_PORT` | `8888` | Port in LAN edge-playlist URLs (`http://<host>:<port>/ch_<id>/…`): the host port MediaMTX HLS is published on |
| `HTV_LIVE_SHARE_MS` | `1500` | Concurrent `/live` polls of one channel within this window share one upstream fetch |
| `HTV_BYPARR_URL` | *(a LAN address: set your own)* | Byparr / FlareSolverr-style captcha solver (IP, Docker name or Tailscale name, `http://` optional: see Tailscale names below), used as a fallback for schedule, NHL API and link pages and for SportSurge. Set empty to use `<data>/byparr.json` or run without |
| `HTV_BYPARR_TOKEN` | *(empty)* | Sent as `X-Byparr-Token` |
| `HTV_BYPARR_TIMEOUT_SEC` | `60` | Per solve |
| `HTV_BYPARR_CONCURRENCY` | `1` | Solves at once |
| `HTV_BYPARR_COOLDOWN_MIN` | `120` | A link Byparr already tried is left alone this long |
| `HTV_SPORTSURGE_LEAD_MIN` | `60` | SportSurge pages are fetched only this long before a game |
| `HTV_SPORTSURGE_REFRESH_MIN` | `30` | SportSurge cache refresh |

### Streams kept running

`HTV_WARM_LINKS` only keeps mirrors *checked*; no video is pulled until someone tunes in. With
`HTV_WARM_TEAMS=EDM` (Settings → Channels → Teams kept running) htv also keeps two streams of every EDM game
playing, home or away, so they open at once and switching between them doesn't wait:

- **Which:** the best-rated home feed and the best-rated away feed, English first. A national feed stands in
  for a side without its own; failing that, the next best stream of the game does, until a feed of that side works.
- **When:** from `HTV_LEAD_MIN` before puck drop, once the links are checked (usually within a few minutes),
  until the game's window closes (`HTV_POST_GAME_MIN` after it ends).
- **Failures:** a dead mirror is swapped inside the channel as always. A channel with no video at all is
  replaced by the next best one on the same side and left alone for 2, 4, … 30 minutes.
- **Cost:** what the two mirrors send, about 6 Mbps each, for the whole window. Both MediaMTX formats
  (MPEG-TS and fMP4) stay ready from one download: htv keeps the last minute of segments in memory (up to
  128 MB) and serves the second request from there. Watching a kept stream downloads nothing more. The log says what each one
  used: `warm stop … downloaded 7.10 GB (5.3 Mbps)`.

It needs the bundled MediaMTX. Other games are untouched.

### Tailscale names (MagicDNS) for Byparr

Byparr's address can be a Tailscale MagicDNS name instead of an IP: the full name
(`byparr-box.tail1234.ts.net:8193`) or the short one (`byparr-box:8193`). `http://` is added if you leave it
out. htv resolves the name inside the container, so the container has to use a resolver that knows the
tailnet. **Test** next to the address (setup wizard and Settings → Sources) checks exactly that, and says
"Can't resolve …" when it can't; the Status page and the log (`can't resolve <name>`) say the same.

- **Point the container at Tailscale's resolver** (`100.100.100.100`) when the host's resolver doesn't
  pass the tailnet on, and keep an ordinary resolver second: Tailscale's resolver doesn't always answer
  public names (on macOS it doesn't), and Docker moves on to the next server when the first can't answer.
  ```yaml
      dns: [100.100.100.100, 192.168.5.1]   # second: your usual resolver (192.168.5.1 under Colima; the router or 1.1.1.1 on Linux)
      dns_search: [tail1234.ts.net]         # your tailnet's suffix (tailscale status --json | jq -r .MagicDNSSuffix); needed for short names
  ```
- **Linux host running Tailscale (a Raspberry Pi, a mini PC).** If the host's `/etc/resolv.conf` lists
  `100.100.100.100` (Tailscale manages DNS itself), Docker passes it and the search domain on and nothing
  else is needed. If the host uses systemd-resolved (`nameserver 127.0.0.53`), add the lines above.
- **macOS with Colima.** Colima's resolver (`192.168.5.1`, which asks macOS) passes MagicDNS names on only
  some of the time, and short names never: add the lines above.
- **Byparr must listen on its Tailscale address.** A name that resolves to the `100.x` address still gets
  "connection refused" if Byparr is published only on the LAN address (for example
  `192.168.1.50:8193:8191` in its compose). Publish it on `0.0.0.0` or on the Tailscale IP as well.
- **Byparr in the same compose project** (profile `byparr`): no Tailscale needed, use `http://byparr:8191`.

### Bundled MediaMTX (1.15.0, pinned)

`docker/start.sh` writes two MediaMTX configs at start, from the settings below plus `HTV_TOKEN` (so the token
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
| `GET /health` | `{ ok, version, setUp }`, no token |
| `GET /`, `/setup`, `/status`, `/settings` | the web UI; `/admin/api/*` is its API (session cookie from the setup code or the token) |
| `GET /api/streams` | the scraped schedule plus `checks: { link: { status, at } }` |
| `GET /api/summary` | flat numbers for dashboards (e.g. a Homepage customapi widget) |
| `GET /api/channels` | per-channel health for the website (status, playable, mirrors, alternates); no mirror URLs |
| `GET /api/m3u`, `/api/xmltv` | the Jellyfin tuner and guide: per game a home, an away and (if any) a French channel, English first (`?all=1` lists every broadcaster) |
| `GET /live/<channel>.m3u8` | a channel's playlist, always from a working mirror |
| `GET /s/…` | the stream proxy; URLs are signed, so players fetch them without the token |
| `GET /logo/AWAY_vs_HOME.png` | thumbnails, no token (Jellyfin fetches them itself) |

Everything but `/health`, `/s/` and `/logo/` needs `Authorization: Bearer <token>` or `?token=<token>`.
