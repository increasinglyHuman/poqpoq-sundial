// Interleaved A/B benchmark in a real Chromium with vsync off. Integrated GPUs
// change clock state between runs, so every mode runs ROUNDS times in rotation
// per view and each figure reported is the median across rounds.
// Pass times are sampled on stats-readback frames, which over-represent page
// refresh frames under motion: read them as upper bounds.
// usage: [VIEWS=a,b] [MODES=x,y] [ROUNDS=3] [PORT=5188] node scripts/bench.mjs [extraQuery] [sampleMs]
//
// SWEEP=1 (Ephemeris B0): sun sweeps instead of shadow modes. Sundial only,
// movers frozen, profiling OFF; every frame is recorded (sweepBench) and read
// back once at the end. MODES defaults to the seven below; sampleMs to 60000 (a
// whole fast daylight arc). PROFILE=1 is the separate GPU-pass run: profiling
// on, so its frame times are not comparable, and its GPU ms are upper bounds.
// Writes OUT (default bench-out/B0-<time>/): summary.json and runs.json.gz.
import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { analyse, medianOf, pool, LAG } from "./sweep-stats.mjs";

const extra = process.argv[2] ?? "";
const port = process.env.PORT ?? 5188;
// PAGE=/three.html targets the three.js lab; default "/" is the Babylon lab.
const pagePath = process.env.PAGE || "/";
const SWEEP = !!process.env.SWEEP;
const PROFILE = !!process.env.PROFILE;
const sampleMs = Number(process.argv[3] ?? (SWEEP ? 60000 : 3000));
const rounds = Number(process.env.ROUNDS ?? 3);
const root = join(process.env.LOCALAPPDATA, "ms-playwright");
const dir = readdirSync(root).filter((d) => /^chromium-\d+$/.test(d)).sort().pop();
const exe = [join(root, dir, "chrome-win64", "chrome.exe"), join(root, dir, "chrome-win", "chrome.exe")].find(existsSync);

const allViews = {
  village: "cam=10,26,70,-18,0,5",
  overview: "cam=-40,32,-60,-18,0,10",
  forest: "cam=60,6,-60,90,4,-30",
};
const views = Object.entries(allViews).filter(([n]) => !process.env.VIEWS || process.env.VIEWS.split(",").includes(n));
const SWEEP_MODES = {
  static: "sweep=az&rate=static",
  // A static sun at the el sweep's low end (5°), to separate pose from motion
  // when reading "vs static" (E0a's effect lives at low sun).
  "static-low": "sweep=el&rate=static",
  "az-fast": "sweep=az&rate=fast",
  "el-slow": "sweep=el&rate=slow",
  "el-fast": "sweep=el&rate=fast",
  "tod-slow": "sweep=tod&rate=slow",
  "tod-fast": "sweep=tod&rate=fast",
};
const modes = (process.env.MODES ?? (SWEEP ? Object.keys(SWEEP_MODES).join(",") : "off,csm&tier=medium,csm&tier=high,sundial")).split(",");

