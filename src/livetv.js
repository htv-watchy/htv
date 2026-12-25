// Jellyfin Live TV: an M3U tuner and an XMLTV guide built from the schedule, one channel
// per NHL game. A channel's URL is /live/<id>.m3u8 on the htv server, which picks a
// working link only when Jellyfin tunes in (see server.js).

const crypto = require("crypto");
const { NHL_LEAGUES } = require("./engine");

const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;

// Window settings in ms: how long a game is assumed to last, how long before the start its links are
// warmed, and how long after the end it stays warm and listed. HTV_PRIORITY_LEAD_MIN is the old name of
// HTV_LEAD_MIN.
function settings(env = process.env) {
  const min = (def, ...names) => {
    const v = names.map(n => env[n]).find(x => x !== undefined && x !== "" && +x >= 0);
    return (v === undefined ? def : +v) * MIN;
  };
  return {
    gameMs: min(210, "HTV_GAME_MIN"),
    leadMs: min(30, "HTV_LEAD_MIN", "HTV_PRIORITY_LEAD_MIN"),
    postMs: min(30, "HTV_POST_GAME_MIN"),
  };
}

// One channel per game and feed/channel pair ("SN West", "NHL Network"), in schedule
// order: { id, gameId, league, time, name, feed, channel, start?, links }. links are that
// channel's mirrors, best first. Ids only depend on the game and channel, so a channel
// keeps its id across scrapes.
function games(data, statuses = {}, score = null) {
  const map = new Map();
  for (const r of data?.streams || []) {
    if (!NHL_LEAGUES.includes(r.league.toLowerCase())) continue;
    const gameKey = `${r.league}|${r.time}|${r.game}`;
    const key = `${gameKey}|${r.feed}|${r.channel}`;
    if (!map.has(key)) {
      const hash = k => crypto.createHash("sha1").update(k).digest("hex").slice(0, 10);
      map.set(key, { id: hash(key), gameId: hash(gameKey), league: r.league, time: r.time, name: r.game, feed: r.feed, channel: r.channel, start: r.start, links: [] });
    }
    const g = map.get(key);
    if (!g.links.includes(r.link)) g.links.push(r.link);
  }
  const rank = l => ({ ok: 0, fail: 2 })[statuses[l]] ?? 1;
  const order = score ? (a, b) => score(b) - score(a) : (a, b) => rank(a) - rank(b);
  return [...map.values()].map(g => ({ ...g, links: [...g.links].sort(order) }));
}

// ---- Condensed list: one channel per game and role instead of one per broadcaster ----
//
// onhockey lists a game under a dozen broadcasters in many languages. For the guide that is clutter,
// so each game is cut down to: its home feed, its away feed and (if any) a French one, English first.
// A role's channel merges the mirrors of every broadcaster in it, best first, so it can fail over
// across broadcasters; its id only depends on the game and role, so it stays put when the best
// broadcaster changes. A game with no English home/away feed falls back to whatever language it has,
// so both sides stay covered. National English feeds (TSN, NHL Network) are only kept when the game
// has no home or no away feed at all.
const FRENCH_FEED = /^fran[cç]ais$|^french$/i;
const FRENCH_CHANNEL = /(^|[^a-z])(tva|rds2?|canal\+|rds info)(?![a-z])/i;
// Home/away feeds are tagged by broadcaster, so English is recognised by name.
const ENGLISH_CHANNEL = /(^|[^a-z0-9])(espn|abc|tnt|tbs|trutv|sn|sn1|sn360|sportsnet|tsn|cbc|msg|msgsn|nbcs?|bally|fanduel|nhl|nesn|masn|root|altitude|victory|spectrum|gotham|yes|kong|kcop|premier sports|sky sports|tnt sports|fox|cbs|peacock|prime video|amazon|apple|sportsurge)(?![a-z])/i;

// Language words are written lowercase in the feed column ("czech"); national feeds are acronyms ("TSN").
const isLanguageFeed = f => /^[a-z][a-z ]*$/.test(f || "") && !/^(home|away)\b/i.test(f) && !/^english$/i.test(f);

