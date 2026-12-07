// Ephemeris E0b capture runner (ephemeris-capture/1; see src/demo/capture.ts).
// Loads the lab with ?capture=1 for one view and one elevation pass, writes
// every file the page POSTs to /__capture/<name> into CAPTURE_DIR, and waits
// for the manifest. Runs with vsync ON: timing is not measured here.
//
// usage: [VIEW=village|forest|overview] [PASS=low|high] [PAGES=projected|all]
//        [CAPTURE_DIR=...] [PORT=5188] node scripts/capture.mjs
// Default CAPTURE_DIR: C:/Users/incre/blackbox/ephemeris/data/e0b-<sha7>-<view>-<pass>/
import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const VIEWS = {
  village: "cam=10,26,70,-18,0,5",
  overview: "cam=-40,32,-60,-18,0,10",
  forest: "cam=60,6,-60,90,4,-30",
};
const PASSES = { low: [5, 20], high: [40, 55] };
const view = process.env.VIEW ?? "village";
const pass = process.env.PASS ?? "low";
if (!VIEWS[view] || !PASSES[pass]) throw new Error(`VIEW must be ${Object.keys(VIEWS)}, PASS ${Object.keys(PASSES)}`);
const port = process.env.PORT ?? 5188;
const sh = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: "utf8" }).trim(); } catch { return "?"; } };
const sha = sh("git", ["rev-parse", "HEAD"]);
const dirty = sh("git", ["status", "--porcelain", "--untracked-files=no"]);
const out = process.env.CAPTURE_DIR ?? `C:/Users/incre/blackbox/ephemeris/data/e0b-${sha.slice(0, 7)}-${view}-${pass}`;
mkdirSync(out, { recursive: true });

const [elMin, elMax] = PASSES[pass];
// fast = the daylight arc in ~60 s (2.9 deg/s); at 1/60 s per frame, 0.048 deg per step.
const query = `mode=sundial&profile=0&animate=0&${VIEWS[view]}&sweep=el&rate=fast&sweepDt=${1 / 60}&elMin=${elMin}&elMax=${elMax}&capture=1&capPages=${process.env.PAGES ?? "projected"}${process.env.EXTRA ? `&${process.env.EXTRA}` : ""}`;

const root = join(process.env.LOCALAPPDATA, "ms-playwright");
const dir = readdirSync(root).filter((d) => /^chromium-\d+$/.test(d)).sort().pop();
const exe = [join(root, dir, "chrome-win64", "chrome.exe"), join(root, dir, "chrome-win", "chrome.exe")].find(existsSync);
const browser = await chromium.launch({ executablePath: exe, headless: false, args: ["--enable-unsafe-webgpu", "--window-size=1600,900", "--window-position=0,0"] });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => { if (m.type() === "error" || /uncaptured/.test(m.text())) errors.push(m.text().slice(0, 300)); });

let bytes = 0;
let manifest = null;
await page.route("**/__capture/**", async (route) => {
  const name = decodeURIComponent(new URL(route.request().url()).pathname.split("/__capture/")[1]);
  if (!/^[\w.-]+$/.test(name)) return route.fulfill({ status: 400 });
  const body = route.request().postDataBuffer() ?? Buffer.alloc(0);
  if (name === "manifest.json") manifest = JSON.parse(body.toString("utf8"));
  else writeFileSync(join(out, name), body);
  bytes += body.length;
  await route.fulfill({ status: 200, body: "ok" });
});

console.log(`capture ${view}/${pass} (el ${elMin}->${elMax}) at ${sha.slice(0, 7)}${dirty ? " (dirty)" : ""} -> ${out}`);
await page.goto(`http://localhost:${port}/?${query}`);
await page.waitForFunction(() => window.__ready === true, null, { timeout: 60000 });
const t0 = Date.now();
let last = 0;
while (true) {
  const done = await page.evaluate(() => window.__captureDone ?? null);
  if (done && manifest) break;
  if (errors.length) break;
  if (Date.now() - last > 15000) {
    last = Date.now();
    console.log(`  ${((Date.now() - t0) / 1000).toFixed(0)} s, ${(bytes / 1e6).toFixed(0)} MB written`);
  }
  await page.waitForTimeout(1000);
}
if (manifest) {
  manifest.sundial_sha = sha + (dirty ? " (dirty)" : "");
  manifest.babylon = JSON.parse(readFileSync("node_modules/@babylonjs/core/package.json", "utf8")).version;
  manifest.browser = `Chromium ${browser.version()}`;
  manifest.adapter = await page.evaluate(() => { const a = window.sundial.engine._adapterInfo ?? {}; return { vendor: a.vendor, architecture: a.architecture }; });
  manifest.date = new Date().toISOString();
  manifest.view_name = view;
  manifest.pass = { name: pass, elMin, elMax };
  writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 1));
  const kinds = {};
  for (const c of manifest.captures) kinds[`${c.kind} L${c.level}`] = (kinds[`${c.kind} L${c.level}`] ?? 0) + 1;
  console.log(`done in ${((Date.now() - t0) / 1000).toFixed(0)} s: ${manifest.captures.length} captures, ${manifest.files.length} files, ${(bytes / 1e6).toFixed(0)} MB`);
  console.log(`  ${Object.entries(kinds).map(([k, v]) => `${k}: ${v}`).join(", ")}`);
  console.log(`  receivers ${manifest.receivers.count}, casters ${manifest.casters.triangles} tris (${manifest.casters.alphaTriangles} alpha, ${manifest.casters.dynamicTriangles} dynamic), refresh mismatches ${manifest.capture.refresh_mismatches}`);
}
if (errors.length) console.log(`errors:\n${[...new Set(errors)].join("\n")}`);
await browser.close();
process.exit(manifest && !errors.length ? 0 : 1);
