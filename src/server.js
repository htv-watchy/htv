// htv server: scrapes onhockey.tv, checks every NHL link with headless Chromium around the
// clock, and serves the results as a Jellyfin Live TV tuner (M3U + XMLTV, one channel per
// feed of each game) plus the stream proxy those channels play through, and a small web UI for setup,
// settings and status (src/admin.js, src/ui/).
//
//   node src/server.js        (in Docker: see Dockerfile / docker-compose.yml)
//
// Settings: <HTV_DATA>/htv-config.json, saved by the web UI, with environment variables as overrides
// (src/config.js has the full list and defaults). The main ones:
//   HTV_PORT         port to listen on (default 8787)
//   HTV_HOST         address to bind (default 0.0.0.0)
//   HTV_TOKEN        if set, requests need "Authorization: Bearer <token>" or ?token=<token>
//   HTV_DATA         data directory for caches (default ./htv-data)
//   HTV_CONCURRENCY  links checked at once (default 2)
//   HTV_TEAM         serve just one team, NHL abbreviation such as EDM (default: every NHL game)
//   HTV_REFRESH_MIN  minutes between schedule scrapes near a game (default 5)
//   HTV_IDLE_REFRESH_MIN  minutes between scrapes when no game is within 3 h (default 30)
//   HTV_LEAD_MIN     minutes before a game starts that its links are warmed (default 30; old name HTV_PRIORITY_LEAD_MIN)
//   HTV_POST_GAME_MIN minutes after a game ends that it stays warm and listed (default 30)
//   HTV_GAME_MIN     assumed game length when the NHL scoreboard doesn't say it's over (default 210)
//   HTV_DEMAND_MIN   a game someone tuned stays warm and listed this long after the last poll (default 20)
//   HTV_BYPARR_URL   Byparr address (e.g. https://byparr.example.com); enables the SportSurge extra mirrors
//   HTV_BYPARR_TOKEN sent as X-Byparr-Token when set (both can instead go in <HTV_DATA>/byparr.json as {"url","token"})
//   HTV_SPORTSURGE_LEAD_MIN  fetch SportSurge pages from this long before a game (default 60)
//   HTV_SPORTSURGE_REFRESH_MIN  refetch a cached page after this long (default 15)
//   HTV_WARM_LINKS   mirrors per channel kept checked while a game is near (default 3, 0 = all)
//   HTV_WARM_TEAMS   teams whose games keep a home and an away stream running, e.g. EDM (default: none; src/warmer.js)
//   HTV_FAIL_BACKOFF_AFTER    consecutive failures before a link is backed off (default 3)
//   HTV_FAIL_BACKOFF_MAX_MIN  longest backoff in minutes; the delays grow 10, 30, 60 (default 60)
//   HTV_FAIL_DEMAND_RETRY_SEC a backed-off link someone tuned is still tried this often (default 120)
//   HTV_BROWSER_PAGES         open pages that fetch for browser-only stream hosts, most (default 3)
//   HTV_BROWSER_PAGE_IDLE_SEC close such a page after this long unused (default 60)

// Settings first: every other module reads process.env when it loads.
const config = require("./config");
{
  const copied = config.migrate(), imported = config.importEnvFile();
  if (copied?.length) console.log(`saved ${copied.length} settings from the environment to ${config.file()}`);
  if (imported) console.log(`imported ${imported.length} settings from import.env`);
}
config.apply();

const path = require("path");
const fs = require("fs");
const http = require("http");
const crypto = require("crypto");
const { Readable } = require("stream");

const engine = require("./engine");
const scraper = require("./scraper");
const checker = require("./checker");
const proxy = require("./proxy");
const stats = require("./stats");
const livetv = require("./livetv");
const pacer = require("./pacer");
const segcache = require("./segcache");
const warming = require("./warmer");
const { createAdmin } = require("./admin");

const PORT = +(process.env.HTV_PORT || 8787);
const HOST = process.env.HTV_HOST || "0.0.0.0";
const TOKEN = process.env.HTV_TOKEN || "";
const REFRESH_MS = +(process.env.HTV_REFRESH_MIN || 5) * 60 * 1000;
const VERSION = require("../package.json").version;

// Check scheduling. Links are only kept warm (rechecked every few minutes) from HTV_LEAD_MIN before a game
// starts until HTV_POST_GAME_MIN after it ends, and for a game someone tuned within HTV_DEMAND_MIN. A game
// ends when the NHL scoreboard says final, else HTV_GAME_MIN after the start. Past that window the game also
// leaves the playlists and the guide (unless someone is still watching it). Outside the window nothing is checked at all (no Chromium pages): a tune extracts on demand. While warm, each
// channel keeps only its best HTV_WARM_LINKS mirrors checked (0 = all); more are tried if those fail.
const cfg = livetv.settings();
const DEMAND_MS = +(process.env.HTV_DEMAND_MIN || 20) * 60 * 1000;
const WARM_LINKS = +(process.env.HTV_WARM_LINKS ?? 3);
// Tuning a channel keeps that channel's mirrors warm (they are what failover switches between), not every
// feed of the game. HTV_DEMAND_SCOPE=game restores the old behaviour (every feed of a tuned game stays warm).
const DEMAND_BY_GAME = process.env.HTV_DEMAND_SCOPE === "game";
const demandKey = g => (DEMAND_BY_GAME ? g.gameId : g.id);
// A condensed channel stands for several broadcasters' channels: demand on it counts for each of them.
const demandKeys = g => (DEMAND_BY_GAME ? [g.gameId] : g.members || [g.id]);
const demand = new Map(); // channel id (or game id) -> last tune time
const isDemanded = (g, now = Date.now()) => demandKeys(g).some(k => now - (demand.get(k) || 0) < DEMAND_MS);
const ended = new Map(); // game id -> when the NHL scoreboard was first seen saying it is over
let lastLabels = {}; // the scoreboard labels of the last schedule() run, for callers that must not wait on the NHL API
const winOpts = () => ({ cfg, ended, demanded: g => isDemanded(g) });

