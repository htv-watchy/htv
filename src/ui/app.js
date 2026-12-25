// htv web UI: first-run setup wizard, Settings (group list + detail, save bar on changes) and Status.
// Plain browser JavaScript, no build step. Talks to /admin/api/ (src/admin.js).
"use strict";

/* ---------------- helpers ---------------- */

const $app = document.getElementById("app");
function h(tag, attrs, ...kids) {
  const [name, ...cls] = tag.split(".");
  const el = document.createElement(name || "div");
  if (cls.length) el.className = cls.join(" ");
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className += (el.className ? " " : "") + v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "style") el.style.cssText = v;
    else if (k in el && k !== "list") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}
function icon(name, size = 20, cls = "") {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 256 256");
  s.setAttribute("class", `icon s${size} ${cls}`);
  s.setAttribute("aria-hidden", "true");
  s.innerHTML = window.ICONS[name] || "";
  return s;
}
const btn = (style, label, ic, onclick, extra = {}) => h("button.btn." + style, { type: "button", onclick, ...extra }, ic && icon(ic), label && h("span.bl", {}, label));
const pill = (kind, label) => h("span.pill." + kind, {}, icon({ ok: "check-circle", warn: "warning", error: "warning-circle", off: "info" }[kind], 16), h("span.badge-t", {}, label));
const callout = (ic, text, color = "") => h("div.callout", {}, icon(ic, 20, color), h("div", {}, text));

async function api(method, path, body) {
  const r = await fetch("/admin/api" + path, {
    method, credentials: "same-origin",
    headers: { "Content-Type": "application/json", "X-Htv-Admin": "1" },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await r.json(); } catch {}
  if (!r.ok) { const e = new Error(data.error || `HTTP ${r.status}`); e.status = r.status; e.data = data; throw e; }
  return data;
}
function toast(text) {
  const t = h("div.toast", {}, text);
  document.body.append(t);
  setTimeout(() => t.remove(), 2600);
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast("Copied"); }
  catch { // plain http on a LAN address: no clipboard API
    const ta = h("textarea", { style: "position:fixed;opacity:0" }); ta.value = text; document.body.append(ta); ta.select();
    try { document.execCommand("copy"); toast("Copied"); } catch { toast("Couldn't copy"); }
    ta.remove();
  }
}
const newToken = () => [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, "0")).join("");
const ago = iso => {
  if (!iso) return "never";
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 0) return "in " + dur(-s);
  return s < 5 ? "just now" : dur(s) + " ago";
};
const dur = s => s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : s < 86400 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : `${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} h`;
const clock = iso => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
function modal(title, text, okLabel, onOk) {
  const close = () => o.remove();
  const o = h("div.overlay", { onclick: e => { if (e.target === o) close(); } },
    h("div.card.modal", {}, h("h2.t3", {}, title), h("div.dim", {}, text),
      h("div.actions", {}, btn("ghost", "Cancel", null, close), btn("primary", okLabel, "arrow-clockwise", () => { close(); onOk(); }))));
  document.body.append(o);
}

/* ---------------- state ---------------- */

const S = { session: null, list: [], by: {}, values: {}, orig: {}, errors: {}, revealed: {} };
const GROUPS = [
  ["access", "Access", "key", "Who can use htv. Clients send the token as ?token= or a Bearer header."],
  ["network", "Network", "plugs", "Ports inside the container. Docker publishes them: keep the ports: lines of your compose file in step."],
  ["public", "Public address", "globe", "Host names clients use from outside, mapped to the public MediaMTX URL with its secret path."],
  ["sources", "Sources", "shield-check", "Byparr solves captchas for the schedule, NHL API and link pages. SportSurge is fetched close to game time."],
  ["channels", "Channels", "television-simple", "What the M3U and XMLTV lists contain."],
  ["storage", "Storage", "hard-drives", "Folders inside the container. Mount a volume on the data folder so settings and caches survive updates."],
  ["mediamtx", "MediaMTX", "broadcast", "The bundled MediaMTX 1.15.0 turns htv channels into HLS for TVs, browsers and IPTV apps."],
  ["webrtc", "WebRTC", "broadcast", "Sub-second browser playback from the MPEG-TS server."],
  ["advanced", "Advanced", "sliders-horizontal", "Tuning: scrape timing, warm windows, mirror timeouts, back-off and the link-check browser."],
];

async function loadSettings() {
  const r = await api("GET", "/settings");
  S.list = r.settings; S.file = r.file;
  S.by = Object.fromEntries(r.settings.map(s => [s.key, s]));
  // Secrets: null = unchanged (the server keeps the saved value).
  S.orig = Object.fromEntries(r.settings.map(s => [s.key, s.type === "secret" ? null : s.value]));
  S.values = { ...S.orig }; S.errors = {}; S.revealed = {};
}
const val = k => (S.values[k] ?? S.by[k]?.value ?? "");
const dirtyKeys = () => Object.keys(S.values).filter(k => S.values[k] !== S.orig[k]);
function setVal(k, v) { S.values[k] = v; delete S.errors[k]; onChange(); }
// Typing must not re-render: a re-render replaces the input and the cursor leaves it after one character.
// So a keystroke updates the state (and the save bar) and clears the field's error in place.
function typed(k, v, el) {
  S.values[k] = v;
  if (S.errors[k]) {
    delete S.errors[k];
    const f = el.closest(".field");
    f?.querySelectorAll(".bad").forEach(x => x.classList.remove("bad"));
    const err = f?.querySelector(".err");
    if (err) { const hint = S.by[k]?.hint; hint ? err.replaceWith(h("div.hint", {}, hint)) : err.remove(); }
  }
  onChange(false);
}
let onChange = () => {};

/* ---------------- fields ---------------- */

