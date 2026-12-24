const test = require("node:test");
const assert = require("node:assert/strict");
const pacer = require("../src/pacer");

// A live playlist whose window ends at segment `last` (window of 6), 4 s segments.
const pl = last => {
  const first = Math.max(0, last - 5);
  let t = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:${first}\n`;
  for (let s = first; s <= last; s++) t += `#EXTINF:4.000,\n/s/x/${s}.ts\n`;
  return t;
};
const newest = text => +/\/(\d+)\.ts\n?$/.exec(text.trimEnd())[1];

// Feed segment arrival times (ms, one per new segment after `start`) and poll every 250 ms.
// Returns the times at which each segment first became visible to a client.
function run(arrivals, { start = 10, link = "m" } = {}) {
  const shown = new Map();
  let last = start, i = 0;
  const end = arrivals[arrivals.length - 1] + 8000;
  for (let now = 0; now <= end; now += 250) {
    while (i < arrivals.length && arrivals[i] <= now) { last++; i++; }
    const text = pl(last);
    pacer.observe("ch", link, text, false, now);
    const n = newest(pacer.cut("ch", text, now));
    if (!shown.has(n)) shown.set(n, now);
  }
  return shown;
}
const gaps = shown => { const t = [...shown.values()]; return t.slice(1).map((v, k) => v - t[k]); };

test("a steady mirror gets a 2 s cushion and an even beat", () => {
  pacer._reset();
  const arr = Array.from({ length: 30 }, (_, k) => 4000 * (k + 1) + (k % 2 ? 700 : -700)); // +-0.7 s jitter
  const shown = run(arr);
  assert.equal(pacer.info("ch").delayMs, 2000);
  for (const g of gaps(shown).slice(3)) assert.ok(g <= 4250 + 250, `gap ${g}`);
  assert.equal(pacer.penalty("m"), 0);
});

test("a bursty mirror is held up to 5 s, never leaves a gap, and is rated down", () => {
  pacer._reset();
  // Two segments every 8 s, sometimes 1.5 s later still.
  const arr = [];
  for (let k = 1; k <= 20; k++) { const t = 8000 * k + (k % 3 ? 0 : 1500); arr.push(t, t); }
  const shown = run(arr);
  const { delayMs } = pacer.info("ch");
  assert.ok(delayMs >= 4000 && delayMs <= 5000, `delay ${delayMs}`);
  // Once the cushion has grown, segments come out on the 4 s beat: no wait longer than one segment.
  for (const g of gaps(shown).slice(14)) assert.ok(g <= 4250 + 250, `gap ${g}`);
  assert.ok(pacer.penalty("m") > 0.08);
});

test("the first look lists the window at once and holds only the newest", () => {
  pacer._reset();
  const text = pl(20);
  pacer.observe("ch", "m", text, false, 0);
  assert.equal(newest(pacer.cut("ch", text, 0)), 19);
  assert.equal(newest(pacer.cut("ch", text, 2000)), 20);
});

test("a switch starts the beat over; an ended playlist and HTV_PACE_MAX_SEC=0 are left alone", () => {
  pacer._reset();
  pacer.observe("ch", "m", pl(20), false, 0);
  pacer.observe("ch", "n", pl(40), true, 100);
  assert.equal(newest(pacer.cut("ch", pl(40), 100)), 39);
  const vod = pl(20) + "#EXT-X-ENDLIST\n";
  assert.equal(pacer.cut("ch", vod, 0), vod);
  process.env.HTV_PACE_MAX_SEC = "0";
  try { assert.equal(pacer.cut("ch", pl(41), 100), pl(41)); } finally { delete process.env.HTV_PACE_MAX_SEC; }
});