// "home" | "away" | "french" | "national" (English-language national feeds) | "foreign"
function roleOf(g) {
  const feed = (g.feed || "").trim();
  if (FRENCH_FEED.test(feed) || FRENCH_CHANNEL.test(g.channel || "")) return "french";
  if (/^home\b/i.test(feed)) return "home";
  if (/^away\b/i.test(feed)) return "away";
  if (isLanguageFeed(feed)) return "foreign";
  return "national";
}
const isEnglish = g => ["national"].includes(roleOf(g)) || ((roleOf(g) === "home" || roleOf(g) === "away") && ENGLISH_CHANNEL.test(g.channel || ""));

// `score(link)` is a 0..1 stability estimate (checker.score). A channel is as good as its best mirror,
// with a little credit for having spare ones.
function condense(data, statuses = {}, score = () => 0.5, opts = {}) {
  if (process.env.HTV_CONDENSE === "broadcaster") return condenseByBroadcaster(data, statuses, score, opts);
  const raw = games(data, statuses, score);
  const hash = k => crypto.createHash("sha1").update(k).digest("hex").slice(0, 10);
  const chScore = c => Math.max(0, ...c.links.map(score)) + 0.04 * Math.min(4, c.links.length);
  const byGame = new Map();
  for (const c of raw) {
    const k = `${c.league}|${c.time}|${c.name}`;
    if (!byGame.has(k)) byGame.set(k, []);
    byGame.get(k).push(c);
  }

  const out = [];
  for (const [gameKey, chans] of byGame) {
    const merged = (role, pool) => {
      if (!pool.length) return null;
      const sorted = [...pool].sort((a, b) => chScore(b) - chScore(a));
      const links = [...new Set(sorted.flatMap(c => c.links))].sort((a, b) => score(b) - score(a));
      const top = sorted[0];
      return { ...top, id: hash(`${gameKey}|${role}`), links, members: pool.map(c => c.id), role };
    };
    const pick = role => {
      const pool = chans.filter(c => roleOf(c) === role);
      const english = pool.filter(isEnglish);
      return merged(role, english.length ? english : pool);
    };
    const home = pick("home"), away = pick("away");
    const picks = [home, away];
    if (!home || !away) picks.push(merged("national", chans.filter(c => roleOf(c) === "national")));
    picks.push(merged("french", chans.filter(c => roleOf(c) === "french")));
    const chosen = picks.filter(Boolean);
    // Only foreign-language feeds: keep the best one rather than dropping the game.
    if (!chosen.length) chosen.push(merged("any", chans));
    out.push(...chosen);
  }
  return out;
}

// ---- Per-broadcaster list (HTV_CONDENSE=broadcaster): one channel per game and broadcaster ----
//
// Every English or French broadcaster of a game gets one channel, whatever feed(s) it carries: its
// mirrors from every source site are merged, best-rated first, so the channel plays the best one and
// fails over to the next. "SN+" and "SN+ (required to disable an ad blocker)" are the same broadcaster.
// Language feeds, foreign-market broadcasters of the home feed (Viaplay, V Sport...) and unnamed
// channels are left out; a game with nothing else keeps its single best channel.
const FOREIGN_CHANNEL = /(^|[^a-z])(viaplay|v sport|tv3|sky sport(?!s)|espn (netherlands|nl|[0-9])|dazn|nova|arena|sport tv|max sport|prima|bein|ziggo|c more|telia|eurosport|polsat|canal\+(?! ?rds))(?![a-z])/i;
const broadcasterName = ch => (ch || "").replace(/\s*\([^)]*\)\s*/g, " ").replace(/\s+/g, " ").trim();
const isFrench = c => FRENCH_FEED.test(c.feed || "") || /^french\b/i.test((c.feed || "").trim()) || FRENCH_CHANNEL.test(c.channel || "");
const keepBroadcaster = c => {
  if (!broadcasterName(c.channel)) return false;
  if (isFrench(c)) return true;
  return roleOf(c) !== "foreign" && !FOREIGN_CHANNEL.test(c.channel);
};

// Mirrors scoring below HTV_MIN_SCORE (checker.score, 0..1; unchecked = 0.5, last check failed <= ~0.35)
// are dropped, and a broadcaster left with none is dropped. If that leaves a game with no broadcaster of
// its home (or away) feed, the best one for that side is kept with all its mirrors and marked `rescue`:
// the server then re-pings those mirrors past their failure backoff. National feeds cover both sides.
// `filter: false` skips the threshold (used to look up a channel someone is already watching).
const MIN_SCORE = () => { const v = process.env.HTV_MIN_SCORE; return v !== undefined && v !== "" && +v >= 0 ? +v : 0.35; };
const SIDES = { home: ["home"], away: ["away"], national: ["home", "away"] };

