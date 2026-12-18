// A link -> last-attempt-time map that survives restarts: kept in <HTV_DATA>/<name>.json.
// Used for the Byparr cooldown, so a restart doesn't send every dead link back to Byparr at once.
// Entries older than `ttlMs` are dropped when loading and saving. Saves are batched (one write per
// `delayMs`) and atomic (temp file + rename).
const fs = require("fs");
const path = require("path");

function createTriedStore(name, ttlMs, { dir = process.env.HTV_DATA || "htv-data", delayMs = 5000, now = Date.now } = {}) {
  const file = path.join(dir, name + ".json");
  const map = new Map();
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const [k, t] of Object.entries(saved || {})) if (typeof t === "number" && now() - t < ttlMs) map.set(k, t);
  } catch {}

  let timer = null;
  function flush() {
    timer = null;
    const out = {};
    for (const [k, t] of map) {
      if (now() - t < ttlMs) out[k] = t;
      else map.delete(k);
    }
    try {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = file + "." + process.pid + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(out));
      fs.renameSync(tmp, file);
    } catch (err) {
      console.error(`could not save ${file}: ${err.message}`);
    }
  }

  return {
    get: k => map.get(k),
    set(k, t = now()) {
      map.set(k, t);
      if (!timer) { timer = setTimeout(flush, delayMs); timer.unref?.(); }
    },
    get size() { return map.size; },
    flush() { if (timer) clearTimeout(timer); flush(); },
  };
}

module.exports = { createTriedStore };