function head(s) {
  return h("div.field-head", {}, h("span.label-s", {}, s.label), h("span.env", { title: s.key }, s.key),
    s.source === "env" && h("span.lock", { title: "An environment variable sets this and overrides the saved value" }, "Set by environment"));
}
const hintEl = (s, text = s.hint) => S.errors[s.key] ? h("div.err", {}, S.errors[s.key]) : text ? h("div.hint", {}, text) : null;

function field(key, opts = {}) {
  const s = S.by[key];
  if (!s) return null;
  const ro = s.ro || opts.ro;
  if (s.type === "bool") return toggleRow(key, opts);
  if (s.type === "secret") return secretField(key, opts);
  if (s.type === "score") return scoreField(key);
  if (s.type === "edge") return edgeField(key);
  const box = h("div.input" + (ro ? ".ro" : "") + (S.errors[key] ? ".bad" : ""));
  if (s.type === "select") {
    const sel = h("select", { disabled: ro, onchange: e => setVal(key, e.target.value), "aria-label": s.label },
      s.options.map(([v, l]) => h("option", { value: v, selected: val(key) === v }, l)));
    box.append(sel, icon("caret-down", 20, "dim"));
  } else {
    box.append(h("input", { value: val(key), placeholder: opts.placeholder || (s.default ? `Default: ${s.default}` : ""), disabled: ro, inputMode: s.type === "number" ? "decimal" : null, spellcheck: false, autocomplete: "off", "aria-label": s.label,
      oninput: e => typed(key, e.target.value, e.target),
      // An address typed as host:port gets its http:// when the field is left, as the server would save it.
      onchange: key === "HTV_BYPARR_URL" ? e => { const n = normUrl(e.target.value); if (n !== e.target.value) { e.target.value = n; typed(key, n, e.target); } } : null }));
  }
  return h("div.field", {}, head(s), box, hintEl(s, opts.hint ?? s.hint));
}

function secretField(key, opts = {}) {
  const s = S.by[key];
  const ro = s.ro;
  const editing = typeof S.values[key] === "string";
  const box = h("div.input" + (ro ? ".ro" : "") + (S.errors[key] ? ".bad" : ""));
  const shown = S.revealed[key];
  if (editing) {
    box.append(h("input", { type: shown ? "text" : "password", value: S.values[key], spellcheck: false, autocomplete: "new-password", "aria-label": s.label, oninput: e => typed(key, e.target.value, e.target) }));
  } else {
    box.append(h("span.masked", { title: s.isSet ? "Hidden" : "Not set" }, shown != null ? h("span", { style: "letter-spacing:0" }, shown || "(not set)") : s.isSet ? "••••••••••••••••••••••••" : h("span.faint", { style: "letter-spacing:0" }, "Not set")));
  }
  const reveal = async () => {
    if (editing) { S.revealed[key] = !S.revealed[key]; return rerender(); }
    if (shown != null) { delete S.revealed[key]; return rerender(); }
    S.revealed[key] = (await api("GET", "/secret?key=" + key)).value; rerender();
  };
  const doCopy = async () => copy(editing ? S.values[key] : (await api("GET", "/secret?key=" + key)).value);
  box.append(h("button.icon-btn", { type: "button", title: shown ? "Hide" : "Show", onclick: reveal }, icon(shown ? "eye-slash" : "eye")),
    h("button.icon-btn", { type: "button", title: "Copy", onclick: doCopy }, icon("copy")));
  const f = h("div.field", {}, head(s), box, hintEl(s, opts.hint ?? s.hint));
  if (ro || opts.noActions) return f;
  const action = key === "HTV_TOKEN"
    ? btn("secondary", opts.generateLabel || "Rotate", "arrow-clockwise", () => { S.values[key] = newToken(); S.revealed[key] = true; delete S.errors[key]; onChange(); })
    : btn("secondary", editing ? "Keep saved" : "Change", editing ? "x" : null, () => { S.values[key] = editing ? null : ""; onChange(); });
  return h("div.inline", { style: "align-items:flex-start" }, f, h("div", { style: "padding-top:24px" }, action));
}

function toggleRow(key, opts = {}) {
  const s = S.by[key];
  const on = val(key) === "1";
  return h("div.toggle-row" + (opts.box ? ".toggle-box" : ""), {},
    h("div", {}, h("div.field-head", {}, h("span.label-s", {}, s.label), h("span.env", {}, s.key), s.source === "env" && h("span.lock", {}, "Set by environment")),
      hintEl(s, opts.hint ?? s.hint)),
    opts.extra || null,
    h("button.switch" + (on ? ".on" : ""), { type: "button", role: "switch", "aria-checked": on, "aria-label": s.label, disabled: s.ro, onclick: () => setVal(key, on ? "0" : "1") }));
}

function scoreField(key) {
  const s = S.by[key];
  const v = val(key) === "" ? s.default : val(key);
  const out = h("span.label.accent", {}, (+v).toFixed(2));
  return h("div.slider", {},
    h("div.field-head", {}, h("span.label-s", {}, s.label), h("span.env", {}, s.key), s.source === "env" && h("span.lock", {}, "Set by environment"), h("span.spacer"), out),
    h("input", { type: "range", min: 0, max: 1, step: 0.05, value: v, disabled: s.ro, "aria-label": s.label,
      oninput: e => { out.textContent = (+e.target.value).toFixed(2); S.values[key] = e.target.value; onChange(false); } }),
    hintEl(s));
}