const DATA = path.resolve(process.env.HTV_DATA || "htv-data");
fs.mkdirSync(DATA, { recursive: true });
// Settings that were renamed or dropped: say so instead of ignoring them.
if (process.env.HTV_PRIORITY_LEAD_MIN && !process.env.HTV_LEAD_MIN) console.log("HTV_PRIORITY_LEAD_MIN is deprecated, use HTV_LEAD_MIN");
for (const [old, use] of [["HTV_PRIORITY_TEAMS", "HTV_TEAM (blank serves every team)"], ["HTV_IDLE_RECHECK_MIN", "HTV_IDLE_REFRESH_MIN (and nothing is rechecked when idle)"], ["HTV_IDLE_LINKS", "HTV_WARM_LINKS"]]) {
  if (process.env[old]) console.log(`${old} is ignored, use ${use}`);
}
// A stray rejection from a page or socket must not take the server down.
process.on("unhandledRejection", err => console.error("unhandled rejection:", err));
process.on("uncaughtException", err => console.error("uncaught exception:", err));

const log = (...a) => console.log(new Date().toISOString(), ...a);
const state = { data: null, error: null, scrapedAt: null, startedAt: new Date().toISOString() };
const streamsFile = () => path.join(DATA, "streams.json");

// The scrape is the only periodic network work when no game is near, so it slows down then: every
// REFRESH_MS from 3 h before a game until it ends, else every HTV_IDLE_REFRESH_MIN.
const IDLE_REFRESH_MS = +(process.env.HTV_IDLE_REFRESH_MIN || 30) * 60 * 1000;
let refreshTimer = null, nextScrapeAt = null;
async function refresh() {
  try {
    state.data = await scraper.scrape(streamsFile());
    state.error = null;
    state.scrapedAt = new Date().toISOString();
  } catch (err) {
    state.error = err.message || String(err);
    if (!state.data && fs.existsSync(streamsFile())) {
      state.data = JSON.parse(fs.readFileSync(streamsFile(), "utf8"));
    }
    log("scrape failed:", state.error);
  }
  await schedule().catch(err => log("schedule failed:", err.message || err));
  log(`schedule: ${state.data?.streams?.length ?? 0} links, ${engine.nhlLinks(state.data).length} NHL`);
  const near = livetv.hotLinks(state.data, { cfg: { ...cfg, leadMs: 3 * 60 * 60 * 1000 }, labels: lastLabels, ended, demanded: g => isDemanded(g) }).size > 0;
  const wait = state.error || near ? REFRESH_MS : IDLE_REFRESH_MS;
  nextScrapeAt = Date.now() + wait;
  refreshTimer = setTimeout(refresh, wait);
  refreshTimer.unref?.();
}

let lastHot = -1;
async function schedule() {
  const now = Date.now();
  const labels = lastLabels = await nhlLabels();
  const statuses = checker.statuses();
  const shown = channelList(statuses); // what the playlists list (condensed unless HTV_CONDENSE=0)
  // Raw per-broadcaster channels too: they can still be tuned (?all=1, old playlists) and must not read as "gone".
  const games = [...livetv.games(state.data, statuses, checker.score), ...(shown[0]?.members ? shown : [])];
  for (const g of games) if (livetv.isFinal(labels[g.name]) && !ended.has(g.gameId)) ended.set(g.gameId, now);
  for (const id of [...ended.keys()]) if (!games.some(g => g.gameId === id)) ended.delete(id);
  const hot = livetv.hotLinks(state.data, { labels, cfg, ended, demanded: g => isDemanded(g, now) });
  const warm = new Set(), watched = new Set();
  for (const g of games) if (isDemanded(g, now)) g.links.forEach(l => watched.add(l));
  // Only the channels people see are kept warm (their mirrors are ordered by stability); a hidden
  // broadcaster is checked once someone tunes it.
  // Per-broadcaster mode: mirrors dropped under HTV_MIN_SCORE stay tracked (normal recheck and backoff) so they can
  // come back; a `rescue` channel (no other broadcaster left for the home or away side) has every mirror re-pinged
  // now, past the failure backoff.
  const track = new Set();
  for (const g of shown) {
    const live = g.links.some(l => hot.has(l)) || (g.dropped || []).some(l => hot.has(l)) || isDemanded(g, now);
    if (!live) continue;
    (g.dropped || []).forEach(l => track.add(l));
    if (g.rescue) { g.links.forEach(l => { warm.add(l); watched.add(l); }); continue; }
    (WARM_LINKS > 0 ? g.links.slice(0, WARM_LINKS) : g.links).forEach(l => warm.add(l));
  }
  const rescued = shown.filter(g => g.rescue && g.links.some(l => warm.has(l)));
  if (rescued.length) log(`re-pinging ${rescued.map(g => `${g.name} · ${g.channel}`).join(", ")}: no home/away stream above HTV_MIN_SCORE`);
  for (const l of warm) track.delete(l);
  if (warm.size !== lastHot) log(`mode: ${warm.size ? `warm, keeping ${warm.size} links hot` : "idle"}`);
  lastHot = warm.size;
  checker.check([...warm, ...track], { hot: warm, demand: watched });
  dropFinished(games, labels, now);
}

// A game past its window is gone from the playlists: close the pages of any channel still on it.
function dropFinished(games, labels, now) {
  const over = new Set(games.filter(g => livetv.phase(g, labels[g.name], state.data, { now, cfg, ended, demanded: isDemanded(g, now) }) === "over").map(g => g.id));
  for (const id of current.keys()) if (!games.some(g => g.id === id)) over.add(id); // gone from the schedule altogether
  for (const id of over) {
    const entry = current.get(id);
    if (entry) { engine.pool.release(entry.capture.id); current.delete(id); pacer.forget(id); log(`closed ${id}: game is over`); }
    liveShared.delete(id);
  }
  for (const id of liveShared.keys()) if (!games.some(g => g.id === id)) liveShared.delete(id);
  for (const id of [...lastPoll.keys(), ...sharing]) if (!games.some(g => g.id === id)) { lastPoll.delete(id); sharing.delete(id); }
  for (const [key] of demand) if (!games.some(g => demandKey(g) === key)) demand.delete(key);
}

