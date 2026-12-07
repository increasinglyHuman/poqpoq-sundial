// Analysis of one sweepBench() run (Ephemeris B0). Pure: no browser, so it can
// be checked with `node scripts/sweep-stats.mjs --selftest`.
//
// Frame sets:
//   refresh   frames on which a level's sun basis was refreshed
//   window    a refresh frame, the frames after it that were still rendering
//             pages (rendered > 0), and LAG more frames: a refresh invalidates
//             a whole level and renderBudget spreads its redraw over the
//             following frames, and the CPU frame time feels GPU work a frame
//             or two late
//   quiet     frames in no window that rendered no pages
// The prize Ephemeris asks about: p99(refresh) vs p99(non-refresh), as the
// brief defines it, and p99(window) vs p99(quiet), which counts the spill-over.

export const LAG = 2;

/** Nearest-rank percentile (p in 0..1) of the finite values, or null. */
export function pct(a, p) {
  const b = a.filter((x) => x != null && Number.isFinite(x)).sort((x, y) => x - y);
  if (!b.length) return null;
  return b[Math.min(b.length - 1, Math.max(0, Math.ceil(p * b.length) - 1))];
}

const pick = (a, idx) => idx.map((i) => a[i]);
const ratio = (a, b) => (a != null && b != null && b > 0 ? a / b - 1 : null);
const dist = (a) => ({ n: a.filter((x) => x != null && Number.isFinite(x)).length, p50: pct(a, 0.5), p99: pct(a, 0.99), max: pct(a, 1) });

export function frameSets(run, lag = LAG) {
  const n = run.frames;
  const isRefresh = run.levelRefreshed.map((l) => l >= 0);
  const inWindow = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (!isRefresh[i]) continue;
    let j = i;
    while (j + 1 < n && run.rendered[j + 1] > 0 && !isRefresh[j + 1]) j++;
    for (let k = i; k <= Math.min(n - 1, j + lag); k++) inWindow[k] = 1;
  }
  const all = [], refresh = [], nonRefresh = [], window = [], quiet = [];
  for (let i = 0; i < n; i++) {
    all.push(i);
    (isRefresh[i] ? refresh : nonRefresh).push(i);
    if (inWindow[i]) window.push(i);
    else if (run.rendered[i] === 0) quiet.push(i);
  }
  return { all, refresh, nonRefresh, window, quiet };
}

export function analyse(run, lag = LAG) {
  const sets = frameSets(run, lag);
  const ft = run.frameMs;
  const minutes = run.durationMs / 60000;
  const perLevel = Array.from({ length: run.levels }, () => 0);
  const perLevelLow = Array.from({ length: run.levels }, () => 0);
  const driftMax = Array.from({ length: run.levels }, () => null);
  const over = Array.from({ length: run.levels }, () => []);
  let lowFrames = 0;
  for (let i = 0; i < run.frames; i++) {
    const low = run.sunEl[i] >= 5 && run.sunEl[i] <= 20;
    if (low) lowFrames++;
    const l = run.levelRefreshed[i];
    if (l < 0) continue;
    perLevel[l]++;
    if (low) perLevelLow[l]++;
    const d = run.refreshDrift[i];
    if (d != null) {
      driftMax[l] = Math.max(driftMax[l] ?? 0, d);
      over[l].push(d - run.bandDegrees * 2 ** l);
    }
  }
  const lowMinutes = run.frames ? (minutes * lowFrames) / run.frames : 0;
  // One clock's frame times over the frame sets, and the prize on that clock.
  const clock = (t) => ({
    frame: dist(pick(t, sets.all)),
    refresh: dist(pick(t, sets.refresh)),
    nonRefresh: dist(pick(t, sets.nonRefresh)),
    window: dist(pick(t, sets.window)),
    quiet: dist(pick(t, sets.quiet)),
    // The prize, as fractions: 0.05 = refresh frames' p99 is 5% above the others'.
    prizeRefresh: ratio(pct(pick(t, sets.refresh), 0.99), pct(pick(t, sets.nonRefresh), 0.99)),
    prizeWindow: ratio(pct(pick(t, sets.window), 0.99), pct(pick(t, sets.quiet), 0.99)),
  });
  const out = {
    frames: run.frames,
    seconds: run.durationMs / 1000,
    throughputMs: run.frames ? run.durationMs / run.frames : null,
    // CPU: the interval between frame starts (rAF pacing; with vsync off it
    // runs far ahead of the GPU, so it is not the frame's cost). GPU: the
    // interval between frames' end timestamps (the GPU's frame-to-frame time
    // while the queue is full), and each frame's own span (begin to end).
    ...clock(ft),
    gpu: run.gpuFrameMs ? clock(run.gpuFrameMs) : null,
    gpuSpan: run.gpuSpanMs ? clock(run.gpuSpanMs) : null,
    refreshesPerLevelPerMin: perLevel.map((c) => (minutes > 0 ? c / minutes : null)),
    // The same, counting only the frames with the sun at 5–20°.
    refreshesPerLevelPerMinLowSun: perLevelLow.map((c) => (lowMinutes > 0 ? c / lowMinutes : null)),
    lowSunFraction: run.frames ? lowFrames / run.frames : 0,
    refreshDriftMaxDeg: driftMax,
    // How far past its band each level had drifted when its refresh landed
    // (one slot per frame, so a backlog makes refreshes late): degrees.
    refreshOvershootDeg: over.map((a) => dist(a)),
    bandDeg: perLevel.map((_, l) => run.bandDegrees * 2 ** l),
    backlogMax: run.backlog.reduce((m, x) => Math.max(m, x), 0),
    backlogMean: run.frames ? run.backlog.reduce((s, x) => s + x, 0) / run.frames : 0,
    pagesRenderedPerMin: minutes > 0 ? run.rendered.reduce((s, x) => s + Math.max(0, x), 0) / minutes : null,
    pagesAllocatedPerMin: minutes > 0 ? run.allocated.reduce((s, x) => s + Math.max(0, x), 0) / minutes : null,
    dynamicPagesPerMin: minutes > 0 ? run.dynamicPages.reduce((s, x) => s + Math.max(0, x), 0) / minutes : null,
    unjoinedFrames: run.levelRefreshed.filter((l) => l < -1).length,
  };
  if (run.gpuRasterMs) {
    const g = (a, idx) => dist(pick(a, idx));
    out.gpuUpperBound = {
      note: "profiling on: GPU timestamps every frame; upper bound, never mix with timed frame figures",
      rasterAll: g(run.gpuRasterMs, sets.all),
      rasterWindow: g(run.gpuRasterMs, sets.window),
      rasterQuiet: g(run.gpuRasterMs, sets.quiet),
      pagingAll: g(run.gpuComputeMs, sets.all),
      markAll: g(run.gpuMarkMs, sets.all),
    };
  }
  return out;
}

