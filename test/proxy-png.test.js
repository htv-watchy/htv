const test = require("node:test");
const assert = require("node:assert");
const zlib = require("zlib");
const { pngPixelPayload } = require("../src/proxy");

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = b => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
}

// A fake TS of `packets` packets, wrapped the way the mirrors do: "MOPX" + length + 32 bytes, as RGB pixels,
// each scanline using a different PNG filter so the decoder's unfiltering is exercised.
// With gzip: true, the newer layout instead: 8 varying bytes + length + gzip of the TS.
function wrap(packets, { magic = "MOPX", gzip = false } = {}) {
  const ts = Buffer.alloc(packets * 188);
  for (let i = 0; i < packets; i++) { ts[i * 188] = 0x47; for (let j = 1; j < 188; j++) ts[i * 188 + j] = (i * 7 + j * 13) & 255; }
  let data;
  if (gzip) {
    const gz = zlib.gzipSync(ts);
    const head = Buffer.alloc(12); head.write("c93b098045ef1dac", 0, "hex"); head.writeUInt32BE(gz.length, 8);
    data = Buffer.concat([head, gz]);
  } else {
    const head = Buffer.alloc(40); head.write(magic, 0, "latin1"); head.writeUInt32BE(ts.length, 4);
    data = Buffer.concat([head, ts]);
  }
  const w = 64, bpp = 3, stride = w * bpp, h = Math.ceil(data.length / stride);
  const px = Buffer.alloc(stride * h); data.copy(px);
  const rows = [];
  for (let y = 0; y < h; y++) {
    const f = y % 5, cur = px.subarray(y * stride, (y + 1) * stride), prev = y ? px.subarray((y - 1) * stride, y * stride) : Buffer.alloc(stride);
    const row = Buffer.alloc(stride + 1); row[0] = f;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      let p = 0;
      if (f === 1) p = a; else if (f === 2) p = b; else if (f === 3) p = (a + b) >> 1;
      else if (f === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      row[x + 1] = (cur[x] - p) & 255;
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
  return { png, ts };
}

test("pngPixelPayload decodes a TS stored in PNG pixels", () => {
  const { png, ts } = wrap(40);
  const out = pngPixelPayload(png);
  assert.ok(out);
  assert.deepStrictEqual(Buffer.from(out), ts);
});

test("pngPixelPayload ignores PNGs without the MOPX header", () => {
  assert.strictEqual(pngPixelPayload(wrap(10, { magic: "NOPE" }).png), null);
  assert.strictEqual(pngPixelPayload(Buffer.from("not a png at all, just text that is long enough to check")), null);
});

test("pngPixelPayload decodes the gzip layout (8 bytes + length + gzip of the TS)", () => {
  const { png, ts } = wrap(40, { gzip: true });
  const out = pngPixelPayload(png);
  assert.ok(out);
  assert.deepStrictEqual(Buffer.from(out), ts);
});