function authorized(req, url) {
  if (!TOKEN) return false; // not set up yet: nothing is served until the setup page has saved a token
  const bearer = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  return bearer === TOKEN || url.searchParams.get("token") === TOKEN;
}

function sendJson(res, code, body) {
  const json = JSON.stringify(body);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(json);
}

// Flat numbers for dashboards (e.g. a Homepage customapi widget).
async function summary() {
  const links = engine.nhlLinks(state.data);
  const st = checker.statuses();
  const count = s => links.filter(l => st[l] === s).length;
  const working = count("ok"), failed = count("fail");

  let games = null, nhlError = null;
  try {
    games = (await stats.scoreboard()).games || [];
  } catch (err) {
    nhlError = err.message || String(err);
  }
  const inState = (...states) => games ? games.filter(g => states.includes(g.gameState)).length : null;

  // Scrapes run every REFRESH_MS; missing two in a row means something is wrong.
  const stale = state.scrapedAt && Date.now() - Date.parse(state.scrapedAt) > 2 * REFRESH_MS + 60000;
  return {
    status: state.error ? "scrape failing" : !state.scrapedAt ? "starting" : stale ? "stale" : "ok",
    version: VERSION,
    uptimeSec: Math.round(process.uptime()),
    startedAt: state.startedAt,
    lastScrape: state.scrapedAt,
    scrapeError: state.error,
    links: links.length,
    workingLinks: working,
    failedLinks: failed,
    pendingLinks: links.length - working - failed,
    liveGames: inState("LIVE", "CRIT"),
    upcomingGames: inState("FUT", "PRE"),
    finishedGames: inState("OFF", "FINAL"),
    gamesToday: games ? games.length : null,
    nhlError,
  };
}

/* ---------------- Stream proxy ---------------- */

// Stream URLs carry no token: players fetch playlists and segments themselves and
// can't always send one (an Apple TV playing over AirPlay never does). Instead each
// URL is signed, so only URLs the server handed out work,
// and the proxy can't be used to fetch anything else.
const SIGNING_KEY = crypto.randomBytes(32);
const sign = (id, target) => crypto.createHmac("sha256", SIGNING_KEY).update(id + "\n" + target).digest("base64url").slice(0, 22);
// The path ends in a file name with the right extension: ffmpeg (Jellyfin) refuses HLS
// segments whose URL doesn't end in a media extension. Upstream names are kept when they
// are real media types; disguised ones (".png", none) get the usual type for their kind.
const MEDIA_EXT = {
  playlist: ["m3u8"],
  segment: ["ts", "aac", "ac3", "eac3", "mp3", "m4a"],
  fragment: ["m4s", "mp4", "m4a", "m4v"],
  init: ["mp4", "m4s"],
  key: ["key"],
};
function fileName(target, kind) {
  const ext = /\.([a-z0-9]{1,5})$/i.exec(new URL(target).pathname)?.[1]?.toLowerCase();
  return "s." + (MEDIA_EXT[kind]?.includes(ext) ? ext : MEDIA_EXT[kind]?.[0] || "bin");
}
// Root-relative, so it works on whatever address the client reached the server on.
const streamUrl = (id, target, kind = "playlist") =>
  `/s/${id}/${sign(id, target)}/${fileName(target, kind)}?u=${encodeURIComponent(target)}`;

async function serveStream(req, res, url) {
  const [, , id, sig] = url.pathname.split("/");
  const target = url.searchParams.get("u") || "";
  const expected = sign(id || "", target);
  if (!sig || sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return sendJson(res, 403, { error: "bad stream url" });
  }
  const timeout = proxy.isPlaylist(target, "") ? PLAYLIST_TIMEOUT_MS : SEGMENT_TIMEOUT_MS;
  const get = async () => proxy.respond(await engine.fetcher(), id, target, req.headers.range, (u, kind) => streamUrl(id, u, kind), timeout);
  // Upstream hiccups with a lone 5xx now and then; one retry saves the player from erroring out. A request that
  // never reached the mirror (timeout, reset) already cost its full timeout, so it is not retried: the mirror is dead.
  const load = async () => {
    let r = await get();
    if (r.status >= 500 && !r.headers.get("x-htv-fetch-error")) r = await get();
    if (r.status >= 400 && r.status !== 416) { log(`stream ${r.status} ${target.slice(0, 90)}`); markDown(id, r.headers.has("x-htv-unreadable")); }
    return r;
  };
  // A stream kept warm is pulled in two formats: download each segment once. That goes on after the warmer lets go
  // of it, for the minutes MediaMTX keeps pulling and for anyone still watching (sharing is cleared with lastPoll).
  const warmId = warmer && !req.headers.range && !proxy.isPlaylist(target, "") && [...current].find(([ch, e]) => e.capture.id === id && (warmer.has(ch) || sharing.has(ch)))?.[0];
  if (warmId) sharing.add(warmId);
  if (warmId) {
    const s = await segments.get(`${id}\n${target}`, async () => {
      const r = await load();
      return { status: r.status, headers: Object.fromEntries(r.headers), body: Buffer.from(await r.arrayBuffer()) };
    });
    warmer.count(warmId, s.body.length, s.hit);
    res.writeHead(s.status, s.headers);
    return res.end(req.method === "HEAD" ? undefined : s.body);
  }
  const r = await load();
  res.writeHead(r.status, Object.fromEntries(r.headers));
  if (!r.body || req.method === "HEAD") return res.end();
  const body = Readable.fromWeb(r.body);
  res.on("close", () => body.destroy());
  body.on("error", () => res.destroy()).pipe(res);
}

