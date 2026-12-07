// Ephemeris E0b capture (ephemeris-capture/1): the shadow pages of levels
// L3–L6 just before a sun refresh, every frame of the redraw that follows,
// and once it has drained, plus the receivers and the exact casters. Off
// unless ?capture=1; needs ?sweep=el&sweepDt=<s>. Agreed spec:
// briefs/sundial-capture1-spec.md.
//
//   ?capLevels=3,4,5,6   levels to capture        ?capCap=5   refreshes per level
//   ?capPages=all|projected   pages per before/after capture (projected: the
//                        pages the receivers fall in, either basis, + a ring)
//   ?capStride=<px>      receiver grid stride in pixels (default: ~100k points)
//
// The sweep clock is held around every captured refresh, so the run is
// deterministic: hold at the old sun until all redraw has drained, capture
// "before", step once (the level refreshes), hold again and capture a
// "standin" every frame until the redraw drains, then capture "after".
// Files are POSTed to /__capture/<name>; scripts/capture.mjs writes them to
// disk (nothing leaves the machine). window.__captureDone is set at the end.

import { CASTER_RASTER, type PagedShadowCore, type Vec3 } from "../core/PagedShadowCore";
import type { SunSweep } from "./sweep";

type Basis = { dir: Vec3; right: Vec3; up: Vec3; zMin: number; zRange: number };
type FileEntry = { name: string; dtype: string; shape: number[]; role: string };
type Resident = { ax: number; ay: number; phys: number; index: number };

const QUIET_FRAMES = 3;
/** Half-width of the bracket around a level's band crossing, in degrees of sun travel. */
const EPS_DEG = 1e-4;
const DRAIN_TIMEOUT = 900;
const D = Math.PI / 180;

export interface CaptureHost {
  core: PagedShadowCore;
  sweep: SunSweep;
  /** Babylon's last camera depth and its clip-to-world matrix, or null. */
  depth: () => { texture: GPUTexture; invViewProj: Float32Array } | null;
  device: GPUDevice;
  eye: () => Vec3;
  pixelWorldSizeAt1m: () => number;
  view: () => Record<string, unknown>;
  query: string;
}

/** The demo's light direction for a sun at (az, el), as setSun() makes it. */
export function sunDir(azDeg: number, elDeg: number): Vec3 {
  const az = azDeg * D;
  const el = elDeg * D;
  return [-Math.cos(el) * Math.sin(az), -Math.sin(el), -Math.cos(el) * Math.cos(az)];
}

const unit = (v: Vec3): Vec3 => {
  const n = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / n, v[1] / n, v[2] / n];
};
const angleDeg = (a: Vec3, b: Vec3) => Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))) / D;

export class CaptureRun {
  private state: "start" | "run" | "holdBefore" | "busy" | "release" | "standin" | "finish" | "done" = "start";
  private readonly levels: number[];
  private readonly cap: number;
  private readonly pagesMode: "all" | "projected";
  private readonly seen: number[] = [];
  private readonly taken: number[] = [];
  private readonly counted: string[] = [];
  private readonly endT: number;
  private readonly files: FileEntry[] = [];
  private readonly captures: Record<string, unknown>[] = [];
  private readonly writes: Promise<unknown>[] = [];
  private receivers: Float32Array<ArrayBuffer> | null = null; // xyzw
  private normals: Float32Array<ArrayBuffer> | null = null; // xyzw
  private nReceivers = 0;
  private pending: { level: number; nextT: number; seq: number; before: Basis; nextDir: Vec3 } | null = null;
  private lastRefreshes = 0;
  private lastRefreshFrame = 0;
  private quiet: number[] = [];
  private lastStatsFrame = -1;
  private waited = 0;
  private id = 0;
  private refreshMismatch = 0;
  private holdNext = false;
  private readonly log: string[] = [];

