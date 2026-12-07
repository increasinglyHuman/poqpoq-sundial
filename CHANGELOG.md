# Changelog

All notable changes to `@poqpoq/sundial`. The project follows
[semantic versioning](https://semver.org/); while it is 0.x, a minor version
may change the API.

## Unreleased

### Core (prebuild, off by default)

- `prebuildSlots` (option), `Tuning.prebuildFrames` / `blendFrames` / `prebuildMin`, `FrameInput.sunAhead`:
  render a level's next light basis into a staging page table over the frames before its sun crossing,
  swap it in at the crossing, and optionally blend from the old map (Ephemeris E1). Without
  `prebuildSlots` there are no staging maps. `SundialBabylon.sunAhead` feeds the sun's known path.
- The trace records staged pages and per-level prebuild, swap, blend and fallback bitmasks.

### Lab

- `?prebuild=N&blend=M&prebuildSlots=1|level&prebuildMin=2`, fed by the sweep. `scripts/bench.mjs`: E1
  configs (`MODES=tod-r144+pb8b8`, `E1=1` for the grid) and per-level refresh p99, prebuilt vs not.

### Core (capture, read-only)

- `basisFor`, `predictRefresh`, `levelState`, `readPageTable`, `readPages`, `evaluateReceivers` (the
  receiver lookup at given points), `exportCasters`, `alphaMask`: what a capture of the shadow pages needs.
  None runs unless called.

### Lab

- `?capture=1` and `scripts/capture.mjs`: shadow-page captures (ephemeris-capture/1); `?elMin`/`?elMax`.

### Core

- `startTrace()` / `stopTrace()`: a per-frame record of sun level refreshes (level, drift, backlog) and
  page counters, copied on the GPU every frame and read back once. Off unless started; `frameNumber`.

### Lab

- Sun sweeps (`?sweep=az|el|tod`, `?rate=`, `?sweepDt=`) and `SWEEP=1` mode in `scripts/bench.mjs`:
  per-frame GPU frame time, p50/p99/max, refresh vs other frames, band crossings per level per minute.

### Babylon adapter

- `cpuAlphaCanvas` option (default false, as before): the alpha-mask canvas is created with
  `willReadFrequently`, so building an alpha layer never reads pixels back from the GPU. In Chrome that
  readback waits behind the GPU process's queue; on a scene load full of shader compiles one wait was
  2.75 s on the main thread (poqpoq World, 2026-12-05).

## 0.4.1 — 2026-10-24

### Babylon adapter

- A registered caster that has **lost its geometry** (disposed, or its vertex data released, as a
  host's batching can do mid-flight) is now dropped at the next rebuild with one `console.error`
  naming it, instead of throwing. The rebuild runs inside the scene's render observer, so the
  throw stopped the frame (poqpoq World, 2026-10-24). Registering the mesh again brings it back.
  `setCasters()` keeps its result aligned with the entries (an empty list for a dropped one).

## 0.4.0 — 2026-09-29

### three.js adapter

- `blendShadowMap` option: three's own shadow map for the sun is folded in with
  `min()`, for casters Sundial doesn't suit (e.g. many animated characters).
- `castersIn(root, filter?)` takes a filter.

### Docs and demo

- The README leads with both engines.
- A live three.js demo on GitHub Pages (`demo/`) and a minimal example
  (`examples/three-basic/`).

## 0.3.0 — 2026-09-28

### three.js adapter (new)

- `@poqpoq/sundial/three`: `SundialThree` for three r186 `WebGPURenderer`.
  The receiver is the sun's `light.shadow.shadowNode` (Sundial's own receiver
  WGSL, bound through three's binding system), so every node material lit by
  the sun receives, and three renders no shadow map of its own for it.
  Static, dynamic, `InstancedMesh`, alpha-tested (`map` / `alphaMap` at
  `alphaTest`) and skinned (`SkinnedMesh`) casters; antialias,
  `reversedDepthBuffer` and post-processing supported.
- Both engines are now optional peer dependencies.

### Core

- Reversed-Z page marking: `DepthInput.reversed` (also exported as a type).

## 0.2.0 — 2026-09-24

### Core

- **Static cache** (`staticCache`, default on): static casters render into a
  second pool that keeps each page's static-only depth. A moving dynamic
  caster no longer invalidates the pages it crosses: they are re-composed
  from that pool (a quad per page) and only the dynamic casters are redrawn,
  instead of every static caster on them. `dynamicBudget` (default 64) caps
  re-composed pages per frame. Costs a second pool texture (64 MiB at the
  defaults); `staticCache: false` keeps the single-pool behaviour.
- New stats: `dynamicPages`, `dynamicDeferred`, `compositedPages`,
  `dynamicPairs`; `contentSummary.dynamicClusterInstances`.
- Static invalidation regions are capped at 128 per frame with the cache (the
  dynamic regions take the other half); past that, boxes merge as before.
- **Skinned casters.** `addCaster(mesh, { dynamic: true })` on a mesh with a
  skeleton casts its current pose, skinned on the GPU in the caster vertex
  stage: up to 8 influences, 256 bones, both of Babylon's bone matrix
  storages. The shadow's bounds are derived each frame from per-bone
  radii, with no CPU skinning. Core: `GeometryInput.skin` and
  `PagedShadowCore.setSkinPose()`. With the static cache, an animating skinned
  caster re-composes the pages it crosses like any dynamic caster. Morph
  targets are not applied.

### Lab

- `?cache=0`, `?dynBudget=N`, `?movers=N` (walkers through the forest), and
  `?t=` / `?stopAt=` to start and freeze the movers' clock.
- `?skinned=N` procedural skinned characters (`?skinT` freezes the
  pose, `?skin8=1` uses 8 influences).

## 0.1.0 — 2026-09-23

First public release. Sundial has been poqpoq World's default shadow system
on WebGPU since 2026-09-22.

### Core (`@poqpoq/sundial`)

- Paged (virtual) shadow map for one directional light: a 7-level clipmap
  of 128² pages in one 4096² `depth32float` pool, with toroidal addressing.
- A GPU-driven frame from one ~1 KB upload: marking from camera depth, page
  management with LRU, cluster × page culling, and three indirect draws.
- Per-level sun bands: a moving sun re-renders one level at a time.
- Alpha-tested casters through coverage-preserving mask mips.
- Receivers: `textureLoad` only (no samplers, no writes), 3×3 bilinear PCF,
  and a per-page min/max early-out that skips PCF for 60–79% of fragments
  with identical output.
- Depth is clamped to the far plane, so receivers past the range read lit.

### Babylon.js adapter (`@poqpoq/sundial/babylon`)

- `SundialBabylon`: static, dynamic and thin-instanced casters; automatic
  alpha masks from materials; `setCasters` with a registration memo;
  `updateCasterMatrices` for moving static instances without a rebuild.
- Receivers for StandardMaterial and PBRMaterial (WGSL), attached
  automatically to materials created after `start()`; `doNotSerialize`, so
  `Material.clone()` works.
- Coexists with a Babylon `ShadowGenerator` on the same light (`min()` fold).
- `DepthPrePassAlphaTestFix`: a local fix for Babylon 9.17.1's alpha test in
  the depth pre-pass, until BabylonJS/Babylon.js#18936 ships.
- Peer dependency: `@babylonjs/core` `^9.17.1`.
