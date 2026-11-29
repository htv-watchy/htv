#!/usr/bin/env bash
# Runs htv and the bundled MediaMTX servers in one container. tini (PID 1, started with -g) reaps
# and forwards signals; this script stops everything and exits non-zero as soon as any one process
# dies, so Docker's restart policy brings the whole set back instead of leaving half a stack running.
set -euo pipefail

# Any command given to the container (docker run … node -e …) runs instead of the stack.
if [ "$#" -gt 0 ]; then exec "$@"; fi

# Settings come from <HTV_DATA>/htv-config.json (saved by the web UI), with environment variables as
# overrides and built-in defaults for the rest: src/config.js resolves them. Each run of the stack resolves
# them again in a subshell, so a restart from the web UI picks up what was just saved.
RESTART_CODE=75   # htv exits with this after "Save and restart"

# "a,b" -> ['a', 'b'] (YAML list).
yaml_list() { local IFS=, out="" x; for x in $1; do x="${x// /}"; [ -n "$x" ] && out+="${out:+, }'$x'"; done; echo "[$out]"; }

RUN=/tmp/htv-mediamtx
mkdir -p "$RUN" && chmod 700 "$RUN"

# One MediaMTX config per HLS variant. The source URL carries HTV_TOKEN, so the file is written at start
# (mode 600, inside the container only) and the token is never part of the image.
mtx_config() { # <variant> <port>
  cat <<YAML
logLevel: ${HTV_MTX_LOG_LEVEL}
readTimeout: ${HTV_MTX_READ_TIMEOUT}
rtsp: no
rtmp: no
srt: no
api: no
metrics: no
pprof: no
playback: no
hls: yes
hlsAddress: :$2
hlsVariant: $1
hlsSegmentDuration: ${HTV_MTX_SEGMENT_DURATION}
hlsSegmentCount: ${HTV_MTX_SEGMENT_COUNT}
hlsAlwaysRemux: no
hlsAllowOrigin: '${HTV_MTX_ALLOW_ORIGIN}'
$(webrtc_config "$1")
paths:
  "~^ch_([0-9a-f]+)\$":
    source: http://127.0.0.1:${HTV_PORT}/live/\$G1.m3u8?token=${HTV_TOKEN:-}
    sourceOnDemand: yes
    sourceOnDemandStartTimeout: ${HTV_MTX_ON_DEMAND_START_TIMEOUT}
    sourceOnDemandCloseAfter: ${HTV_MTX_ON_DEMAND_CLOSE_AFTER}
YAML
}

# WebRTC (sub-second browser playback) runs on the MPEG-TS server only, when HTV_MTX_WEBRTC=1.
webrtc_config() { # <variant>
  if [ "$HTV_MTX_WEBRTC" != "1" ] || [ "$1" != mpegts ]; then echo "webrtc: no"; return; fi
  echo "webrtc: yes"
  echo "webrtcAddress: :${HTV_MTX_WEBRTC_PORT}"
  echo "webrtcAllowOrigin: '${HTV_MTX_ALLOW_ORIGIN}'"
  echo "webrtcLocalUDPAddress: :${HTV_MTX_WEBRTC_UDP_PORT}"
  echo "webrtcAdditionalHosts: $(yaml_list "$HTV_MTX_WEBRTC_ADDITIONAL_HOSTS")"
  if [ -n "$HTV_MTX_WEBRTC_STUN" ]; then
    echo "webrtcICEServers2:"
    local IFS=, u; for u in $HTV_MTX_WEBRTC_STUN; do echo "  - url: ${u// /}"; done
  fi
}

run_stack() (
settings=$(node src/config.js --export) || exit 1
eval "$settings"
pids=()
node src/server.js & pids+=($!)

if [ "$HTV_MEDIAMTX" != "0" ]; then
  # A mounted file (HTV_MTX_CONFIG / HTV_MTX_FMP4_CONFIG) replaces the generated one. MediaMTX's own
  # MTX_<KEY> variables still apply on top, to both servers.
  start_mtx() { # <name> <variant> <port> <mounted config or empty>
    local cfg="$4"
    if [ -z "$cfg" ]; then
      cfg="$RUN/$1.yml"
      (umask 077; mtx_config "$2" "$3" > "$cfg")
    fi
    echo "mediamtx $1: $2 HLS on :$3 ($cfg)"
    mediamtx "$cfg" & pids+=($!)
  }
  start_mtx hls mpegts "$HTV_MTX_HLS_PORT" "${HTV_MTX_CONFIG:-}"
  if [ "$HTV_MTX_FMP4_PORT" != "0" ]; then
    start_mtx fmp4 fmp4 "$HTV_MTX_FMP4_PORT" "${HTV_MTX_FMP4_CONFIG:-}"
  fi
fi

# TERM first; Playwright's own SIGTERM handler closes Chromium but can leave node running (the engine then
# relaunches the browser), so anything still alive after HTV_STOP_GRACE_SEC gets KILL.
stop() {
  kill -TERM "${pids[@]}" 2>/dev/null || true
  for _ in $(seq "${HTV_STOP_GRACE_SEC:-8}"); do
    kill -0 "${pids[@]}" 2>/dev/null || break
    sleep 1
  done
  kill -KILL "${pids[@]}" 2>/dev/null || true
  wait || true
}
trap 'stop; exit 143' TERM INT

# First process to exit ends the stack.
set +e
wait -n "${pids[@]}"
code=$?
set -e
stop
exit "$code"
)

# tini -g signals the whole group; this shell just waits for the stack to finish stopping.
trap 'wait "$sub" 2>/dev/null; exit 143' TERM INT
while true; do
  run_stack & sub=$!
  set +e
  wait "$sub"
  code=$?
  set -e
  if [ "$code" = "$RESTART_CODE" ]; then echo "htv: restarting with the saved settings"; continue; fi
  echo "a process exited (code $code); stopping the container" >&2
  exit $(( code == 0 ? 1 : code ))
done
