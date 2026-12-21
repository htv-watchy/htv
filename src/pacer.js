// Mirrors publish segments unevenly: one runs a second or two off its beat, another sits on a
// segment for 6-8 s and then posts two at once. MediaMTX's HLS client reloads the playlist once after
// each segment and restarts the whole source when the next one isn't listed yet (gohlslib #422), so
// one late segment becomes a re-buffer of several seconds for every viewer.
//
// The pacer lists each channel's segments on a steady beat, a cushion behind the mirror, so a late
// segment is already there by the time it is due. The cushion is sized per mirror from how late its
// segments have run: HTV_PACE_MIN_SEC (2) for a steady one, up to HTV_PACE_MAX_SEC (5) for a bursty
// one, moving at most STEP_MS per segment so a change never opens a gap. HTV_PACE_MAX_SEC=0 turns it off.
//
// The same lateness rates a mirror for checker.score (penalty()), so steadier mirrors are picked first.

const num = (v, d) => (v === undefined || v === "" || Number.isNaN(+v) ? d : +v);
const minMs = () => num(process.env.HTV_PACE_MIN_SEC, 2) * 1000;
const maxMs = () => num(process.env.HTV_PACE_MAX_SEC, 5) * 1000;
const STEP_MS = 500;
const MARGIN_MS = 500; // on top of the lateness a mirror usually shows
const SAMPLES = 30; // lateness samples kept per mirror
const MIN_SAMPLES = 8; // before a mirror is rated
const CREEP = 1.02; // the beat slowly follows a mirror whose clock runs a little slow

const chans = new Map(); // channel id -> { link, beat, last, prevDur, delay, rel: Map(seq -> release ms) }
const lates = new Map(); // link -> recent lateness samples (ms), newest last

// { seq, segs: [{ dur (ms), end (index of its URI line) }], lines, ended }
function parse(text) {
  const lines = text.split(/\r?\n/);
  const seq = +/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)?.[1] || 0;
  const segs = [];
  let dur = 0;
  lines.forEach((l, i) => {
    if (l.startsWith("#EXTINF:")) dur = parseFloat(l.slice(8)) * 1000 || 0;
    else if (l.trim() && !l.startsWith("#")) { segs.push({ dur, end: i }); dur = 0; }
  });
  return { seq, segs, lines, ended: /#EXT-X-ENDLIST/.test(text) };
}

const p90 = xs => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * 0.9))]; };

// The cushion this mirror needs (ms): its usual lateness plus a margin, within [min, max].
function target(link) {
  const xs = lates.get(link);
  const want = xs?.length >= MIN_SAMPLES ? p90(xs) + MARGIN_MS : 0;
  return Math.min(maxMs(), Math.max(minMs(), want));
}

// Note the segments of channel `id`'s playlist (renumbered, so sequence numbers are the channel's)
// as served by `link` at `now`. `switched`: the channel just moved to another mirror or capture,
// so its beat starts over.
function observe(id, link, text, switched = false, now = Date.now()) {
  if (maxMs() <= 0 || !text) return;
  const { seq, segs, ended } = parse(text);
  if (ended || !segs.length) return;
  let c = chans.get(id);
  if (!c || switched || c.link !== link) {
    c = { link, beat: null, last: null, prevDur: 0, delay: target(link), rel: new Map(), lastRel: 0 };
    chans.set(id, c);
  }
  for (const s of c.rel.keys()) if (s < seq) c.rel.delete(s);
  segs.forEach((g, i) => {
    const s = seq + i;
    if (c.last != null && s <= c.last) return;
    if (c.beat == null) {
      // A first look at this mirror: what it already lists goes out now, its newest waits the cushion.
      if (i < segs.length - 1) { c.rel.set(s, now); return; }
      c.beat = now;
    } else {
      const expected = c.beat + c.prevDur * CREEP * (s - c.last);
      c.beat = Math.min(now, expected);
      const xs = lates.get(link) || [];
      xs.push(now - c.beat);
      if (xs.length > SAMPLES) xs.shift();
      lates.set(link, xs);
      if (lates.size > 500) lates.delete(lates.keys().next().value);
      const t = target(link);
      c.delay += Math.max(-STEP_MS, Math.min(STEP_MS, t - c.delay));
    }
    const rel = Math.max(now, c.beat + c.delay, c.lastRel);
    c.rel.set(s, rel);
    c.lastRel = rel;
    c.last = s;
    c.prevDur = g.dur || c.prevDur || 4000;
  });
}

// Channel `id`'s playlist as it may be served at `now`: segments not yet due are cut off the end
// (at least one segment is always kept).
function cut(id, text, now = Date.now()) {
  const c = chans.get(id);
  if (maxMs() <= 0 || !c || !text) return text;
  const { seq, segs, lines, ended } = parse(text);
  if (ended || !segs.length) return text;
  let n = 0;
  while (n < segs.length && (c.rel.get(seq + n) ?? 0) <= now) n++;
  n = Math.max(1, n);
  if (n === segs.length) return text;
  return lines.slice(0, segs[n - 1].end + 1).join("\n") + "\n";
}

// How bursty `link` has been, for checker.score: 0 for a steady mirror (usually under 1.5 s late) or one not rated yet, up to
// 0.15 for one whose segments usually run 4-5 s late.
function penalty(link) {
  const xs = lates.get(link);
  if (!xs || xs.length < MIN_SAMPLES) return 0;
  return Math.min(0.15, Math.max(0, (p90(xs) - 1500) / 1000 * 0.04));
}

// For the log and /api: { delayMs, lateP90Ms } of a channel, or null.
function info(id) {
  const c = chans.get(id);
  if (!c) return null;
  const xs = lates.get(c.link);
  return { delayMs: Math.round(c.delay), lateP90Ms: xs?.length ? Math.round(p90(xs)) : null };
}

const forget = id => chans.delete(id);

module.exports = { observe, cut, penalty, info, forget, _reset: () => { chans.clear(); lates.clear(); } };