const browser = await chromium.launch({
  executablePath: exe,
  headless: false,
  args: [...(process.env.GPU === "nvidia" ? ["--force_high_performance_gpu"] : []), "--enable-unsafe-webgpu", "--disable-gpu-vsync", "--disable-frame-rate-limit", "--window-size=1600,900", "--window-position=0,0"],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => { if (/uncaptured/.test(m.text())) errors.push(m.text().slice(0, 200)); });
const med = (a) => { const b = a.filter((x) => x != null).sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : null; };
const fmt = (x) => (x == null ? "    —" : x.toFixed(2).padStart(6));
let adapter = "";
// A cold browser and the page before a run both leave the iGPU in a slow
// transient state (measured: 23.8 vs 6.8 ms for the same page). Warm every
// mode once, and load a cheap flush page before every measured run.
const load = async (query, settle) => {
  await page.goto(`http://localhost:${port}${pagePath}?${query}`);
  await page.waitForFunction(() => window.__ready === true, null, { timeout: 60000 });
  await page.waitForTimeout(settle);
};
if (SWEEP) {
  await sweepBench();
  await browser.close();
  process.exit(0);
}
for (const mode of modes) await load(`mode=${mode}&${extra}&${views[0][1]}&animate=0`, 1500);
console.log(`view      mode              frame ms   mark   paging  raster  r.p95  r.max   (medians of ${rounds} interleaved rounds, ${sampleMs} ms each)`);
for (const [name, view] of views) {
  const acc = Object.fromEntries(modes.map((m) => [m, { frame: [], mark: [], paging: [], raster: [], rasterP95: [], rasterMax: [], rendered: [] }]));
  for (let r = 0; r < rounds; r++) {
    for (const mode of modes) {
      await load(`mode=off&trees=10&${view}`, 1500);
      await load(`mode=${mode}&${extra}&${view}&animate=0`, 2000);
      const res = await page.evaluate((ms) => window.sundial.bench(ms), sampleMs);
      adapter ||= await page.evaluate(() => { const a = window.sundial.engine._adapterInfo; return a ? `${a.vendor} ${a.architecture}` : "?"; });
      if (process.env.SNAP) console.log(`  ${name} ${mode} r${r}: ${res.frame.median.toFixed(2)} ms  ${JSON.stringify(res.snapshot)}`);
      const a = acc[mode];
      a.frame.push(res.frame?.median);
      a.mark.push(res.mark?.median);
      a.paging.push(res.paging?.median);
      a.raster.push(res.raster?.median);
      a.rasterP95.push(res.raster?.p95);
      a.rasterMax.push(res.rasterMax);
      a.rendered.push(res.rendered?.median);
    }
  }
  for (const mode of modes) {
    const a = acc[mode];
    console.log(`${name.padEnd(9)} ${mode.padEnd(16)} ${fmt(med(a.frame))}   ${fmt(med(a.mark))} ${fmt(med(a.paging))} ${fmt(med(a.raster))} ${fmt(med(a.rasterP95))} ${fmt(med(a.rasterMax))}   runs: ${a.frame.map((x) => x?.toFixed(1)).join(" ")}`);
  }
}
console.log("adapter:", adapter, errors.length ? `\nerrors: ${[...new Set(errors)].join("\n")}` : "");
await browser.close();

async function sweepBench() {
  const sweepQuery = (m) => `mode=sundial&${SWEEP_MODES[m] ?? m}&sweepWait=1&profile=${PROFILE ? 1 : 0}&animate=0&${extra}`;
  for (const m of modes) await load(`${sweepQuery(m)}&${views[0][1]}`, 1500);
  const meta = await environment();
  console.log(`SWEEP${PROFILE ? " (PROFILE: GPU upper bounds; frame times not comparable)" : ""}: ${rounds} interleaved rounds x ${sampleMs} ms, lag ${LAG}`);
  console.log(`${meta.sundialSha} · Babylon ${meta.babylon} · ${meta.adapter.description || meta.adapter.vendor} · driver ${meta.driver} · ${meta.browser}`);
  const runs = [];
  const results = {};
  for (const [name, view] of views) {
    const acc = Object.fromEntries(modes.map((m) => [m, []]));
    for (let r = 0; r < rounds; r++) {
      for (const m of modes) {
        await load(`mode=off&trees=10&${view}`, 1500);
        await load(`${sweepQuery(m)}&${view}`, 2000);
        const run = await page.evaluate((ms) => window.sundial.sweepBench(ms), sampleMs);
        acc[m].push(run);
        runs.push({ view: name, mode: m, round: r, run });
        const a = analyse(run);
        console.log(`  ${name} ${m} r${r}: ${run.frames} frames  p99 ${a.frame.p99?.toFixed(2)}  refreshes ${a.refresh.n}  backlog ${a.backlogMax}`);
      }
    }
    results[name] = {};
    for (const m of modes) {
      const perRound = acc[m].map((run) => analyse(run));
      results[name][m] = { query: sweepQuery(m), medianOfRounds: medianOf(perRound), pooled: analyse(pool(acc[m])), rounds: perRound };
    }
    // The README's own test: a sweep's p99 against the static sun's, same view.
    // In fast sweeps nearly every frame refreshes a level, so refresh vs rest
    // within the run has almost no "rest"; this comparison does not need one.
    const vs = (get) => {
      const base = results[name].static ? get(results[name].static.pooled) : null;
      for (const m of modes) {
        const p99 = get(results[name][m].pooled);
        results[name][m][get.key] = base && p99 != null ? p99 / base - 1 : null;
      }
    };
    vs(Object.assign((p) => p.frame.p99, { key: "p99VsStatic" }));
    vs(Object.assign((p) => p.gpu?.frame.p99 ?? null, { key: "gpuP99VsStatic" }));
  }
  const f = (x, d = 2) => (x == null ? "—" : x.toFixed(d)).padStart(7);
  const pctf = (x) => (x == null ? "—" : `${(x * 100).toFixed(1)}%`).padStart(7);
  const n = (x) => `(${x})`.padEnd(7);
  // GPU clock first (the frame's GPU cost); the CPU clock's p99 for reference.
  console.log(`\nGPU frame ms (timestamp interval between frame ends), pooled over ${rounds} rounds; CPU = frame-start interval`);
  console.log(`view      mode        p50     p99     max  vs static   CPU p99  vs static | p99 refr (n)    p99 rest (n)    prize | p99 wind  p99 quiet (n)   prize | backlog  refreshes/min per level`);
  for (const [name] of views) {
    for (const m of modes) {
      const r = results[name][m];
      const p = r.pooled;
      const g = p.gpu ?? p;
      console.log(`${name.padEnd(9)} ${m.padEnd(9)} ${f(g.frame.p50)} ${f(g.frame.p99)} ${f(g.frame.max)}  ${pctf(r.gpuP99VsStatic)}  ${f(p.frame.p99)}  ${pctf(r.p99VsStatic)}  | ${f(g.refresh.p99)} ${n(g.refresh.n)} ${f(g.nonRefresh.p99)} ${n(g.nonRefresh.n)} ${pctf(g.prizeRefresh)} | ${f(g.window.p99)}  ${f(g.quiet.p99)} ${n(g.quiet.n)} ${pctf(g.prizeWindow)} | ${String(p.backlogMax).padStart(5)}    ${p.refreshesPerLevelPerMin.map((x) => x?.toFixed(1)).join(" ")}`);
    }
  }
  console.log(`\ndrift past band when the refresh landed, degrees: p99 / max per level L0..L${(results[views[0][0]][modes[0]].pooled.bandDeg.length - 1)}`);
  for (const [name] of views) {
    for (const m of modes) {
      const o = results[name][m].pooled.refreshOvershootDeg;
      if (o.every((d) => !d.n)) continue;
      console.log(`${name.padEnd(9)} ${m.padEnd(9)} ${o.map((d) => (d.n ? `${d.p99.toFixed(3)}/${d.max.toFixed(3)}` : "—")).join("  ")}`);
    }
  }
  const out = process.env.OUT ?? join("bench-out", `B0-${PROFILE ? "profile-" : ""}${new Date().toISOString().replace(/[:.]/g, "-")}`);
  mkdirSync(out, { recursive: true });
  const summary = {
    experiment: "ephemeris B0: Sundial baseline under a sun sweep",
    kind: PROFILE ? "profile (GPU pass ms are upper bounds; frame times NOT comparable to timed runs)" : "timed",
    ...meta,
    rounds, sampleMs, lag: LAG, extraQuery: extra, views: Object.fromEntries(views),
    modes: Object.fromEntries(modes.map((m) => [m, SWEEP_MODES[m] ?? m])),
    errors: [...new Set(errors)],
    results,
  };
  writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 1));
  writeFileSync(join(out, "runs.json.gz"), gzipSync(JSON.stringify({ meta, runs })));
  console.log(`\nwrote ${out}/summary.json and runs.json.gz${errors.length ? `\nerrors: ${[...new Set(errors)].join("\n")}` : ""}`);
}

async function environment() {
  const sh = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: "utf8" }).trim(); } catch { return "?"; } };
  const dirty = sh("git", ["status", "--porcelain", "--untracked-files=no"]);
  const adapter = await page.evaluate(() => {
    const a = window.sundial.engine._adapterInfo ?? {};
    return { vendor: a.vendor, architecture: a.architecture, device: a.device, description: a.description };
  });
  let driver = "?";
  if (process.platform === "win32") {
    const j = sh("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion | ConvertTo-Json -Compress"]);
    try { driver = [].concat(JSON.parse(j)).map((g) => `${g.Name} ${g.DriverVersion}`).join("; "); } catch { /* keep ? */ }
  }
  return {
    sundialSha: sh("git", ["rev-parse", "HEAD"]) + (dirty && dirty !== "?" ? " (dirty)" : ""),
    babylon: JSON.parse(readFileSync("node_modules/@babylonjs/core/package.json", "utf8")).version,
    adapter,
    driver,
    browser: `Chromium ${browser.version()}`,
    gpuFlag: process.env.GPU ?? "default",
    date: new Date().toISOString(),
  };
}
