import { WebGPUEngine } from "@babylonjs/core/Engines/webgpuEngine";
import { Scene } from "@babylonjs/core/scene";
import { UniversalCamera } from "@babylonjs/core/Cameras/universalCamera";
import { FreeCamera } from "@babylonjs/core/Cameras/freeCamera";
import { DirectionalLight } from "@babylonjs/core/Lights/directionalLight";
import { HemisphericLight } from "@babylonjs/core/Lights/hemisphericLight";
import { CascadedShadowGenerator } from "@babylonjs/core/Lights/Shadows/cascadedShadowGenerator";
import { Color3, Color4 } from "@babylonjs/core/Maths/math.color";
import { Matrix, Vector3 } from "@babylonjs/core/Maths/math.vector";
import { MeshBuilder } from "@babylonjs/core/Meshes/meshBuilder";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import "@babylonjs/core"; // the demo pulls in every engine extension; the adapter does not need to
import { SundialBabylon } from "../babylon/SundialBabylon";
import { DepthPrePassAlphaTestFix } from "../babylon/DepthPrePassAlphaTestFix";
import { buildWorld, SIM } from "./world";
import { buildCharacters } from "./skinned";
import { sweepFromQuery } from "./sweep";
import { GpuFrameTimer } from "./frameTimer";
import { CaptureRun, sunDir } from "./capture";

type Mode = "sundial" | "csm" | "off";

const q = new URLSearchParams(location.search);
const num = (k: string, d: number) => (q.has(k) ? Number(q.get(k)) : d);

const state = {
  mode: (q.get("mode") as Mode) ?? "sundial",
  tier: q.get("tier") === "high" ? "high" : "medium",
  azimuth: num("az", 215),
  elevation: num("el", 38),
  sunSpeed: num("speed", 0), // degrees of azimuth per second
  animate: q.get("animate") !== "0",
};

// Receiver experiments for profiling, e.g. ?rx=onetap. Each rewrites the
// receiver WGSL before Babylon compiles it.
const RECEIVER_VARIANTS: Record<string, [RegExp | string, string][]> = {
  // One texel, no PCF: the floor cost of finding the page.
  onetap: [["if (all(local >= vec2i(0))", "return select(0.0, 1.0, z <= textureLoad(psPool, vec2i(0), 0)); if (all(local >= vec2i(0))"]],
  // One bilinear tap (2x2 texels) instead of 3x3 (4x4 texels).
  bilinear: [[/var j = 0; j < 4;/g, "var j = 1; j < 3;"], [/var i = 0; i < 4;/g, "var i = 1; i < 3;"]],
  // Skip the page-table read (wrong shadows; cost probe only).
  nolookup: [["let phys1 = psLookup(level, page);", "let phys1 = 1u;"]],
};
const rx = q.get("rx");
if (rx && RECEIVER_VARIANTS[rx]) {
  (globalThis as { __psReceiver?: (s: string) => string }).__psReceiver = (src) =>
    RECEIVER_VARIANTS[rx].reduce((s, [from, to]) => s.replace(from, to), src);
}