// HTV_EDGE_PUBLIC = "host=url,host2=url2". URLs usually carry the secret path, so they are hidden like secrets.
function edgeField(key) {
  const s = S.by[key];
  const rows = val(key) ? val(key).split(",").map(e => { const i = e.indexOf("="); return [e.slice(0, i), e.slice(i + 1)]; }) : [];
  const save = el => typed(key, rows.filter(([a, b]) => a || b).map(([a, b]) => `${a.trim()}=${b.trim()}`).join(","), el);
  const shown = S.revealed[key];
  const table = h("div.edge-table", {},
    h("div.er", {}, h("span.overline.faint", {}, "Host name"), h("span.overline.faint", {}, "Public HLS URL"),
      h("button.icon-btn", { type: "button", title: shown ? "Hide URLs" : "Show URLs", onclick: () => { S.revealed[key] = !shown; rerender(); } }, icon(shown ? "eye-slash" : "eye"))),
    rows.map((r, i) => h("div.er", {},
      h("input", { value: r[0], placeholder: "tv.example.com", disabled: s.ro, "aria-label": "Host name", oninput: e => { r[0] = e.target.value; save(e.target); } }),
      h("input", { type: shown ? "text" : "password", value: r[1], placeholder: "https://tv.example.com/<secret>", disabled: s.ro, autocomplete: "off", "aria-label": "Public HLS URL", oninput: e => { r[1] = e.target.value; save(e.target); } }),
      h("button.icon-btn", { type: "button", title: "Remove", disabled: s.ro, onclick: e => { rows.splice(i, 1); save(e.currentTarget); rerender(); } }, icon("x")))),
    !rows.length && h("div.er", {}, h("span.dim", {}, "No public address: every client gets LAN links."), h("span"), h("span")));
  return h("div.field", {}, head(s), table,
    !s.ro && h("div", {}, btn("ghost", "Add host", "plus", () => { rows.push(["", ""]); S.values[key] = rows.map(r => r.join("=")).join(","); rerender(); })),
    hintEl(s));
}

const row = (cls, ...fields) => h("div.row" + cls, {}, fields);

let rerender = () => {};

/* ---------------- sign-in ---------------- */

function signIn(setup) {
  let input;
  const err = h("div.err");
  const submit = async e => {
    e?.preventDefault();
    try {
      await api("POST", "/login", setup ? { code: input.value } : { token: input.value });
      boot();
    } catch (x) { err.textContent = x.message; }
  };
  input = h("input", { type: setup ? "text" : "password", placeholder: setup ? "6 characters" : "Access token", autocomplete: setup ? "one-time-code" : "current-password", spellcheck: false, "aria-label": setup ? "Setup code" : "Access token", style: setup ? "text-transform:uppercase;letter-spacing:.2em" : "" });
  $app.replaceChildren(h("div.center", {}, h("form.card.signin", { onsubmit: submit },
    h("div.brand", {}, icon("broadcast", 32), h("span.t2", { style: "color:var(--text)" }, "htv")),
    h("div", {}, h("h1.t1", {}, setup ? "Set up your stream server" : "Sign in"),
      h("p.dim.body-l", {}, setup ? "Enter the one-time setup code from the container log:" : "Enter htv's access token (HTV_TOKEN).")),
    setup && h("div", {}, h("code", {}, "docker logs htv-server 2>&1 | grep -A1 'setup code'")),
    h("div.field", {}, h("div.input", {}, input), err),
    h("button.btn.primary", { type: "submit", style: "justify-content:center" }, icon("arrow-right"), setup ? "Continue" : "Sign in"))));
  input.focus();
}

/* ---------------- setup wizard ---------------- */

const STEPS = ["Access", "Network", "Sources", "Streaming", "Review"];
let step = 1;

function wizard() {
  if (!S.values.HTV_TOKEN && !S.by.HTV_TOKEN.isSet && S.by.HTV_TOKEN.source !== "env") { S.values.HTV_TOKEN = newToken(); S.revealed.HTV_TOKEN = false; }
  onChange = (re = true) => { if (re) render(); };
  const render = rerender = () => {
    const y = window.scrollY;
    $app.replaceChildren(
      h("div.topbar", {}, h("div.brand", {}, icon("broadcast", 24), h("span.t3", {}, "htv")), h("span.label.dim", {}, "First-run setup"), h("span.spacer"), h("span.label-s.faint", {}, `Step ${step} of 5`)),
      h("div.wizard", {},
        h("nav.stepper", { "aria-label": "Setup steps" }, STEPS.map((n, i) => {
          const k = i + 1, done = k < step, cur = k === step;
          return h("button.step" + (done ? ".done" : "") + (cur ? ".cur" : ""), { type: "button", "aria-current": cur ? "step" : null, onclick: () => { if (done) { step = k; render(); } } },
            h("span.dot", {}, done ? icon("check", 16) : String(k)), h("span", {}, n));
        })),
        h("section.card.wcard", {},
          h("div.head", {}, h("span.overline.accent", {}, `Step ${step} · ${STEPS[step - 1]}`), h("h1.t1", {}, TITLES[step][0]), h("p.body-l.dim", { style: "margin:0" }, TITLES[step][1])),
          h("div.content", {}, STEP_BODY[step]()),
          h("div.footer", {},
            step > 1 ? btn("ghost", "Back", "arrow-left", () => { step--; render(); }) : h("span.caption.faint", {}, "Settings are saved in the data volume, never in the image."),
            step < 5 ? btn("primary", "Continue", "arrow-right", next) : btn("primary", "Save and start htv", "check", finish)))));
    window.scrollTo(0, y);
  };
  const STEP_KEYS = { 1: ["HTV_TOKEN"], 2: ["HTV_PORT", "HTV_MTX_HLS_PORT", "HTV_MTX_FMP4_PORT", "HTV_EDGE_PUBLIC", "HTV_EDGE_PORT"], 3: ["HTV_BYPARR_URL", "HTV_TEAM", "HTV_CONDENSE", "HTV_MIN_SCORE"], 4: ["HTV_MTX_SEGMENT_DURATION", "HTV_MTX_SEGMENT_COUNT", "HTV_LOGOS"] };
  function next() {
    // Check this step's values locally before moving on; the server checks everything again on save.
    for (const k of STEP_KEYS[step] || []) { const e = check(k); if (e) S.errors[k] = e; }
    if ((STEP_KEYS[step] || []).some(k => S.errors[k])) return render();
    step++; render(); window.scrollTo(0, 0);
  }
  async function finish(e) {
    const b = e.currentTarget; b.disabled = true;
    const values = {};
    for (const k of dirtyKeys()) values[k] = S.values[k];
    try {
      await api("PUT", "/settings", { values, restart: true });
      restarting("Starting htv with your settings…", "/status");
    } catch (x) {
      b.disabled = false;
      S.errors = x.data?.errors || {};
      const bad = Object.keys(S.errors)[0];
      if (bad) step = +Object.keys(STEP_KEYS).find(s => STEP_KEYS[s].includes(bad)) || 5;
      render(); toast(x.message);
    }
  }
  render();
}