function condenseByBroadcaster(data, statuses = {}, score = () => 0.5, { filter = true } = {}) {
  const raw = games(data, statuses, score);
  const hash = k => crypto.createHash("sha1").update(k).digest("hex").slice(0, 10);
  const chScore = c => Math.max(0, ...c.links.map(score)) + 0.04 * Math.min(4, c.links.length);
  const min = filter ? MIN_SCORE() : -1;
  const byGame = new Map();
  for (const c of raw) {
    const k = `${c.league}|${c.time}|${c.name}`;
    if (!byGame.has(k)) byGame.set(k, []);
    byGame.get(k).push(c);
  }
  const out = [];
  for (const [gameKey, chans] of byGame) {
    const groups = new Map();
    for (const c of chans.filter(keepBroadcaster)) {
      const b = broadcasterName(c.channel).toLowerCase();
      if (!groups.has(b)) groups.set(b, []);
      groups.get(b).push(c);
    }
    const merged = (key, pool) => {
      const sorted = [...pool].sort((a, b) => chScore(b) - chScore(a));
      const all = [...new Set(sorted.flatMap(c => c.links))].sort((a, b) => score(b) - score(a));
      const links = all.filter(l => score(l) >= min);
      const top = sorted[0];
      const sides = new Set(isFrench(top) ? [] : pool.flatMap(c => SIDES[roleOf(c)] || []));
      return { ...top, channel: broadcasterName(top.channel) || top.channel, id: hash(`${gameKey}|bc|${key}`), links, all, dropped: all.filter(l => !links.includes(l)), sides, members: pool.map(c => c.id), role: isFrench(top) ? "french" : roleOf(top) };
    };
    const cands = [...groups].map(([b, pool]) => merged(b, pool));
    const picks = cands.filter(c => c.links.length);
    // A side with candidates but nothing above the threshold: keep its best broadcaster and re-ping it.
    for (const side of ["home", "away"]) {
      if (picks.some(c => c.sides.has(side))) continue;
      const rescue = cands.filter(c => c.sides.has(side) && !picks.includes(c)).sort((a, b) => chScore({ links: b.all }) - chScore({ links: a.all }))[0];
      if (rescue) picks.push(Object.assign(rescue, { links: rescue.all, dropped: [], rescue: true }));
    }
    if (!picks.length && chans.length) {
      const any = merged("any", [[...chans].sort((a, b) => chScore(b) - chScore(a))[0]]);
      picks.push(any.links.length ? any : Object.assign(any, { links: any.all, dropped: [], rescue: true }));
    }
    // English before French, then best-rated first.
    const best = c => Math.max(0, ...c.links.map(score));
    picks.sort((a, b) => (a.role === "french") - (b.role === "french") || best(b) - best(a));
    out.push(...picks.map(({ all, sides, ...c }) => c));
  }
  return out;
}

// ---- Failover order: which other channel of the same game a failed one switches to ----
//
// A viewer on the home feed should stay on a home feed, and likewise for away. So when every mirror of a
// channel is down, the other channels of its game are tried in this order: the same side first (a
// national feed covers both sides), the same language before others within it; then,
// with nothing left on that side, every other channel of the game, best first. A game with a single
// broadcast (some Canada-only games) just takes whatever else works. Twins: watchy-web `failoverOrder`
// in src/lib/games.ts. `better(a, b)` is the usual best-first comparator (score, health).
// A side is the team whose broadcast it is: the role says it for home/away/national, and a French or other
// language channel says it in its feed column ("home feed") when it says it at all. Language is "en" unless
// the channel is French, a language feed, or a home/away broadcaster not recognised as English (Viaplay).
const roleKey = c => c.role || roleOf(c);
function sidesOf(c) {
  const r = roleKey(c), feed = (c.feed || "").trim();
  if (r === "home" || r === "away") return [r];
  if (r === "national") return ["home", "away"];
  return /^home\b/i.test(feed) ? ["home"] : /^away\b/i.test(feed) ? ["away"] : [];
}
function langOf(c) {
  const r = roleKey(c), feed = (c.feed || "").trim();
  if (r === "french" || FRENCH_FEED.test(feed)) return "fr";
  if (r === "foreign" || isLanguageFeed(feed)) return feed.toLowerCase() || "xx";
  if ((r === "home" || r === "away") && c.channel !== undefined && !ENGLISH_CHANNEL.test(c.channel || "")) return "xx";
  return "en";
}
function sameSide(a, b) {
  const x = sidesOf(a), y = sidesOf(b);
  return x.some(s => y.includes(s));
}
function failoverOrder(cur, others, better) {
  const sided = sidesOf(cur).length > 0;
  const tier = o => {
    const lang = langOf(o) === langOf(cur);
    if (sided) return sameSide(cur, o) ? (lang ? 0 : 1) : 2;
    return lang ? 0 : 2; // no side to keep (a "french" or "czech" feed): keep the language, else the best
  };
  return [...others].sort((a, b) => tier(a) - tier(b) || better(a, b));
}