  constructor(private readonly h: CaptureHost, q: URLSearchParams) {
    this.levels = (q.get("capLevels") ?? "3,4,5,6").split(",").map(Number).filter((l) => l >= 0 && l < h.core.levelCount);
    this.cap = Number(q.get("capCap") ?? 5);
    this.pagesMode = q.get("capPages") === "all" ? "all" : "projected";
    const o = h.sweep.opts;
    if (o.kind !== "el" || o.fixedDt === null) throw new Error("capture=1 needs sweep=el and sweepDt");
    const span = (o.elMax ?? 45) - (o.elMin ?? 5);
    this.endT = span / o.degPerSec; // one ascent, elMin -> elMax
    for (const l of this.levels) {
      this.seen[l] = 0;
      this.taken[l] = 0;
    }
    h.core.statsInterval = 1; // counters every frame: drain detection, not timing
    h.sweep.running = false; // hold the start pose until the receivers are in
    this.receiverStride = Number(q.get("capStride") ?? 0);
  }
  private receiverStride: number;

  // ---- frame hooks ------------------------------------------------------------

  private targetEl(k: number): number {
    const o = this.h.sweep.opts;
    const lo = o.elMin ?? 5;
    return lo + ((k + 0.5) * ((o.elMax ?? 45) - lo)) / this.cap;
  }

  /** Before the sweep steps (and before Sundial updates) this frame. */
  beforeStep(): void {
    const sw = this.h.sweep;
    if (this.holdNext) {
      sw.running = false;
      this.holdNext = false;
    }
    if (this.state === "run") {
      if (sw.t >= this.endT) {
        sw.running = false;
        this.state = "finish";
        void this.finish();
        return;
      }
      const nextT = sw.t + sw.opts.fixedDt!;
      const next = sw.at(nextT);
      const nextDir = sunDir(next.az, next.el);
      // A target level is due when its OWN drift reaches its band at the next
      // step. (Waiting until it wins the one refresh slot is too late at fast
      // rates: it is backlogged by then, and refreshes while we hold.) Holding
      // here drains the finer levels, so on release it wins the slot.
      let l = -1;
      const nd = Math.hypot(nextDir[0], nextDir[1], nextDir[2]);
      for (const c of this.levels) {
        const lv = this.h.core.levelState(c);
        const crossed = angleDeg(lv.dir, [nextDir[0] / nd, nextDir[1] / nd, nextDir[2] / nd]) >= lv.bandDegrees;
        const key = lv.dir.join(",");
        if (!crossed || this.counted[c] === key) continue;
        this.counted[c] = key; // one count per crossing: its basis changes when it refreshes
        this.seen[c]++;
        // Spread each level's captures over the pass: the k-th takes the first
        // crossing at or past its target elevation (a skipped one retries).
        if (l < 0 && this.taken[c] < this.cap && next.el >= this.targetEl(this.taken[c])) l = c;
      }
      if (l >= 0) {
        // Bracket the level's exact crossing: hold just before it (the finer
        // levels the sun passes on the way refresh and drain while we hold),
        // release just past it. The release then moves the sun ~2·EPS, so the
        // level, at ratio 1+, wins the refresh slot over finer levels whose
        // partial drift a whole step would have pushed past theirs.
        const before = this.h.core.levelState(l);
        const drift = (t: number) => {
          const a = sw.at(t);
          return angleDeg(before.dir, unit(sunDir(a.az, a.el))) - before.bandDegrees;
        };
        let lo = sw.t;
        let hi = nextT;
        for (let it = 0; it < 40; it++) {
          const mid = (lo + hi) / 2;
          if (drift(mid) < 0) lo = mid;
          else hi = mid;
        }
        const eps = EPS_DEG / sw.opts.degPerSec;
        const holdT = Math.max(sw.t, hi - eps);
        const releaseT = hi + eps;
        const rel = sw.at(releaseT);
        sw.t = holdT;
        sw.running = false;
        this.pending = { level: l, nextT: releaseT, seq: this.taken[l], before, nextDir: sunDir(rel.az, rel.el) };
        this.state = "holdBefore";
        this.quiet = [];
        this.waited = 0;
      } else sw.running = true;
    } else if (this.state === "release") {
      // Step exactly to nextT: step() adds fixedDt.
      sw.t = this.pending!.nextT - sw.opts.fixedDt!;
      sw.running = true;
      this.holdNext = true;
      this.state = "standin";
      this.quiet = [];
      this.waited = 0;
    }
  }

