// Docker HEALTHCHECK: htv's /health must answer 200, and each bundled MediaMTX HLS listener must answer
// at all (any status: with no channel open it returns 404). Exits 1 if any of them is down.
const port = process.env.HTV_PORT || 8787;
const checks = [[`http://127.0.0.1:${port}/health`, s => s === 200]];
if (process.env.HTV_MEDIAMTX !== "0") {
  checks.push([`http://127.0.0.1:${process.env.HTV_MTX_HLS_PORT || 8888}/`, () => true]);
  const fmp4 = process.env.HTV_MTX_FMP4_PORT || 8898;
  if (fmp4 !== "0") checks.push([`http://127.0.0.1:${fmp4}/`, () => true]);
}
Promise.all(checks.map(([url, ok]) =>
  fetch(url, { signal: AbortSignal.timeout(4000) }).then(r => ok(r.status) || Promise.reject(new Error(`${url}: ${r.status}`)))))
  .then(() => process.exit(0), err => { console.error(err.message); process.exit(1); });