/** Median across rounds of every number in the analyses (same shape), recursively. */
export function medianOf(objs) {
  const first = objs.find((o) => o != null);
  if (first == null) return null;
  if (typeof first === "number") return pct(objs, 0.5);
  if (Array.isArray(first)) return first.map((_, i) => medianOf(objs.map((o) => o?.[i])));
  if (typeof first === "object") return Object.fromEntries(Object.keys(first).map((k) => [k, medianOf(objs.map((o) => o?.[k]))]));
  return first;
}

/** Concatenate rounds' runs (same view and mode) into one, for pooled percentiles. */
export function pool(runs) {
  const keys = ["frameMs", "gpuFrameMs", "gpuSpanMs", "sunAz", "sunEl", "levelRefreshed", "refreshDrift", "backlog", "requested", "allocated", "rendered", "deferred", "dynamicPages"];
  const out = { ...runs[0], frames: 0, durationMs: 0 };
  for (const k of keys) out[k] = [];
  for (const k of ["gpuMarkMs", "gpuComputeMs", "gpuRasterMs"]) out[k] = runs[0][k] ? [] : null;
  for (const r of runs) {
    out.frames += r.frames;
    out.durationMs += r.durationMs;
    for (const k of keys) out[k].push(...(r[k] ?? Array(r.frames).fill(null)));
    for (const k of ["gpuMarkMs", "gpuComputeMs", "gpuRasterMs"]) if (out[k]) out[k].push(...r[k]);
  }
  return out;
}

if (process.argv[2] === "--selftest") {
  const assert = (c, m) => { if (!c) { console.error("FAIL", m); process.exit(1); } };
  assert(pct([1, 2, 3, 4], 0.5) === 2 && pct([1, 2, 3, 4], 0.99) === 4 && pct([], 0.5) === null, "pct");
  // 10 frames: a refresh at 2 that renders on 3 and 4; frame 4 is slow.
  const run = {
    frames: 10, durationMs: 60000, levels: 2, bandDegrees: 0.05,
    frameMs: [5, 5, 6, 7, 20, 5, 5, 5, 5, 5],
    sunAz: Array(10).fill(0), sunEl: [5, 5, 5, 5, 5, 30, 30, 30, 30, 30],
    levelRefreshed: [-1, -1, 1, -1, -1, -1, -1, -1, -1, -1],
    refreshDrift: [null, null, 0.11, null, null, null, null, null, null, null],
    backlog: [0, 0, 1, 0, 0, 0, 0, 0, 0, 0],
    requested: Array(10).fill(9), allocated: Array(10).fill(0),
    rendered: [0, 0, 4, 4, 2, 0, 0, 0, 0, 0], deferred: Array(10).fill(0), dynamicPages: Array(10).fill(0),
  };
  const s = frameSets(run, 2);
  assert(JSON.stringify(s.window) === "[2,3,4,5,6]", "window " + s.window);
  assert(JSON.stringify(s.quiet) === "[0,1,7,8,9]", "quiet " + s.quiet);
  const a = analyse(run, 2);
  assert(a.window.p99 === 20 && a.quiet.p99 === 5 && a.prizeWindow === 3, "prizeWindow");
  assert(a.refresh.p99 === 6 && a.nonRefresh.p99 === 20, "refresh sets");
  assert(a.refreshesPerLevelPerMin[1] === 1 && a.refreshesPerLevelPerMinLowSun[1] === 2 && a.backlogMax === 1, "counts");
  run.gpuFrameMs = [null, 5, 5, 9, 9, 5, 5, 5, 5, 5];
  const g = analyse(run, 2).gpu;
  assert(g.window.p99 === 9 && g.quiet.p99 === 5 && Math.abs(g.prizeWindow - 0.8) < 1e-9 && g.frame.n === 9, "gpu clock");
  assert(medianOf([{ x: 1, y: [1] }, { x: 3, y: [5] }, { x: 2, y: [3] }]).x === 2, "medianOf");
  console.log("sweep-stats selftest ok");
}