// Same rules as config.normalizeUrl / urlError on the server.
const normUrl = v => { v = String(v ?? "").trim(); if (v && !/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = "http://" + v; return v.replace(/\/+$/, ""); };
function urlError(v) {
  let u; try { u = new URL(normUrl(v)); } catch { return "Not an address: use host:port or http://host:port"; }
  if (!/^https?:$/.test(u.protocol)) return "Must be http:// or https://";
  if (u.protocol === "http:" && !u.port) return "Add Byparr's port, such as zimaboard:8193";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!host.includes(":") && !/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*\.?$/i.test(host)) return "The host name has characters a DNS name can't have";
  return null;
}

// Mirrors the server's validate() for the fields the wizard checks before moving on.
function check(k) {
  const v = String(S.values[k] ?? S.by[k].value ?? "");
  const s = S.by[k];
  if (s.ro) return null;
  if (k === "HTV_TOKEN") return (S.values[k] == null && (s.isSet || s.source === "env")) || v.length >= 16 ? null : "Use at least 16 characters";
  if (s.type === "number" && v !== "" && !/^\d+(\.\d+)?$/.test(v)) return "Must be a number";
  if (/PORT$/.test(k) && v !== "" && !(+v >= 0 && +v <= 65535)) return "Must be a port (0 to 65535)";
  if (k === "HTV_TEAM" && v && !/^[A-Z]{2,3}$/.test(v)) return "Use the team's tricode, such as EDM";
  if (k === "HTV_BYPARR_URL" && v) return urlError(v);
  if (k === "HTV_EDGE_PUBLIC" && v && !v.split(",").every(e => /^[^=\s]+=https?:\/\/\S+$/.test(e))) return "Each row needs a host name and an http(s) URL";
  if (k === "HTV_MTX_SEGMENT_DURATION" && !/^\d+(ms|s|m)$/.test(v)) return "A duration such as 2s";
  return null;
}

const TITLES = {
  1: ["Secure your server", "Every client sends this token with each request, as ?token= or a Bearer header. Copy it somewhere safe before you continue."],
  2: ["Ports and public address", "Where htv and its bundled MediaMTX listen, and the address clients outside your network use."],
  3: ["Stream sources", "htv scrapes the schedule and checks every link in headless Chromium. Byparr solves captchas when a site blocks it."],
  4: ["Streaming and storage", "How the bundled MediaMTX serves channels, and where htv keeps its caches. The defaults suit most setups."],
  5: ["Review and start", "Check the settings, then save. htv restarts with them in a few seconds; nothing else on the host changes."],
};

function byparrTest(resultBox) {
  return btn("secondary", "Test", "plugs", async e => {
    const b = e.currentTarget; b.disabled = true;
    const bad = val("HTV_BYPARR_URL") && urlError(val("HTV_BYPARR_URL"));
    if (bad) { resultBox.replaceChildren(pill("error", "Check address"), h("span.body-s.dim", {}, bad)); b.disabled = false; return; }
    resultBox.replaceChildren(h("span.dim.body-s", {}, "Testing…"));
    try {
      const r = await api("POST", "/test-byparr", { url: val("HTV_BYPARR_URL"), token: typeof S.values.HTV_BYPARR_TOKEN === "string" ? S.values.HTV_BYPARR_TOKEN : null });
      resultBox.replaceChildren(pill(r.state === "ok" ? "ok" : r.state === "slow" ? "warn" : r.state === "off" ? "off" : "error", r.state === "ok" ? "Reachable" : r.state === "slow" ? "Slow" : r.state === "off" ? "Off" : "Unreachable"), h("span.body-s.dim", {}, r.message));
    } catch (x) { resultBox.replaceChildren(pill("error", "Error"), h("span.body-s.dim", {}, x.message)); }
    b.disabled = false;
  });
}
const resultRow = () => h("div", { style: "display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;min-height:24px" });