async function main() {
  const canvas = document.getElementById("view") as HTMLCanvasElement;
  if (!navigator.gpu) {
    document.getElementById("hud")!.textContent = "WebGPU is not available in this browser.";
    return;
  }
  const engine = new WebGPUEngine(canvas, { antialias: true, enableAllFeatures: true, setMaximumLimits: true });
  await engine.initAsync();
  engine.enableGPUTimingMeasurements = true;
  const scene = new Scene(engine);
  scene.clearColor = new Color4(0.62, 0.76, 0.92, 1);
  scene.ambientColor = new Color3(0.3, 0.3, 0.3);
  scene.fogMode = Scene.FOGMODE_EXP2;
  scene.fogDensity = 0.0022;
  scene.fogColor = new Color3(0.66, 0.78, 0.92);

  const camPos = (q.get("cam") ?? "-58,14,-40,-18,2,8").split(",").map(Number);
  const camera = new UniversalCamera("cam", new Vector3(camPos[0], camPos[1], camPos[2]), scene);
  camera.setTarget(new Vector3(camPos[3], camPos[4], camPos[5]));
  camera.fov = 0.9;
  camera.minZ = 0.1;
  camera.maxZ = 800;
  camera.speed = 0.6;
  camera.keysUp.push(87);
  camera.keysDown.push(83);
  camera.keysLeft.push(65);
  camera.keysRight.push(68);
  camera.attachControl(canvas, true);

  const sun = new DirectionalLight("sun", new Vector3(0, -1, 0), scene);
  sun.intensity = 1.35;
  sun.diffuse = new Color3(1, 0.96, 0.88);
  sun.specular = new Color3(0.5, 0.48, 0.44);
  const sky = new HemisphericLight("sky", new Vector3(0, 1, 0), scene);
  sky.intensity = 0.5;
  sky.diffuse = new Color3(0.72, 0.8, 1);
  sky.groundColor = new Color3(0.32, 0.3, 0.26);
  const setSun = () => {
    const az = (state.azimuth * Math.PI) / 180;
    const el = (state.elevation * Math.PI) / 180;
    sun.direction = new Vector3(-Math.cos(el) * Math.sin(az), -Math.sin(el), -Math.cos(el) * Math.cos(az));
    sun.position = sun.direction.scale(-200);
  };
  // ?sweep=az|el|tod (see sweep.ts): the Ephemeris B0 sun sweeps. Replaces ?speed=.
  const sweep = sweepFromQuery(q, state.azimuth, state.elevation);
  if (sweep) {
    const s0 = sweep.at(0);
    state.azimuth = s0.az;
    state.elevation = s0.el;
  }
  setSun();

  const treeCount = num("trees", 1400);
  const world = buildWorld(scene, treeCount);
  // ?sea=1: a receiver-only sea far past the scene bounds, as World's water is.
  // No caster can shadow it out there, so marking should request no pages for it.
  if (q.get("sea") === "1") {
    const sea = MeshBuilder.CreateGround("sea", { width: 1600, height: 1600 }, scene);
    sea.position.y = -1;
    const seaMat = new StandardMaterial("sea", scene);
    seaMat.diffuseColor = new Color3(0.2, 0.35, 0.5);
    sea.material = seaMat;
    sea.receiveShadows = true;
    world.materials.push(seaMat);
  }

  // ?skinned=N: N procedural skinned characters walking a loop (skinned casters).
  // ?skinT=<seconds> freezes their pose at that time, for repeatable shots;
  // ?skin8=1 spreads their weights over 8 influences (same pose).
  const skinned = buildCharacters(scene, num("skinned", 0), world.heightAt, q.get("skin8") === "1");
  if (skinned.characters.length) world.materials.push(skinned.material);
  // ?bonetex=0: bone matrices in uniforms instead of Babylon's default texture.
  if (q.get("bonetex") === "0") for (const c of skinned.characters) c.mesh.skeleton!.useTextureToStoreBoneMatrices = false;
  const skinT = q.has("skinT") ? num("skinT", 0) : null;
  for (const c of skinned.characters) c.update(skinT ?? 0);

  // Depth prepass experiment. Babylon's needDepthPrePass draws the mesh first
  // with a shader variant that exits right after the alpha test, then the
  // colour pass shades only the surviving front-most texels. On the leaves
  // (one thin-instanced mesh) that is ONE extra draw that removes leaf overdraw.
  const prepass = q.get("prepass");
  // ?prepassfix=0 reproduces the Babylon bug the fix works around.
  if (prepass && q.get("prepassfix") !== "0") for (const m of world.materials) new DepthPrePassAlphaTestFix(m);
  if (prepass === "leaves") world.leaves.material!.needDepthPrePass = true;
  if (prepass === "all") for (const m of world.materials) m.needDepthPrePass = true;

  // ---- Sundial ----------------------------------------------------------------
  const sundial = new SundialBabylon(scene, sun, {
    sceneMin: [-SIM / 2, -8, -SIM / 2],
    sceneMax: [SIM / 2, 40, SIM / 2],
    levels: 7,
    pagesPerSide: 16,
    pageSize: 128,
    poolSize: 4096,
    finestPageWorldSize: 1,
    renderBudget: num("budget", 96),
    // ?cache=0: no static cache (one pool; movers re-render the pages they cross).
    staticCache: q.get("cache") !== "0",
    dynamicBudget: num("dynBudget", 64),
    clipDistances: q.get("clip") !== "0",
    // ?prebuild=N&blend=M (Ephemeris E1): prebuild each level's next light basis
    // over N frames before its crossing, then blend from the old map over M.
    // ?prebuildSlots=1|level (one shared staging map, or one per level), ?prebuildMin=2.
    prebuildSlots: num("prebuild", 0) > 0 ? (q.get("prebuildSlots") === "level" ? 7 : num("prebuildSlots", 1)) : 0,
  });
  // The lab reports GPU pass times, so it profiles by default (the library does
  // not). ?profile=0 measures what running without timestamps saves.
  sundial.core.profiling = q.get("profile") !== "0";
  sundial.setAlphaMask(0, world.leafMask, 0.5);
  sundial.addCaster(world.terrain);
  sundial.addCaster(world.trunks);
  sundial.addCaster(world.leaves, { alphaLayer: 0, alphaCutoff: 0.5 });
  for (const p of world.prims) sundial.addCaster(p);
  // ?movers=N: N more avatars walking loops through the forest, for the
  // static cache's A/B (each one crosses pages full of alpha-tested trees).
  const extraMovers = Math.max(0, Math.floor(num("movers", 0)));
  if (extraMovers > 0) {
    const walkerMat = new StandardMaterial("walker", scene);
    walkerMat.diffuseColor = new Color3(0.8, 0.3, 0.2);
    world.materials.push(walkerMat);
    let seed = 99;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    for (let i = 0; i < extraMovers; i++) {
      const walker = MeshBuilder.CreateCapsule(`walker${i}`, { height: 1.8, radius: 0.32 }, scene);
      walker.material = walkerMat;
      walker.receiveShadows = true;
      // Loops of 6..16 m radius, centred in the forest east of the village.
      const cx = 40 + rnd() * 70;
      const cz = -80 + rnd() * 70;
      const rad = 6 + rnd() * 10;
      const speed = (0.3 + rnd() * 0.5) * (rnd() < 0.5 ? -1 : 1);
      const phase = rnd() * Math.PI * 2;
      world.movers.push({
        mesh: walker,
        update(t) {
          const a = phase + (t * speed * 4) / rad;
          const x = cx + Math.cos(a) * rad;
          const z = cz + Math.sin(a) * rad;
          walker.position.set(x, world.heightAt(x, z) + 0.9, z);
        },
      });
    }
  }
  // ?t=seconds starts the movers' clock there; ?stopAt=seconds freezes it
  // there. Moving from 0 to stopAt must end on the same image as ?t=stopAt
  // with animate=0: nothing left behind where the movers were.
  const startT = num("t", 0);
  const stopAt = num("stopAt", Infinity);
  for (const m of world.movers) {
    m.update(startT);
    sundial.addCaster(m.mesh, { dynamic: true });
  }
  for (const c of skinned.characters) sundial.addCaster(c.mesh, { dynamic: true });
  // ?thinmover=1: a dynamic THIN-INSTANCED caster (four pillars, the third
  // bobbing), the case review F2 found unsupported.
  let thinMover: { mesh: Mesh; group: unknown } | null = null;
  if (q.get("thinmover") === "1") {
    const pillar = MeshBuilder.CreateBox("thinPillars", { width: 1, height: 6, depth: 1 }, scene);
    const mats = new Float32Array(4 * 16);
    for (let i = 0; i < 4; i++) mats.set(Matrix.Translation(-30 + i * 4, world.heightAt(-30 + i * 4, -8) + 3, -8).m, i * 16);
    pillar.thinInstanceSetBuffer("matrix", mats, 16, false);
    pillar.receiveShadows = true;
    const group = sundial.addCaster(pillar, { dynamic: true, capacity: 6 });
    thinMover = { mesh: pillar, group };
    scene.onBeforeRenderObservable.add(() => {
      const t = performance.now() / 1000;
      mats.set(Matrix.Translation(-22, world.heightAt(-22, -8) + 3 + Math.sin(t * 2) * 2.5, -8).m, 2 * 16);
      pillar.thinInstanceBufferUpdated("matrix");
    });
    scene.onBeforeRenderObservable.makeObserverTopPriority(scene.onBeforeRenderObservable.observers[scene.onBeforeRenderObservable.observers.length - 1]);
  }
  sundial.addReceivers(world.materials);
  sundial.core.tuning.debugMode = q.get("debug") === "1" ? 1 : 0;
  sundial.core.tuning.lodBias = num("lodBias", 0);
  sundial.core.tuning.prebuildFrames = num("prebuild", 0);
  sundial.core.tuning.blendFrames = num("blend", 0);
  sundial.core.tuning.prebuildMin = num("prebuildMin", 2);
  if (sweep && sundial.core.tuning.prebuildFrames > 0) {
    // The sweep is the sun's known path: k frames ahead at this frame's step.
    // On the wall clock, the frame time is smoothed and clamped: one hitch
    // frame must not make a far crossing look a few frames away.
    const fixed = sweep.opts.fixedDt;
    let dtAvg = 1 / 60;
    let lastT = sweep.t;
    sundial.sunAhead = (k) => {
      if (fixed === null && sweep.t !== lastT) {
        dtAvg += 0.1 * (Math.min(1 / 20, Math.max(1 / 480, sweep.t - lastT)) - dtAvg);
        lastT = sweep.t;
      }
      const a = sweep.at(sweep.t + k * (fixed ?? dtAvg));
      return sunDir(a.az, a.el);
    };
  }
  // ?minmax=0: full PCF everywhere, no min/max atlas (A/B for the early-out).
  sundial.core.tuning.minMaxEarlyOut = q.get("minmax") !== "0";
  sundial.core.markStride = num("stride", 2);
  sundial.core.markRotate = q.get("rotate") === "1";
  // ?hud=1: a second, HUD-style camera rendered after the world camera, as in
  // World (HUDSystem pushes hudCamera onto activeCameras, and the scene clears
  // depth and stencil automatically). Marking must keep reading WORLD depth.
  if (q.get("hud") === "1") {
    scene.autoClearDepthAndStencil = true;
    const hudCam = new FreeCamera("hudCamera", new Vector3(0, 0, -5), scene);
    hudCam.mode = FreeCamera.ORTHOGRAPHIC_CAMERA;
    hudCam.orthoLeft = -2; hudCam.orthoRight = 2; hudCam.orthoTop = 1.2; hudCam.orthoBottom = -1.2;
    hudCam.layerMask = 0x10000000; // a bit no world mesh carries (Babylon's default mask is 0x0FFFFFFF)
    const badge = MeshBuilder.CreatePlane("hudBadge", { size: 0.3 }, scene);
    badge.position.set(1.6, 0.9, 0);
    badge.layerMask = 0x10000000;
    scene.activeCameras = [camera, hudCam];
  }
  sundial.start();

  // ---- CSM, configured like ShadowDirector's tiers ------------------------------
  let csm: CascadedShadowGenerator | null = null;
  const casters: Mesh[] = [world.terrain, world.trunks, world.leaves, ...world.prims, ...world.movers.map((m) => m.mesh), ...skinned.characters.map((c) => c.mesh)];
  const makeCsm = () => {
    const high = state.tier === "high";
    const g = new CascadedShadowGenerator(high ? 4096 : 2048, sun);
    g.numCascades = high ? 4 : 3;
    g.shadowMaxZ = high ? 300 : 200;
    g.stabilizeCascades = true;
    g.lambda = 0.8;
    g.bias = 0.005;
    g.normalBias = 0.03;
    g.usePercentageCloserFiltering = true;
    g.filteringQuality = CascadedShadowGenerator.QUALITY_MEDIUM;
    for (const c of casters) g.addShadowCaster(c, false);
    return g;
  };

  const setMode = (mode: Mode) => {
    state.mode = mode;
    if (csm && mode !== "csm") {
      csm.dispose();
      csm = null;
    }
    if (mode === "csm" && !csm) csm = makeCsm();
    sundial.setEnabled(mode === "sundial");
    document.querySelectorAll<HTMLButtonElement>("[data-mode]").forEach((b) => {
      b.classList.toggle("on", b.dataset.mode === mode);
    });
  };

  // ---- UI -----------------------------------------------------------------------
  const bind = (id: string, apply: (v: number) => void) => {
    const el = document.getElementById(id) as HTMLInputElement;
    el.addEventListener("input", () => apply(Number(el.value)));
    return el;
  };
  bind("el", (v) => { state.elevation = v; }).value = String(state.elevation);
  bind("az", (v) => { state.azimuth = v; }).value = String(state.azimuth);
  bind("speed", (v) => { state.sunSpeed = v; }).value = String(state.sunSpeed);
  bind("band", (v) => { sundial.core.tuning.bandDegrees = v; }).value = String(sundial.core.tuning.bandDegrees);
  bind("lod", (v) => { sundial.core.tuning.lodBias = v; }).value = String(sundial.core.tuning.lodBias);
  (document.getElementById("debug") as HTMLInputElement).checked = sundial.core.tuning.debugMode === 1;
  document.getElementById("debug")!.addEventListener("change", (e) => {
    sundial.core.tuning.debugMode = (e.target as HTMLInputElement).checked ? 1 : 0;
  });
  document.querySelectorAll<HTMLButtonElement>("[data-mode]").forEach((b) =>
    b.addEventListener("click", () => setMode(b.dataset.mode as Mode)),
  );
  document.querySelectorAll<HTMLButtonElement>("[data-tier]").forEach((b) =>
    b.addEventListener("click", () => {
      state.tier = b.dataset.tier!;
      if (csm) {
        csm.dispose();
        csm = makeCsm();
      }
    }),
  );
  setMode(state.mode);

  const walkSpeed = num("walk", 0);
  let walkT = 0;
  const walkStart = camera.position.clone();
  const walkDir = camera.getTarget().subtract(camera.position);
  walkDir.y = 0;
  walkDir.normalize();
  const hud = document.getElementById("stats")!;
  let frameMs = 16;
  let t = startT;
  let frameStart = 0;
  // ?capture=1 (Ephemeris E0b, see capture.ts): needs ?sweep=el&sweepDt=.
  let capture: CaptureRun | null = null;
  if (q.get("capture") === "1" && sweep) {
    const internals = sundial as unknown as {
      depthOf: (c: typeof camera) => GPUTexture | undefined;
      frameInput: { pixelWorldSizeAt1m: number };
    };
    // The world camera's depth (as the adapter marks from) and its clip-to-world
    // matrix. Camera and scene are static during a capture, so the depth read
    // after any rendered frame is the same.
    const inv = new Matrix();
    capture = new CaptureRun(
      {
        core: sundial.core,
        sweep,
        depth: () => {
          const texture = sundial.core.frameNumber > 30 ? internals.depthOf(camera) : undefined;
          if (!texture) return null;
          camera.getTransformationMatrix().invertToRef(inv);
          return { texture, invViewProj: new Float32Array(inv.m) };
        },
        device: (engine as unknown as { _device: GPUDevice })._device,
        eye: () => [camera.globalPosition.x, camera.globalPosition.y, camera.globalPosition.z],
        pixelWorldSizeAt1m: () => internals.frameInput.pixelWorldSizeAt1m,
        view: () => ({
          cam: q.get("cam"),
          position: camera.globalPosition.asArray(),
          target: camera.getTarget().asArray(),
          fov: camera.fov,
          width: engine.getRenderWidth(),
          height: engine.getRenderHeight(),
        }),
        query: location.search,
      },
      q,
    );
    scene.onAfterRenderObservable.add(() => capture!.afterRender());
  }
  scene.onBeforeRenderObservable.add(() => {
    frameStart = performance.now();
    const dt = engine.getDeltaTime() / 1000;
    frameMs = frameMs * 0.95 + engine.getDeltaTime() * 0.05;
    if (state.animate) t = Math.min(stopAt, t + dt);
    for (const m of world.movers) m.update(t);
    for (const c of skinned.characters) c.update(skinT ?? t);
    if (walkSpeed > 0) {
      // Walk back and forth along a 120 m line through the forest.
      walkT += dt * walkSpeed;
      const phase = (walkT % 240) < 120 ? walkT % 120 : 120 - (walkT % 120);
      const along = walkDir.scale(phase - 60);
      camera.position.copyFrom(walkStart.add(along));
      camera.setTarget(camera.position.add(walkDir.scale(10)).add(new Vector3(0, -2, 0)));
    }
    if (sweep) {
      capture?.beforeStep();
      const s = sweep.step();
      state.azimuth = s.az;
      state.elevation = s.el;
    } else state.azimuth = (state.azimuth + state.sunSpeed * dt + 360) % 360;
    setSun();
  });
  // Sundial's own observer was added in start(); movers and sun are updated first
  // because this observer is inserted at the front.
  const obs = scene.onBeforeRenderObservable;
  obs.makeObserverTopPriority(obs.observers[obs.observers.length - 1]);

  const summary = sundial.core.contentSummary;
  setInterval(() => {
    const s = sundial.core.stats;
    const csmNs = (csm?.getShadowMap()?.renderTarget as unknown as { gpuTimeInFrame?: { counter: { lastSecAverage: number } } })
      ?.gpuTimeInFrame?.counter.lastSecAverage;
    const lines = [
      `mode          ${state.mode}${state.mode === "csm" ? ` (${state.tier})` : ""}`,
      `frame         ${frameMs.toFixed(2)} ms  (${(1000 / frameMs).toFixed(0)} fps)`,
      `sun           az ${state.azimuth.toFixed(2)}°  el ${state.elevation.toFixed(1)}°`,
      ``,
    ];
    if (state.mode === "sundial") {
      lines.push(
        `mark GPU      ${s.gpuMarkMs?.toFixed(3) ?? "n/a"} ms (incl. depth wait)`,
        `paging GPU    ${s.gpuComputeMs?.toFixed(3) ?? "n/a"} ms`,
        `raster GPU    ${s.gpuRasterMs?.toFixed(3) ?? "n/a"} ms`,
        `pages         ${s.requestedPages} wanted · ${s.residentPages} resident / ${sundial.core.pageCount}`,
        `this frame    ${s.renderedPages} drawn · ${s.deferredPages} deferred · ${s.allocationFailures} alloc fails`,
        `static cache  ${sundial.core.staticCache ? `${s.dynamicPages} dynamic · ${s.dynamicDeferred} deferred · ${s.compositedPages} composited` : "off"}`,
        `pairs         ${s.opaquePairs} opaque · ${s.alphaPairs} alpha · ${s.dynamicPairs} dynamic`,
        `level refresh ${s.levelRefreshes} (last L${s.lastRefreshedLevel})`,
        `clip distances ${sundial.core.useClipDistances ? "yes" : "no (discard)"}`,
      );
    } else if (state.mode === "csm") {
      lines.push(`shadow GPU    ${csmNs !== undefined ? (csmNs / 1e6).toFixed(3) + " ms" : "n/a"}`);
    }
    lines.push(
      ``,
      `content       ${summary.triangles.toLocaleString()} tris · ${summary.instances} instances`,
      `              ${summary.clusters} clusters · ${summary.clusterInstances.toLocaleString()} cluster instances`,
    );
    hud.textContent = lines.join("\n");
  }, 250);

  // Benchmark: sample every frame for `ms`, report medians and p95.
  const samples: { frame: number[]; mark: number[]; paging: number[]; raster: number[]; rendered: number[]; dynamic: number[]; csm: number[] } = { frame: [], mark: [], paging: [], raster: [], rendered: [], dynamic: [], csm: [] };
  let sampling = false;
  let lastStatsFrame = -1;
  scene.onAfterRenderObservable.add(() => {
    if (!sampling) return;
    samples.frame.push(engine.getDeltaTime());
    const s = sundial.core.stats;
    if (state.mode === "sundial" && s.frame !== lastStatsFrame && s.gpuComputeMs !== null) {
      lastStatsFrame = s.frame;
      samples.mark.push(s.gpuMarkMs ?? 0);
      samples.paging.push(s.gpuComputeMs);
      samples.raster.push(s.gpuRasterMs ?? 0);
      samples.rendered.push(s.renderedPages);
      samples.dynamic.push(s.dynamicPages);
    }
    const ns = (csm?.getShadowMap()?.renderTarget as unknown as { gpuTimeInFrame?: { counter: { current: number } } })
      ?.gpuTimeInFrame?.counter.current;
    if (state.mode === "csm" && ns) samples.csm.push(ns / 1e6);
  });
  const stat = (a: number[]) => {
    if (!a.length) return null;
    const b = [...a].sort((x, y) => x - y);
    return { median: b[Math.floor(b.length / 2)], p95: b[Math.floor(b.length * 0.95)], n: b.length };
  };
  const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  const bench = async (ms: number) => {
    for (const k of Object.keys(samples) as (keyof typeof samples)[]) samples[k] = [];
    sampling = true;
    const t0 = performance.now();
    await new Promise((r) => setTimeout(r, ms));
    sampling = false;
    // Throughput, not per-frame deltas: with vsync off, deltas are bimodal.
    const frameMs = (performance.now() - t0) / Math.max(1, samples.frame.length);
    const st = sundial.core.stats;
    const snapshot = {
      size: `${engine.getRenderWidth()}x${engine.getRenderHeight()}`,
      dpr: devicePixelRatio,
      requested: st.requestedPages,
      resident: st.residentPages,
      activeMeshes: scene.getActiveMeshes().length,
      effects: Object.keys((engine as unknown as { _compiledEffects: object })._compiledEffects ?? {}).length,
      samples: samples.frame.length,
    };
    return { snapshot, frame: { median: frameMs, p95: frameMs, n: samples.frame.length }, mark: stat(samples.mark), paging: stat(samples.paging), raster: stat(samples.raster), rendered: stat(samples.rendered), dynamic: stat(samples.dynamic), renderedMean: mean(samples.rendered), dynamicMean: mean(samples.dynamic), rasterMean: mean(samples.raster), rasterMax: samples.raster.length ? Math.max(...samples.raster) : null, csmShadow: stat(samples.csm) };
  };

  // Sweep benchmark (Ephemeris B0): start the sweep, record every frame for
  // `ms`, read everything back once at the end. Per frame: the frame's start
  // time (frameMs[i] = start[i + 1] - start[i]), the sun, and the core's trace
  // (refreshes, backlog, page counters). With profiling on, GPU pass times
  // are joined by the core frame they were read back from.
  const TRACE_CAP = sweep ? 1 << 16 : 0;
  const tr = {
    on: false,
    n: 0,
    start: new Float64Array(TRACE_CAP),
    az: new Float32Array(TRACE_CAP),
    el: new Float32Array(TRACE_CAP),
    coreFrame: new Uint32Array(TRACE_CAP),
    gpu: new Map<number, [number, number, number]>(),
    lastStats: -1,
  };
  // The core trace has the same capacity and also keeps the FIRST frames, so
  // both stop together and the join by core frame stays complete.
  if (sweep) scene.onAfterRenderObservable.add(() => {
    if (!tr.on || tr.n >= TRACE_CAP) return;
    const i = tr.n++;
    tr.start[i] = frameStart;
    tr.az[i] = state.azimuth;
    tr.el[i] = state.elevation;
    tr.coreFrame[i] = sundial.core.frameNumber;
    const s = sundial.core.stats;
    if (s.frame !== tr.lastStats && s.gpuRasterMs !== null) {
      tr.lastStats = s.frame;
      tr.gpu.set(s.frame, [s.gpuMarkMs ?? 0, s.gpuComputeMs ?? 0, s.gpuRasterMs]);
    }
  });
  // GPU time per frame (see frameTimer.ts): bracket each traced frame with
  // timestamps, the begin before Sundial's update (this observer runs first).
  // Only with ?sweep=: the default demo adds no observers and no GPU objects.
  const timer = sweep ? new GpuFrameTimer((engine as unknown as { _device: GPUDevice })._device, TRACE_CAP) : null;
  if (timer) {
    scene.onBeforeRenderObservable.add(() => {
      if (tr.on && tr.n < TRACE_CAP) timer.begin(tr.n);
    });
    obs.makeObserverTopPriority(obs.observers[obs.observers.length - 1]);
    engine.onEndFrameObservable.add(() => {
      if (tr.n > 0) timer.end(tr.n - 1);
    });
  }
  const sweepBench = async (ms: number) => {
    if (!sweep || !timer) throw new Error("sweepBench needs ?sweep=");
    tr.n = 0;
    tr.gpu.clear();
    tr.lastStats = -1;
    sundial.core.startTrace(TRACE_CAP);
    timer.start();
    sweep.start();
    tr.on = true;
    await new Promise((r) => setTimeout(r, ms));
    tr.on = false;
    const core = await sundial.core.stopTrace();
    const n = Math.max(0, tr.n - 1); // the last frame has no end time
    const gpuTimes = await timer.stop(n);
    const byFrame = new Map<number, number>();
    if (core) for (let k = 0; k < core.frames; k++) byFrame.set(core.frame[k], k);
    const col = <T extends ArrayLike<number>>(a: T | undefined, fill = -1) =>
      Array.from({ length: n }, (_, i) => {
        const k = byFrame.get(tr.coreFrame[i]);
        return a && k !== undefined ? a[k] : fill;
      });
    const gpu = (j: number) => Array.from({ length: n }, (_, i) => tr.gpu.get(tr.coreFrame[i])?.[j] ?? null);
    return {
      kind: sweep.opts.kind,
      degPerSec: sweep.opts.degPerSec,
      fixedDt: sweep.opts.fixedDt,
      durationMs: n ? tr.start[n] - tr.start[0] : 0,
      frames: n,
      levels: sundial.core.levelCount,
      bandDegrees: sundial.core.tuning.bandDegrees,
      profiling: sundial.core.profiling,
      size: `${engine.getRenderWidth()}x${engine.getRenderHeight()}`,
      frameMs: Array.from({ length: n }, (_, i) => tr.start[i + 1] - tr.start[i]),
      // GPU clock (frameTimer.ts): the frame's span, and the end-to-end interval.
      gpuSpanMs: gpuTimes?.spanMs ?? null,
      gpuFrameMs: gpuTimes?.intervalMs ?? null,
      sunAz: Array.from(tr.az.subarray(0, n)),
      sunEl: Array.from(tr.el.subarray(0, n)),
      coreFrame: Array.from(tr.coreFrame.subarray(0, n)),
      levelRefreshed: col(core?.levelRefreshed, -2), // -2: no core record for this frame
      refreshDrift: col(core?.refreshDrift, NaN).map((x) => (Number.isFinite(x) ? x : null)),
      backlog: col(core?.backlog, 0),
      requested: col(core?.requested),
      allocated: col(core?.allocated),
      rendered: col(core?.rendered),
      deferred: col(core?.deferred),
      dynamicPages: col(core?.dynamicPages),
      // Prebuild (?prebuild=): staging pages rendered; per-level bitmasks; the blend frame.
      prebuild: sundial.core.tuning.prebuildFrames > 0
        ? {
            frames: sundial.core.tuning.prebuildFrames,
            blend: sundial.core.tuning.blendFrames,
            min: sundial.core.tuning.prebuildMin,
            slots: sundial.core.stagingCount,
          }
        : null,
      staged: col(core?.staged, 0),
      prebuildLevels: col(core?.prebuildLevels, 0),
      swapLevels: col(core?.swapLevels, 0),
      blendLevels: col(core?.blendLevels, 0),
      prebuildFallback: col(core?.prebuildFallback, 0),
      blendFrame: col(core?.blendFrame, -1),
      gpuMarkMs: sundial.core.profiling ? gpu(0) : null,
      gpuComputeMs: sundial.core.profiling ? gpu(1) : null,
      gpuRasterMs: sundial.core.profiling ? gpu(2) : null,
    };
  };

  (window as unknown as Record<string, unknown>).sundial = {
    bench,
    sweepBench,
    sweep,
    capture: () => capture,
    thinMover: () => thinMover, sundial, scene, engine, state, setMode, stats: () => sundial.core.stats };
  engine.runRenderLoop(() => scene.render());
  window.addEventListener("resize", () => engine.resize());
  (window as unknown as Record<string, unknown>).__ready = true;
}

main().catch((e) => {
  console.error(e);
  document.getElementById("hud")!.textContent = String(e?.stack ?? e);
});
