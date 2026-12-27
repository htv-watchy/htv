// Headless Chromium (Playwright) for the server: runs the link checker's hidden pages,
// blocks ads, and gives the proxy a fetcher that shares the pages' cookies.

const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");
const { PlaywrightBlocker } = require("@ghostery/adblocker-playwright");

const extractor = require("./extractor");
const checker = require("./checker");
const proxy = require("./proxy");
const pagepool = require("./pagepool");
const byparr = require("./byparr");

const NHL_LEAGUES = ["nhl", "nhl preseason"];

let dataDir = null;
let starting = null; // Promise<{ browser, context, blocker }>
let state = null;

// The link checks (several Chromium processes) share this container's CPU with the stream proxy.
// Start the browser at a lower priority (its children inherit it) so a round of checks can't starve
// the proxy and make a live stream buffer. HTV_CHROMIUM_NICE=0 turns this off.
function lowPriorityChromium() {
  const n = Math.min(19, Math.round(+(process.env.HTV_CHROMIUM_NICE ?? 15)));
  if (!(n > 0)) return undefined;
  try {
    // The image installs only the headless shell, so chromium.executablePath() (full Chromium) is not it.
    const root = process.env.PLAYWRIGHT_BROWSERS_PATH || "/ms-playwright";
    const dir = fs.readdirSync(root).find(d => d.startsWith("chromium_headless_shell-"));
    // The folder is named per architecture (chrome-headless-shell-linux64 on x64, -linux-arm64 on arm64).
    const sub = dir && fs.readdirSync(path.join(root, dir)).find(d => d.startsWith("chrome-headless-shell-linux"));
    const real = sub && path.join(root, dir, sub, "chrome-headless-shell");
    if (!real || !fs.existsSync(real)) throw new Error("headless shell not found under " + root);
    const wrapper = path.join(require("os").tmpdir(), "htv-chromium.sh");
    fs.writeFileSync(wrapper, `#!/bin/sh\nexec nice -n ${n} "${real}" "$@"\n`, { mode: 0o755 });
    return wrapper;
  } catch (err) {
    console.error("could not lower the browser priority:", err.message);
    return undefined;
  }
}

