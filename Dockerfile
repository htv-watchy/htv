# htv: scrapes onhockey.tv, checks NHL links with headless Chromium around the clock, serves them to
# Jellyfin as a Live TV tuner, and re-serves every channel through a bundled MediaMTX (HLS for IPTV and
# TV apps). Every setting below is a default: override any of them with `environment:` in compose or
# `docker run -e`. Settings reference: README.md → Settings.

# MediaMTX is pinned to 1.15.0 on purpose: newer releases require a session cookie on HLS requests that
# IPTV and TV apps don't send (MEDIAMTX.md → Version pin).
FROM bluenviron/mediamtx:1.15.0 AS mediamtx

FROM node:24-bookworm-slim

# tini as PID 1 reaps the Chromium child processes it leaves behind.
RUN apt-get update && apt-get install -y --no-install-recommends tini ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npm ci --omit=dev \
 && npx playwright-core install --with-deps --only-shell chromium \
 && rm -rf /var/lib/apt/lists/* && npm cache clean --force

COPY --from=mediamtx /mediamtx /usr/local/bin/mediamtx
COPY src ./src
COPY docker ./docker

# ---- htv defaults (HTV_TOKEN has no default: set it at run time, never in the image) ----
ENV HTV_DATA=/data \
    HTV_PORT=8787 \
    HTV_CONCURRENCY=2 \
    HTV_REFRESH_MIN=5 \
    HTV_IDLE_REFRESH_MIN=30 \
    HTV_LEAD_MIN=30 \
    HTV_POST_GAME_MIN=30 \
    HTV_GAME_MIN=210 \
    HTV_DEMAND_MIN=20 \
    HTV_WARM_LINKS=3 \
    HTV_PLAYLIST_TIMEOUT_SEC=3 \
    HTV_SEGMENT_TIMEOUT_SEC=6 \
    HTV_STALL_SEC=8 \
    HTV_FAIL_BACKOFF_AFTER=3 \
    HTV_FAIL_BACKOFF_MAX_MIN=30 \
    HTV_FAIL_DEMAND_RETRY_SEC=120 \
    HTV_BROWSER_PAGES=2 \
    HTV_BROWSER_PAGE_IDLE_SEC=45 \
    HTV_CHROMIUM_NICE=15 \
    HTV_DISABLE_GPU=1 \
    HTV_BLOCK_HEAVY=1 \
    HTV_CONDENSE=broadcaster \
    HTV_MIN_SCORE=0.35 \
    HTV_BYPARR_URL=http://192.168.2.152:8193 \
    HTV_BYPARR_CONCURRENCY=1 \
    HTV_BYPARR_COOLDOWN_MIN=120 \
    HTV_SPORTSURGE_REFRESH_MIN=30 \
    HTV_EDGE_PORT=8888

# ---- bundled MediaMTX defaults (docker/start.sh writes its configs from these at start) ----
ENV HTV_MEDIAMTX=1 \
    HTV_MTX_HLS_PORT=8888 \
    HTV_MTX_FMP4_PORT=8898 \
    HTV_MTX_LOG_LEVEL=info \
    HTV_MTX_READ_TIMEOUT=30s \
    HTV_MTX_SEGMENT_DURATION=2s \
    HTV_MTX_SEGMENT_COUNT=4 \
    HTV_MTX_ALLOW_ORIGIN=* \
    HTV_MTX_ON_DEMAND_START_TIMEOUT=30s \
    HTV_MTX_ON_DEMAND_CLOSE_AFTER=60s \
    HTV_MTX_WEBRTC=0 \
    HTV_MTX_WEBRTC_PORT=8889 \
    HTV_MTX_WEBRTC_UDP_PORT=8189

VOLUME /data
# 8787 htv (playlists, guide, /live), 8888 MediaMTX MPEG-TS HLS, 8898 MediaMTX fMP4 HLS,
# 8889 + 8189/udp WebRTC (only with HTV_MTX_WEBRTC=1)
EXPOSE 8787 8888 8898 8889 8189/udp

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD ["node", "/app/docker/healthcheck.js"]

# -g: tini signals the whole process group, so htv and both MediaMTX servers stop together.
ENTRYPOINT ["tini", "-g", "--", "/app/docker/start.sh"]
