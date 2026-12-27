// Fetches a captured stream on the player's behalf and rewrites playlists so every
// segment, key and sub-playlist also goes through the proxy (server.js's /s/ route).
//
// Upstream requests go through the extraction browser context's request API, which shares
// the embed's cookies, and replay the headers the embed's player sent (Referer, Origin...).

const webpts = require("./webpts");
const crypto = require("crypto");

const contexts = new Map(); // contextId -> headers, least recently used first
// Every link check adds a context, so keep enough that a stream being watched is never
// evicted by a round of checks (it's also moved to the end on every request).
const MAX_CONTEXTS = 100;

function addContext(headers) {
  const id = crypto.randomBytes(8).toString("hex");
  contexts.set(id, headers);
  if (contexts.size > MAX_CONTEXTS) contexts.delete(contexts.keys().next().value);
  return id;
}

// `wrap(url, kind)` turns an absolute upstream URL into the URL the player should
// request. kind is what the URL is: "playlist", "segment" (MPEG-TS style), "fragment"
// (fMP4), "init" (an fMP4 init segment) or "key".
function rewritePlaylist(text, baseUrl, wrap) {
  const master = text.includes("#EXT-X-STREAM-INF");
  const segment = text.includes("#EXT-X-MAP") ? "fragment" : "segment";
  const abs = (u, kind) => {
    try { return wrap(new URL(u, baseUrl).href, kind); } catch { return u; }
  };
  const tagKind = t => (t.startsWith("#EXT-X-MAP") ? "init" : /^#EXT-X-(SESSION-)?KEY/.test(t) ? "key" : "playlist");
  return text.split(/\r?\n/).map(line => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith("#")) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${abs(u, tagKind(t))}"`);
    return abs(t, master ? "playlist" : segment);
  }).join("\n");
}

function isPlaylist(url, contentType) {
  return /\.m3u8(\?|$)/i.test(url) || /mpegurl/i.test(contentType);
}

// Stream hosts that refuse the request API but answer a real browser page (see extractor.js). engine.js sets
//   { isHost(url), segmentsViaBrowser(url), markSegments(url), fetch(id, url, headers, timeoutMs) }
// Playlists of such hosts are fetched in a page. Segments go through the request API first and only
// move to the page for a host whose segments answer 401/403 too.
let browser = null;
const useBrowser = b => { browser = b; };

// Upstream fetch with the captured headers; `extra` (e.g. Range) wins over them. `direct` skips the page route
// (to test whether the request API works for a host again).
async function upstream(fetcher, id, target, extra = {}, timeout = 15000, direct = false) {
  const headers = { ...contexts.get(id), ...extra };
  const plain = () => fetcher.fetch(target, { headers, timeout, maxRedirects: 5, failOnStatusCode: false });
  if (direct || !browser?.isHost(target)) return plain();
  if (isPlaylist(target, "") || browser.segmentsViaBrowser(target)) return browser.fetch(id, target, headers, timeout);
  const res = await plain();
  if (res.status() !== 401 && res.status() !== 403) return res;
  browser.markSegments(target);
  return browser.fetch(id, target, headers, timeout);
}

// Playwright keeps every APIResponse body in memory until the response is disposed (or the context closes),
// so each playlist poll and segment would pile up for as long as the browser runs. Call this once the body
// has been read; headers, status and url stay readable afterwards. Page-fetched responses have no dispose.
const release = res => res.dispose?.().catch(() => {});

// { ok, status } for the captured playlist (a request being made doesn't mean it works); status is 0 on a
// network error.
async function probeStatus(fetcher, id, url, { direct = false } = {}) {
  try {
    const res = await upstream(fetcher, id, url, {}, 15000, direct);
    const ok = res.ok() && (await res.text()).trimStart().startsWith("#EXTM3U");
    const status = res.status();
    await release(res);
    return { ok, status };
  } catch {
    return { ok: false, status: 0 };
  }
}

// True if the captured playlist actually loads.
const probe = async (fetcher, id, url) => (await probeStatus(fetcher, id, url)).ok;

const CORS = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };

// Offset of the first MPEG-TS packet in the first KB of `buf` (sync bytes 188 apart), or -1.
function tsStart(buf) {
  for (let i = 0; i < Math.min(1024, buf.length - 376); i++) {
    if (buf[i] === 0x47 && buf[i + 188] === 0x47 && buf[i + 376] === 0x47) return i;
  }
  return -1;
}

