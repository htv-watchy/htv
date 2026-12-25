const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const config = require("../src/config");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "htv-config-"));

test("defaults, saved values and env overrides resolve in that order", () => {
  const HTV_DATA = tmp();
  config.write({ HTV_TEAM: "EDM", HTV_CONCURRENCY: "4" }, { HTV_DATA });
  const r = config.resolve({ HTV_DATA, HTV_CONCURRENCY: "1" });
  assert.deepEqual(r.HTV_TEAM, { value: "EDM", source: "saved" });
  assert.deepEqual(r.HTV_CONCURRENCY, { value: "1", source: "env" });
  assert.deepEqual(r.HTV_PORT, { value: "8787", source: "default" });
  assert.equal(r.HTV_DATA.source, "image");
});

test("apply records the real overrides, so a second apply (start.sh, then node) keeps them", () => {
  const HTV_DATA = tmp();
  config.write({ HTV_TEAM: "EDM" }, { HTV_DATA });
  const env = config.apply({ HTV_DATA, HTV_PORT: "9000" });
  assert.equal(env.HTV_ENV_OVERRIDES, "HTV_PORT");
  assert.equal(env.HTV_TEAM, "EDM");
  const again = config.resolve(env);
  assert.equal(again.HTV_TEAM.source, "saved");
  assert.equal(again.HTV_PORT.source, "env");
});

test("the settings file is written with mode 600", () => {
  const HTV_DATA = tmp();
  config.write({ HTV_TOKEN: "x".repeat(32) }, { HTV_DATA });
  assert.equal(fs.statSync(config.file({ HTV_DATA })).mode & 0o777, 0o600);
});

test("first start copies the old environment's non-default values, once", () => {
  const HTV_DATA = tmp();
  const env = { HTV_DATA, HTV_TOKEN: "a".repeat(64), HTV_PORT: "8787", HTV_EDGE_PUBLIC: "tv.example=https://tv.example/s" };
  assert.deepEqual(config.migrate(env).sort(), ["HTV_EDGE_PUBLIC", "HTV_TOKEN"]);
  assert.deepEqual(config.read({ HTV_DATA }), { HTV_TOKEN: "a".repeat(64), HTV_EDGE_PUBLIC: "tv.example=https://tv.example/s" });
  assert.equal(config.migrate({ HTV_DATA, HTV_TEAM: "EDM" }), null, "a second start leaves the file alone");
  assert.equal(config.read({ HTV_DATA }).HTV_TEAM, undefined);
});

test("no token and no saved file: not set up, and migrate writes an empty file", () => {
  const HTV_DATA = tmp();
  assert.deepEqual(config.migrate({ HTV_DATA }), []);
  assert.equal(config.isSetUp({ HTV_DATA }), false);
  config.write({ HTV_TOKEN: "b".repeat(32) }, { HTV_DATA });
  assert.equal(config.isSetUp({ HTV_DATA }), true);
});

test("import.env merges an old .env over the saved settings, then is renamed", () => {
  const HTV_DATA = tmp();
  config.write({ HTV_TEAM: "EDM" }, { HTV_DATA });
  fs.writeFileSync(path.join(HTV_DATA, "import.env"), [
    "# comment", "HTV_TOKEN=" + "c".repeat(64), "HTV_HLS_HOST_PORT=18888", "BIND_ADDR=127.0.0.1",
    "SECRET=caddy-only", "HTV_EDGE_PUBLIC='tv.example=https://tv.example/s'", "HTV_BYPARR_TOKEN=", "HTV_MTX_WEBRTC=0 # off",
  ].join("\n"));
  const got = config.importEnvFile({ HTV_DATA });
  assert.deepEqual(got.sort(), ["HTV_EDGE_PORT", "HTV_EDGE_PUBLIC", "HTV_MTX_WEBRTC", "HTV_TOKEN"]);
  const saved = config.read({ HTV_DATA });
  assert.equal(saved.HTV_TEAM, "EDM");
  assert.equal(saved.HTV_EDGE_PORT, "18888");
  assert.equal(saved.HTV_EDGE_PUBLIC, "tv.example=https://tv.example/s");
  assert.equal(saved.SECRET, undefined);
  assert.equal(fs.existsSync(path.join(HTV_DATA, "import.env")), false);
  assert.equal(fs.existsSync(path.join(HTV_DATA, "import.env.imported")), true);
  assert.equal(config.importEnvFile({ HTV_DATA }), null);
});

