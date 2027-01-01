// Runs the adapter's own captureDepth() against a stand-in engine, and reads the depth picture back the way the marking
// shader does (core/kernels.ts): pixel -> clip space with row 0 at the top -> world. The point must come back as itself.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";
import { Matrix, Vector3 } from "@babylonjs/core/Maths/math.vector.js";

globalThis.GPUTextureUsage ??= { TEXTURE_BINDING: 4 };
let server, SundialBabylon;
before(async () => {
  server = await createServer({ configFile: false, logLevel: "error", appType: "custom", server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true } });
  ({ SundialBabylon } = await server.ssrLoadModule("/src/babylon/SundialBabylon.ts"));
});
after(() => server?.close());

const depthTexture = (usage = 4) => ({ format: "depth32float", usage });
const target = (texture, extra) => ({ _depthStencilTexture: { _hardwareTexture: { underlyingResource: texture } }, ...extra });
const viewProj = Matrix.LookAtLH(new Vector3(3, 9, -12), new Vector3(1, 2, 4), Vector3.Up()).multiply(Matrix.PerspectiveFovLH(0.9, 16 / 9, 0.1, 500));
// Off centre, near the bottom of the view.
const POINT = [2, 0.5, 1];

/** What the core is given for one picture, by either path. */
function capture({ postProcess, output, effects = true, midFrame }) {
  const canvasDepth = depthTexture();
  const engine = { _depthTexture: canvasDepth };
  const marked = [];
  if (midFrame) Object.assign(engine, { _renderEncoder: {}, _endCurrentRenderPass() {} });
  const camera = {
    outputRenderTarget: output ? { renderTarget: output } : null,
    _getFirstPostProcess: () => (postProcess ? { inputTexture: postProcess } : null),
    getTransformationMatrix: () => viewProj,
  };
  const sundial = Object.assign(Object.create(SundialBabylon.prototype), {
    enabled: true,
    scene: { postProcessesEnabled: effects, getEngine: () => engine },
    getCamera: () => camera,
    scratch: new Matrix(),
    snapshotStore: { texture: null, invViewProj: new Float32Array(16) },
    depthSnapshot: null,
    core: { markInto: (_encoder, d) => marked.push({ texture: d.texture, invViewProj: Float32Array.from(d.invViewProj) }) },
  });
  sundial.captureDepth(camera);
  assert.equal(marked.length, midFrame ? 1 : 0);
  return { depth: midFrame ? marked[0] : sundial.depthSnapshot, canvasDepth };
}

/** Where the marking shader puts POINT, when the engine drew it into an upright or an upside-down picture. */
function readBack(invViewProj, upsideDown) {
  const c = Vector3.TransformCoordinates(new Vector3(...POINT), viewProj);
  const v = upsideDown ? (1 + c.y) / 2 : (1 - c.y) / 2; // the row it was drawn in, 0 = top
  const ndc = [c.x, 1 - 2 * v, c.z, 1];
  const h = [0, 1, 2, 3].map((r) => ndc.reduce((sum, n, k) => sum + invViewProj[k * 4 + r] * n, 0));
  return h.slice(0, 3).map((n) => n / h[3]);
}

function comesBack(invViewProj, upsideDown) {
  const got = readBack(invViewProj, upsideDown);
  const off = Math.hypot(...got.map((n, i) => n - POINT[i]));
  assert.ok(off < 0.01, `the point came back ${off.toFixed(2)} m away, at ${got.map((n) => n.toFixed(2))}`);
}

for (const midFrame of [true, false]) {
  const path = midFrame ? "marked in the frame" : "kept for the next frame";

  test(`post-processes on: the upside-down depth is read right (${path})`, () => {
    const own = depthTexture();
    const { depth } = capture({ postProcess: target(own), midFrame });
    assert.equal(depth.texture, own);
    comesBack(depth.invViewProj, true);
  });

  test(`the camera's own output target is read right (${path})`, () => {
    const own = depthTexture();
    const { depth } = capture({ output: target(own), effects: false, midFrame });
    assert.equal(depth.texture, own);
    comesBack(depth.invViewProj, true);
  });

  test(`a target with the flip switched off stays as it was (${path})`, () => {
    const own = depthTexture();
    const { depth } = capture({ postProcess: target(own, { _disableEngineYFlip: true }), midFrame });
    assert.equal(depth.texture, own);
    comesBack(depth.invViewProj, false);
  });

  test(`post-processes off: the canvas depth stays as it was (${path})`, () => {
    const { depth, canvasDepth } = capture({ postProcess: target(depthTexture()), effects: false, midFrame });
    assert.equal(depth.texture, canvasDepth);
    comesBack(depth.invViewProj, false);
  });

  test(`no post-process at all: the canvas depth stays as it was (${path})`, () => {
    const { depth, canvasDepth } = capture({ midFrame });
    assert.equal(depth.texture, canvasDepth);
    comesBack(depth.invViewProj, false);
  });

  test(`a target whose depth can't be read falls back to the canvas depth, upright (${path})`, () => {
    const { depth, canvasDepth } = capture({ postProcess: target(depthTexture(0)), midFrame });
    assert.equal(depth.texture, canvasDepth);
    comesBack(depth.invViewProj, false);
  });
}