/* ---------------- Jellyfin Live TV ---------------- */

// "http://192.168.2.152:8787": whatever address the client reached us on.
const baseUrl = req => `${req.headers["x-forwarded-proto"] || "http"}://${req.headers.host}`;

async function nhlLabels() {
  const names = [...new Set((state.data?.streams || [])
    .filter(r => engine.NHL_LEAGUES.includes(r.league.toLowerCase())).map(r => r.game))];
  try { return await stats.labels(names); } catch { return {}; }
}

// Thumbnails: <logos>/AWAY_vs_HOME.png, one per matchup. Served without a token because
// Jellyfin fetches them itself; the strict name check keeps it to files in that folder.
const logosDir = () => process.env.HTV_LOGOS || path.join(DATA, "logos");
const logoFile = label => (label?.away && label?.home ? `${label.away}_vs_${label.home}.png` : null);
const logoUrl = (req, label) => {
  const f = logoFile(label);
  return f && fs.existsSync(path.join(logosDir(), f)) ? `${baseUrl(req)}/logo/${f}` : null;
};

function serveLogo(res, name) {
  if (!/^[A-Z]{2,4}_vs_[A-Z]{2,4}\.png$/.test(name)) return sendJson(res, 404, { error: "not found" });
  const file = path.join(logosDir(), name);
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return sendJson(res, 404, { error: "not found" });
    res.writeHead(200, { "Content-Type": "image/png", "Content-Length": st.size, "Cache-Control": "public, max-age=86400" });
    fs.createReadStream(file).on("error", () => res.destroy()).pipe(res);
  });
}

// "http://192.168.2.152:8888": MediaMTX (HLS) on the same host the client reached us on.
const EDGE_PORT = process.env.HTV_EDGE_PORT || "8888";
// HTV_EDGE_PUBLIC="htvsource.duckdns.org=https://htvhls.duckdns.org": a client that reached us on a
// public name gets that name's MediaMTX URL; LAN clients keep <same host>:8888.
const EDGE_PUBLIC = Object.fromEntries((process.env.HTV_EDGE_PUBLIC || "").split(",").filter(Boolean).map(e => e.split(/=(.*)/s).slice(0, 2)));
const edgeUrl = req => {
  const host = (req.headers.host || "").replace(/:\d+$/, "");
  return EDGE_PUBLIC[host] || `${req.headers["x-forwarded-proto"] || "http"}://${host}:${EDGE_PORT}`;
};

// Channels as listed: condensed to home/away/French per game unless HTV_CONDENSE=0 or ?all=1.
const CONDENSE = process.env.HTV_CONDENSE !== "0";
const channelList = (statuses, all = false) =>
  CONDENSE && !all ? livetv.condense(state.data, statuses, checker.score) : livetv.games(state.data, statuses, checker.score);