// Some mirrors hide the TS inside a valid PNG: base64 text, zlib-compressed, split over iTXt chunks
// ("payload-0001"...). Returns the decoded TS bytes, or null if `buf` is not that format.
function pngPayload(buf) {
  if (buf.length < 64 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  const parts = [];
  for (let o = 8; o + 12 <= buf.length;) {
    const len = buf.readUInt32BE(o), type = buf.toString("latin1", o + 4, o + 8);
    if (o + 12 + len > buf.length) break;
    if (type === "iTXt") {
      const d = buf.subarray(o + 8, o + 8 + len);
      const k = d.indexOf(0);
      if (k > 0 && d.toString("latin1", 0, k).startsWith("payload")) {
        let r = k + 3; // flag + method
        r = d.indexOf(0, r) + 1; // language tag
        r = d.indexOf(0, r) + 1; // translated keyword
        try { parts.push(d[k + 1] ? require("zlib").inflateSync(d.subarray(r)) : d.subarray(r)); } catch { return null; }
      }
    } else if (type === "IEND") break;
    o += 12 + len;
  }
  if (!parts.length) return null;
  const ts = Buffer.from(Buffer.concat(parts).toString("latin1"), "base64");
  return tsStart(ts) === 0 ? ts : null;
}

// Other mirrors store the TS as the PNG's pixels: an 8-bit RGB(A) or grey image whose unfiltered
// scanlines hold "MOPX", a 32-bit big-endian length, 32 more header bytes, then that many TS bytes.
// Returns the TS bytes, or null if `buf` is not that format.
function pngPixelPayload(buf) {
  if (buf.length < 64 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  let w = 0, h = 0, bpp = 0;
  const idat = [];
  for (let o = 8; o + 12 <= buf.length;) {
    const len = buf.readUInt32BE(o), type = buf.toString("latin1", o + 4, o + 8);
    if (o + 12 + len > buf.length) break;
    const d = buf.subarray(o + 8, o + 8 + len);
    if (type === "IHDR") {
      w = d.readUInt32BE(0); h = d.readUInt32BE(4);
      if (d[8] !== 8 || d[12] !== 0) return null; // 8-bit, not interlaced
      bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[d[9]] || 0;
    } else if (type === "IDAT") idat.push(d);
    else if (type === "IEND") break;
    o += 12 + len;
  }
  if (!w || !h || !bpp || !idat.length) return null;
  let raw;
  try { raw = require("zlib").inflateSync(Buffer.concat(idat)); } catch { return null; }
  const stride = w * bpp;
  if (raw.length < (stride + 1) * h) return null;
  const out = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, cur = y * stride, prev = cur - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[cur + x - bpp] : 0, b = y ? out[prev + x] : 0, c = y && x >= bpp ? out[prev + x - bpp] : 0;
      let p = 0;
      if (f === 1) p = a;
      else if (f === 2) p = b;
      else if (f === 3) p = (a + b) >> 1;
      else if (f === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      else if (f !== 0) return null;
      out[cur + x] = (raw[src + x] + p) & 255;
    }
  }
  let ts;
  if (out.toString("latin1", 0, 4) === "MOPX") {
    const n = out.readUInt32BE(4);
    if (n < 188 || 40 + n > out.length) return null;
    ts = out.subarray(40, 40 + n);
  } else if (out[12] === 0x1f && out[13] === 0x8b && out[14] === 8) {
    // Newer layout (Dec 2026): 8 bytes that change per segment, a 32-bit big-endian length, then
    // that many bytes of gzip holding the TS.
    const n = out.readUInt32BE(8);
    if (n < 18 || 12 + n > out.length) return null;
    try { ts = require("zlib").gunzipSync(out.subarray(12, 12 + n)); } catch { return null; }
  } else return null;
  return tsStart(ts) === 0 ? ts : null;
}

// Is this a picture rather than video? Goes by the first bytes: mirrors label good segments image/* too.
function isImage(buf) {
  const head = buf.subarray(0, 12).toString("latin1");
  return (head.startsWith("RIFF") && head.endsWith("WEBP")) || head.startsWith("\x89PNG") || head.startsWith("\xff\xd8\xff") || head.startsWith("GIF8");
}

// False when the stream's newest segment is a picture htv can't get video out of (such as scrambled data in a
// WebP's pixels), or doesn't arrive within the time playback allows, although its playlist loads fine. An HTTP
// error is true (the segment may just have expired), and so is a PNG, which respond() may be able to unwrap.
// Only the first KB is requested, or the whole segment when webpts.js may be able to unscramble it. An answer
// is kept for the capture; a timeout is not, so the next check asks again.
const SEGMENT_TIMEOUT_MS = +(process.env.HTV_SEGMENT_TIMEOUT_SEC || 12) * 1000;
const readableCache = new WeakMap(); // context headers -> boolean
async function readable(fetcher, id, url) {
  const key = contexts.get(id);
  if (!key) return true;
  if (readableCache.has(key)) return readableCache.get(key);
  const get = async (target, extra, timeout = 8000) => {
    const res = await upstream(fetcher, id, target, extra, timeout);
    const body = res.ok() ? await res.body() : null;
    const base = res.url() || target;
    await release(res);
    return { body, base };
  };
  try {
    let target = url;
    for (let hop = 0; hop < 2; hop++) {
      const { body, base } = await get(target);
      const text = body?.toString("utf8") || "";
      const urls = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith("#"));
      if (!text.trimStart().startsWith("#EXTM3U") || !urls.length) return true;
      if (text.includes("#EXT-X-STREAM-INF")) { target = new URL(urls[0], base).href; continue; }
      const last = new URL(urls.at(-1), base).href;
      const got = await get(last, { Range: "bytes=0-1023" }, SEGMENT_TIMEOUT_MS).catch(() => null);
      if (!got) return false;
      const seg = got.body;
      if (!seg?.length) return true;
      let ok = !isImage(seg) || tsStart(seg) >= 0 || seg[0] === 0x89;
      if (!ok && webpts.isWebp(seg) && webpts.available()) { // only the whole picture tells
        const whole = await get(last, {}, SEGMENT_TIMEOUT_MS).catch(() => null);
        if (!whole) return false;
        ok = !!whole.body && !!await webpts.decode(whole.body);
      }
      readableCache.set(key, ok);
      return ok;
    }
  } catch { /* unknown: let the player find out */ }
  return true;
}