async function launch() {
  const browser = await chromium.launch({
    executablePath: lowPriorityChromium(),
    args: ["--mute-audio", "--autoplay-policy=no-user-gesture-required", "--no-sandbox", "--disable-dev-shm-usage",
      // The software-GL GPU process burns CPU in a container with no GPU.
      ...(process.env.HTV_DISABLE_GPU === "1" ? ["--disable-gpu"] : [])],
  });
  // Some stream hosts refuse browsers that call themselves headless.
  const userAgent = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browser.version()} Safari/537.36`;
  const context = await browser.newContext({ userAgent, viewport: { width: 1280, height: 720 } });
  let blocker = null;
  try {
    const cache = path.join(dataDir, "adblock-pw.bin");
    blocker = await PlaywrightBlocker.fromPrebuiltAdsAndTracking(fetch, {
      path: cache,
      read: fs.promises.readFile,
      write: fs.promises.writeFile,
    });
  } catch (err) {
    console.error("adblock unavailable:", err);
  }
  // A crashed browser is relaunched by the next extraction. A recycled one has already been replaced.
  browser.on("disconnected", () => {
    if (state?.browser !== browser) return;
    console.error("browser disconnected; will relaunch");
    starting = state = null;
  });
  return (state = { browser, context, blocker, since: Date.now() });
}

const ready = () => (starting ||= launch().catch(err => { starting = null; throw err; }));

// One browser left running for two weeks grew to 38 renderers and ~5 GB and took the host down with it
// (2026-12-12). So the browser is closed and relaunched when it is big or old, but only while nobody uses
// it: a playing stream's cookies live in the browser context, and a relaunch would drop them.
const RECYCLE_MB = Math.max(0, +(process.env.HTV_CHROMIUM_RECYCLE_MB ?? 1024));
const MAX_AGE_MS = Math.max(0, +(process.env.HTV_CHROMIUM_MAX_AGE_H ?? 24)) * 3600000;
const IDLE_MS = 10 * 60000;
let lastUse = Date.now();
let inflight = 0;
const used = () => { lastUse = Date.now(); };

// Chromium's processes in this container (their RSS and how many are renderers), read from /proc.
function chromiumMemory() {
  let mb = 0, renderers = 0, procs = 0;
  for (const pid of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (!cmd.includes("chrome-headless-shell")) continue;
      const rss = /VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
      if (!rss) continue; // a zombie
      procs++;
      mb += +rss[1] / 1024;
      if (cmd.includes("--type=renderer")) renderers++;
    } catch {} // the process exited meanwhile
  }
  return { mb: Math.round(mb), renderers, procs };
}

async function recycle(why) {
  const old = state;
  if (!old) return;
  starting = state = null; // the next ready() launches a fresh browser
  console.log(`browser: relaunching (${why})`);
  await old.browser.close().catch(() => {});
}

let ticks = 0;
function watchMemory() {
  if (!state) return;
  let m;
  try { m = chromiumMemory(); } catch { return; } // no /proc (not Linux)
  const pages = state.context.pages().length;
  if (ticks++ % 6 === 0) console.log(`chromium: ${pages} pages (pool ${pool.size()}), ${m.renderers} renderers, ${m.procs} processes, ${m.mb} MB`);
  const idle = !inflight && !pool.size() && Date.now() - lastUse > IDLE_MS;
  if (!idle) return;
  if (RECYCLE_MB && m.mb > RECYCLE_MB) recycle(`${m.mb} MB over HTV_CHROMIUM_RECYCLE_MB=${RECYCLE_MB}, ${m.renderers} renderers, ${pages} pages`);
  else if (MAX_AGE_MS && Date.now() - state.since > MAX_AGE_MS) recycle(`running ${Math.round((Date.now() - state.since) / 3600000)} h, ${m.mb} MB`);
}

// Pages that fetch playlists for browser-only stream hosts. Each is a stub document at the embed's origin (no
// player), so one costs little; HTV_BROWSER_PAGES caps them. Total Chromium pages are therefore at most
// 2 x HTV_CONCURRENCY (link checks) + the pages of tunes in progress (up to 6 each, as before) + HTV_BROWSER_PAGES.
const STUB_PATH = "/__htv_pool__";
const pool = pagepool.create({
  // Streams kept warm (HTV_WARM_TEAMS, two per game) get their own pages, so they don't push out a viewer's.
  max: Math.max(1, +(process.env.HTV_BROWSER_PAGES || 3)) + 2 * (process.env.HTV_WARM_TEAMS || "").split(",").filter(Boolean).length,
  idleMs: Math.max(1, +(process.env.HTV_BROWSER_PAGE_IDLE_SEC || 60)) * 1000,
  log: m => console.log(m),
  async openPage(origin) {
    const { context } = await ready();
    const page = await context.newPage();
    try {
      await page.route(origin + STUB_PATH, r => r.fulfill({ contentType: "text/html", body: "<!doctype html><title>htv</title>" }));
      await page.goto(origin + STUB_PATH, { waitUntil: "commit", timeout: 10000 });
    } catch (err) {
      await page.close().catch(() => {});
      throw err;
    }
    return page;
  },
});

// Segment hosts that also answer 401/403 to the request API (so their segments are fetched in the page too).
const segmentHosts = new Set();
const originOf = (headers, url) => {
  for (const v of [headers.origin, headers.referer]) { try { if (v) return new URL(v).origin; } catch {} }
  return new URL(url).origin;
};

async function start(dir) {
  dataDir = dir;
  extractor.loadBrowserOnly(dir);
  proxy.useBrowser({
    isHost: url => extractor.isBrowserOnly(url),
    segmentsViaBrowser: url => segmentHosts.has(extractor.streamHost(url)),
    markSegments(url) {
      const host = extractor.streamHost(url);
      if (!segmentHosts.has(host)) { segmentHosts.add(host); console.log(`${host}: segments need the browser too`); }
    },
    fetch: (id, url, headers, timeoutMs) => pool.fetch(id, originOf(headers, url), url, { headers, timeoutMs }),
  });
  if (process.env.HTV_LOG_PAGES === "1") {
    // Measuring aid: Chromium pages open right now (all of them, pool included).
    setInterval(() => ready().then(({ context }) => console.log(`chromium pages: ${context.pages().length} (pool ${pool.size()})`)).catch(() => {}), 5000).unref();
  }
  await ready();
  setInterval(watchMemory, 5 * 60000).unref();
  checker.init(extractVerified);
}

// Request context that shares cookies with the extraction pages (the proxy fetches with it).
async function fetcher() {
  used();
  return (await ready()).context.request;
}

// Byparr is slow and heavy, so a link it already failed on is left alone for a while.
const BYPARR_COOLDOWN_MS = Number(process.env.HTV_BYPARR_COOLDOWN_MIN || 30) * 60000;
// link -> time of the last attempt, saved in <data>/byparr-tried.json so a restart keeps the cooldowns.
const byparrTried = require("./triedstore").createTriedStore("byparr-tried", BYPARR_COOLDOWN_MS);
const M3U8_RE = /https?:(?:\\?\/){2}[^"'\s<>\\]+?\.m3u8[^"'\s<>\\]*/i;

// The hidden pages found no playlist: either the embed is dead or a captcha/Cloudflare page stopped
// them. Let Byparr load the embed (bare, then onhockey's wrapper), keep the cookies it earned, and look
// for a playlist URL in the page. The player's own request headers aren't visible this way, so the
// proxy replays the Referer and the solver's User-Agent (clearance cookies are tied to it).
async function extractViaByparr(context, link, signal) {
  if (!byparr.enabled() || signal?.aborted) return null;
  const last = byparrTried.get(link);
  if (last && Date.now() - last < BYPARR_COOLDOWN_MS) return null;
  byparrTried.set(link, Date.now());
  for (const url of ["https://" + link, extractor.wrapperUrl(link)]) {
    try {
      const s = await byparr.solve(url, { signal });
      const m = M3U8_RE.exec(s.html.replace(/\\\//g, "/"));
      if (!m) continue;
      await context.addCookies(s.cookies).catch(() => {});
      const headers = { Referer: s.url || url };
      if (s.userAgent) headers["User-Agent"] = s.userAgent;
      console.log(`byparr found a playlist for ${link}`);
      return { url: m[0], headers, page: null };
    } catch (err) {
      if (signal?.aborted) return null;
      console.error(`byparr failed for ${url}: ${err.message}`);
    }
  }
  return null;
}

// Extract a link's stream and confirm its playlist really loads through the proxy.
// `prior` (the link's last good capture, from a recheck) is tried first: if its playlist still
// loads, the link is alive and no page needs to be opened.
async function extractVerified(link, opts) {
  inflight++;
  used();
  try { return await extractVerifiedNow(link, opts); } finally { inflight--; used(); }
}

async function extractVerifiedNow(link, { prior, ...opts } = {}) {
  const { context, blocker } = await ready();
  // A browser-only host's playlist can't be probed with the request API; it is re-extracted instead.
  if (prior && proxy.hasContext(prior.id) && !extractor.isBrowserOnly(prior.url) && await proxy.probe(context.request, prior.id, prior.url) && await proxy.readable(context.request, prior.id, prior.url)) return prior;
  let unreadable = false;
  const check = async capture => {
    const id = proxy.addContext(capture.headers);
    if (!await extractor.verify(capture, url => proxy.probeStatus(context.request, id, url, { direct: true }))) return null;
    if (await proxy.readable(context.request, id, capture.url)) return { ...capture, id };
    unreadable = true;
    console.log(`unreadable ${link} (its newest segment didn't arrive in time, or is a picture without video)`);
    return null;
  };
  const capture = await extractor.extract(context, blocker, link, opts);
  const ok = capture && await check(capture);
  if (ok) return ok;
  if (unreadable) return null; // the page loaded fine, so Byparr would only find the same stream
  // Dead link or captcha: one more try through Byparr.
  const solved = await extractViaByparr(context, link, opts.signal);
  return solved ? check(solved) : null;
}

// Unique NHL / NHL Preseason links in a scrape result.
function nhlLinks(data) {
  const nhl = (data?.streams || []).filter(r => NHL_LEAGUES.includes(r.league.toLowerCase()));
  return [...new Set(nhl.map(r => r.link))];
}

const isBrowserOnly = url => extractor.isBrowserOnly(url);

module.exports = { start, fetcher, extractVerified, nhlLinks, NHL_LEAGUES, pool, isBrowserOnly };
