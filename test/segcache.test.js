const test = require("node:test");
const assert = require("node:assert/strict");
const { create } = require("../src/segcache");

const res = (n = 10, status = 200) => ({ status, headers: {}, body: Buffer.alloc(n) });

test("simultaneous and later requests share one download", async () => {
  let loads = 0;
  const c = create();
  const load = async () => { loads++; await new Promise(r => setTimeout(r, 5)); return res(); };
  const [a, b] = await Promise.all([c.get("s1", load), c.get("s1", load)]);
  assert.deepEqual([a.hit, b.hit, (await c.get("s1", load)).hit, loads], [false, true, true, 1]);
});

test("failures are not kept", async () => {
  const c = create();
  assert.equal((await c.get("s", async () => res(5, 502))).status, 502);
  await assert.rejects(c.get("s", async () => { throw new Error("x"); }));
  assert.equal((await c.get("s", async () => res())).hit, false);
});

test("segments leave after the TTL, and the oldest go first over the size cap", async () => {
  let t = 1000;
  const c = create({ ttlMs: 100, maxBytes: 25, now: () => t });
  for (const k of ["a", "b", "c"]) await c.get(k, async () => res());
  assert.equal(c.size(), 2);
  assert.equal(c.bytes(), 20);
  assert.equal((await c.get("c", async () => res())).hit, true);
  t += 101;
  c.trim();
  assert.deepEqual([c.size(), c.bytes()], [0, 0]);
});
