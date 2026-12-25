// Keeps two streams of a team's games running before anyone opens them (HTV_WARM_TEAMS): the best home feed
// and the best away feed, so a tune starts at once and switching sides is instant.
//
// The warmer is just another viewer: it asks the bundled MediaMTX servers for the channel's playlist every
// POLL_MS, which makes them pull the channel from htv and keep its video ready, in both formats. htv downloads
// each segment once for both (src/segcache.js), and real viewers join the same pull.
//
// A pick is kept until it fails, so scores moving around don't restart streams. Mirrors dying inside a channel
// are the channel's own business (server.js failover); the warmer moves on when the channel itself has no video.

const livetv = require("./livetv");
const { teamsIn } = require("./stats");

const MIN = 60 * 1000;
const POLL_MS = 15 * 1000; // MediaMTX closes a stream nobody has asked for in 60 s
const GRACE_MS = 5 * MIN; // how long the first picks wait for the link checks (1 min once the game is on)
const SIDES = ["home", "away"];

const parseTeams = v => [...new Set((v || "").toUpperCase().split(",").map(s => s.trim()).filter(Boolean))];

// How well a channel fits a side, lower is better: 0 that side's English feed, 1 an English national feed
// (it stands for both sides), 2 that side in another language, 3 any other English stream, 4 the rest.
function fit(c, side) {
  const sides = livetv.sidesOf(c), english = livetv.langOf(c) === "en";
  if (!sides.includes(side)) return english ? 3 : 4;
  if (!english) return 2;
  return sides.length === 1 ? 0 : 1;
}

