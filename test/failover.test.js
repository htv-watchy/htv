const test = require("node:test");
const assert = require("node:assert/strict");

const livetv = require("../src/livetv");

const ch = (role, id, score, extra = {}) => ({ id, role, score, ...extra });
const byScore = (a, b) => b.score - a.score;
const order = (cur, others) => livetv.failoverOrder(cur, others, byScore).map(c => c.id);

test("a home channel fails over to another home feed before a better away feed", () => {
  const others = [ch("away", "away", 0.9), ch("home", "home2", 0.4), ch("french", "fr", 0.95)];
  assert.deepEqual(order(ch("home", "home1", 0), others), ["home2", "fr", "away"]);
});

test("an away channel stays away; national feeds count for both sides", () => {
  const others = [ch("home", "home", 0.9), ch("national", "tsn", 0.5), ch("away", "away2", 0.3)];
  assert.deepEqual(order(ch("away", "away1", 0), others), ["tsn", "away2", "home"]);
  assert.deepEqual(order(ch("national", "nat", 0), [ch("french", "fr", 0.9), ch("away", "a", 0.2), ch("home", "h", 0.3)]), ["h", "a", "fr"]);
});

test("with nothing on the same side, the best other stream wins", () => {
  const others = [ch("french", "fr", 0.6), ch("away", "away", 0.8), ch("foreign", "cz", 0.7)];
  assert.deepEqual(order(ch("home", "home", 0), others), ["away", "cz", "fr"]);
});

test("French stays French first", () => {
  assert.deepEqual(order(ch("french", "f1", 0), [ch("home", "h", 0.9), ch("french", "f2", 0.1)]), ["f2", "h"]);
});

test("same language before other languages on the same side (raw broadcasters)", () => {
  const raw = (feed, channel, id, score) => ({ id, feed, channel, score });
  const cur = raw("home feed", "SN West", "sn", 0);
  const others = [raw("home feed", "Viaplay 1", "via", 0.9), raw("home feed", "SN+", "snp", 0.5), raw("away feed", "ESPN+", "espn", 0.99)];
  assert.deepEqual(order(cur, others), ["snp", "via", "espn"]);
});

test("a game with a single broadcast takes whatever else it has", () => {
  assert.deepEqual(order(ch("national", "sn", 0), [ch("any", "x", 0.2)]), ["x"]);
  assert.deepEqual(order(ch("any", "x", 0), [ch("foreign", "a", 0.2), ch("foreign", "b", 0.5)]), ["b", "a"]);
});
