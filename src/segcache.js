// Segments of the streams kept warm (src/warmer.js), held in memory for a minute.
//
// The two bundled MediaMTX servers (MPEG-TS and fMP4) each pull a channel for themselves, so a stream kept
// ready in both formats would be downloaded twice. They ask htv for the same signed segment URLs a few
// seconds apart: the first request downloads the segment, the others (Jellyfin on /live too) get the copy.

const TTL_MS = 60 * 1000;
const MAX_BYTES = 128 * 1024 * 1024; // two 6 Mbps streams for a minute are about 90 MB

function create({ ttlMs = TTL_MS, maxBytes = MAX_BYTES, now = Date.now } = {}) {
  const entries = new Map(); // key -> { p, at, bytes }, oldest first
  let total = 0;

  const drop = key => { const e = entries.get(key); if (e) { entries.delete(key); total -= e.bytes; } };
  function trim() {
    for (const [key, e] of entries) {
      if (e.at && (now() - e.at > ttlMs || total > maxBytes)) drop(key);
    }
  }

  // `load()` -> { status, headers, body (Buffer) }. Requests made while it runs share it; only a success is
  // kept afterwards. Resolves to { ...response, hit }: hit = this request downloaded nothing.
  async function get(key, load) {
    trim();
    const have = entries.get(key);
    if (have) return { ...await have.p, hit: true };
    const e = { p: load(), at: 0, bytes: 0 };
    entries.set(key, e);
    try {
      const r = await e.p;
      if (entries.get(key) === e) {
        if (r.status !== 200) drop(key);
        else { e.at = now(); e.bytes = r.body.length; total += e.bytes; trim(); }
      }
      return { ...r, hit: false };
    } catch (err) {
      if (entries.get(key) === e) drop(key);
      throw err;
    }
  }

  return { get, trim, size: () => entries.size, bytes: () => total };
}

module.exports = { create };
