const test = require("node:test");
const assert = require("node:assert/strict");

const livetv = require("../src/livetv");

// Channels as livetv.games/condense build them: feed and channel from onhockey, plus a score to rank by.
const ch = (feed, channel, id, score = 0, role) => ({ id, feed, channel, score, ...(role ? { role } : {}) });
const order = (cur, others) => livetv.failoverOrder(cur, others, (a, b) => b.score - a.score).map(c => c.id);

test("a home channel fails over to another home feed before a better away feed", () => {
  const others = [ch("away feed", "ESPN+", "away", 0.9), ch("home feed", "SN+", "home2", 0.4), ch("french", "TVA Sports", "fr", 0.95)];
  assert.deepEqual(order(ch("home feed", "SN West", "home1"), others), ["home2", "fr", "away"]);
});

test("an away channel stays away; national feeds count for both sides", () => {
  const others = [ch("home feed", "SN", "home", 0.9), ch("TSN", "TSN 4", "tsn", 0.5), ch("away feed", "MSG", "away2", 0.3)];
  assert.deepEqual(order(ch("away feed", "ESPN+", "away1"), others), ["tsn", "away2", "home"]);
  const nat = [ch("french", "TVA Sports", "fr", 0.9), ch("away feed", "MSG", "a", 0.2), ch("home feed", "SN", "h", 0.3)];
  assert.deepEqual(order(ch("TSN", "TSN 4", "nat"), nat), ["h", "a", "fr"]);
});

test("with nothing on the same side, the best other stream wins", () => {
  const others = [ch("french", "TVA Sports", "fr", 0.6), ch("away feed", "ESPN+", "away", 0.8), ch("czech", "Nova Sport 1", "cz", 0.7)];
  assert.deepEqual(order(ch("home feed", "SN West", "home"), others), ["away", "cz", "fr"]);
});

test("a French home feed stays home, French first", () => {
  const cur = ch("home feed", "TVA Sports", "tva", 0, "french");
  const others = [ch("away feed", "RDS", "rds", 0.9, "french"), ch("home feed", "SN", "sn", 0.2), ch("home feed", "TVA Sports 2", "tva2", 0.1, "french")];
  assert.deepEqual(order(cur, others), ["tva2", "sn", "rds"]);
});

test("a language feed with no side keeps its language, then takes the best", () => {
  const cur = ch("french", "TVA Sports", "fr1");
  assert.deepEqual(order(cur, [ch("home feed", "SN", "h", 0.9), ch("french", "RDS", "fr2", 0.1)]), ["fr2", "h"]);
});

test("same language before other languages on the same side", () => {
  const others = [ch("home feed", "Viaplay 1", "via", 0.9), ch("home feed", "SN+", "snp", 0.5), ch("away feed", "ESPN+", "espn", 0.99)];
  assert.deepEqual(order(ch("home feed", "SN West", "sn"), others), ["snp", "via", "espn"]);
});

test("a game with a single broadcast takes whatever else it has", () => {
  assert.deepEqual(order(ch("SN", "Sportsnet", "sn"), [ch("czech", "Nova", "x", 0.2)]), ["x"]);
  assert.deepEqual(order(ch("czech", "Nova", "x"), [ch("russian", "", "a", 0.2), ch("polish", "Polsat", "b", 0.5)]), ["b", "a"]);
});

test("condensed channels: a home channel with no other home feed takes the best of the rest", () => {
  const rec = (feed, channel, link) => ({ league: "NHL", game: "Calgary - Edmonton", time: "02:00", feed, name: "x", channel, link });
  const list = livetv.condense({ streams: [rec("home feed", "SN West", "a/1"), rec("away feed", "ESPN+", "b/1"), rec("french", "TVA Sports", "c/1")] });
  const home = list.find(c => c.role === "home");
  const others = list.filter(c => c !== home).map(c => ({ ...c, score: c.role === "french" ? 0.9 : 0.1 }));
  assert.deepEqual(livetv.failoverOrder(home, others, (a, b) => b.score - a.score).map(c => c.role), ["french", "away"]);
});
