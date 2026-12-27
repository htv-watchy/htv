// MPEG-TS out of the scrambled WebP segments some mirrors serve. The unscrambling is a WebAssembly module from
// the mirror's own player. It isn't ours, so it's not in this repo: put it at <HTV_DATA>/webp-decoder.wasm to
// turn this on. Without the file such mirrors stay unreadable, as before.
//
// Only that module runs, never the player's JavaScript. WebAssembly can touch nothing but its own memory and the
// stubs below (no files, no network). It runs in a worker so that a slow or endless decode can't stall htv: a
// decode over TIMEOUT_MS ends the worker, and the next segment starts a fresh one.
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const path = require("node:path");

const TIMEOUT_MS = 3000;
const file = () => path.join(process.env.HTV_DATA || "htv-data", "webp-decoder.wasm");
const available = () => fs.existsSync(file());
const isWebp = buf => buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP";

let worker = null, seq = 0;
const waiting = new Map(); // id -> resolve

function stop(w) {
  if (worker === w) {
    worker = null;
    for (const done of waiting.values()) done(null);
    waiting.clear();
  }
  w.terminate();
}

function start() {
  const w = new Worker(__filename, { workerData: { webpDecoder: file() }, env: {} });
  w.on("message", ({ id, ts }) => waiting.get(id)?.(ts && Buffer.from(ts)));
  w.on("error", err => { console.error("webp decoder:", err.message); stop(w); });
  w.on("exit", () => stop(w));
  w.unref(); // after the listeners: adding one refs it again
  return w;
}

// The segment's TS as a Buffer, or null when there is no decoder or it can't read this picture.
function decode(buf) {
  if (!isWebp(buf) || !available()) return Promise.resolve(null);
  const w = worker ||= start();
  const id = ++seq;
  return new Promise(resolve => {
    const timer = setTimeout(() => { console.error("webp decoder: too slow, restarting it"); stop(w); }, TIMEOUT_MS);
    waiting.set(id, ts => { clearTimeout(timer); waiting.delete(id); resolve(ts); });
    const copy = new Uint8Array(buf);
    w.postMessage({ id, bytes: copy }, [copy.buffer]);
  });
}

async function load(wasm) {
  let x, mem;
  const invoke = (i, ...args) => {
    const sp = x.emscripten_stack_get_current();
    try { return x.__indirect_function_table.get(i)(...args); } catch (err) {
      x._emscripten_stack_restore(sp);
      if (err !== Infinity) throw err; // Infinity is the module's own longjmp
      x.setThrew(1, 0);
    }
  };
  const zero = (...ptrs) => { const v = new DataView(mem.buffer); for (const p of ptrs) v.setUint32(p, 0, true); return 0; };
  const env = {
    exit: code => { throw new Error("decoder exit " + code); },
    _emscripten_throw_longjmp: () => { throw Infinity; },
    emscripten_resize_heap: size => {
      try { mem.grow(Math.max(0, Math.ceil((size >>> 0) / 65536) - (mem.buffer.byteLength >>> 16))); return 1; } catch { return 0; }
    },
  };
  for (const s of ["ii", "vi", "vii", "iii", "iiii", "viii"]) env["invoke_" + s] = invoke;
  const wasi_snapshot_preview1 = {
    environ_sizes_get: (count, size) => zero(count, size),
    environ_get: () => 0,
    fd_close: () => 0,
    fd_write: (fd, iov, n, written) => zero(written),
    fd_seek: (fd, lo, hi, whence, pos) => zero(pos, pos + 4),
  };
  x = (await WebAssembly.instantiate(wasm, { env, wasi_snapshot_preview1 })).instance.exports;
  mem = x.memory;
  x.__wasm_call_ctors?.();
  return bytes => {
    const d = x.sh_client_media_create(bytes.length, performance.now());
    if (!d) return null;
    try {
      new Uint8Array(mem.buffer, x.sh_client_media_input(d), bytes.length).set(bytes);
      let state;
      do state = x.sh_client_media_step(d, performance.now()); while (state >= 0 && state !== 1); // 1 is done, negative is an error
      const n = x.sh_client_media_length(d);
      if (state !== 1 || n < 188 || n % 188) return null;
      const at = x.sh_client_media_output(d);
      const ts = new Uint8Array(mem.buffer).slice(at, at + n);
      return ts.length === n && ts[0] === 0x47 && ts[n - 188] === 0x47 ? ts : null;
    } finally {
      x.sh_client_media_destroy(d);
    }
  };
}

if (!isMainThread && workerData?.webpDecoder) {
  const ready = load(fs.readFileSync(workerData.webpDecoder));
  parentPort.on("message", async ({ id, bytes }) => {
    const run = await ready; // a module that won't load ends the worker, which answers null
    let ts = null;
    try { ts = run(bytes); } catch { /* unreadable */ }
    parentPort.postMessage({ id, ts }, ts ? [ts.buffer] : []);
  });
}

module.exports = { decode, available, isWebp, reset: () => worker && stop(worker) };