const STEP_BODY = {
  1: () => [
    callout("shield-check", "You unlocked this page with the one-time setup code from the container log. After setup it asks for the access token instead.", "accent"),
    field("HTV_TOKEN", { generateLabel: "Generate new", hint: "Generated in your browser: 64 hex characters. Hidden by default; the eye shows it, the copy button copies it." }),
  ],
  2: () => [
    row(".r3", field("HTV_PORT", { hint: "M3U, XMLTV, /live" }), field("HTV_MTX_HLS_PORT", { hint: "/ch_<id>/index.m3u8" }), field("HTV_MTX_FMP4_PORT", { hint: "Multi-audio feeds. 0 = off" })),
    callout("info", "These are the ports inside the container. Docker publishes them on the host (the ports: lines of your compose file); change both together."),
    h("div.subhead", {}, h("h2.t3", {}, "Public address"), h("p.dim", { style: "margin:0" }, "Optional. Clients that reach htv on one of these host names get playlist links to the URL beside it. Everyone else gets http://<host>:" + (val("HTV_EDGE_PORT") || "8888") + ".")),
    field("HTV_EDGE_PUBLIC", {}),
    field("HTV_EDGE_PORT"),
  ],
  3: () => {
    const res = resultRow();
    return [
      h("div.inline", {}, field("HTV_BYPARR_URL", { placeholder: "zimaboard:8193", hint: "IP, Docker name or Tailscale MagicDNS name with its port, e.g. zimaboard:8193 or zimaboard.tail1234.ts.net:8193. Test checks the name resolves inside the container. Empty = no captcha solver." }), h("div", {}, byparrTest(res))),
      res,
      field("HTV_BYPARR_TOKEN", { hint: "Optional. Sent as X-Byparr-Token." }),
      row("", field("HTV_CONDENSE"), field("HTV_TEAM", { placeholder: "All teams" })),
      field("HTV_MIN_SCORE"),
    ];
  },
  4: () => [
    field("HTV_MEDIAMTX", { hint: "Serves HLS for TVs, browsers and IPTV apps. Turn off only if you run your own MediaMTX." }),
    row(".r3", field("HTV_MTX_SEGMENT_DURATION"), field("HTV_MTX_SEGMENT_COUNT"), field("HTV_MTX_LOG_LEVEL")),
    field("HTV_MTX_WEBRTC"),
    h("div.subhead", {}, h("h2.t3", {}, "Storage"), h("p.dim", { style: "margin:0" }, "Folders inside the container. Mount a volume on the data folder so settings and caches survive updates.")),
    row("", field("HTV_DATA"), field("HTV_LOGOS", { placeholder: (val("HTV_DATA") || "/data") + "/logos" })),
    callout("info", "Timeouts, on-demand timing and MediaMTX overrides are in Settings → MediaMTX and Advanced."),
  ],
  5: () => {
    const show = k => { const s = S.by[k]; const v = val(k); if (s.type === "secret") return (S.values[k] || s.isSet) ? "••••••••" : "Not set"; if (s.type === "bool") return v === "1" ? "On" : "Off"; if (s.type === "select") return (s.options.find(o => o[0] === v) || [, v])[1]; if (s.type === "edge") return v ? v.split(",").map(e => e.split("=")[0] + " = ••••").join(", ") : "None"; return v || (k === "HTV_LOGOS" ? `${val("HTV_DATA")}/logos` : k === "HTV_TEAM" ? "All teams" : "Not set"); };
    const box = (title, s, items) => h("div.review-box", {},
      h("div.rh", {}, h("span.overline.dim", {}, title), h("button.linklike", { type: "button", onclick: () => { step = s; rerender(); } }, "Edit")),
      items.map(([label, keys]) => h("div.rr", {}, h("div", {}, h("span.label-s", {}, label), h("span.caption.faint", {}, keys.join(" · "))), h("div", {}, keys.map(show).join(" · ")))));
    return [
      box("Access", 1, [["Access token", ["HTV_TOKEN"]]]),
      box("Network", 2, [["Ports (htv · HLS · fMP4)", ["HTV_PORT", "HTV_MTX_HLS_PORT", "HTV_MTX_FMP4_PORT"]], ["Public address", ["HTV_EDGE_PUBLIC"]], ["LAN playlist port", ["HTV_EDGE_PORT"]]]),
      box("Sources", 3, [["Byparr", ["HTV_BYPARR_URL"]], ["Channel layout", ["HTV_CONDENSE", "HTV_MIN_SCORE"]], ["Team", ["HTV_TEAM"]]]),
      box("Streaming", 4, [["MediaMTX", ["HTV_MEDIAMTX", "HTV_MTX_SEGMENT_DURATION", "HTV_MTX_SEGMENT_COUNT"]], ["WebRTC", ["HTV_MTX_WEBRTC"]], ["Folders", ["HTV_DATA", "HTV_LOGOS"]]]),
    ];
  },
};

function restarting(text, then) {
  $app.append(h("div.overlay", {}, h("div.card.modal", { style: "align-items:center;text-align:center" }, icon("arrow-clockwise", 32, "spin accent"), h("h2.t3", {}, text), h("p.dim", { style: "margin:0" }, "This page reloads when htv is back, usually within 10 seconds."))));
  let down = false;
  const t0 = Date.now();
  const poll = async () => {
    try {
      const r = await fetch("/health", { cache: "no-store" });
      if (r.ok && (down || Date.now() - t0 > 6000) && (await r.json()).setUp) { location.href = then || location.pathname; return; }
      if (!r.ok) down = true;
    } catch { down = true; }
    setTimeout(poll, 1000);
  };
  setTimeout(poll, 1200);
}

/* ---------------- app frame (top bar) ---------------- */

let statusTimer = null;
function frame(active, body, health) {
  return [
    h("header.topbar.app", {},
      h("div.brand", {}, icon("broadcast", 24), h("span.t3", {}, "htv")),
      h("nav.tabs", {}, [["status", "Status"], ["settings", "Settings"]].map(([p, l]) =>
        h("button.tab" + (active === p ? ".on" : ""), { type: "button", "aria-current": active === p ? "page" : null, onclick: () => go("/" + p) }, l))),
      h("span.spacer"),
      h("span.caption.faint.ver", {}, `htv ${S.session.version}`),
      health || h("span", { id: "health" }),
      btn("secondary", "Restart", "arrow-clockwise", () => modal("Restart htv?", "Playlists and streams stop for a few seconds while htv and MediaMTX restart. Players reconnect by themselves.", "Restart", async () => { await api("POST", "/restart"); restarting("Restarting htv…"); })),
      h("button.icon-btn", { type: "button", title: "Sign out", onclick: async () => { await api("POST", "/logout"); boot(); } }, icon("sign-out"))),
    body,
  ];
}

function go(path) { history.pushState(null, "", path); route(); }
window.addEventListener("popstate", () => route());

/* ---------------- settings ---------------- */