// deps:
//   games()        [{ gameId, name, started, channels }] in their time window; channels as listed, best first
//   status(link)   "ok" | "fail" | anything else (not checked yet)
//   score(link)    0..1
//   playing(id)    the mirror link the channel is playing, or undefined
//   probe(id)      Promise<boolean>: MediaMTX has video for the channel (this is also what keeps it running)
//   released(id)   the channel is no longer kept warm
//   closeMs        how long MediaMTX keeps pulling a stream after its last request
function create({ teams, games, status, score, playing, probe, released = () => {}, closeMs = 2 * MIN, retryMs = 3000, now = Date.now, log = () => {} }) {
  const state = new Map(); // game id -> { since, name, cooled: Map(channel id -> { until, n }), slots: { home, away } }
  const newSlot = () => ({ id: null, title: "", fit: null, up: false, fails: 0, busy: false, after: 0, since: 0, down: 0, reused: 0 });

  const best = c => Math.max(0, ...c.links.map(score));
  const works = c => c.links.some(l => status(l) === "ok");
  const checked = c => c.links.some(l => ["ok", "fail"].includes(status(l)));

  function release(slot, why) {
    if (!slot.id) return;
    const { id, title, since, down, reused } = slot;
    const sec = Math.max(1, (now() - since) / 1000), gb = b => (b / 1e9).toFixed(2);
    log(`warm stop ${title} (${why}): ${Math.round(sec / 60)} min, downloaded ${gb(down)} GB (${(down * 8 / sec / 1e6).toFixed(1)} Mbps), ${gb(reused)} GB served again from memory`);
    Object.assign(slot, newSlot(), { after: slot.after });
    released(id);
  }

  function assign(slot, side, c, f) {
    Object.assign(slot, newSlot(), { id: c.id, title: `${c.name} · ${c.channel || c.role || "?"} for ${side}`, fit: f, since: now() });
    log(`warm start ${slot.title}${f >= 3 ? ` (no ${side} feed, next best stream)` : ""}`);
    keep(c.id);
  }

  const slots = () => [...state.values()].flatMap(g => SIDES.map(s => g.slots[s]));
  const slotOf = id => slots().find(s => s.id === id);

  // The best channel for a side: how well it fits, then its rating. Channels in use or cooling off are out.
  function pick(g, side, chans, ok = () => true) {
    const t = now(), used = SIDES.map(s => g.slots[s].id);
    return chans.filter(c => c.links.length && !used.includes(c.id) && !(g.cooled.get(c.id)?.until > t) && ok(c))
      .map(c => ({ c, f: fit(c, side) }))
      .sort((a, b) => a.f - b.f || works(b.c) - works(a.c) || best(b.c) - best(a.c))[0];
  }

  function tick() {
    const t = now();
    const wanted = new Map(games().filter(g => teamsIn(g.name).some(a => teams.includes(a))).map(g => [g.gameId, g]));
    for (const [id, g] of state) {
      if (wanted.has(id)) continue;
      SIDES.forEach(s => release(g.slots[s], "game window over"));
      state.delete(id);
    }
    for (const [id, { name, started, channels }] of wanted) {
      if (!state.has(id)) state.set(id, { since: t, name, cooled: new Map(), slots: { home: newSlot(), away: newSlot() } });
      const g = state.get(id);
      for (const side of SIDES) {
        const slot = g.slots[side];
        if (!slot.id) continue;
        // htv is feeding this channel from another one's mirror. When that one is on the same side, keep it
        // instead: it is what people will open, and it is the same download.
        const link = playing(slot.id), own = channels.find(c => c.id === slot.id);
        if (slot.up && link && own && ![...own.links, ...(own.dropped || [])].includes(link)) {
          const owner = pick(g, side, channels, c => c.links.includes(link));
          if (owner && owner.f <= 2) { release(slot, "its own mirrors are down"); assign(slot, side, owner.c, owner.f); continue; }
        }
        // A stand-in from the wrong side makes way once a feed of this side works. The old stream takes
        // closeMs to stop, so the new one waits for it: never more than two per game.
        if (slot.fit >= 3) {
          const p = pick(g, side, channels, works);
          if (p && p.f <= 2) { release(slot, `a ${side} feed is up`); slot.after = t + closeMs; }
        }
      }
      // First picks wait until every channel has been rated, or the grace runs out.
      const late = t - g.since > (started ? MIN : GRACE_MS);
      if (!late && !(channels.length && channels.every(checked) && channels.some(works))) continue;
      // The side with the better fit chooses first, so a stand-in never takes the other side's only feed.
      for (;;) {
        const open = SIDES.filter(s => !g.slots[s].id && g.slots[s].after <= t)
          .map(side => ({ side, p: pick(g, side, channels) })).filter(x => x.p).sort((a, b) => a.p.f - b.p.f);
        if (!open.length) break;
        assign(g.slots[open[0].side], open[0].side, open[0].p.c, open[0].p.f);
      }
    }
    for (const s of slots()) if (s.id) keep(s.id);
  }

  async function keep(id) {
    const slot = slotOf(id);
    if (!slot || slot.busy) return;
    slot.busy = true;
    const since = slot.since;
    const ok = await probe(id).catch(() => false);
    if (slot.id !== id || slot.since !== since) return; // moved on meanwhile
    slot.busy = false;
    if (ok) {
      if (!slot.up) log(`warm ready ${slot.title} after ${Math.round((now() - slot.since) / 1000)} s`);
      slot.up = true;
      slot.fails = 0;
      return;
    }
    // A failed probe usually means MediaMTX waited 30 s for video, but it also fails at once while MediaMTX
    // restarts a source: ask again before giving the channel up.
    if (++slot.fails < 2) { setTimeout(() => keep(id), retryMs).unref?.(); return; }
    const g = [...state.values()].find(x => SIDES.some(s => x.slots[s] === slot));
    const n = (g.cooled.get(id)?.n || 0) + 1;
    g.cooled.set(id, { n, until: now() + Math.min(30, 2 ** n) * MIN });
    release(slot, "no video");
    tick();
  }

  // Bytes sent for a warm channel: downloaded from the mirror, or served again from memory.
  function count(id, bytes, hit) {
    const slot = slotOf(id);
    if (slot) slot[hit ? "reused" : "down"] += bytes;
  }

  return { tick, count, has: id => !!slotOf(id), ids: () => slots().map(s => s.id).filter(Boolean) };
}

module.exports = { create, parseTeams, fit, POLL_MS };
