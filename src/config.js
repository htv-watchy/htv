// htv's settings: one schema, one saved file, environment variables as optional overrides.
//
// Every setting lives in <HTV_DATA>/htv-config.json, written by the web UI (src/admin.js). An environment
// variable with the same name still wins, so `docker run -e HTV_TEAM=EDM` keeps working, but nothing needs a
// .env file any more. Settings that are in neither place get the default below (these used to be the ENV
// lines of the Dockerfile).
//
// apply() runs before any other module is loaded (server.js, healthcheck.js) and puts the effective value of
// every setting in process.env, which is where the rest of the code reads them. docker/start.sh runs
// `node src/config.js --export` to get the same values for the MediaMTX configs it writes.
//
// First start of an image that has this file: if there is no saved config yet, the HTV_* values the container
// was started with (the old .env setup) are copied into it, so an upgrade needs nothing re-entered. A .env
// copied to <HTV_DATA>/import.env is merged in at the next start, then renamed import.env.imported: that is
// how a lean compose (no environment at all) takes over an old deployment's values.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// [key, group, label, default, opts]. Groups follow the Settings page. opts: type (text, number, secret, bool,
// select, list, edge), options for selects, hint, restart (needs a restart; true for all but a few), ro (shown,
// not editable here), advanced.
const S = [
  // Access
  ["HTV_TOKEN", "access", "Access token", "", { type: "secret", hint: "Clients send it as ?token= or an Authorization: Bearer header. 64 hex characters is plenty." }],
  // Network
  ["HTV_PORT", "network", "htv port", "8787", { type: "number", hint: "Playlists, guide and /live. Docker publishes it: keep compose's ports in step." }],
  ["HTV_MTX_HLS_PORT", "network", "HLS (MPEG-TS) port", "8888", { type: "number", hint: "/ch_<id>/index.m3u8, single audio track." }],
  ["HTV_MTX_FMP4_PORT", "network", "HLS (fMP4) port", "8898", { type: "number", hint: "Multi-audio sources. 0 = don't run it." }],
  ["HTV_EDGE_PORT", "network", "LAN playlist port", "8888", { type: "number", hint: "Port in LAN edge-playlist links (http://<host>:<port>/ch_<id>/…): the host port the HLS server is published on." }],
  // Public address
  ["HTV_EDGE_PUBLIC", "public", "Public addresses", "", { type: "edge", hint: "Clients that reach htv on one of these host names get playlist links to the public MediaMTX URL beside it (usually with a secret path). Everyone else gets http://<host>:<LAN playlist port>." }],
  // Sources
  ["HTV_BYPARR_URL", "sources", "Byparr address", "http://192.168.2.152:8193", { hint: "Captcha solver for the schedule, NHL API, link pages and SportSurge. An IP, a Docker service name or a Tailscale MagicDNS name, with its port: zimaboard:8193 or zimaboard.tail1234.ts.net:8193. Empty = run without one (or use <data>/byparr.json)." }],
  ["HTV_BYPARR_TOKEN", "sources", "Byparr token", "", { type: "secret", hint: "Sent as X-Byparr-Token." }],
  ["HTV_BYPARR_TIMEOUT_SEC", "sources", "Byparr timeout (s)", "60", { type: "number" }],
  ["HTV_BYPARR_CONCURRENCY", "sources", "Byparr solves at once", "1", { type: "number" }],
  ["HTV_BYPARR_COOLDOWN_MIN", "sources", "Byparr cooldown (min)", "120", { type: "number", hint: "A link Byparr already tried is left alone this long." }],
  ["HTV_SPORTSURGE_LEAD_MIN", "sources", "SportSurge lead (min)", "60", { type: "number", hint: "SportSurge pages are fetched only this long before a game." }],
  ["HTV_SPORTSURGE_REFRESH_MIN", "sources", "SportSurge refresh (min)", "30", { type: "number" }],
  // Channels
  ["HTV_CONDENSE", "channels", "Channel layout", "broadcaster", { type: "select", options: [["broadcaster", "One per broadcaster"], ["1", "Home, away and French per game"], ["0", "Every raw feed"]], hint: "Channel ids change with the layout: refresh Jellyfin and IPTV apps after switching." }],
  ["HTV_MIN_SCORE", "channels", "Link quality cutoff", "0.35", { type: "score", hint: "Broadcaster layout: mirrors scoring below this (0 to 1) are hidden. A side left with nothing keeps its best broadcaster." }],
  ["HTV_TEAM", "channels", "Team", "", { hint: "Serve only this NHL team (tricode such as EDM). Empty = every team." }],
  ["HTV_DEMAND_SCOPE", "channels", "Keep warm when tuned", "", { type: "select", options: [["", "This channel only"], ["game", "Every feed of the game"]], hint: "Every feed switches instantly but uses much more CPU." }],
  ["HTV_WARM_LINKS", "channels", "Mirrors kept checked", "3", { type: "number", hint: "Per channel while a game is near. 0 = all." }],
  ["HTV_WARM_TEAMS", "channels", "Teams kept running", "", { hint: "Tricodes, comma-separated, such as EDM. From the warm-up before puck drop until the game leaves the list, htv keeps the best home and the best away stream of each of their games running, so they open at once. Uses about 6 Mbps per stream even when nobody watches. Needs the bundled MediaMTX. Empty = off." }],
  // Storage
  ["HTV_DATA", "storage", "Data folder", "/data", { ro: true, hint: "Set by the image; this file lives here, so it can't be changed from this page. Mount a volume on it." }],
  ["HTV_LOGOS", "storage", "Logo folder", "", { hint: "Folder of AWAY_vs_HOME.png thumbnails. Empty = <data>/logos." }],
  // MediaMTX
  ["HTV_MEDIAMTX", "mediamtx", "Run bundled MediaMTX", "1", { type: "bool", hint: "Turn off to bring your own MediaMTX." }],
  ["HTV_MTX_LOG_LEVEL", "mediamtx", "Log level", "info", { type: "select", options: [["error", "error"], ["warn", "warn"], ["info", "info"], ["debug", "debug"]] }],
  ["HTV_MTX_SEGMENT_DURATION", "mediamtx", "Segment length", "2s", {}],
  ["HTV_MTX_SEGMENT_COUNT", "mediamtx", "Segments in playlist", "4", { type: "number" }],
  ["HTV_MTX_READ_TIMEOUT", "mediamtx", "Read timeout", "30s", { hint: "htv can take a while to find a mirror on a cold channel." }],
  ["HTV_MTX_ON_DEMAND_START_TIMEOUT", "mediamtx", "First viewer waits up to", "30s", {}],
  ["HTV_MTX_ON_DEMAND_CLOSE_AFTER", "mediamtx", "Stop after last viewer", "60s", {}],
  ["HTV_MTX_ALLOW_ORIGIN", "mediamtx", "Allowed origin", "*", {}],
  ["HTV_MTX_CONFIG", "mediamtx", "Custom config file (MPEG-TS)", "", { hint: "Path of a mounted mediamtx.yml to use instead of the generated one. Its source: line must carry the token." }],
  ["HTV_MTX_FMP4_CONFIG", "mediamtx", "Custom config file (fMP4)", "", {}],
  // WebRTC
  ["HTV_MTX_WEBRTC", "webrtc", "Enable WebRTC", "0", { type: "bool", hint: "Sub-second browser playback. Also publish 8889 and 8189/udp in compose and forward the UDP port for outside viewers." }],
  ["HTV_MTX_WEBRTC_PORT", "webrtc", "Signalling port", "8889", { type: "number" }],
  ["HTV_MTX_WEBRTC_UDP_PORT", "webrtc", "Media port (UDP)", "8189", { type: "number" }],
  ["HTV_MTX_WEBRTC_ADDITIONAL_HOSTS", "webrtc", "Advertised hosts", "", { type: "list", hint: "Public host names or IPs, comma-separated." }],
  ["HTV_MTX_WEBRTC_STUN", "webrtc", "STUN / TURN servers", "", { type: "list", hint: "Comma-separated, e.g. stun:stun.l.google.com:19302" }],
  // Advanced
  // Not in the wizard: in Docker it stays 0.0.0.0 and compose's ports: lines decide who can connect.
  ["HTV_HOST", "advanced", "Listen address (inside the container)", "0.0.0.0", { hint: "Keep 0.0.0.0 in Docker: who can connect is set by the ports: lines in compose. Must be an address the container has; otherwise htv falls back to 0.0.0.0." }],
  ["HTV_CONCURRENCY", "advanced", "Links checked at once", "2", { type: "number" }],
  ["HTV_REFRESH_MIN", "advanced", "Scrape interval (min)", "5", { type: "number" }],
  ["HTV_IDLE_REFRESH_MIN", "advanced", "Idle scrape interval (min)", "30", { type: "number", hint: "When no game is within 3 h." }],
  ["HTV_LEAD_MIN", "advanced", "Warm before puck drop (min)", "30", { type: "number" }],
  ["HTV_POST_GAME_MIN", "advanced", "Warm after the game (min)", "30", { type: "number" }],
  ["HTV_GAME_MIN", "advanced", "Assumed game length (min)", "210", { type: "number" }],
  ["HTV_DEMAND_MIN", "advanced", "Tuned channel stays warm (min)", "20", { type: "number" }],
  ["HTV_PLAYLIST_TIMEOUT_SEC", "advanced", "Playlist timeout (s)", "3", { type: "number" }],
  ["HTV_SEGMENT_TIMEOUT_SEC", "advanced", "Segment timeout (s)", "6", { type: "number" }],
  ["HTV_STALL_SEC", "advanced", "Stall after (s)", "8", { type: "number" }],
  ["HTV_PACE_MIN_SEC", "advanced", "Segment cushion, steady mirror (s)", "2", { type: "number", hint: "New segments are listed on a steady beat this far behind the mirror, so one posted late doesn't restart the stream." }],
  ["HTV_PACE_MAX_SEC", "advanced", "Segment cushion, bursty mirror (s)", "5", { type: "number", hint: "The most a mirror that posts segments in bursts is held back. 0 = no cushion." }],
  ["HTV_FAIL_BACKOFF_AFTER", "advanced", "Failures before back-off", "3", { type: "number" }],
  ["HTV_FAIL_BACKOFF_MAX_MIN", "advanced", "Longest back-off (min)", "30", { type: "number" }],
  ["HTV_FAIL_DEMAND_RETRY_SEC", "advanced", "Retry a watched backed-off link (s)", "120", { type: "number" }],
  ["HTV_BROWSER_PAGES", "advanced", "Browser pages for stream hosts", "2", { type: "number" }],
  ["HTV_BROWSER_PAGE_IDLE_SEC", "advanced", "Close idle browser page after (s)", "45", { type: "number" }],
  ["HTV_CHROMIUM_NICE", "advanced", "Link-check CPU priority (nice)", "15", { type: "number", hint: "0 = off." }],
  ["HTV_CHROMIUM_RECYCLE_MB", "advanced", "Relaunch the browser over (MB)", "1024", { type: "number", hint: "Only while no stream or check has used it for 10 min. 0 = off." }],
  ["HTV_CHROMIUM_MAX_AGE_H", "advanced", "Relaunch the browser after (h)", "24", { type: "number", hint: "Same idle rule. 0 = off." }],
  ["HTV_DISABLE_GPU", "advanced", "Start Chromium without GPU", "1", { type: "bool" }],
  ["HTV_BLOCK_HEAVY", "advanced", "Skip images, fonts and video in checks", "1", { type: "bool" }],
  ["HTV_LOG_PAGES", "advanced", "Log every page a check opens", "", { type: "bool" }],
  ["HTV_LIVE_SHARE_MS", "advanced", "Share /live polls within (ms)", "1500", { type: "number" }],
];
const SETTINGS = S.map(([key, group, label, def, o]) => ({ key, group, label, default: def, type: o.type || "text", ...o }));
const BY_KEY = Object.fromEntries(SETTINGS.map(s => [s.key, s]));
const SECRET = new Set(SETTINGS.filter(s => s.type === "secret").map(s => s.key));