let group = "access", query = "";
const groupSummary = g => {
  const v = val;
  switch (g) {
    case "access": return (S.by.HTV_TOKEN.isSet || S.values.HTV_TOKEN ? "Token set" : "No token");
    case "network": return [v("HTV_PORT"), v("HTV_MTX_HLS_PORT"), v("HTV_MTX_FMP4_PORT")].join(" · ");
    case "public": return v("HTV_EDGE_PUBLIC") ? v("HTV_EDGE_PUBLIC").split(",").map(e => e.split("=")[0]).join(", ") : "Not set";
    case "sources": return v("HTV_BYPARR_URL") ? "Byparr, SportSurge" : "No captcha solver";
    case "channels": return (S.by.HTV_CONDENSE.options.find(o => o[0] === v("HTV_CONDENSE")) || [, ""])[1] + " · cutoff " + v("HTV_MIN_SCORE") + (v("HTV_WARM_TEAMS") ? " · keeps " + v("HTV_WARM_TEAMS") + " running" : "");
    case "storage": return v("HTV_DATA");
    case "mediamtx": return v("HTV_MEDIAMTX") === "0" ? "Off" : `On · segments ${v("HTV_MTX_SEGMENT_DURATION")} × ${v("HTV_MTX_SEGMENT_COUNT")}`;
    case "webrtc": return v("HTV_MTX_WEBRTC") === "1" ? "On" : "Off";
    case "advanced": return S.list.filter(s => s.group === "advanced").length + " tuning settings";
  }
  return "";
};

function groupFields(g) {
  const all = S.list.filter(s => s.group === g).map(s => s.key);
  const pairs = keys => { const out = []; for (let i = 0; i < keys.length; i += 2) out.push(row("", field(keys[i]), keys[i + 1] ? field(keys[i + 1]) : h("div"))); return out; };
  switch (g) {
    case "access": return [field("HTV_TOKEN"), callout("warning", "Rotating the token signs out Jellyfin, IPTV apps and the stream host until they get the new one.", "accent")];
    case "network": return [row(".r3", field("HTV_PORT"), field("HTV_MTX_HLS_PORT"), field("HTV_MTX_FMP4_PORT")), field("HTV_EDGE_PORT"), callout("info", "Ports inside the container. If you change one, change the ports: line of your compose file too.")];
    case "public": return [field("HTV_EDGE_PUBLIC")];
    case "sources": {
      const res = resultRow();
      return [h("div.inline", {}, field("HTV_BYPARR_URL"), h("div", {}, byparrTest(res))), res, field("HTV_BYPARR_TOKEN"),
        row(".r3", field("HTV_BYPARR_TIMEOUT_SEC"), field("HTV_BYPARR_CONCURRENCY"), field("HTV_BYPARR_COOLDOWN_MIN")),
        row("", field("HTV_SPORTSURGE_LEAD_MIN"), field("HTV_SPORTSURGE_REFRESH_MIN"))];
    }
    case "channels": return [row("", field("HTV_CONDENSE"), field("HTV_TEAM", { placeholder: "All teams" })), field("HTV_MIN_SCORE"), row("", field("HTV_DEMAND_SCOPE"), field("HTV_WARM_LINKS")), field("HTV_WARM_TEAMS", { placeholder: "Off" })];
    case "storage": return [row("", field("HTV_DATA"), field("HTV_LOGOS", { placeholder: val("HTV_DATA") + "/logos" })), S.file && h("p.caption.faint", {}, "Settings file: " + S.file)];
    case "mediamtx": return [toggleRow("HTV_MEDIAMTX", { box: true }), row("", field("HTV_MTX_LOG_LEVEL"), field("HTV_MTX_ALLOW_ORIGIN")),
      ...pairs(["HTV_MTX_SEGMENT_DURATION", "HTV_MTX_SEGMENT_COUNT", "HTV_MTX_ON_DEMAND_START_TIMEOUT", "HTV_MTX_ON_DEMAND_CLOSE_AFTER", "HTV_MTX_READ_TIMEOUT"]),
      row("", field("HTV_MTX_CONFIG"), field("HTV_MTX_FMP4_CONFIG")),
      h("p.caption.faint", {}, "MediaMTX's own MTX_<KEY> variables (e.g. MTX_HLSSEGMENTCOUNT=6) still apply on top when set in the container's environment.")];
    case "webrtc": {
      const off = val("HTV_MTX_WEBRTC") !== "1";
      const rest = h("div.content", { style: off ? "opacity:.45" : "" }, row("", field("HTV_MTX_WEBRTC_PORT"), field("HTV_MTX_WEBRTC_UDP_PORT")), row("", field("HTV_MTX_WEBRTC_ADDITIONAL_HOSTS"), field("HTV_MTX_WEBRTC_STUN")));
      return [toggleRow("HTV_MTX_WEBRTC", { box: true }), rest];
    }
    case "advanced": return [...pairs(all.filter(k => S.by[k].type !== "bool")), ...all.filter(k => S.by[k].type === "bool").map(k => toggleRow(k))];
  }
  return all.map(k => field(k));
}

