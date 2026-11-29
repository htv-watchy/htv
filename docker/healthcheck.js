// Docker HEALTHCHECK: htv's /health must answer 200, and each bundled MediaMTX HLS listener must answer
// at all (any status: with no channel open it returns 404). Exits 1 if any of them is down.
// Ports come from the saved settings (the web UI can change them), with the same env overrides as htv.
const env = require("../src/config").apply({ ...process.env });
const checks = [[`http://127.0.0.1:${env.HTV_PORT}/health`, s => s === 200]];
if (env.HTV_MEDIAMTX !== "0") {
  checks.push([`http://127.0.0.1:${env.HTV_MTX_HLS_PORT}/`, () => true]);
  if (env.HTV_MTX_FMP4_PORT !== "0") checks.push([`http://127.0.0.1:${env.HTV_MTX_FMP4_PORT}/`, () => true]);
}
Promise.all(checks.map(([url, ok]) =>
  fetch(url, { signal: AbortSignal.timeout(4000) }).then(r => ok(r.status) || Promise.reject(new Error(`${url}: ${r.status}`)))))
  .then(() => process.exit(0), err => { console.error(err.message); process.exit(1); });