const dataDir = (env = process.env) => path.resolve(env.HTV_DATA || "htv-data");
const file = (env = process.env) => path.join(dataDir(env), "htv-config.json");

function read(env = process.env) {
  try { return JSON.parse(fs.readFileSync(file(env), "utf8")).settings || {}; } catch { return null; }
}

// Written to a temp file and renamed, mode 600: it holds the token and secrets.
function write(settings, env = process.env) {
  const f = file(env);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const clean = {};
  for (const [k, v] of Object.entries(settings)) if (BY_KEY[k] && !BY_KEY[k].ro) clean[k] = String(v ?? "");
  const tmp = f + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: new Date().toISOString(), settings: clean }, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, f);
  return clean;
}

// The keys set by the real environment (docker run -e, compose `environment:`). docker/start.sh exports every
// effective value before starting node, so it records the original set in HTV_ENV_OVERRIDES first.
function overrides(env = process.env) {
  if (env.HTV_ENV_OVERRIDES !== undefined) return new Set(env.HTV_ENV_OVERRIDES.split(",").filter(Boolean));
  return new Set(SETTINGS.filter(s => s.key !== "HTV_DATA" && env[s.key] !== undefined).map(s => s.key));
}

// No saved config yet: keep what the container was started with. Only values that differ from the defaults
// are copied, so the file stays a list of real choices. Returns the keys copied, or null when nothing was done.
function migrate(env = process.env) {
  if (read(env) !== null) return null;
  const from = {};
  for (const k of overrides(env)) if (BY_KEY[k] && !BY_KEY[k].ro && env[k] !== BY_KEY[k].default) from[k] = env[k];
  write(from, env);
  return Object.keys(from);
}