async function settingsPage() {
  await loadSettings();
  onChange = (re = true) => { if (re) render(); else updateBar(); };
  let bar;
  const updateBar = () => {
    const n = dirtyKeys().length;
    if (!n) { bar?.remove(); bar = null; return; }
    const msg = `${n} unsaved change${n > 1 ? "s" : ""} · htv restarts to apply, about 10 seconds`;
    if (bar) { bar.querySelector(".msg").textContent = msg; return; }
    bar = h("div.savebar", {}, icon("info", 20, "accent"), h("span.msg", {}, msg),
      btn("ghost", "Discard", "x", () => { S.values = { ...S.orig }; S.errors = {}; S.revealed = {}; render(); }),
      btn("primary", "Save and restart", "floppy-disk", save));
    document.body.append(bar);
  };
  async function save(e) {
    const b = e.currentTarget; b.disabled = true;
    const values = {};
    for (const k of dirtyKeys()) values[k] = S.values[k];
    try {
      await api("PUT", "/settings", { values, restart: true });
      bar?.remove(); bar = null;
      restarting("Saving and restarting htv…");
    } catch (x) {
      b.disabled = false;
      S.errors = x.data?.errors || {};
      const bad = Object.keys(S.errors)[0];
      if (bad) { group = S.by[bad]?.group || group; query = ""; }
      render(); toast(x.message);
    }
  }
  const render = rerender = () => {
    if (location.pathname !== "/settings") return;
    const q = query.trim().toLowerCase();
    const matches = q ? S.list.filter(s => [s.key, s.label, s.hint || ""].some(t => t.toLowerCase().includes(q))) : [];
    const searchInput = h("input", { value: query, placeholder: "Find a setting or HTV_ name", "aria-label": "Find a setting", oninput: e => { query = e.target.value; render(); const i = document.querySelector(".search input"); i.focus(); i.setSelectionRange(query.length, query.length); } });
    const list = h("nav.groups", { "aria-label": "Setting groups" },
      h("div.input.search", {}, icon("magnifying-glass", 20, "faint"), searchInput, query && h("button.icon-btn", { type: "button", title: "Clear", onclick: () => { query = ""; render(); } }, icon("x"))),
      GROUPS.map(([g, label, ic]) => {
        const bad = S.list.some(s => s.group === g && S.errors[s.key]);
        const dirty = dirtyKeys().some(k => S.by[k]?.group === g);
        return h("button.group" + (!q && g === group ? ".on" : ""), { type: "button", onclick: () => { group = g; query = ""; render(); window.scrollTo(0, 0); } },
          icon(ic, 24), h("span.gt", {}, h("span.label", {}, label), h("span.body-s", {}, groupSummary(g))),
          bad ? pill("error", "Fix") : dirty ? pill("warn", "Edited") : g === "sources" && val("HTV_BYPARR_URL") ? null : null,
          icon("caret-right", 20, "faint"));
      }));
    let detail;
    if (q) {
      const byGroup = GROUPS.map(([g, label]) => [label, matches.filter(s => s.group === g)]).filter(([, l]) => l.length);
      detail = h("section.detail", {}, h("div.head", {}, h("span.overline.accent", {}, "Search"), h("h1.t1", {}, `${matches.length} setting${matches.length === 1 ? "" : "s"} match “${query}”`)),
        byGroup.length ? byGroup.map(([label, l]) => h("div.search-group", {}, h("h2.t3", {}, label), l.map(s => s.type === "bool" ? toggleRow(s.key) : field(s.key, { noActions: false })))) : h("p.dim", {}, "Nothing matches. Try a word from the label or part of the HTV_ name."));
    } else {
      const [, label, , desc] = GROUPS.find(x => x[0] === group);
      detail = h("section.detail", {}, h("div.head", {}, h("span.overline.accent", {}, "Settings"), h("h1.t1", {}, label), h("p.body-l.dim", { style: "margin:0" }, desc)), groupFields(group));
    }
    const y = window.scrollY;
    $app.replaceChildren(...frame("settings", h("main.settings", {}, list, detail), healthPill));
    window.scrollTo(0, y);
    updateBar();
  };
  render();
}

/* ---------------- status ---------------- */

let healthPill = null;
const STATE = { ok: ["ok", "Warm"], unstable: ["warn", "Thin"], down: ["error", "No mirrors"], unchecked: ["off", "Not checked"] };

async function statusPage() {
  clearInterval(statusTimer);
  const body = h("main.status", {}, h("div.empty", {}, "Loading status…"));
  $app.replaceChildren(...frame("status", body, healthPill));
  const load = async () => {
    if (location.pathname !== "/status") return clearInterval(statusTimer);
    let d;
    try { d = await api("GET", "/status"); } catch (x) { if (x.status === 401) return boot(); body.replaceChildren(callout("warning-circle", "Couldn't load the status: " + x.message, "accent")); return; }
    renderStatus(body, d);
  };
  await load();
  statusTimer = setInterval(load, 5000);
}

