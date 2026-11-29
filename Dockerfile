# htv: scrapes onhockey.tv, checks NHL links with headless Chromium around the clock, serves them to
# Jellyfin as a Live TV tuner, and re-serves every channel through a bundled MediaMTX (HLS for IPTV and
# TV apps). No settings are baked in: defaults live in src/config.js, the web UI saves the rest to
# /data/htv-config.json, and an environment variable overrides either. Settings reference: README.md → Settings.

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

# The settings file and caches live here (htv-config.json holds the token: keep the volume private).
ENV HTV_DATA=/data

VOLUME /data
# 8787 htv (playlists, guide, /live), 8888 MediaMTX MPEG-TS HLS, 8898 MediaMTX fMP4 HLS,
# 8889 + 8189/udp WebRTC (only with HTV_MTX_WEBRTC=1)
EXPOSE 8787 8888 8898 8889 8189/udp

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD ["node", "/app/docker/healthcheck.js"]

# -g: tini signals the whole process group, so htv and both MediaMTX servers stop together.
ENTRYPOINT ["tini", "-g", "--", "/app/docker/start.sh"]