// KEY=VALUE lines as docker compose reads a .env: comments, blank lines and optional quotes.
function parseEnvFile(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if (/^'.*'$/.test(v) || /^".*"$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    out[m[1]] = v;
  }
  return out;
}

// <HTV_DATA>/import.env: an old .env, merged over the saved settings once. Only known htv settings are taken
// (SECRET, HOST and the like belong to the reverse proxy). The old compose passed HTV_HLS_HOST_PORT on as
// HTV_EDGE_PORT, so that mapping is kept. Returns the keys imported, or null when there was no file.
function importEnvFile(env = process.env) {
  const f = path.join(dataDir(env), "import.env");
  let text;
  try { text = fs.readFileSync(f, "utf8"); } catch { return null; }
  const vals = parseEnvFile(text);
  if (vals.HTV_EDGE_PORT === undefined && vals.HTV_HLS_HOST_PORT) vals.HTV_EDGE_PORT = vals.HTV_HLS_HOST_PORT;
  const saved = read(env) || {};
  const got = [];
  for (const [k, v] of Object.entries(vals)) {
    if (!BY_KEY[k] || BY_KEY[k].ro || v === "" || v === "CHANGE_ME" || validate(k, v)) continue;
    saved[k] = normalize(k, v); got.push(k);
  }
  write(saved, env);
  fs.renameSync(f, f + ".imported");
  try { fs.chmodSync(f + ".imported", 0o600); } catch {}
  return got;
}