function renderStatus(body, d) {
  const sv = d.server, m = d.mediamtx, by = d.byparr;
  const problems = [];
  if (sv.status !== "ok") problems.push(sv.status === "starting" ? "htv is starting" : sv.status === "stale" ? "the schedule hasn't refreshed" : "the schedule scrape is failing");
  if (m.on && (m.hls.up === false || m.fmp4.up === false)) problems.push("a MediaMTX listener isn't answering");
  if (by.state === "down") problems.push("Byparr can't be reached");
  const level = problems.length ? (sv.status === "scrape failing" || (m.on && m.hls.up === false) ? "error" : "warn") : "ok";
  healthPill = level === "ok" ? pill("ok", "All systems ok") : pill(level, level === "error" ? "Down" : "Attention");
  document.getElementById("health")?.replaceWith(healthPill);
  const old = document.querySelector(".topbar .pill"); if (old && old !== healthPill) old.replaceWith(healthPill);
  const working = sv.workingLinks ?? 0, total = sv.links ?? 0;
  const banner = h("div.card.banner." + level, {},
    icon(level === "ok" ? "check-circle" : level === "warn" ? "warning" : "warning-circle", 40, level === "ok" ? "accent" : ""),
    h("div.text", {}, h("h2.t2", {}, level === "ok" ? "Everything is running" : "Needs attention: " + problems.join(", ")),
      h("span.body-l.dim", {}, `${sv.gamesToday ?? "–"} games today · ${d.schedule.channels} channels listed · ${working} of ${total} mirrors passing checks`)),
    h("div.stats", {}, [[String(sv.viewers), "playing"], [sv.liveGames ?? "–", "live games"], [dur(sv.uptimeSec), "uptime"]].map(([v, l]) => h("div", {}, h("span.t2", {}, v), h("span.overline.faint", {}, l)))));
  const kv = (k, v) => h("div.kv", {}, h("span", {}, k), h("span", { title: v }, v));
  const card = (title, ic, p, rows, extra) => h("div.card.svc", {}, h("div.sh", {}, icon(ic, 24), h("span.t3", {}, title), p), rows.map(([k, v]) => kv(k, v)), extra);
  const up = x => x == null ? "off" : x ? "listening" : "not answering";
  const services = h("div.services", {},
    card("htv", "broadcast", pill(sv.status === "ok" ? "ok" : sv.status === "starting" || sv.status === "stale" ? "warn" : "error", sv.status === "ok" ? "Healthy" : sv.status), [["Port", String(sv.port)], ["Link checks", `${sv.concurrency} at once`], ["Last scrape", ago(sv.lastScrape)]]),
    card("MediaMTX", "television-simple", !m.on ? pill("off", "Off") : pill(m.hls.up && m.fmp4.up !== false ? "ok" : "error", m.hls.up && m.fmp4.up !== false ? "Healthy" : "Down"),
      [["MPEG-TS HLS", m.on ? `:${m.hls.port} · ${up(m.hls.up)}` : "off"], ["fMP4 HLS", m.on && m.fmp4.port !== "0" ? `:${m.fmp4.port} · ${up(m.fmp4.up)}` : "off"], ["WebRTC", m.webrtc ? "On" : "Off"]]),
    card("Byparr", "shield-check", pill(by.state === "ok" ? "ok" : by.state === "slow" ? "warn" : by.state === "off" ? "off" : "error", by.state === "ok" ? "Reachable" : by.state === "slow" ? "Slow" : by.state === "off" ? "Off" : "Down"),
      [["Address", (by.url || "not set").replace(/^https?:\/\//, "")], ["Last check", `${by.ms != null ? by.ms + " ms · " : ""}${ago(by.checkedAt)}`], ["Result", by.message || ""]], by.dns === false ? h("div.err", {}, by.message) : null),
    card("Schedule", "list-bullets", pill(sv.status === "ok" ? "ok" : "warn", sv.status === "ok" ? "Fresh" : sv.status), [["NHL games", String(d.schedule.games)], ["With SportSurge", String(d.schedule.sportsurgeGames)], ["Next scrape", sv.nextScrapeAt ? ago(sv.nextScrapeAt) : "–"]]));
  const rows = d.channels.slice().sort((a, b) => (a.start || "").localeCompare(b.start || "") || a.game.localeCompare(b.game));
  const table = h("div.card.table-card", {},
    h("div.th", {}, h("div", {}, h("h2.t3", {}, "Link checks"), h("span.body-s.dim", {}, "Mirrors per channel, checked in headless Chromium. Warm channels are rechecked every few minutes.")),
      btn("secondary", "Check now", "arrow-clockwise", async e => { e.currentTarget.disabled = true; await api("POST", "/check-now"); toast("Schedule refresh started"); })),
    rows.length ? h("table", {}, h("thead", {}, h("tr", {}, ["Game", "Channel", "Mirrors passing", "Best score", "Last check", "State"].map(t => h("th.overline", {}, t)))),
      h("tbody", {}, rows.map(c => {
        const [kind, label] = c.playing && c.status !== "down" ? ["ok", "Live"] : STATE[c.status] || ["off", c.status];
        const t = c.mirrors.total;
        return h("tr", {},
          h("td.matchup", {}, c.game), h("td", {}, c.broadcaster || c.role || "–"),
          h("td", {}, h("div.bar", {}, h("div.track", {}, h("div.fill", { style: `width:${t ? (100 * c.mirrors.ok) / t : 0}%;background:var(--${kind === "ok" ? "accent" : kind === "warn" ? "soon" : "error"})` })), h("span.body-s.dim", {}, t ? `${c.mirrors.ok} of ${t}` : "none"))),
          h("td", {}, c.mirrors.ok ? c.score.toFixed(2) : "·"),
          h("td.body-s.dim", {}, c.lastCheckAt ? ago(c.lastCheckAt) : c.start && Date.parse(c.start) > Date.now() ? "starts " + clock(c.start) : "not yet"),
          h("td", {}, pill(kind, label), c.warm && h("span.caption.faint", { style: "margin-left:8px" }, "kept running")));
      }))) : h("div.empty", {}, "No channels right now. Games appear here from 30 minutes before puck drop."));
  const evIcon = e => e.level === "error" || /^(fail|stall|down|backoff\b|stream \d|scrape failed)/.test(e.text) ? ["warning-circle", "color:var(--error)"] : /^(ok|live ok)/.test(e.text) ? ["check-circle", "color:var(--accent)"] : /byparr/i.test(e.text) ? ["shield-check", ""] : /^schedule/.test(e.text) ? ["list-bullets", ""] : ["info", ""];
  const events = h("div.card.events", {}, h("h2.t3", {}, "Recent events"),
    d.events.length ? d.events.slice(0, 12).map(e => { const [ic, st] = evIcon(e); return h("div.ev", {}, h("span.body-s.faint.tm", {}, clock(e.at)), h("span", { style: st + ";display:inline-flex" }, icon(ic, 16)), h("span.tx", { title: e.text }, e.text)); }) : h("span.dim", {}, "Nothing yet."));
  body.replaceChildren(
    h("div.status-head", {}, h("div", {}, h("h1.t1", {}, "Status"), h("span.dim", {}, "Live health of htv, its MediaMTX listeners and Byparr. Updates every 5 seconds.")),
      h("span.body-s.faint", {}, "Updated " + clock(new Date().toISOString()))),
    banner, services, table, events);
}

/* ---------------- boot ---------------- */

async function route() {
  clearInterval(statusTimer);
  document.querySelector(".savebar")?.remove();
  const p = location.pathname;
  if (p === "/settings") return settingsPage();
  if (p !== "/status") history.replaceState(null, "", "/status");
  return statusPage();
}

async function boot() {
  try { S.session = await api("GET", "/session"); } catch (x) { $app.replaceChildren(h("div.center", {}, callout("warning-circle", "Can't reach htv: " + x.message))); return; }
  document.querySelector(".savebar")?.remove();
  if (!S.session.authed) return signIn(!S.session.setUp);
  if (!S.session.setUp) {
    if (location.pathname !== "/setup") history.replaceState(null, "", "/setup");
    await loadSettings();
    step = 1;
    return wizard();
  }
  route();
}
boot();