// "CGY @ EDM · SN West" from the NHL API, else onhockey's own name. A feed other than
// the home one is named too ("KONG (away feed)").
const channelSuffix = g => (g.channel ? ` · ${g.channel}${/^home/i.test(g.feed || "") ? "" : ` (${g.feed})`}` : "");
const channelName = (g, label) => (label ? `${label.away} @ ${label.home}` : g.name) + channelSuffix(g);

// When a game starts (ms): the NHL API's time, else onhockey's "HH:MM" (in its own
// UTC offset, on the day of the scrape; a time long past means tomorrow).
function startTime(g, label, data) {
  if (label?.start) return Date.parse(label.start);
  if (g.start) return Date.parse(g.start);
  const m = /^(\d{1,2}):(\d{2})$/.exec(g.time || "");
  if (!m) return null;
  const offset = data.source_utc_offset ?? 1;
  const ref = data.updated ? Date.parse(data.updated) : Date.now();
  const local = new Date(ref + offset * HOUR);
  let t = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), +m[1], +m[2]) - offset * HOUR;
  if (t < ref - 12 * HOUR) t += 24 * HOUR;
  return t;
}

// When a game ends (ms), or null without a start time. The NHL scoreboard has no end time, only a state:
// once it says OFF/FINAL, `ended` (game id -> when the server first saw that) ends the game early.
const isFinal = label => ["OFF", "FINAL"].includes(label?.state);
function endTime(g, label, data, { cfg = settings(), ended = new Map() } = {}) {
  const start = startTime(g, label, data);
  if (start == null) return null;
  const nominal = start + cfg.gameMs;
  return isFinal(label) && ended.has(g.gameId) ? Math.min(nominal, ended.get(g.gameId)) : nominal;
}

// Where `now` is in a game's life: "pre" (before the warm-up), "warm" (from `leadMs` before the start until
// `postMs` after the end), "over" (finished and past that), or "unknown" (no start time). A game someone is
// watching (`demanded`) is "warm" whatever the clock says, so overtime or a late tune isn't cut off.
// Warming (hotLinks), the playlist and the guide all go by this, so they never disagree.
function phase(g, label, data, { now = Date.now(), cfg = settings(), ended, demanded = false } = {}) {
  if (demanded) return "warm";
  const start = startTime(g, label, data);
  if (start == null) return "unknown";
  if (now < start - cfg.leadMs) return "pre";
  return now <= endTime(g, label, data, { cfg, ended }) + cfg.postMs ? "warm" : "over";
}

// Games still worth listing: everything except those that are "over".
const listed = (list, labels, data, win = {}) =>
  list.filter(g => phase(g, labels[g.name], data, { ...win, demanded: win.demanded?.(g) }) !== "over");

// Links of games in their warm window, or watched (`demanded(g)`): the links worth keeping captured.
function hotLinks(data, { labels = {}, cfg = settings(), now = Date.now(), ended, demanded = () => false } = {}) {
  const hot = new Set();
  for (const g of games(data)) {
    if (phase(g, labels[g.name], data, { now, cfg, ended, demanded: demanded(g) }) === "warm") g.links.forEach(l => hot.add(l));
  }
  return hot;
}

// Channel group: IPTV apps (TiviMate) list channels by group, so split the games by state.
function groupOf(g, label, data, now, win) {
  const start = startTime(g, label, data);
  if (start == null) return "NHL";
  if (now >= start - 15 * MIN && now <= endTime(g, label, data, win)) return "Live now";
  return now < start ? "Upcoming" : "Finished";
}