// Effective value and where it came from (env, saved, default) for every setting.
function resolve(env = process.env) {
  const saved = read(env) || {};
  const over = overrides(env);
  const out = {};
  for (const s of SETTINGS) {
    if (s.key === "HTV_DATA") out[s.key] = { value: dataDir(env), source: "image" };
    else if (over.has(s.key)) out[s.key] = { value: env[s.key] ?? "", source: "env" };
    else if (s.key in saved) out[s.key] = { value: saved[s.key], source: "saved" };
    else out[s.key] = { value: s.default, source: "default" };
  }
  return out;
}

function apply(env = process.env) {
  const over = [...overrides(env)];
  env.HTV_ENV_OVERRIDES = over.join(",");
  for (const [k, { value }] of Object.entries(resolve(env))) env[k] = value;
  return env;
}

// Set up = there is an access token. Until then the server serves only the setup page.
const isSetUp = (env = process.env) => !!resolve(env).HTV_TOKEN.value;

// A Byparr address may be typed without a scheme ("zimaboard:8193", "byparr.tail1234.ts.net:8193"):
// it gets http://, and a trailing slash is dropped. Hosts may be IPs, short names (Docker service names,
// Tailscale MagicDNS short names) or full names such as *.ts.net.
function normalizeUrl(v) {
  v = String(v ?? "").trim();
  if (v && !/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = "http://" + v;
  return v.replace(/\/+$/, "");
}
function urlError(v) {
  let u;
  try { u = new URL(v); } catch { return "not an address: use host:port or http://host:port"; }
  if (!/^https?:$/.test(u.protocol)) return "must be http:// or https://";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!host) return "needs a host name or IP";
  // Without a port, http:// means port 80, where Byparr never listens (it uses 8191; the Zimaboard publishes 8193).
  if (u.protocol === "http:" && !u.port) return "add Byparr's port, such as zimaboard:8193";
  if (!host.includes(":") && !/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*\.?$/i.test(host)) return "the host name has characters a DNS name can't have";
  return null;
}
const normalize = (key, value) => key === "HTV_BYPARR_URL" ? normalizeUrl(value)
  : key === "HTV_WARM_TEAMS" ? String(value ?? "").toUpperCase().split(",").map(s => s.trim()).filter(Boolean).join(",") : value;

