// Types into every text input of the setup wizard and of every Settings group, one key at a time, and
// checks that each keystroke lands and the input keeps focus (a re-render on input used to replace the
// field, so only the first character got in). Needs a Chromium: `npx playwright-core install chromium`,
// or HTV_TEST_CHROMIUM=/path/to/chrome. Run: npm run test:ui
const { chromium } = require("playwright-core");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const root = path.join(__dirname, "../..");
const TOKEN = "t".repeat(32);

function server(port, settings) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "htv-ui-"));
  if (settings) fs.writeFileSync(path.join(data, "htv-config.json"), JSON.stringify({ version: 1, settings }));
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, HTV_DATA: data, HTV_PORT: String(port), ...(process.env.PLAYWRIGHT_BROWSERS_PATH && { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH }) };
  const p = spawn(process.execPath, [path.join(root, "src/server.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  p.stdout.on("data", d => { log += d; });
  return { p, log: () => log, url: `http://127.0.0.1:${port}/` };
}
const until = async (f, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await new Promise(r => setTimeout(r, 100)); } throw new Error("timed out"); };

const INPUTS = "input:not([type=range]):not([type=checkbox]):not([disabled])";
async function typeEach(page, scope, where, failures) {
  const n = (await page.$$(`${scope} ${INPUTS}`)).length;
  let checked = 0;
  for (let i = 0; i < n; i++) {
    const el = (await page.$$(`${scope} ${INPUTS}`))[i];
    const label = await el.getAttribute("aria-label");
    const before = await el.inputValue();
    await el.focus();
    await page.keyboard.press("End");
    await page.keyboard.type("x7q", { delay: 15 });
    const after = await el.inputValue().catch(() => "(field was replaced)");
    const focused = await el.evaluate(x => document.activeElement === x).catch(() => false);
    if (after !== before + "x7q" || !focused) failures.push(`${where} · ${label}: got "${after}", focus ${focused ? "kept" : "lost"}`);
    await el.fill(before).catch(() => {}); // a replaced field is already counted as a failure
    checked++;
  }
  return checked;
}

(async () => {
  const setup = server(18795), ready = server(18796, { HTV_TOKEN: TOKEN, HTV_MEDIAMTX: "0", HTV_BYPARR_URL: "" });
  const browser = await chromium.launch(process.env.HTV_TEST_CHROMIUM ? { executablePath: process.env.HTV_TEST_CHROMIUM } : {});
  const failures = [], errors = [];
  let total = 0;
  try {
    const code = await until(() => setup.log().match(/setup code:\s+([A-Z0-9]{6})/)?.[1]);
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.on("pageerror", e => errors.push(String(e)));

    // Wizard, steps 1 to 4 (5 is the review).
    await page.goto(setup.url);
    await page.fill("input", code); await page.keyboard.press("Enter");
    await page.waitForSelector(".wizard");
    for (let step = 1; step <= 4; step++) {
      total += await typeEach(page, ".wizard", `wizard step ${step}`, failures);
      if (step === 1) await page.click("text=Generate new");
      if (step < 4) { await page.click("button:has-text('Continue')"); await page.waitForTimeout(300); }
    }

    // Settings, every group, with the secrets in edit mode too.
    const p2 = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    p2.on("pageerror", e => errors.push(String(e)));
    await until(async () => (await fetch(ready.url + "health").then(r => r.json()).catch(() => ({}))).setUp);
    await p2.goto(ready.url);
    await p2.fill("input", TOKEN); await p2.keyboard.press("Enter");
    await p2.waitForSelector(".topbar.app");
    await p2.goto(ready.url + "settings"); await p2.waitForSelector(".groups");
    const groups = (await p2.$$(".groups button.group")).length;
    for (let g = 0; g < groups; g++) {
      await (await p2.$$(".groups button.group"))[g].click(); await p2.waitForTimeout(150);
      const name = await p2.$eval(".detail h1, .detail h2", x => x.textContent).catch(() => `group ${g + 1}`);
      for (const b of await p2.$$(".detail button:has-text('Change')")) await b.click();
      for (const b of await p2.$$(".detail button:has-text('Add host')")) await b.click();
      total += await typeEach(p2, ".detail", `settings · ${name}`, failures);
      const discard = await p2.$(".savebar button:has-text('Discard')"); if (discard) await discard.click();
    }
    // The search box re-renders the list on purpose and puts the cursor back.
    await p2.focus(".search input");
    await p2.keyboard.type("byparr", { delay: 15 });
    const q = await p2.evaluate(() => [document.querySelector(".search input").value, document.activeElement === document.querySelector(".search input")]);
    if (q[0] !== "byparr" || !q[1]) failures.push(`settings · search: got "${q[0]}", focus ${q[1] ? "kept" : "lost"}`);
    total++;
  } finally {
    await browser.close();
    setup.p.kill(); ready.p.kill();
  }
  console.log(`typed into ${total} inputs`);
  for (const f of failures) console.log("FAIL " + f);
  for (const e of errors) console.log("page error: " + e);
  process.exit(failures.length || errors.length || !total ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