// `logo(label)` is the thumbnail URL for a game's NHL label, or null. With `edge` (the MediaMTX
// base URL) channels point at MediaMTX, which pulls /live/<id>.m3u8 itself and shares one pull.
// `win` ({ cfg, ended, demanded(g) }) drops games that are over; without it every game is listed.
function m3u(list, labels, base, token, logo = () => null, data = {}, now = Date.now(), edge = null, win = null) {
  const q = token ? `?token=${encodeURIComponent(token)}` : "";
  const lines = ["#EXTM3U"];
  if (win) list = listed(list, labels, data, { ...win, now });
  list.forEach((g, i) => {
    const name = channelName(g, labels[g.name]).replace(/[",]/g, " ");
    const icon = logo(labels[g.name]);
    lines.push(`#EXTINF:-1 tvg-id="htv-${g.id}" tvg-chno="${i + 1}" tvg-name="${name}"${icon ? ` tvg-logo="${icon}"` : ""} group-title="${groupOf(g, labels[g.name], data, now, win || {})}",${name}`);
    lines.push(edge ? `${edge}/ch_${g.id}/index.m3u8` : `${base}/live/${g.id}.m3u8${q}`);
  });
  return lines.join("\n") + "\n";
}

const xml = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);
const xmltvTime = ms => new Date(ms).toISOString().replace(/[-:T]/g, "").slice(0, 14) + " +0000";

// Each channel gets the game itself plus a "starting soon" block before it, so the
// guide isn't empty while waiting for puck drop.
function xmltv(list, labels, data, logo = () => null, now = Date.now(), win = null) {
  if (win) list = listed(list, labels, data, { ...win, now });
  const out = ['<?xml version="1.0" encoding="UTF-8"?>', '<tv generator-info-name="htv">'];
  for (const g of list) {
    const icon = logo(labels[g.name]);
    out.push(`  <channel id="htv-${g.id}"><display-name>${xml(channelName(g, labels[g.name]))}</display-name>${icon ? `<icon src="${xml(icon)}"/>` : ""}</channel>`);
  }
  for (const g of list) {
    const label = labels[g.name];
    const start = startTime(g, label, data);
    if (start == null) continue;
    const title = (label ? `${label.awayName} at ${label.homeName}` : g.name) + channelSuffix(g);
    const ch = `channel="htv-${g.id}"`;
    const icon = logo(label) ? `<icon src="${xml(logo(label))}"/>` : "";
    out.push(`  <programme start="${xmltvTime(start - 12 * HOUR)}" stop="${xmltvTime(start)}" ${ch}>` +
      `<title>${xml(title)} (starting soon)</title><category>Sports</category>${icon}</programme>`);
    out.push(`  <programme start="${xmltvTime(start)}" stop="${xmltvTime(endTime(g, label, data, win || {}))}" ${ch}>` +
      `<title>${xml(title)}</title><desc>${xml(`${g.league}: ${g.name}`)}</desc>` +
      `<category>Sports</category><category>Sports event</category>${icon}</programme>`);
  }
  out.push("</tv>");
  return out.join("\n") + "\n";
}

// A mirror can answer 200 and still be dead: the feed froze, so its playlist stops advancing and
// the player runs out of segments. `entry` carries the last playlist signature (media sequence + newest
// segment) and when it last changed; true once it has been frozen for 2.5 target durations (at least minMs).
function stalled(entry, text, now = Date.now(), minMs = 12000) {
  if (!text || /#EXT-X-ENDLIST/.test(text)) return false;
  const seq = /#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)?.[1] || "0";
  const lastUri = text.split(/\r?\n/).filter(l => l.trim() && !l.startsWith("#")).pop() || "";
  const sig = `${seq}|${lastUri}`;
  if (sig !== entry.sig) { entry.sig = sig; entry.advancedAt = now; return false; }
  const target = +/#EXT-X-TARGETDURATION:(\d+)/.exec(text)?.[1] || 6;
  return now - entry.advancedAt > Math.max(minMs, 2.5 * target * 1000);
}

module.exports = { failoverOrder, sameSide, sidesOf, langOf, channelName, groupOf, startTime, games, condense, condenseByBroadcaster, roleOf, isEnglish, m3u, xmltv, hotLinks, stalled, settings, endTime, phase, listed, isFinal };
