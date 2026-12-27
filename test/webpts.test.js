const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
process.env.HTV_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "htv-webpts-"));
const proxy = require("../src/proxy");
const webpts = require("../src/webpts");
const file = path.join(process.env.HTV_DATA, "webp-decoder.wasm");
test.after(() => fs.rmSync(process.env.HTV_DATA, { recursive: true }));

// A stand-in decoder with the real one's exports: its output is the input from byte 30 on, 20 packets long.
const uleb = n => { const b = []; do { b.push((n & 127) | (n > 127 ? 128 : 0)); n >>>= 7; } while (n); return b; };
const sleb = n => { const b = []; for (;;) { const c = n & 127; n >>= 7; if ((n === 0 && !(c & 64)) || (n === -1 && c & 64)) return [...b, c]; b.push(c | 128); } };
const vec = items => [...uleb(items.length), ...items.flat()];
const str = s => [...uleb(s.length), ...Buffer.from(s)];
const sec = (id, body) => [id, ...uleb(body.length), ...body];
function decoder({ spin = false } = {}) {
  const I = 0x7f, D = 0x7c;
  const types = [[0x60, ...vec([[I], [D]]), ...vec([[I]])], [0x60, ...vec([[I]]), ...vec([[I]])], [0x60, ...vec([[I]]), 0]];
  const fns = [["create", 0, 1], ["input", 1, 1024], ["step", 0, 1], ["output", 1, 1024 + 30], ["length", 1, 188 * 20], ["destroy", 2, null]];
  const code = fns.map(([name, , v]) => {
    // step answers 2 ("keep going") until its counter, a byte of memory, reaches 3
    const count = [0x41, 0, 0x41, 0, 0x2d, 0, 0, 0x41, 1, 0x6a, 0x3a, 0, 0, 0x41, 0, 0x2d, 0, 0, 0x41, 3, 0x48, 0x04, 0x40, 0x41, 2, 0x0f, 0x0b];
    const body = [0, ...(name !== "step" ? [] : spin ? [0x03, 0x40, 0x0c, 0, 0x0b] : count), ...(v === null ? [] : [0x41, ...sleb(v)]), 0x0b];
    return [...uleb(body.length), ...body];
  });
  return Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...sec(1, vec(types)), ...sec(3, vec(fns.map(f => [f[1]]))), ...sec(5, [1, 0, 2]),
    ...sec(7, vec([[...str("memory"), 2, 0], ...fns.map((f, i) => [...str("sh_client_media_" + f[0]), 0, i])])), ...sec(10, vec(code))]);
}

const ts = Buffer.alloc(188 * 20, 1); for (let i = 0; i < ts.length; i += 188) ts[i] = 0x47;
const head = Buffer.alloc(30); head.write("RIFF"); head.write("WEBPVP8X", 8);
const scrambled = Buffer.concat([head, ts, Buffer.alloc(50)]);
const fetcher = body => ({ calls: [], async fetch(url, { headers }) {
  this.calls.push(headers.Range);
  const b = url.endsWith(".m3u8") ? Buffer.from("#EXTM3U\n#EXTINF:4,\n1.webp\n") : headers.Range ? body.subarray(0, 1024) : body;
  return { ok: () => true, status: () => 200, url: () => url, headers: () => ({ "content-type": url.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "image/webp" }), body: async () => b, text: async () => b.toString() };
} });
const hidden = Buffer.concat([head, Buffer.alloc(5000, 0x5a)]); // no TS in it for either

test("without a decoder file nothing is decoded", async () => {
  assert.equal(await webpts.decode(scrambled), null);
});

test("a scrambled WebP is decoded, and other data is left alone", async () => {
  fs.writeFileSync(file, decoder());
  assert.deepEqual(await webpts.decode(scrambled), ts);
  assert.equal(await webpts.decode(ts), null);
  assert.equal(await webpts.decode(hidden), null); // decodes to something that isn't TS
  assert.equal(scrambled.length, 30 + ts.length + 50); // the caller's buffer is still usable
  assert.deepEqual(await Promise.all([1, 2, 3].map(() => webpts.decode(scrambled))), [ts, ts, ts]);
});

test("the link check asks the decoder about the whole segment", async () => {
  const f = fetcher(hidden);
  assert.equal(await proxy.readable(f, proxy.addContext({}), "https://h/m.m3u8"), false);
  assert.deepEqual(f.calls, [undefined, "bytes=0-1023", undefined]);
});

test("respond serves what the decoder returns", async t => {
  t.mock.method(webpts, "decode", async () => ts);
  const f = fetcher(hidden);
  const r = await proxy.respond(f, proxy.addContext({}), "https://h/1.webp", null, u => u);
  assert.equal(r.headers.get("content-type"), "video/mp2t");
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), ts);
  assert.equal(await proxy.readable(f, proxy.addContext({}), "https://h/m.m3u8"), true);
});

test("a decoder that hangs or won't load gives null, and a working one is picked up afterwards", async t => {
  t.mock.method(console, "error", () => {});
  fs.writeFileSync(file, decoder({ spin: true }));
  webpts.reset();
  assert.equal(await webpts.decode(scrambled), null);
  fs.writeFileSync(file, "not wasm");
  assert.equal(await webpts.decode(scrambled), null);
  fs.writeFileSync(file, decoder());
  assert.deepEqual(await webpts.decode(scrambled), ts);
});
