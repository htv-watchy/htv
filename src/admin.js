// The setup and settings web UI: static pages under / and /ui/, a small JSON API under /admin/api/.
//
// Who may use it:
// - Before htv has an access token (first run), only someone holding the one-time setup code. The code is
//   printed in the container log (docker logs htv) at every start until setup is done; it never leaves the
//   process otherwise.
// - After that, anyone who knows the access token. Signing in sets an HttpOnly, SameSite=Strict cookie that is
//   an HMAC of the token, so rotating the token signs everyone out and nothing is stored server-side.
// Writes also need an X-Htv-Admin header, which a cross-site form can't send.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const dns = require("dns").promises;
const net = require("net");
const os = require("os");
const config = require("./config");

const UI = path.join(__dirname, "ui");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const COOKIE = "htv_admin";
const RESTART_CODE = 75; // docker/start.sh restarts the stack in place on this exit code

// Recent log lines for the Status page.
const events = [];
function captureLog() {
  for (const fn of ["log", "error"]) {
    const orig = console[fn].bind(console);
    console[fn] = (...a) => {
      const line = a.map(x => (typeof x === "string" ? x : x instanceof Error ? x.message : JSON.stringify(x))).join(" ");
      events.push({ at: new Date().toISOString(), level: fn === "error" ? "error" : "info", text: line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s+/, "") });
      if (events.length > 300) events.shift();
      orig(...a);
    };
  }
}

const hmac = (key, what) => crypto.createHmac("sha256", key).update(what).digest("base64url");
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function cookies(req) {
  const out = {};
  for (const p of (req.headers.cookie || "").split(";")) { const i = p.indexOf("="); if (i > 0) out[p.slice(0, i).trim()] = p.slice(i + 1).trim(); }
  return out;
}

function sendJson(res, code, body, headers = {}) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", c => { size += c.length; if (size > limit) { reject(new Error("too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); } catch { reject(new Error("bad json")); } });
    req.on("error", reject);
  });
}

