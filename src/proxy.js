// Fetches a captured stream on the player's behalf and rewrites playlists so every
// segment, key and sub-playlist also goes through the proxy (server.js's /s/ route).
//
// Upstream requests go through the extraction browser context's request API, which shares
// the embed's cookies, and replay the headers the embed's player sent (Referer, Origin...).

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
    const ts = at >= 0 ? body.subarray(at) : pngPayload(body);
    if (ts) {
      return new Response(ts, { status: 200, headers: { ...CORS, "Content-Type": "video/mp2t", "Content-Length": String(ts.length) } });
    }
  }

  const outHeaders = { ...CORS, "Content-Length": String(body.length) };
  for (const h of ["content-type", "content-range", "accept-ranges"]) {
    const v = res.headers()[h];
    if (v) outHeaders[h] = v;
  }
  const empty = [204, 205, 304].includes(res.status());
  return new Response(empty ? null : body, { status: res.status(), headers: outHeaders });
}

module.exports = { addContext, hasContext: id => contexts.has(id), respond, rewritePlaylist, probe, probeStatus, isPlaylist, useBrowser, headersOf: id => contexts.get(id) };