test("validate catches the common mistakes", () => {
  assert.equal(config.validate("HTV_TOKEN", "short"), "use at least 16 characters");
  assert.equal(config.validate("HTV_PORT", "70000"), "must be a port (0 to 65535)");
  assert.equal(config.validate("HTV_PORT", "abc"), "must be a number");
  assert.equal(config.validate("HTV_TEAM", "edm"), "use the team's tricode, such as EDM");
  assert.equal(config.validate("HTV_TEAM", "EDM"), null);
  assert.equal(config.validate("HTV_EDGE_PUBLIC", "tv.example"), "each entry is host=https://url");
  assert.equal(config.validate("HTV_EDGE_PUBLIC", "a=https://a/x,b=http://b:8888"), null);
  assert.equal(config.validate("HTV_MIN_SCORE", "1.5"), "must be between 0 and 1");
  assert.equal(config.validate("HTV_MTX_SEGMENT_DURATION", "2"), "a duration such as 2s");
  assert.equal(config.validate("HTV_DATA", "/x"), "can't be changed here");
  assert.equal(config.validate("HTV_TEAM", "EDM\nHTV_X=1"), "must be one line");
});

test("every setting has a default that passes its own validation", () => {
  for (const s of config.SETTINGS) {
    if (s.ro || s.key === "HTV_TOKEN") continue;
    assert.equal(config.validate(s.key, s.default), null, s.key);
  }
});

test("--export prints shell-safe lines that a shell reads back unchanged", () => {
  const HTV_DATA = tmp();
  const tricky = "tv.example=https://tv.example/it's $HOME `x`";
  config.write({ HTV_EDGE_PUBLIC: tricky }, { HTV_DATA });
  const out = execFileSync("bash", ["-c", `eval "$(node ${path.join(__dirname, "../src/config.js")} --export)"; printf %s "$HTV_EDGE_PUBLIC|$HTV_PORT|$HTV_ENV_OVERRIDES"`],
    { env: { PATH: process.env.PATH, HTV_DATA, HTV_PORT: "9001" } }).toString();
  assert.equal(out, `${tricky}|9001|HTV_PORT`);
});

test("Byparr addresses: IPs, Docker names and Tailscale MagicDNS names, with or without http://", () => {
  for (const ok of ["http://192.168.2.152:8193", "zimaboard:8193", "http://zimaboard:8193", "zimaboard.tail1234.ts.net:8193",
    "https://byparr.tail-scale.ts.net", "http://byparr:8191/", "[fd7a:115c:a1e0::1]:8193", "http://100.101.102.103:8193"])
    assert.equal(config.validate("HTV_BYPARR_URL", ok), null, ok);
  assert.match(config.validate("HTV_BYPARR_URL", "http://zima_board:8193"), /DNS name/);
  assert.match(config.validate("HTV_BYPARR_URL", "zimaboard"), /port/, "no port = port 80, where Byparr never is");
  assert.match(config.validate("HTV_BYPARR_URL", "http://zimaboard.tail1234.ts.net"), /port/);
  assert.match(config.validate("HTV_BYPARR_URL", "ftp://zimaboard"), /http/);
  assert.equal(config.normalize("HTV_BYPARR_URL", " zimaboard.tail1234.ts.net:8193/ "), "http://zimaboard.tail1234.ts.net:8193");
  assert.equal(config.normalize("HTV_BYPARR_URL", "https://x.ts.net"), "https://x.ts.net");
  assert.equal(config.normalize("HTV_BYPARR_URL", ""), "");
  assert.equal(config.normalize("HTV_TEAM", "EDM"), "EDM");
});

test("HTV_WARM_TEAMS takes a list of tricodes, tidied up", () => {
  assert.equal(config.resolve({ HTV_DATA: tmp() }).HTV_WARM_TEAMS.value, "", "off by default");
  assert.equal(config.normalize("HTV_WARM_TEAMS", " edm, cgy ,"), "EDM,CGY");
  for (const ok of ["", "EDM", "EDM,CGY", "edm, cgy"]) assert.equal(config.validate("HTV_WARM_TEAMS", ok), null, ok);
  assert.match(config.validate("HTV_WARM_TEAMS", "Oilers"), /tricodes/);
});

test("the listen address must be an IP", () => {
  assert.equal(config.validate("HTV_HOST", "0.0.0.0"), null);
  assert.equal(config.validate("HTV_HOST", "::"), null);
  assert.match(config.validate("HTV_HOST", "zimaboard"), /IP address/);
});
