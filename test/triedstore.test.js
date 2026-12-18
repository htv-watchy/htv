const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createTriedStore } = require("../src/triedstore");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "htv-tried-"));

test("tried links survive a restart", () => {
  const dir = tmp();
  const a = createTriedStore("byparr-tried", 60000, { dir });
  a.set("example.com/embed/1", Date.now());
  a.flush();
  const b = createTriedStore("byparr-tried", 60000, { dir });
  assert.ok(b.get("example.com/embed/1"));
  assert.strictEqual(b.size, 1);
});

test("expired entries are dropped on load and save", () => {
  const dir = tmp();
  let t = 1_000_000;
  const now = () => t;
  const a = createTriedStore("x", 1000, { dir, now });
  a.set("old", t - 5000);
  a.set("new", t);
  a.flush();
  assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, "x.json"), "utf8"))), ["new"]);
  t += 2000;
  assert.strictEqual(createTriedStore("x", 1000, { dir, now }).size, 0);
});

test("a missing or broken file starts empty", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "y.json"), "{not json");
  assert.strictEqual(createTriedStore("y", 1000, { dir }).size, 0);
  assert.strictEqual(createTriedStore("z", 1000, { dir }).size, 0);
});
