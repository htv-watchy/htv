const test = require("node:test");
const assert = require("node:assert/strict");
const { create, parseTeams, fit } = require("../src/warmer");

const MIN = 60 * 1000;
const settle = () => new Promise(r => setTimeout(r, 15));
const ch = (id, role, channel, extra = {}) => ({ id, name: "Calgary - Edmonton Oilers", role, channel, links: [id + "1", id + "2"], ...extra });

// A warmer over a fake game list; `w` is changed by the tests as they go.
function world(channels, over = {}) {
  const w = { t: 0, list: [{ gameId: "g", name: "Calgary - Edmonton Oilers", started: false, channels }], status: {}, score: {}, playing: {}, dead: new Set(), released: [], log: [] };
  for (const c of channels) for (const l of c.links) w.status[l] = "ok";
  Object.assign(w, over);
  w.warmer = create({
    teams: ["EDM"], games: () => w.list, status: l => w.status[l], score: l => w.score[l] ?? 0.5, playing: id => w.playing[id],
    probe: async id => !w.dead.has(id), released: id => w.released.push(id), closeMs: 2 * MIN, retryMs: 1, now: () => w.t, log: m => w.log.push(m),
  });
  w.tick = async (min = 0) => { w.t += min * MIN; w.warmer.tick(); await settle(); return w.warmer.ids(); };
  return w;
}

test("parseTeams", () => assert.deepEqual(parseTeams(" edm,CGY,,EDM"), ["EDM", "CGY"]));

test("fit: own side, national, other language, wrong side", () => {
  assert.deepEqual([ch("a", "home", "SN"), ch("b", "national", "TNT"), ch("c", "home", "Viaplay"), ch("d", "away", "SN"), ch("e", "french", "TVA")].map(c => fit(c, "home")), [0, 1, 2, 3, 4]);
});

test("keeps the best-rated home and away feeds, and only those two", async () => {
  const w = world([ch("h1", "home", "SN"), ch("h2", "home", "SN360"), ch("a1", "away", "TSN"), ch("a2", "away", "SN1"), ch("n", "national", "TNT")]);
  w.score = { h21: 0.9, a12: 0.8, n1: 1 };
  assert.deepEqual(await w.tick(), ["h2", "a1"]);
  w.score = { h11: 1, a21: 1 }; // ratings moving around don't restart a running stream
  assert.deepEqual(await w.tick(10), ["h2", "a1"]);
});

test("other teams' games are left alone; away EDM games count", async () => {
  const w = world([ch("h", "home", "SN"), ch("a", "away", "TSN")]);
  w.list[0].name = "Toronto - Montreal Canadiens";
  assert.deepEqual(await w.tick(10), []);
  w.list[0].name = "Edmonton Oilers - Toronto";
  assert.deepEqual(await w.tick(10), ["h", "a"]);
});

test("waits for the link checks, but not past the grace", async () => {
  const w = world([ch("h", "home", "SN"), ch("a", "away", "TSN")]);
  w.status = { h1: "ok" };
  assert.deepEqual(await w.tick(), []);
  assert.deepEqual(await w.tick(4), []);
  assert.deepEqual(await w.tick(2), ["h", "a"]);
});

test("a side without a feed takes the next best stream, never the other side's only one", async () => {
  const w = world([ch("a1", "away", "TSN"), ch("a2", "away", "SN1"), ch("f", "french", "TVA")]);
  w.score = { a11: 0.9 };
  assert.deepEqual(await w.tick(), ["a2", "a1"]);
});

test("a stand-in makes way for a real feed once its pull has stopped", async () => {
  const w = world([ch("a1", "away", "TSN"), ch("a2", "away", "SN1")]);
  assert.deepEqual(await w.tick(), ["a2", "a1"]);
  w.list[0].channels.push(ch("h", "home", "SN"));
  assert.deepEqual(await w.tick(), ["a2", "a1"], "not until the home feed works");
  w.status.h1 = "ok";
  assert.deepEqual(await w.tick(), ["a1"]);
  assert.deepEqual(await w.tick(1), ["a1"], "the old pull may still be running");
  assert.deepEqual(await w.tick(1), ["h", "a1"]);
});

test("a channel with no video is replaced by the next best on its side, then may come back", async () => {
  const w = world([ch("h1", "home", "SN"), ch("h2", "home", "SN360"), ch("a", "away", "TSN"), ch("a2", "away", "SN1")]);
  w.score = { h11: 0.9, a1: 0.9 };
  assert.deepEqual(await w.tick(), ["h1", "a"]);
  w.dead.add("h1");
  assert.deepEqual(await w.tick(1), ["h2", "a"]);
  assert.deepEqual(w.released, ["h1"]);
  w.dead.delete("h1");
  w.dead.add("h2");
  assert.deepEqual(await w.tick(3), ["h1", "a"]);
});

test("one failed probe is retried before the channel is given up", async () => {
  const w = world([ch("h1", "home", "SN"), ch("h2", "home", "SN360")]);
  w.score = { h11: 0.9 };
  await w.tick();
  w.dead.add("h1");
  w.t += MIN;
  w.warmer.tick();
  await Promise.resolve(); // the first probe has failed, the retry hasn't run
  w.dead.delete("h1");
  await settle();
  assert.ok(w.warmer.has("h1"));
});

test("a channel playing a same-side channel's mirror hands over to that channel", async () => {
  const w = world([ch("h1", "home", "SN"), ch("h2", "home", "SN360"), ch("a", "away", "TSN")]);
  w.score = { h11: 0.9 };
  await w.tick();
  w.playing.h1 = "h12";
  assert.deepEqual(await w.tick(1), ["h1", "a"]);
  w.playing.h1 = "h21";
  assert.deepEqual(await w.tick(1), ["h2", "a"]);
});

test("stops when the game leaves its window, and logs what it used", async () => {
  const w = world([ch("h", "home", "SN"), ch("a", "away", "TSN")]);
  await w.tick();
  w.warmer.count("h", 45e6, false);
  w.warmer.count("h", 45e6, true);
  w.list = [];
  assert.deepEqual(await w.tick(1), []);
  assert.deepEqual(w.released, ["h", "a"]);
  assert.match(w.log.find(l => /^warm stop .*for home/.test(l)), /1 min, downloaded 0\.0[45] GB \(6\.0 Mbps\)/);
});