// The response for one proxied request of stream context `id`. Playlists are rewritten
// so that every URL in them goes through `wrap`.
// `timeout` (ms) caps the upstream wait: a live player needs a fast "dead" answer more than a slow success.
// A request that fails to reach the mirror at all (timeout, reset) is a 502 tagged X-Htv-Fetch-Error.
async function respond(fetcher, id, target, range, wrap, timeout = 15000) {
  const headers = contexts.get(id);
  if (!headers || !target || !/^https?:\/\//i.test(target)) {
    return new Response("unknown stream", { status: 404, headers: CORS });
  }
  contexts.delete(id);
  contexts.set(id, headers);

  let res;
  try {
    res = await upstream(fetcher, id, target, range ? { Range: range } : {}, timeout);
  } catch (err) {
    return new Response(String(err), { status: 502, headers: { ...CORS, "X-Htv-Fetch-Error": "1" } });
  }

  const contentType = res.headers()["content-type"] || "";
  const body = await res.body().catch(() => Buffer.alloc(0));
  await release(res);
  if (res.ok() && isPlaylist(target, contentType)) {
    const text = body.toString("utf8");
    if (text.trimStart().startsWith("#EXTM3U")) {
      return new Response(rewritePlaylist(text, res.url() || target, wrap), {
        status: 200,
        headers: { ...CORS, "Content-Type": "application/vnd.apple.mpegurl" },
      });
    }
    return new Response(text, { status: res.status(), headers: { ...CORS, "Content-Type": contentType } });
  }

  // Some mirrors wrap MPEG-TS segments in a fake image header (a WebP/PNG prefix) to dodge
  // blockers. Browsers' players cope; ffmpeg doesn't, so cut the prefix off.
  if (res.ok() && (!range || /^bytes=0-$/.test(range)) && /^image\//i.test(contentType)) {
    const at = tsStart(body);
    const ts = at >= 0 ? body.subarray(at) : pngPayload(body) || pngPixelPayload(body) || await webpts.decode(body);
    if (ts) {
      return new Response(ts, { status: 200, headers: { ...CORS, "Content-Type": "video/mp2t", "Content-Length": String(ts.length) } });
    }
    // A picture with no video htv can read: a player would wait on it until it times out, so call it dead.
    if (isImage(body)) return new Response("unreadable segment", { status: 502, headers: { ...CORS, "X-Htv-Fetch-Error": "1", "X-Htv-Unreadable": "1" } });
  }

  const outHeaders = { ...CORS, "Content-Length": String(body.length) };
  for (const h of ["content-type", "content-range", "accept-ranges"]) {
    const v = res.headers()[h];
    if (v) outHeaders[h] = v;
  }
  const empty = [204, 205, 304].includes(res.status());
  return new Response(empty ? null : body, { status: res.status(), headers: outHeaders });
}

module.exports = { pngPayload, pngPixelPayload, addContext, hasContext: id => contexts.has(id), respond, rewritePlaylist, probe, probeStatus, readable, isPlaylist, useBrowser, headersOf: id => contexts.get(id) };