// ctx: { version, token (effective at start), status() -> Promise<object>, checkNow() }
function createAdmin(ctx) {
  captureLog();
  const setUp = !!ctx.token;
  const setupCode = setUp ? null : config.newSetupCode();
  if (!setUp) {
    const bar = "=".repeat(64);
    console.log(`${bar}\n htv is not set up yet. Open http://<this host>:${process.env.HTV_PORT}/ in a browser\n and enter this one-time setup code:  ${setupCode}\n${bar}`);
  }
  // Session value for the current credentials. Setup sessions die with the process (new code each start).
  const sessionFor = () => (setUp ? hmac(ctx.token, "htv-admin-v1") : hmac(setupCode, "htv-setup-v1"));
  const authed = req => same(cookies(req)[COOKIE], sessionFor());
  const cookie = (value, secure) => `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}; Max-Age=${value ? 30 * 86400 : 0}`;
  const isHttps = req => req.headers["x-forwarded-proto"] === "https";

  // Brute-force brake on sign-in: 10 wrong answers a minute, then wait.
  let fails = [];
  const tooMany = () => { const now = Date.now(); fails = fails.filter(t => now - t < 60000); return fails.length >= 10; };

  let byparrCache = null;
  const TEST_TIMEOUT_MS = 10000, HEALTH_TIMEOUT_MS = 15000;
  const versionOf = { url: null, version: null };
  async function testByparr(url, token) {
    url = config.normalizeUrl(url);
    if (!url) return { ok: false, state: "off", message: "No Byparr address set" };
    const bad = config.validate("HTV_BYPARR_URL", url);
    if (bad) return { ok: false, state: "down", message: bad[0].toUpperCase() + bad.slice(1) };
    const t0 = Date.now();
    // Name first, so "the container can't resolve this name" isn't reported as a vague fetch failure.
    let host, port;
    try { const u = new URL(url); host = u.hostname.replace(/^\[|\]$/g, ""); port = u.port || (u.protocol === "https:" ? "443" : "80"); } catch { return { ok: false, state: "down", message: "Not a valid address" }; }
    if (!net.isIP(host)) {
      try { await dns.lookup(host); } catch (err) {
        const tailnet = /\.ts\.net$/i.test(host) || !host.includes(".");
        return { ok: false, state: "down", dns: false, ms: Date.now() - t0,
          message: `Can't resolve "${host}" from inside the container (${err.code || err.message}).` +
            (tailnet ? " For a Tailscale name, the host must run Tailscale with MagicDNS, and the container must use its resolver: README → Tailscale names." : " Check the name, or use an IP.") };
      }
    }
    // "/" answers in milliseconds and proves Byparr is there; its /health drives the solver's browser and takes
    // about 5 s, so it only adds the version, with a long timeout, and a slow /health doesn't fail the test.
    const headers = token ? { "X-Byparr-Token": token } : {};
    let r, ms;
    try {
      r = await fetch(url + "/", { headers, signal: AbortSignal.timeout(TEST_TIMEOUT_MS) });
      ms = Date.now() - t0;
    } catch (err) {
      const code = err.cause?.code || err.message;
      return { ok: false, state: "down", ms: Date.now() - t0, message: err.name === "TimeoutError" ? `"${host}" resolved, but nothing answered on port ${port} within ${TEST_TIMEOUT_MS / 1000} s. Is Byparr running, and published on the address that name points to?` : `Can't reach it: ${code}${code === "ECONNREFUSED" ? " (nothing listening on that port)" : ""}` };
    }
    if (r.status >= 500) return { ok: false, state: "down", ms, status: r.status, message: `Answered with HTTP ${r.status}` };
    // Once per address: the Status page re-tests every minute and shouldn't wait 5 s each time.
    if (versionOf.url !== url) {
      try {
        const j = await (await fetch(url + "/health", { headers, signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) })).json();
        versionOf.url = url; versionOf.version = j.version || j.byparr_version || null;
      } catch {}
    }
    const version = versionOf.url === url ? versionOf.version : null;
    return { ok: true, state: ms > 2000 ? "slow" : "ok", ms, status: r.status, version, message: `Answered in ${ms} ms${version ? ` · Byparr ${version}` : ""}` };
  }

  // A listen address the container doesn't have would leave htv unreachable (and this page with it).
  function hostError(v) {
    if (!v || ["0.0.0.0", "::"].includes(v)) return null;
    const mine = Object.values(os.networkInterfaces()).flat().map(a => a.address);
    return mine.includes(v) ? null : `this container has no address ${v} (it has ${mine.join(", ")}). Use 0.0.0.0, and set who can connect in compose's ports: lines`;
  }

  // Is a local port answering at all (MediaMTX returns 404 with no channel open)?
  async function portUp(port) {
    if (!port || port === "0") return null;
    try { await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) }); return true; } catch { return false; }
  }

  function settingsView() {
    const r = config.resolve();
    return config.SETTINGS.map(s => {
      const { value, source } = r[s.key];
      const secret = config.SECRET.has(s.key);
      return {
        key: s.key, group: s.group, label: s.label, type: s.type, options: s.options || null, hint: s.hint || null,
        ro: !!s.ro || source === "env", default: secret ? (s.default ? "set" : "") : s.default, source,
        value: secret ? "" : value, isSet: !!value,
      };
    });
  }

  async function saveSettings(req, res, body) {
    const values = { ...(body.values || {}) };
    for (const k of Object.keys(values)) if (values[k] !== null) values[k] = config.normalize(k, values[k]);
    const r = config.resolve();
    const errors = {};
    for (const [k, v] of Object.entries(values)) {
      if (v === null && config.SECRET.has(k)) continue; // unchanged secret
      if (r[k]?.source === "env") { errors[k] = "Set by an environment variable, which overrides this page. Remove it from the container's environment to manage it here."; continue; }
      const e = config.validate(k, v) || (k === "HTV_HOST" ? hostError(v) : null);
      if (e) errors[k] = e;
    }
    const token = values.HTV_TOKEN ?? null;
    if (!setUp && !token && r.HTV_TOKEN.source !== "env") errors.HTV_TOKEN = "Set an access token to finish setup";
    if (Object.keys(errors).length) return sendJson(res, 400, { error: "Some values need fixing", errors });
    const saved = config.read() || {};
    for (const [k, v] of Object.entries(values)) if (!(v === null && config.SECRET.has(k))) saved[k] = String(v);
    config.write(saved);
    console.log(`settings saved from the web UI: ${Object.keys(values).filter(k => values[k] !== null).join(", ") || "nothing changed"}`);
    // Keep the browser signed in across the restart: the session follows the (new) token.
    const newToken = config.resolve().HTV_TOKEN.value;
    const headers = newToken ? { "Set-Cookie": cookie(hmac(newToken, "htv-admin-v1"), isHttps(req)) } : {};
    const restart = body.restart !== false;
    sendJson(res, 200, { ok: true, restarting: restart }, headers);
    if (restart) restartSoon();
  }

  function restartSoon() {
    console.log("restarting to apply the settings");
    setTimeout(() => process.exit(RESTART_CODE), 400);
  }

  function serveStatic(res, rel) {
    const f = path.join(UI, rel);
    if (!f.startsWith(UI + path.sep)) return sendJson(res, 404, { error: "not found" });
    fs.readFile(f, (err, buf) => {
      if (err) return sendJson(res, 404, { error: "not found" });
      res.writeHead(200, { "Content-Type": TYPES[path.extname(f)] || "application/octet-stream", "Cache-Control": rel.startsWith("fonts/") ? "public, max-age=604800" : "no-cache", "X-Content-Type-Options": "nosniff" });
      res.end(buf);
    });
  }

  async function api(req, res, url) {
    const route = req.method + " " + url.pathname.slice("/admin/api".length);
    if (req.method !== "GET" && req.headers["x-htv-admin"] !== "1") return sendJson(res, 403, { error: "missing X-Htv-Admin header" });
    const body = req.method === "GET" ? {} : await readBody(req).catch(() => null);
    if (body === null) return sendJson(res, 400, { error: "bad request body" });

    if (route === "GET /session") return sendJson(res, 200, { setUp, authed: authed(req), version: ctx.version });
    if (route === "POST /login") {
      if (tooMany()) return sendJson(res, 429, { error: "Too many tries. Wait a minute." });
      const ok = setUp ? same(String(body.token || ""), ctx.token) : same(String(body.code || "").trim().toUpperCase(), setupCode);
      if (!ok) { fails.push(Date.now()); return sendJson(res, 401, { error: setUp ? "That isn't the access token" : "That isn't the setup code in the log" }); }
      return sendJson(res, 200, { ok: true }, { "Set-Cookie": cookie(sessionFor(), isHttps(req)) });
    }
    if (route === "POST /logout") return sendJson(res, 200, { ok: true }, { "Set-Cookie": cookie("", isHttps(req)) });
    if (!authed(req)) return sendJson(res, 401, { error: "sign in first" });

    if (route === "GET /settings") return sendJson(res, 200, { settings: settingsView(), file: config.file(), setUp });
    if (route === "GET /secret") {
      const k = url.searchParams.get("key");
      if (!config.SECRET.has(k)) return sendJson(res, 404, { error: "not a secret" });
      return sendJson(res, 200, { key: k, value: config.resolve()[k].value });
    }
    if (route === "PUT /settings") return saveSettings(req, res, body);
    if (route === "POST /restart") { sendJson(res, 200, { ok: true, restarting: true }); return restartSoon(); }
    if (route === "POST /test-byparr") {
      const r = config.resolve();
      const token = body.token == null ? r.HTV_BYPARR_TOKEN.value : body.token;
      return sendJson(res, 200, await testByparr(body.url ?? r.HTV_BYPARR_URL.value, token));
    }
    if (!setUp) return sendJson(res, 409, { error: "finish setup first" });
    if (route === "GET /status") {
      const r = config.resolve();
      const v = k => r[k].value;
      if (!byparrCache || Date.now() - byparrCache.at > 60000) byparrCache = { at: Date.now(), result: await testByparr(v("HTV_BYPARR_URL"), v("HTV_BYPARR_TOKEN")) };
      const mtxOn = v("HTV_MEDIAMTX") !== "0";
      const [hls, fmp4] = mtxOn ? await Promise.all([portUp(v("HTV_MTX_HLS_PORT")), portUp(v("HTV_MTX_FMP4_PORT"))]) : [null, null];
      const s = await ctx.status();
      return sendJson(res, 200, {
        ...s,
        mediamtx: { on: mtxOn, hls: { port: v("HTV_MTX_HLS_PORT"), up: hls }, fmp4: { port: v("HTV_MTX_FMP4_PORT"), up: fmp4 }, webrtc: v("HTV_MTX_WEBRTC") === "1" },
        byparr: { url: v("HTV_BYPARR_URL"), checkedAt: new Date(byparrCache.at).toISOString(), ...byparrCache.result },
        events: events.slice(-60).reverse(),
      });
    }
    if (route === "POST /check-now") { ctx.checkNow(); return sendJson(res, 200, { ok: true }); }
    sendJson(res, 404, { error: "not found" });
  }

  // Returns true when it handled the request.
  function handle(req, res, url) {
    const p = url.pathname;
    if (p.startsWith("/admin/api/")) { api(req, res, url).catch(err => { if (!res.headersSent) sendJson(res, 500, { error: err.message }); }); return true; }
    if (req.method !== "GET" && req.method !== "HEAD") return false;
    if (p === "/" || p === "/setup" || p === "/settings" || p === "/status") { serveStatic(res, "index.html"); return true; }
    if (p.startsWith("/ui/")) { serveStatic(res, p.slice(4)); return true; }
    return false;
  }

  return { handle, setUp, setupCode };
}

module.exports = { createAdmin, RESTART_CODE };