const shq = v => "'" + String(v).replace(/'/g, "'\\''") + "'";

// Checks one value; returns an error message or null.
function validate(key, value) {
  const s = BY_KEY[key];
  if (!s) return "unknown setting";
  if (s.ro) return "can't be changed here";
  const v = String(value ?? "");
  if (/[\r\n\0]/.test(v)) return "must be one line";
  if (s.type === "number" && v !== "" && !/^\d+(\.\d+)?$/.test(v)) return "must be a number";
  if (s.type === "number" && /PORT$/.test(key) && v !== "" && !(+v >= 0 && +v <= 65535)) return "must be a port (0 to 65535)";
  if (s.type === "score" && !(v !== "" && +v >= 0 && +v <= 1)) return "must be between 0 and 1";
  if (s.type === "bool" && !["", "0", "1"].includes(v)) return "must be on or off";
  if (s.type === "select" && !s.options.some(([o]) => o === v)) return "not one of the choices";
  if (key === "HTV_TOKEN" && v.length < 16) return "use at least 16 characters";
  if (key === "HTV_HOST" && v && !require("net").isIP(v)) return "must be an IP address, such as 0.0.0.0";
  if (key === "HTV_TEAM" && v && !/^[A-Z]{2,3}$/.test(v)) return "use the team's tricode, such as EDM";
  if (key === "HTV_WARM_TEAMS" && v && !normalize(key, v).split(",").every(t => /^[A-Z]{2,3}$/.test(t))) return "use team tricodes separated by commas, such as EDM or EDM,CGY";
  if (key === "HTV_BYPARR_URL" && v) return urlError(normalizeUrl(v));
  if (key === "HTV_EDGE_PUBLIC" && v && !v.split(",").every(e => /^[^=\s]+=https?:\/\/\S+$/.test(e))) return "each entry is host=https://url";
  if (/^HTV_MTX_(SEGMENT_DURATION|READ_TIMEOUT|ON_DEMAND_START_TIMEOUT|ON_DEMAND_CLOSE_AFTER)$/.test(key) && !/^\d+(ms|s|m)$/.test(v)) return "a duration such as 2s";
  return null;
}

const newSetupCode = () => crypto.randomBytes(5).toString("base64url").toUpperCase().replace(/[^A-Z0-9]/g, "X").slice(0, 6);

module.exports = { normalize, normalizeUrl, SETTINGS, BY_KEY, SECRET, file, read, write, migrate, importEnvFile, parseEnvFile, resolve, apply, overrides, isSetUp, validate, newSetupCode };

// `node src/config.js --export`: migrate if needed, then print `export KEY='value'` lines for docker/start.sh.
if (require.main === module && process.argv[2] === "--export") {
  const copied = migrate();
  if (copied?.length) console.error(`htv: saved ${copied.length} settings from the environment to ${file()} (${copied.join(", ")})`);
  const imported = importEnvFile();
  if (imported) console.error(`htv: imported ${imported.length} settings from import.env (${imported.join(", ")}); renamed it import.env.imported`);
  const env = apply({ ...process.env });
  for (const s of SETTINGS) console.log(`export ${s.key}=${shq(env[s.key])}`);
  console.log(`export HTV_ENV_OVERRIDES=${shq(env.HTV_ENV_OVERRIDES)}`);
}