  /** After this frame rendered (its pool is what the receivers just read). */
  afterRender(): void {
    const core = this.h.core;
    const s = core.stats;
    if (s.levelRefreshes !== this.lastRefreshes) {
      this.lastRefreshes = s.levelRefreshes;
      this.lastRefreshFrame = core.frameNumber;
    }
    if (s.frame !== this.lastStatsFrame && s.frame > this.lastRefreshFrame) {
      this.lastStatsFrame = s.frame;
      this.quiet.push(s.renderedPages + s.deferredPages + s.allocations === 0 ? 1 : 0);
      if (this.quiet.length > QUIET_FRAMES) this.quiet.shift();
    }
    const drained = this.quiet.length === QUIET_FRAMES && this.quiet.every((x) => x === 1);
    this.waited++;

    switch (this.state) {
      case "start":
        if (this.h.depth()) {
          this.state = "busy";
          void this.begin().then(() => { this.state = "run"; this.h.sweep.running = true; });
        }
        break;
      case "holdBefore":
        if (drained || this.waited > DRAIN_TIMEOUT) {
          const p = this.pending!;
          if (core.predictRefresh(p.nextDir) !== p.level) {
            // Something else took the slot while we held: let it go.
            this.log.push(`frame ${core.frameNumber}: L${p.level} no longer next (L${core.predictRefresh(p.nextDir)} would refresh); skipped`);
            this.pending = null;
            this.state = "run";
            break;
          }
          this.state = "busy";
          void this.full("before", p.level, drained).then(() => { this.state = "release"; });
        }
        break;
      case "standin": {
        const p = this.pending!;
        if (this.waited === 1 && s.lastRefreshedLevel !== p.level) {
          this.refreshMismatch++;
          this.log.push(`frame ${core.frameNumber}: expected L${p.level} to refresh, got L${s.lastRefreshedLevel}`);
        }
        if (this.waited > 1 && (drained || this.waited > DRAIN_TIMEOUT)) {
          this.state = "busy";
          void this.full("after", p.level, drained).then(() => {
            this.taken[p.level]++;
            this.pending = null;
            this.state = "run";
          });
        } else this.standin(p.level);
        break;
      }
    }
  }

  // ---- captures -----------------------------------------------------------------

  /** Receivers from the camera depth (once: the camera is fixed), casters, mask. */
  private async begin(): Promise<void> {
    const pts = await this.receiversFromDepth();
    this.receivers = pts.points;
    this.normals = pts.normals;
    this.nReceivers = pts.count;
    const xyz = (a: Float32Array) => {
      const o = new Float32Array(this.nReceivers * 3);
      for (let k = 0; k < this.nReceivers; k++) for (let c = 0; c < 3; c++) o[k * 3 + c] = a[k * 4 + c];
      return o;
    };
    this.write("receivers.bin", xyz(this.receivers), "float32", [this.nReceivers, 3], "receivers");
    this.write("receiver_normals.bin", xyz(this.normals), "float32", [this.nReceivers, 3], "receiver_normals");
    const c = this.h.core.exportCasters();
    const v = c.positions.length / 3;
    const t = c.indices.length / 3;
    this.write("casters_pos.bin", c.positions, "float32", [v, 3], "casters_pos");
    this.write("casters_idx.bin", c.indices, "uint32", [t, 3], "casters_idx");
    this.write("casters_uv.bin", c.uvs, "float32", [v, 2], "casters_uv");
    this.write("casters_layer.bin", c.layer, "uint8", [t], "casters_layer");
    this.write("casters_dynamic.bin", c.dynamic, "uint8", [t], "casters_dynamic");
    this.casterInfo = { vertices: v, triangles: t, alphaTriangles: c.layer.filter((x) => x !== 255).length, dynamicTriangles: c.dynamic.filter((x) => x).length, skippedSkinned: c.skippedSkinned };
    const masks: Uint8Array[] = [];
    for (let l = 0; l < this.h.core.alphaLayerCount; l++) {
      const m = this.h.core.alphaMask(l);
      if (!m) break;
      masks.push(...m.mips);
      this.maskInfo = { size: m.size, mips: m.mips.length, cutoff: m.cutoff, layers: l + 1, v_down: true, address: "repeat", filter: "trilinear (linear min/mag/mip), hardware LOD", coverage_preserving_mips: true };
    }
    const all = new Uint8Array(masks.reduce((n, m) => n + m.length, 0));
    let o = 0;
    for (const m of masks) { all.set(m, o); o += m.length; }
    this.write("mask.bin", all, "uint8", [all.length], "mask");
  }
  private casterInfo: Record<string, number> = {};
  private maskInfo: Record<string, unknown> = {};

