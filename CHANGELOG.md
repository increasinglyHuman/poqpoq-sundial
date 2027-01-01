# Changelog

All notable changes to `@poqpoq/sundial`. The project follows
[semantic versioning](https://semver.org/); while it is 0.x, a minor version
may change the API.

## 0.1.3 (world-0.1 maintenance branch) — unreleased

### Babylon adapter

- Page marking reads the depth of a camera that renders through post-processes (or into its own target) the right
  way up. Babylon's WebGPU engine draws into targets upside down; marking took the picture as upright and ordered
  the pages of the mirrored half of the screen, so what was really in view often fell back to the coarsest level:
  blurred shadows, most of all looking down a slope, and sunlight leaking through walls. Cameras that draw straight to
  the canvas, and targets that opt out of the flip (`_disableEngineYFlip`), are unchanged.

## 0.1.2 (world-0.1 maintenance branch) — 2026-12-30

### Babylon adapter

- A receiver leaves `SundialBabylon` when its material is disposed. The list kept every material it ever met, about
  38 KB for each person who came and went in poqpoq World, and `addReceivers` searched all of it for each new one.
  A disposed instance now lists nobody.

## 0.1.1 (world-0.1 maintenance branch) — 2026-12-05

### Babylon adapter

- `cpuAlphaCanvas` option (default false, as before), cherry-picked from main (#43): the alpha-mask canvas is
  created with `willReadFrequently`, so building an alpha layer never reads pixels back from the GPU. In Chrome
  that readback waits behind the GPU process's queue; on a scene load full of shader compiles one wait was 2.75 s
  on the main thread (poqpoq World, 2026-12-05). This branch is 0.1.0 plus only this change, for World's pin.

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
