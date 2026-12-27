const test = require("node:test");
const assert = require("node:assert");
const proxy = require("../src/proxy");

const webp = Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBPVP8X", "latin1"), Buffer.alloc(3000, 0x5a)]);
const ts = Buffer.alloc(188 * 20); for (let i = 0; i < ts.length; i += 188) ts[i] = 0x47;
const wrapped = Buffer.concat([webp.subarray(0, 100), ts]); // a fake WebP prefix, then plain TS
const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(2000)]);

const MASTER = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow.m3u8\n", MEDIA = "#EXTM3U\n#EXTINF:4,\n1.webp\n#EXTINF:4,\n2.webp\n";
function fetcher(segment) {
  const f = { calls: [], async fetch(url, { headers }) {
    f.calls.push([url, headers.Range]);
    const body = url.endsWith("master.m3u8") ? Buffer.from(MASTER) : url.endsWith(".m3u8") ? Buffer.from(MEDIA) : segment;
    if (!body) throw new Error("timeout");
    return { ok: () => true, status: () => 200, url: () => url, headers: () => ({ "content-type": url.includes(".m3u8") ? "application/vnd.apple.mpegurl" : "image/webp" }), body: async () => body, text: async () => body.toString() };
  } };
  return f;
}
const readable = async (segment, url = "https://h/master.m3u8") => {
  const f = fetcher(segment), id = proxy.addContext({});
  return { ok: await proxy.readable(f, id, url), f, id };
};

test("a stream whose newest segment is a WebP without TS is unreadable, and is asked once per capture", async () => {
  const { ok, f, id } = await readable(webp);
  assert.equal(ok, false);
  assert.deepEqual(f.calls.at(-1), ["https://h/2.webp", "bytes=0-1023"]);
  const n = f.calls.length;
  assert.equal(await proxy.readable(f, id, "https://h/master.m3u8"), false);
  assert.equal(f.calls.length, n);
});

test("TS, TS behind a fake image prefix and PNG are not called unreadable", async () => {
  for (const s of [ts, wrapped, png]) assert.equal((await readable(s)).ok, true);
});

test("respond answers an undecodable picture with a tagged 502 and still unwraps a fake prefix", async () => {
  const ask = s => proxy.respond(fetcher(s), proxy.addContext({}), "https://h/1.webp", null, u => u);
  for (const s of [webp, png]) {
    const r = await ask(s);
    assert.equal(r.status, 502);
    assert.equal(r.headers.get("x-htv-unreadable"), "1");
  }
  const r = await ask(wrapped);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "video/mp2t");
});

test("encrypted segments labelled image/* pass through untouched", async () => {
  const enc = Buffer.alloc(2000, 0x91);
  const r = await proxy.respond(fetcher(enc), proxy.addContext({}), "https://h/1.webp", null, u => u);
  assert.equal(r.status, 200);
  assert.equal((await r.arrayBuffer()).byteLength, enc.length);
});

test("a segment that never arrives fails the check, and a later check asks again", async () => {
  const { ok, id } = await readable(null);
  assert.equal(ok, false);
  assert.equal(await proxy.readable(fetcher(ts), id, "https://h/master.m3u8"), true);
});

test("a playlist that doesn't load is left to the playlist check", async () => {
  const f = { fetch: async () => { throw new Error("timeout"); } };
  assert.equal(await proxy.readable(f, proxy.addContext({}), "https://h/master.m3u8"), true);
});