  /** A full capture (before or after): resident pages, table, receivers' lookup. */
  private async full(kind: "before" | "after", level: number, drained: boolean): Promise<void> {
    const core = this.h.core;
    const p = this.pending!;
    const id = this.id++;
    const lv = core.levelState(level);
    const sun = this.currentSun();
    const frame = core.frameNumber;
    // Submitted now, before the next update(): this frame's pool and table.
    const tableP = core.readPageTable();
    const evalP = core.evaluateReceivers(this.receivers!, this.normals!);
    const table = await tableP;
    const resident = this.resident(table, level, lv.windowOrigin);
    const other = kind === "before" ? core.basisFor(p.nextDir) : p.before;
    const keep = this.pagesMode === "all" ? resident : this.projected(resident, [lv, other], lv.pageWorld);
    keep.forEach((r, i) => (r.index = i));
    // Frames keep rendering while we await, but with the sun held and the
    // redraw drained they change no page, so the pool still holds this frame's
    // pages (when not drained, the timeout case, `drained` is false).
    const pages = await core.readPages(keep.map((r) => r.phys));
    const ev = await evalP;
    const pre = `c${String(id).padStart(4, "0")}_`;
    const n = core.pagesPerSide;
    this.write(`${pre}table.bin`, table.slice(level * n * n * 2, (level + 1) * n * n * 2), "uint32", [n, n, 2], "table");
    this.write(`${pre}pages.bin`, pages, "float32", [keep.length, core.pageSize, core.pageSize], "pages");
    // Each pages.bin row's table slot, so a projected subset maps back to the table.
    const wrap = (a: number) => ((a % n) + n) % n;
    const slots = Uint16Array.from(keep, (r) => wrap(r.ay) * n + wrap(r.ax));
    this.write(`${pre}page_slots.bin`, slots, "uint16", [keep.length], "page_slots");
    this.write(`${pre}level_used.bin`, ev.level, "uint8", [this.nReceivers], "level_used");
    this.write(`${pre}shadow.bin`, ev.shadow, "float32", [this.nReceivers], "shadow");
    const rec = this.record(id, kind, level, p.seq, lv, sun, drained, keep, resident.length);
    rec.frame = frame;
    this.captures.push(rec);
  }

  /** A stand-in frame: the receivers' lookup and the level's resident list. */
  private standin(level: number): void {
    const core = this.h.core;
    const id = this.id++;
    const lv = core.levelState(level);
    const sun = this.currentSun();
    const seq = this.pending!.seq;
    const frame = core.frameNumber;
    const tableP = core.readPageTable();
    const evalP = core.evaluateReceivers(this.receivers!, this.normals!);
    const done = Promise.all([tableP, evalP]).then(([table, ev]) => {
      const resident = this.resident(table, level, lv.windowOrigin);
      const pre = `c${String(id).padStart(4, "0")}_`;
      this.write(`${pre}level_used.bin`, ev.level, "uint8", [this.nReceivers], "level_used");
      this.write(`${pre}shadow.bin`, ev.shadow, "float32", [this.nReceivers], "shadow");
      const rec = this.record(id, "standin", level, seq, lv, sun, false, resident, resident.length);
      rec.frame = frame;
      this.captures.push(rec);
    });
    this.writes.push(done);
  }

  private record(id: number, kind: string, level: number, seq: number, lv: ReturnType<PagedShadowCore["levelState"]>, sun: { dir: Vec3; az: number; el: number }, drained: boolean, resident: Resident[], residentTotal: number) {
    const pw = lv.pageWorld;
    // World -> (page-space x, page-space y, depth 0..1), column-major.
    const m = [
      lv.right[0] / pw, lv.up[0] / pw, lv.dir[0] / lv.zRange, 0,
      lv.right[1] / pw, lv.up[1] / pw, lv.dir[1] / lv.zRange, 0,
      lv.right[2] / pw, lv.up[2] / pw, lv.dir[2] / lv.zRange, 0,
      0, 0, -lv.zMin / lv.zRange, 1,
    ];
    return {
      id, kind, level, refresh_seq: seq, frame: this.h.core.frameNumber, sweep_t: this.h.sweep.t,
      sun_dir: sun.dir, sun_az: sun.az, sun_el: sun.el,
      basis: { right: lv.right, up: lv.up, dir: lv.dir, zMin: lv.zMin, zRange: lv.zRange },
      light_view_proj: m, window_origin: lv.windowOrigin, page_world_m: pw, texel_m: lv.texel, band_deg: lv.bandDegrees,
      drift_deg: angleDeg(lv.dir, sun.dir), drained, resident, resident_total: residentTotal,
    } as Record<string, unknown>;
  }

