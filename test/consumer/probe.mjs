// Loads the consumer page on WebGL2 and WebGPU in real Chrome and asserts:
// the import never throws, isSupported() matches the backend, and on WebGPU
// pages are requested and resident with no allocation failures or errors.
// Starts and stops its own Vite dev server on port 5189 (or $CONSUMER_PORT).
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { createServer } from "vite";
import { readdirSync, existsSync } from "node:fs"; import { join } from "node:path";
const root = join(process.env.LOCALAPPDATA, "ms-playwright");
const dir = readdirSync(root).filter((d) => /^chromium-\d+$/.test(d)).sort().pop();
const exe = [join(root, dir, "chrome-win64", "chrome.exe"), join(root, dir, "chrome-win", "chrome.exe")].find(existsSync);
const server = await createServer({ root: import.meta.dirname, configFile: join(import.meta.dirname, "vite.config.js") });
await server.listen();
const b = await chromium.launch({ executablePath: exe, headless: false, args: ["--force_high_performance_gpu", "--enable-unsafe-webgpu"] });
let failed = false;
for (const engine of ["webgl2", "webgpu", "webgpu&pp=1", "webgpu&nofeat=1", "webgpu&pbr=1", "webgpu&csm=1"]) {
  const p = await b.newPage({ viewport: { width: 1200, height: 800 } });
  const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/404/.test(m.text())) errs.push(m.text().slice(0, 160)); });
  await p.goto(`http://localhost:${process.env.CONSUMER_PORT ?? 5189}/?engine=${engine}`);
  await p.waitForFunction(() => window.__ready === true, null, { timeout: 60000 });
  await p.waitForFunction(() => window.__result.done || !window.__result.supported || window.__result.error, null, { timeout: 30000 });
  await p.waitForTimeout(500);
  const res = await p.evaluate(() => { const r = window.__result; return { ...r, core: r.core ? (({ requestedPages, residentPages, allocationFailures, alphaPairs, opaquePairs }) => ({ requestedPages, residentPages, allocationFailures, alphaPairs, opaquePairs }))(r.core()) : undefined }; });
    const ok = res.imported && !res.error && errs.length === 0 &&
    (engine.startsWith("webgl2") ? res.supported === false : res.supported === true && res.core.requestedPages > 0 && res.core.allocationFailures === 0 &&
      // ground 32 + box 12 + the prim's 6 visible triangles (its hidden half must not cast) + leaf 2
      res.firstBuild.triangles === 52 && res.firstBuild.geometries === 4 &&
      res.rebuild?.cachedGeometries === 4 && res.rebuild.triangles === 52 && res.gpuErrors.length === 0 &&
      // readCoverage keeps texture-memory order: only the top-left quadrant is opaque
      res.orientation.topLeft === 255 && res.orientation.topRight === 0 && res.orientation.bottomLeft === 0 &&
      // the leaf's mask was read and it now casts through the alpha pipeline
      res.firstBuild.alphaClusters === 0 && res.rebuild.alphaClusters === 1 &&
      // darkness 1 hides every shadow, so the frame gets brighter. The render is deterministic: with
      // no shadow (the PBR case before the plugin-priority fix) the two frames are identical.
      res.lumaDark1 > res.lumaDark0 + 0.1 &&
      // a material made after start() picked up the receiver on its own
      res.late.plugin && res.late.enabled &&
      // a receiver clones without throwing, the clone receives, and serialization leaves the plugin out
      res.clone.ok && res.clone.plugin && res.clone.enabled && res.clone.serialized &&
      // disposed materials leave the receiver list, shared ones only by their own dispose, and those
      // who stay still follow setEnabled; a disposed instance keeps nobody
      res.arrive.listedWhileHere === 100 && res.arrive.leftOver === 0 && res.arrive.brief === 0 && res.arrive.moved && res.arrive.sharedListed === 1 &&
      res.arrive.otherListed === 1 && res.arrive.otherAfter === 0 && res.arrive.goneHosts === 0 &&
      res.arrive.stays.off === false && res.arrive.stays.on === true && res.disposedList === 0 &&
      // boxes that differ only by fractions of a unit are two geometries, not one
      res.distinct.added === 2 &&
      // a member hidden in the live buffer casts from instanceMatrices: its shadow darkens the frame
      res.instanceCanon < res.instanceLive - 0.1 &&
      // rebuilds re-render only what changed, and the picture stays right
      res.rebuildSame.reusedGeometry === true && res.rebuildSame.invalidated === 0 && res.rebuildSame.luma === res.lumaBase &&
      res.rebuildAdd.invalidated === 1 && res.rebuildAdd.luma < res.lumaBase - 0.05 &&
      res.rebuildRemove.invalidated === 1 && Math.abs(res.rebuildRemove.luma - res.lumaBase) < 0.02 &&
      // a moving dynamic caster's shadow follows it: moved by its parent, its own position, its thin buffer
      res.dynamicFollow.atA === "A" && res.dynamicFollow.viaParent === "B" && res.dynamicFollow.viaPosition === "A" &&
      res.dynamicFollow.thinA === "A" && res.dynamicFollow.thinB === "B" &&
      // the receiver's min/max early-out changes no pixel, off or back on
      res.minMax?.diffOff === 0 && res.minMax.diffBack === 0 &&
      // at most one internal (alpha-mask) rebuild before the host's first setCasters: one leaf texture
      res.rebuild.internalBuilds <= 1 &&
      // registration memo: unchanged meshes hit it; a mesh edited in place (same array +
      // updateVerticesData) misses it and casts its new, larger shadow; no memo hit was stale
      res.memo.sameArray && res.memo.unchangedHits === 5 && res.memo.unchangedMisses === 0 &&
      res.memo.editedHits === 4 && res.memo.editedMisses === 1 && res.memo.verifyFailures === 0 &&
      res.memo.lumaGrown < res.memo.lumaGhost - 0.05 &&
      // updateCasterMatrices moves one member's shadow with one box invalidated and no rebuild; an
      // internal rebuild keeps it moved; a count change or an unregistered mesh is refused
      res.moveApi.accepted && res.moveApi.calls.box === 1 && res.moveApi.calls.all === 0 && !res.moveApi.rebuilt &&
      res.moveApi.lumaMoved > res.moveApi.lumaPosts + 0.05 && res.moveApi.internalBuilds === 1 &&
      Math.abs(res.moveApi.lumaInternal - res.moveApi.lumaMoved) < 0.02 &&
      res.moveApi.refusedCount && res.moveApi.refusedUnregistered &&
      Math.abs(res.moveApi.lumaBack - res.moveApi.lumaPosts) < 0.02 &&
      // requests are per frame: empty sky requests fewer pages than the ground, and they come back
      res.requestedSky < res.requestedGround && res.requestedBack >= res.requestedGround - 2 &&
      // a receiver past the depth range, with no caster over it, is lit: darkness changes nothing there
      Math.abs(res.farReceiver.lit - res.farReceiver.shadowed) < 0.5 &&
      // after dispose, a second instance took over the same materials and is paging
      res.second.rebound && res.second.enabled && res.second.requested > 0 && res.second.luma1 > res.second.luma0 + 0.1 &&
      // fully faded shadows stop all GPU work, and come back unchanged on waking
      res.second.dormant && res.second.woke && Math.abs(res.second.lumaAwake - res.second.luma0) < 0.02 &&
      // an overflowing pair list re-renders the pages that lost casters instead of keeping them
      res.overflow.rendered > 0 && res.overflow.dropped > 0 &&
      // a second (Babylon) shadow on the same caster does not darken the overlap twice
      (!res.csm || (res.csm.babylonOnly < res.csm.noShadow - 0.1 &&
        Math.abs(res.csm.both - res.csm.sundialOnly) < 0.35 * (res.csm.noShadow - res.csm.sundialOnly))));
  failed ||= !ok;
  console.log(ok ? "PASS" : "FAIL", engine, JSON.stringify(res), errs.length ? "ERRORS: " + errs.join(" | ") : "");
  await p.close();
}
await b.close();
await server.close();
process.exit(failed ? 1 : 0);