async function liveList(req, res, format, edge = false) {
  const statuses = checker.statuses();
  const all = new URL(req.url, "http://x").searchParams.get("all") === "1";
  let list = channelList(statuses, all);
  // The edge playlist hides channels whose mirrors all failed their check (unchecked ones stay),
  // so MediaMTX doesn't list or pull dead streams.
  if (edge) list = list.filter(g => !g.links.every(l => statuses[l] === "fail"));
  const labels = await nhlLabels();
  const now = Date.now();
  if (format === "m3u") {
    res.writeHead(200, { "Content-Type": "audio/x-mpegurl; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(livetv.m3u(list, labels, baseUrl(req), TOKEN, l => logoUrl(req, l), state.data || {}, now, edge ? edgeUrl(req) : null, winOpts()));
  }
  res.writeHead(200, { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "no-store" });
  res.end(livetv.xmltv(list, labels, state.data || {}, l => logoUrl(req, l), now, winOpts()));
}

// Per-channel health for the website (Caddy serves it as /<SECRET>/channels.json). Same channels and ids as
// the edge playlist, plus the ones it hides because every mirror failed (status "down"). Mirror URLs are
// left out on purpose. status: "ok" (a mirror works), "unstable" (works but its success rate is under 50%),
// "unchecked" (nothing checked yet; playable, may take ~30 s to start), "down" (every mirror failed).
async function channelsJson(req) {
  const statuses = checker.statuses();
  const list = channelList(statuses);
  const labels = await nhlLabels();
  const now = Date.now();
  const shown = livetv.listed(list, labels, state.data || {}, { ...winOpts(), now });
  const checks = checker.snapshot();
  const channels = shown.map(g => {
    const st = g.links.map(l => statuses[l]);
    const ok = st.filter(s => s === "ok").length, failed = st.filter(s => s === "fail").length;
    const best = g.links.length ? Math.max(...g.links.map(checker.score)) : 0;
    const lastCheck = Math.max(0, ...g.links.map(l => checks[l]?.at || 0)) || null;
    const status = !g.links.length || failed === g.links.length ? "down" : ok ? (best < 0.5 ? "unstable" : "ok") : "unchecked";
    const label = labels[g.name];
    const start = livetv.startTime(g, label, state.data || {});
    return {
      id: g.id,
      path: `ch_${g.id}/index.m3u8`,
      tvgId: `htv-${g.id}`,
      name: livetv.channelName(g, label),
      gameId: g.gameId,
      game: label ? `${label.away} @ ${label.home}` : g.name,
      broadcaster: g.channel || null,
      role: g.role || null,
      group: livetv.groupOf(g, label, state.data || {}, now, winOpts()),
      start: start ? new Date(start).toISOString() : null,
      status,
      playable: status !== "down",
      playing: current.has(g.id),
      warm: !!warmer?.has(g.id), // kept running by HTV_WARM_TEAMS, watched or not
      score: Math.round(best * 100) / 100,
      mirrors: { total: g.links.length, ok, failed, unchecked: g.links.length - ok - failed },
      lastCheckAt: lastCheck ? new Date(lastCheck).toISOString() : null,
    };
  });
  // Other channels for the same game in failover order (same side first, then best first), so a player
  // that switches to the first playable one keeps a home viewer on a home feed (livetv.failoverOrder).
  const rank = { ok: 0, unstable: 1, unchecked: 2, down: 3 };
  const byId = new Map(channels.map(c => [c.id, c]));
  for (const g of shown) {
    const c = byId.get(g.id);
    const others = shown.filter(o => o.gameId === g.gameId && o.id !== g.id);
    const better = (a, b) => { const x = byId.get(a.id), y = byId.get(b.id); return rank[x.status] - rank[y.status] || y.score - x.score; };
    c.alternates = livetv.failoverOrder(g, others, better).map(o => o.id);
  }
  const s = await summary();
  return {
    generatedAt: new Date(now).toISOString(),
    server: { status: s.status, version: VERSION, uptimeSec: s.uptimeSec, lastScrape: s.lastScrape, scrapeError: s.scrapeError, liveGames: s.liveGames },
    channels,
  };
}

// Extract up to a few links at once and keep the first that works; the rest are
// cancelled. Dropping the request (Jellyfin giving up) cancels them all.
async function firstWorking(links, res) {
  const controllers = links.map(() => new AbortController());
  res.on("close", () => { if (!res.writableFinished) controllers.forEach(c => c.abort()); });
  try {
    return await Promise.any(links.map(async (link, i) => {
      checker.noteTry(link);
      const capture = await engine.extractVerified(link, { signal: controllers[i].signal });
      if (controllers[i].signal.aborted) throw new Error("cancelled");
      checker.record(link, capture ? "ok" : "fail", capture);
      if (!capture) throw new Error("no stream");
      return capture;
    }));
  } catch {
    return null;
  } finally {
    controllers.forEach(c => c.abort());
  }
}

// The mirror each channel is playing right now. Jellyfin's ffmpeg polls /live/<id>.m3u8
// for the whole viewing, so the server can swap a dead mirror for another one between two
// polls and the player never sees it. Playlist sequence numbers keep counting across a swap.
const current = new Map(); // channel id -> { link, capture, offset, end, sig, advancedAt }
// Failing over fast matters more than waiting out a slow mirror: a playlist that takes over 6 s, a segment
// over 12 s (3x a typical segment), or a playlist frozen for 12 s+ counts as dead and the channel moves on.
const PLAYLIST_TIMEOUT_MS = +(process.env.HTV_PLAYLIST_TIMEOUT_SEC || 6) * 1000;
const SEGMENT_TIMEOUT_MS = +(process.env.HTV_SEGMENT_TIMEOUT_SEC || 12) * 1000;
const STALL_MIN_MS = +(process.env.HTV_STALL_SEC || 12) * 1000;
// Jellyfin, MediaMTX and UHF each poll a channel every few seconds, and every poll costs an upstream playlist
// fetch through the browser. Polls close together share one result, so each client sees the same window.
const LIVE_SHARE_MS = +(process.env.HTV_LIVE_SHARE_MS || 1500);
const liveShared = new Map(); // channel id -> { at (0 while resolving), p }
const lastPoll = new Map(); // channel id -> last /live poll (only with HTV_WARM_TEAMS)
const sharing = new Set(); // channels whose segments go through the segment cache: kept warm now, or were
const captureLink = new Map(); // capture id -> link, to blame the right one for a failed segment

// The pacer sizes each mirror's cushion from when its segments appear. Players poll only every segment or so,
// which would make an on-time segment look up to one segment late, so while someone is watching (a poll in the
// last WATCH_MS) the playing mirror's playlist is also read every PACE_POLL_MS. A failure here changes nothing:
// failover stays with the players' own polls.
const PACE_POLL_MS = 1000, WATCH_MS = 15000;
let pacePolling = false;
setInterval(async () => {
  if (pacePolling) return;
  pacePolling = true;
  try {
    await Promise.all([...current].map(async ([id, entry]) => {
      const watched = liveShared.get(id)?.at;
      if (!watched || Date.now() - watched > WATCH_MS || entry.stale) return;
      const text = await livePlaylist(entry.capture).catch(() => null);
      if (!text || current.get(id) !== entry) return; // the channel moved on meanwhile
      pacer.observe(id, entry.link, renumber(entry, text, false), false);
    }));
  } finally { pacePolling = false; }
}, PACE_POLL_MS).unref();

// A mirror's playlist as one media playlist (the best variant of a master), or null.
async function livePlaylist(capture) {
  const wrap = (u, kind) => streamUrl(capture.id, u, kind);
  const fetchText = async target => {
    const r = await proxy.respond(await engine.fetcher(), capture.id, target, null, wrap, PLAYLIST_TIMEOUT_MS);
    const text = r.ok ? await r.text() : "";
    return text.startsWith("#EXTM3U") ? text : null;
  };
  let text = await fetchText(capture.url);
  if (text?.includes("#EXT-X-STREAM-INF")) {
    const lines = text.split(/\r?\n/);
    let best = null, bw = -1;
    lines.forEach((l, i) => {
      const b = l.startsWith("#EXT-X-STREAM-INF") ? +/BANDWIDTH=(\d+)/.exec(l)?.[1] || 0 : -1;
      if (b > bw && lines[i + 1]) { bw = b; best = lines[i + 1]; }
    });
    const target = best && new URL(best, "http://x").searchParams.get("u");
    text = target ? await fetchText(target) : null;
  }
  return text;
}

// Renumber a mirror's playlist so sequence numbers never go backwards for the channel. A swap also resets
// the timestamps, so the new mirror's first segment gets #EXT-X-DISCONTINUITY, and keeps it (entry.disc is
// its renumbered sequence) on every later poll until it leaves the window: a player that polls again or
// joins late must still see the break, or it reads the jump as continuous and freezes or repeats.
function renumber(entry, text, switched) {
  const seq = +/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)?.[1] || 0;
  if (switched) {
    entry.offset = Math.max(0, entry.end - seq);
    entry.disc = seq + entry.offset;
  }
  const first = seq + entry.offset;
  const count = (text.match(/^#EXTINF/gm) || []).length;
  entry.end = Math.max(entry.end, first + count);
  let out = text.replace(/#EXT-X-MEDIA-SEQUENCE:\d+\s*/, "");
  out = out.replace(/(#EXT-X-TARGETDURATION:\d+)/, `$1\n#EXT-X-MEDIA-SEQUENCE:${first}`);
  if (entry.disc == null) return out;
  const at = entry.disc - first;
  if (at < 0) { entry.disc = null; return out; }
  let n = -1;
  return out.replace(/^#EXTINF/gm, m => (++n === at ? "#EXT-X-DISCONTINUITY\n" + m : m));
}

// The playlist URL of a browser-only host carries a token that can expire. A mirror that was working and
// now fails is first re-extracted from fresh pages (at most once per REFRESH_GAP_MS, so a link that is really
// dead can't loop) and only marked down if that fails too.
const REFRESH_GAP_MS = 30 * 1000;
const canRefresh = e => engine.isBrowserOnly(e.capture.url) && Date.now() - e.refreshedAt > REFRESH_GAP_MS;

// A stream that fails (playlist or segment) is dropped from its channel; the next poll picks another mirror.
// `force` skips the refresh: the capture is already a refreshed one, the refresh failed, or its video can't be read.
function markDown(id, force = false) {
  const link = captureLink.get(id);
  if (!link) return;
  const playing = [...current].filter(([, e]) => e.capture.id === id);
  if (!force && playing.length && playing.every(([, e]) => canRefresh(e))) {
    playing.forEach(([, e]) => (e.stale = true)); // the next poll re-extracts it
    return;
  }
  checker.record(link, "fail");
  engine.pool.release(id);
  for (const [ch, e] of playing) { current.delete(ch); log(`down ${link}`); }
}

// A fresh capture of the playing link, swapped into the channel; returns its playlist, or null.
async function refreshCapture(entry, res) {
  const ac = new AbortController();
  const onClose = () => { if (!res.writableFinished) ac.abort(); };
  res.on("close", onClose);
  entry.refreshedAt = Date.now();
  try {
    const capture = await engine.extractVerified(entry.link, { signal: ac.signal });
    if (!capture || ac.signal.aborted) return null;
    captureLink.set(capture.id, entry.link);
    const text = await livePlaylist(capture).catch(() => null);
    if (!text) return null;
    engine.pool.release(entry.capture.id);
    entry.capture = capture;
    entry.stale = false;
    checker.record(entry.link, "ok", capture);
    log(`refresh ${entry.link} (playlist stopped loading, took a fresh capture)`);
    return text;
  } finally {
    res.off("close", onClose);
  }
}

// Jellyfin tuning in to a channel (a feed of a game) or polling it: serve the playlist of a
// working mirror, preferring the one already playing, then captures the background checks
// took, then a fresh extraction.
async function live(req, res, url) {
  const id = /^\/live\/([0-9a-f]+)\.m3u8$/.exec(url.pathname)?.[1];
  const statuses = checker.statuses();
  // A condensed channel (merged broadcasters) or, for old playlists and ?all=1, a single broadcaster's.
  // Unfiltered, so a channel someone is watching doesn't vanish when its mirrors drop under HTV_MIN_SCORE.
  const game = livetv.condense(state.data, statuses, checker.score, { filter: false }).find(g => g.id === id)
    || livetv.games(state.data, statuses, checker.score).find(g => g.id === id);
  if (!game) return sendJson(res, 404, { error: "unknown channel" });
  // A finished game has left the playlists; a viewer who is still polling it keeps it alive through `demand`.
  if (livetv.phase(game, lastLabels[game.name], state.data, { cfg, ended, demanded: isDemanded(game) }) === "over") return sendJson(res, 404, { error: "unknown channel" });
  // Someone is watching (ffmpeg polls this for the whole viewing): keep this game's mirrors warm.
  const fresh = !isDemanded(game);
  for (const k of demandKeys(game)) demand.set(k, Date.now());
  if (warmer) lastPoll.set(id, Date.now());
  if (fresh) schedule().catch(() => {});

  // Poll within LIVE_SHARE_MS of a finished resolve, or during one, and share its result.
  let shared = liveShared.get(id);
  if (!shared || (shared.at && Date.now() - shared.at >= LIVE_SHARE_MS)) {
    const mine = shared = { at: 0, p: null };
    mine.p = resolveLive(id, game, res).then(r => {
      mine.at = Date.now();
      if (!r && liveShared.get(id) === mine) liveShared.delete(id); // never share a failure
      return r;
    }, err => {
      if (liveShared.get(id) === mine) liveShared.delete(id);
      throw err;
    });
    liveShared.set(id, mine);
  }
  const r = await shared.p;
  if (res.destroyed) return;
  if (!r) return sendJson(res, 503, { error: "no working stream for this channel right now" });
  res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store" });
  // Cut at serve time, not resolve time: a poll that shares an earlier resolve still gets segments now due.
  res.end(pacer.cut(id, r));
}

// When every mirror of a channel is down, the mirrors of the game's other broadcasts it may switch to:
// channel by channel in livetv.failoverOrder (same side, then best first), each channel's mirrors best first.
// Raw per-broadcaster channels, so a home channel can also use home broadcasters the list hides.
function fallbackLinks(game) {
  const own = new Set(game.links);
  const best = c => Math.max(0, ...c.links.map(checker.score));
  const others = livetv.games(state.data, checker.statuses(), checker.score).filter(c => c.gameId === game.gameId && c.links.some(l => !own.has(l)));
  const ordered = livetv.failoverOrder(game, others, (a, b) => best(b) - best(a));
  return [...new Set(ordered.flatMap(c => c.links))].filter(l => !own.has(l));
}
const channelOf = link => (state.data?.streams || []).find(r => r.link === link)?.channel || "another broadcast";

// The playlist for channel `id` right now (renumbered), or null: the mirror already playing, else a
// failover. `res` is the poll that triggered it; if that client hangs up, pending extractions are dropped.
async function resolveLive(id, game, res) {
  let text = null, entry = current.get(id), switched = false, refreshed = false, borrowed = false;
  if (entry) {
    let stalled = false;
    text = entry.stale ? null : await livePlaylist(entry.capture).catch(() => null);
    if (text && livetv.stalled(entry, text, Date.now(), STALL_MIN_MS)) { log(`stall ${entry.link}`); text = null; stalled = true; }
    // A frozen playlist is not an expired token; only a playlist that stopped loading is worth a refresh.
    if (!text && !stalled && canRefresh(entry)) {
      text = await refreshCapture(entry, res).catch(() => null);
      if (text) switched = refreshed = true;
    }
    if (!text) markDown(entry.capture.id, true);
  }
  if (!text) {
    switched = !!entry;
    const prev = entry?.end ?? 0;
    const tried = new Set(entry ? [entry.link] : []);
    const adopt = async (link, capture) => {
      tried.add(link);
      captureLink.set(capture.id, link);
      if (captureLink.size > 500) captureLink.delete(captureLink.keys().next().value);
      const t = await livePlaylist(capture).catch(() => null);
      if (!t) { checker.record(link, "fail"); return false; }
      entry = { link, capture, offset: 0, end: prev, sig: null, advancedAt: Date.now(), refreshedAt: Date.now() };
      livetv.stalled(entry, t);
      current.set(id, entry);
      text = t;
      return true;
    };
    for (const link of game.links) {
      const capture = tried.has(link) ? null : checker.recentCapture(link);
      if (capture && proxy.hasContext(capture.id) && await adopt(link, capture)) break;
    }
    if (!text) {
      const statuses = checker.statuses();
      const rest = game.links.filter(l => !tried.has(l) && statuses[l] !== "fail");
      // Links backed off after repeated failures are skipped unless their short retry interval has passed.
      const links = (rest.length ? rest : game.links.filter(l => !tried.has(l))).filter(l => checker.mayTry(l, true)).slice(0, 3);
      const capture = await firstWorking(links, res);
      if (!res.destroyed && capture) await adopt(links.find(l => checker.recentCapture(l)?.id === capture.id) || links[0], capture);
    }
    // Nothing of this channel works: borrow from the game's other broadcasts, same side first.
    if (!text && !res.destroyed) {
      const links = fallbackLinks(game).filter(l => !tried.has(l));
      for (const link of links) {
        const capture = checker.recentCapture(link);
        if (capture && proxy.hasContext(capture.id) && await adopt(link, capture)) { borrowed = true; break; }
      }
      if (!text) {
        const statuses = checker.statuses();
        const next = links.filter(l => !tried.has(l) && statuses[l] !== "fail" && checker.mayTry(l, true)).slice(0, 3);
        const capture = next.length ? await firstWorking(next, res) : null;
        if (!res.destroyed && capture && await adopt(next.find(l => checker.recentCapture(l)?.id === capture.id) || next[0], capture)) borrowed = true;
      }
    }
  }
  if (res.destroyed) return null;
  if (!text) { log(`live fail ${game.name} · ${game.channel}`); return null; }
  const out = renumber(entry, text, switched);
  pacer.observe(id, entry.link, out, switched);
  const pace = pacer.info(id);
  log(`live ok   ${game.name} · ${game.channel}${refreshed ? " (refreshed)" : borrowed ? ` (switched to ${channelOf(entry.link)})` : switched ? " (switched mirror)" : ""}${pace ? ` · cushion ${(pace.delayMs / 1000).toFixed(1)}s` : ""}`);
  return out;
}

/* ---------------- Streams kept running (HTV_WARM_TEAMS) ---------------- */

const WARM_TEAMS = warming.parseTeams(process.env.HTV_WARM_TEAMS);
const segments = segcache.create();
let warmer = null;

function startWarmer() {
  if (!WARM_TEAMS.length) return;
  if (process.env.HTV_MEDIAMTX === "0") return log("HTV_WARM_TEAMS needs the bundled MediaMTX (HTV_MEDIAMTX=1): nothing is kept running");
  const ports = [process.env.HTV_MTX_HLS_PORT || "8888", process.env.HTV_MTX_FMP4_PORT || "0"].filter(p => p !== "0");
  // The first request makes MediaMTX open the channel and is answered once it has video. One format is enough
  // to call the stream alive: a source with several audio tracks may only work as fMP4.
  const ask = async (port, id) => {
    const r = await fetch(`http://127.0.0.1:${port}/ch_${id}/index.m3u8`, { signal: AbortSignal.timeout(45000) });
    await r.text();
    return r.ok;
  };
  const [, n, unit] = /^(\d+)(ms|s|m)$/.exec(process.env.HTV_MTX_ON_DEMAND_CLOSE_AFTER || "60s") || [, 60, "s"];
  const closeMs = 70000 + n * { ms: 1, s: 1000, m: 60000 }[unit]; // MediaMTX drops the idle HLS session after 60 s, then waits this long
  warmer = warming.create({
    teams: WARM_TEAMS, log, closeMs,
    // By the clock alone: the warmer's own pulls count as demand, which would keep a game going for ever.
    games() {
      const byGame = new Map(), now = Date.now();
      for (const c of channelList(checker.statuses())) {
        const label = lastLabels[c.name];
        if (livetv.phase(c, label, state.data || {}, { now, cfg, ended }) !== "warm") continue;
        if (!byGame.has(c.gameId)) byGame.set(c.gameId, { gameId: c.gameId, name: c.name, started: now >= livetv.startTime(c, label, state.data || {}), channels: [] });
        byGame.get(c.gameId).channels.push(c);
      }
      return [...byGame.values()];
    },
    status: l => checker.statuses()[l],
    score: checker.score,
    playing: id => current.get(id)?.link,
    probe: async id => (await Promise.all(ports.map(p => ask(p, id).catch(() => false)))).some(Boolean),
    // Forget the demand its pulls left behind, or the game would stay listed for HTV_DEMAND_MIN more. Someone
    // still watching has polled in the last seconds and keeps theirs.
    released: id => setTimeout(() => {
      if (warmer.has(id) || Date.now() - (lastPoll.get(id) || 0) < 20000) return;
      const g = livetv.condense(state.data, {}, checker.score, { filter: false }).find(c => c.id === id) || { id };
      for (const k of demandKeys(g)) if (demand.get(k) <= (lastPoll.get(id) || 0)) demand.delete(k);
      lastPoll.delete(id);
      sharing.delete(id);
    }, closeMs + 20000).unref(),
  });
  log(`keeping a home and an away stream running for ${WARM_TEAMS.join(", ")} games`);
  const tick = () => { try { warmer.tick(); segments.trim(); } catch (err) { log("warmer failed:", err.message || err); } };
  tick();
  setInterval(tick, warming.POLL_MS);
}

/* ---------------- HTTP ---------------- */

// What the web UI's Status page shows besides its own MediaMTX and Byparr checks.
async function adminStatus() {
  const [s, ch] = await Promise.all([summary(), channelsJson(null).catch(() => ({ channels: [] }))]);
  const sportsurge = new Set((state.data?.streams || []).filter(r => /sportsurge/i.test(r.link || "")).map(r => r.game)).size;
  return {
    server: { ...s, port: PORT, concurrency: +(process.env.HTV_CONCURRENCY || 2), viewers: current.size, nextScrapeAt: nextScrapeAt ? new Date(nextScrapeAt).toISOString() : null },
    schedule: { games: new Set(engine.nhlLinks(state.data).map(l => (state.data.streams.find(r => r.link === l) || {}).game)).size, sportsurgeGames: sportsurge, channels: ch.channels.length },
    channels: ch.channels,
  };
}

let admin = null;
function startHttp() {
  admin = createAdmin({ version: VERSION, token: TOKEN, status: adminStatus, checkNow: () => { clearTimeout(refreshTimer); refresh(); } });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/health") return sendJson(res, 200, { ok: true, version: VERSION, setUp: !!TOKEN });
    if (admin.handle(req, res, url)) return;
    if (req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 405, { error: "method not allowed" });
    if (url.pathname.startsWith("/logo/")) return serveLogo(res, url.pathname.slice(6));
    if (url.pathname.startsWith("/s/")) {
      return serveStream(req, res, url).catch(err => { log("stream error:", err.message); res.destroy(); });
    }
    if (!TOKEN) return sendJson(res, 503, { error: "htv is not set up yet: open this server's address in a browser" });
    if (!authorized(req, url)) return sendJson(res, 401, { error: "unauthorized" });
    if (url.pathname === "/api/streams") {
      return sendJson(res, 200, {
        ...(state.data || { updated: null, streams: [] }),
        error: state.error,
        checks: checker.snapshot(),
        server: { version: VERSION, startedAt: state.startedAt },
      });
    }
    if (url.pathname === "/api/channels") {
      return channelsJson(req).then(body => sendJson(res, 200, body), err => sendJson(res, 500, { error: err.message }));
    }
    if (url.pathname === "/api/summary") {
      return summary().then(body => sendJson(res, 200, body), err => sendJson(res, 500, { error: err.message }));
    }
    if (url.pathname === "/api/m3u") return liveList(req, res, "m3u");
    if (url.pathname === "/api/m3u-edge") return liveList(req, res, "m3u", true);
    if (url.pathname === "/api/xmltv") return liveList(req, res, "xmltv");
    if (url.pathname.startsWith("/live/")) {
      return live(req, res, url).catch(err => { if (!res.headersSent) sendJson(res, 500, { error: err.message }); });
    }
    sendJson(res, 404, { error: "not found" });
  });
  server.once("listening", () => log(`htv server ${VERSION} listening on ${server.address().address}:${PORT}${TOKEN ? " (token required)" : ""}`));
  // A listen address the container doesn't have (say a DNS server's IP typed into the setting) would leave htv
  // and its web UI unreachable with no way back: listen on every address instead and say why. Any other listen
  // error ends the process, so the container restarts rather than running without its HTTP server.
  server.once("error", err => {
    if (HOST !== "0.0.0.0" && ["EADDRNOTAVAIL", "EINVAL", "EAFNOSUPPORT", "ENOTFOUND"].includes(err.code)) {
      log(`can't listen on ${HOST}:${PORT} (${err.code}): this container has no such address; listening on 0.0.0.0 instead. Fix it in Settings → Advanced → Listen address`);
      server.once("error", e => { console.error(`can't listen on 0.0.0.0:${PORT}: ${e.message}`); process.exit(1); });
      return server.listen(PORT, "0.0.0.0");
    }
    console.error(`can't listen on ${HOST}:${PORT}: ${err.message}`);
    process.exit(1);
  });
  server.listen(PORT, HOST);
}

(async () => {
  // Not set up yet: serve only the setup page. Nothing is scraped or checked until there is a token.
  if (!TOKEN) return startHttp();
  checker.setConcurrency(+(process.env.HTV_CONCURRENCY || 2));
  checker.setPenalty(pacer.penalty);
  checker.onStatusChange((link, status) => { if (status !== "checking") log(`${status.padEnd(4)} ${link}`); });
  checker.onBackoff((link, fails, min) => log(fails
    ? `backoff ${link}: failed ${fails} times in a row, next check in ${min} min`
    : `backoff over ${link}`));
  await engine.start(DATA);
  startHttp();
  await refresh();
  startWarmer();
  setInterval(() => schedule().catch(err => log("schedule failed:", err.message || err)), 60 * 1000); // hot links are due every 5 min; the scrape runs on its own timer
})();