  private currentSun() {
    const a = this.h.sweep.at(this.h.sweep.t);
    const d = sunDir(a.az, a.el);
    const len = Math.hypot(d[0], d[1], d[2]);
    return { dir: [d[0] / len, d[1] / len, d[2] / len] as Vec3, az: a.az, el: a.el };
  }

  /** Level `level`'s live pages: VALID, tag matching, inside the window. */
  private resident(table: Uint32Array, level: number, origin: [number, number]): Resident[] {
    const n = this.h.core.pagesPerSide;
    const out: Resident[] = [];
    for (let s = 0; s < n * n; s++) {
      const e = table[(level * n * n + s) * 2];
      const tag = table[(level * n * n + s) * 2 + 1];
      if (!(e & 0x20000)) continue;
      const ax = (tag << 16) >> 16;
      const ay = tag >> 16;
      if (ax < origin[0] || ay < origin[1] || ax >= origin[0] + n || ay >= origin[1] + n) continue;
      const wrap = (a: number) => ((a % n) + n) % n;
      if (wrap(ay) * n + wrap(ax) !== s) continue;
      out.push({ ax, ay, phys: e & 0xffff, index: out.length });
    }
    return out;
  }

  /** Resident pages any receiver falls in under either basis, plus a one-page ring. */
  private projected(resident: Resident[], bases: Basis[], pw: number): Resident[] {
    const want = new Set<number>();
    const key = (x: number, y: number) => (x + 32768) * 65536 + (y + 32768);
    const pts = this.receivers!;
    for (const b of bases) {
      for (let k = 0; k < this.nReceivers; k++) {
        const x = pts[k * 4], y = pts[k * 4 + 1], z = pts[k * 4 + 2];
        const ax = Math.floor((x * b.right[0] + y * b.right[1] + z * b.right[2]) / pw);
        const ay = Math.floor((x * b.up[0] + y * b.up[1] + z * b.up[2]) / pw);
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) want.add(key(ax + dx, ay + dy));
      }
    }
    return resident.filter((r) => want.has(key(r.ax, r.ay))).map((r) => ({ ...r }));
  }

  // ---- receivers from the camera depth ----------------------------------------

  private async receiversFromDepth(): Promise<{ points: Float32Array<ArrayBuffer>; normals: Float32Array<ArrayBuffer>; count: number }> {
    const dev = this.h.device;
    const depth = this.h.depth()!;
    const tex = depth.texture;
    const w = tex.width;
    const hgt = tex.height;
    const stride = this.receiverStride > 0 ? this.receiverStride : Math.max(1, Math.round(Math.sqrt((w * hgt) / 100000)));
    const cols = Math.ceil(w / stride);
    const rows = Math.ceil(hgt / stride);
    const ms = tex.sampleCount > 1;
    const code = /* wgsl */ `
@group(0) @binding(0) var depthTex: ${ms ? "texture_depth_multisampled_2d" : "texture_depth_2d"};
struct U { invViewProj: mat4x4f, size: vec4f, eye: vec4f };
@group(0) @binding(1) var<uniform> u: U;
@group(0) @binding(2) var<storage, read_write> outP: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> outN: array<vec4f>;
fn world(px: vec2i) -> vec4f {
  let size = vec2i(u.size.xy);
  if (any(px < vec2i(0)) || any(px >= size)) { return vec4f(0.0); }
  let d = textureLoad(depthTex, px, 0);
  if (d >= 1.0) { return vec4f(0.0); }
  let ndc = vec4f((f32(px.x) + 0.5) / u.size.x * 2.0 - 1.0, 1.0 - (f32(px.y) + 0.5) / u.size.y * 2.0, d, 1.0);
  let h = u.invViewProj * ndc;
  return vec4f(h.xyz / h.w, 1.0);
}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let cols = u32(u.size.w);
  let rows = u32(ceil(u.size.y / u.size.z));
  if (id.x >= cols || id.y >= rows) { return; }
  let i = id.y * cols + id.x;
  let px = vec2i(id.xy) * i32(u.size.z) + vec2i(i32(u.size.z) / 2);
  let p = world(px);
  outP[i] = p;
  outN[i] = vec4f(0.0);
  if (p.w == 0.0) { return; }
  // Geometric normal from the nearer valid neighbour on each axis (one-sided
  // at silhouettes), turned to face the camera.
  let xa = world(px + vec2i(1, 0)); let xb = world(px - vec2i(1, 0));
  let ya = world(px + vec2i(0, 1)); let yb = world(px - vec2i(0, 1));
  var dx = xa.xyz - p.xyz;
  if (xa.w == 0.0 || (xb.w != 0.0 && length(p.xyz - xb.xyz) < length(dx))) { dx = p.xyz - xb.xyz; }
  var dy = ya.xyz - p.xyz;
  if (ya.w == 0.0 || (yb.w != 0.0 && length(p.xyz - yb.xyz) < length(dy))) { dy = p.xyz - yb.xyz; }
  if ((xa.w == 0.0 && xb.w == 0.0) || (ya.w == 0.0 && yb.w == 0.0)) { outP[i] = vec4f(0.0); return; }
  var n = normalize(cross(dx, dy));
  if (dot(n, u.eye.xyz - p.xyz) < 0.0) { n = -n; }
  outN[i] = vec4f(n, 0.0);
}`;
    const pipeline = dev.createComputePipeline({ label: "capture.receivers", layout: "auto", compute: { module: dev.createShaderModule({ code }), entryPoint: "main" } });
    const n = cols * rows;
    const uni = dev.createBuffer({ size: 64 + 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const eye = this.h.eye();
    const ud = new Float32Array(24);
    ud.set(depth.invViewProj.subarray(0, 16), 0);
    ud.set([w, hgt, stride, cols], 16);
    ud.set([eye[0], eye[1], eye[2], 0], 20);
    dev.queue.writeBuffer(uni, 0, ud);
    const mk = () => dev.createBuffer({ size: n * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const outP = mk();
    const outN = mk();
    const read = () => dev.createBuffer({ size: n * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const rP = read();
    const rN = read();
    const group = dev.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: tex.createView({ aspect: "depth-only" }) },
        { binding: 1, resource: { buffer: uni } },
        { binding: 2, resource: { buffer: outP } },
        { binding: 3, resource: { buffer: outN } },
      ],
    });
    const enc = dev.createCommandEncoder();
    const cp = enc.beginComputePass();
    cp.setPipeline(pipeline);
    cp.setBindGroup(0, group);
    cp.dispatchWorkgroups(Math.ceil(cols / 8), Math.ceil(rows / 8));
    cp.end();
    enc.copyBufferToBuffer(outP, 0, rP, 0, n * 16);
    enc.copyBufferToBuffer(outN, 0, rN, 0, n * 16);
    dev.queue.submit([enc.finish()]);
    await Promise.all([rP.mapAsync(GPUMapMode.READ), rN.mapAsync(GPUMapMode.READ)]);
    const P = new Float32Array(rP.getMappedRange().slice(0));
    const N = new Float32Array(rN.getMappedRange().slice(0));
    for (const b of [uni, outP, outN, rP, rN]) b.destroy();
    let count = 0;
    for (let k = 0; k < n; k++) if (P[k * 4 + 3] !== 0) count++;
    const points = new Float32Array(count * 4);
    const normals = new Float32Array(count * 4);
    let j = 0;
    for (let k = 0; k < n; k++) {
      if (P[k * 4 + 3] === 0) continue;
      points.set(P.subarray(k * 4, k * 4 + 3), j * 4);
      normals.set(N.subarray(k * 4, k * 4 + 3), j * 4);
      j++;
    }
    this.receiverGrid = { stride, cols, rows, width: w, height: hgt, sampled: n, kept: count };
    return { points, normals, count };
  }
  private receiverGrid: Record<string, number> = {};

  // ---- output -------------------------------------------------------------------

  private write(name: string, data: ArrayBufferView, dtype: string, shape: number[], role: string): void {
    this.files.push({ name, dtype, shape, role });
    const body = new Blob([new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength)]);
    this.writes.push(
      fetch(`/__capture/${name}`, { method: "POST", body }).then((r) => {
        if (!r.ok) throw new Error(`capture write ${name}: HTTP ${r.status} (run it with scripts/capture.mjs)`);
      }),
    );
  }

  private async finish(): Promise<void> {
    // Stand-in writes register themselves late: settle until no more appear.
    let n = -1;
    while (n !== this.writes.length) {
      n = this.writes.length;
      await Promise.allSettled(this.writes);
    }
    const core = this.h.core;
    const t = core.tuning;
    this.captures.sort((a, b) => (a.id as number) - (b.id as number));
    const manifest = {
      format: "ephemeris-capture/1",
      query: this.h.query,
      view: this.h.view(),
      animate: 0,
      pool: { size: core.poolSize, page_px: core.pageSize, pages_per_row: core.poolSize / core.pageSize },
      levels: Array.from({ length: core.levelCount }, (_, l) => {
        const s = core.levelState(l);
        return { level: l, band_deg: s.bandDegrees, page_world_m: s.pageWorld, texel_m: s.texel, window_pages: core.pagesPerSide };
      }),
      constants: {
        normalOffset: t.normalOffset, depthBias: t.depthBias, lodBias: t.lodBias, darkness: t.darkness,
        pageSize: core.pageSize, pagesPerSide: core.pagesPerSide, levelCount: core.levelCount,
        eye: this.h.eye(), pixelWorldAt1m: this.h.pixelWorldSizeAt1m(),
        // The caster raster state, as the pool was drawn (WebGPU GPUDepthStencilState / cullMode).
        caster_raster: { ...CASTER_RASTER, format: "depth32float" },
      },
      conventions: {
        depth: "d = (dot(p, basis.dir) - zMin) / zRange, 0..1, 0 nearest the sun. Vertices are written unbiased (clamped to 0..1), but the stored pages carry the caster raster bias (constants.caster_raster): per triangle, + depthBiasSlopeScale * max(|dd/dx|, |dd/dy|) per pool texel (unclamped, depthBiasClamp 0) + depthBias * 2^(exponent(max d) - 23). Both faces are drawn (cullMode none) and the nearest wins (less). The receiver then subtracts constants.depthBias texels along dir at lookup.",
        pages: "pages.bin [page][j][i], i fastest; i along basis.right, j along basis.up, both increasing; texel (i, j) of page (ax, ay) is centred at page-space (ax + (i+0.5)/page_px, ay + (j+0.5)/page_px)",
        page_slots: "page_slots.bin u16 [page]: each pages.bin row's table slot, wrap(ay) * n + wrap(ax); rows are in slot order (a subset when capture.pages is projected)",
        page_space: "(dot(p, right), dot(p, up)) / page_world_m",
        light_view_proj: "column-major; world -> (page-space x, page-space y, depth d)",
        table: "u32 (entry, tag) per slot of the level's window; entry & 0xFFFF = phys, 0x20000 = VALID; tag = (ax & 0xFFFF) | (ay << 16); slot = wrap(ay) * n + wrap(ax)",
        shadow: "psVisibility (Sundial's receiver WGSL) at receivers + receiver_normals, against this frame's pool; 1 lit, 0 shadowed",
        level_used: "level psVisibility sampled after fallback; 255 = no level had the page (lit)",
        normals: "geometric, from neighbouring camera-depth samples, facing the camera (not Babylon's shading normals)",
        orientation_check: "verified 2026-12-07 on village/low (sundial 4add810): a single-texel depth test on pages.bin with this addressing agrees with shadow on 100% of decisive receivers (shadow 0 or 1, level_used == level); flipping j or i gives 12-79%",
      },
      receivers: { count: this.nReceivers, grid: this.receiverGrid },
      casters: this.casterInfo,
      mask: this.maskInfo,
      capture: { levels: this.levels, cap: this.cap, crossings: this.seen, target_el: Array.from({ length: this.cap }, (_, k) => this.targetEl(k)), pages: this.pagesMode, refresh_mismatches: this.refreshMismatch, log: this.log },
      files: this.files,
      captures: this.captures,
    };
    const body = new Blob([JSON.stringify(manifest, null, 1)]);
    await fetch("/__capture/manifest.json", { method: "POST", body });
    this.state = "done";
    (window as unknown as { __captureDone: unknown }).__captureDone = { captures: this.captures.length, files: this.files.length, mismatches: this.refreshMismatch };
  }
}
