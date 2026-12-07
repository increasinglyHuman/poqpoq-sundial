// Per-frame GPU time for benchmarks, read back once at the end.
//
// With vsync off the CPU runs far ahead of the GPU (Chrome lets ~100 frames
// queue), so the interval between frame starts is pacing, not cost, and
// queue.onSubmittedWorkDone() resolves in batches. Instead, each frame writes
// two GPU timestamps: an empty pass submitted before any of the frame's work
// (begin) and one submitted after the frame's last submit (end). Each frame's
// pair is resolved into one small buffer and copied into a ring, and the ring
// is mapped once in stop(). Per frame that is two empty passes, a resolve and a
// 16-byte copy, the same in every mode, and nothing is read back until stop().
//
// begin(i) / end(i) bracket frame i; stop() returns, per frame, the GPU span
// (end - begin: the frame's own work, including any GPU idle inside it) and
// the interval between consecutive ends (the GPU's frame-to-frame time while
// the queue is full). Null where a frame has no timestamps.

export class GpuFrameTimer {
  readonly supported: boolean;
  private readonly querySet: GPUQuerySet | null = null;
  private readonly resolve: GPUBuffer | null = null;
  private ring: GPUBuffer | null = null;
  private cap = 0;
  private open = -1;
  private readonly has: Uint8Array;

  constructor(private readonly device: GPUDevice, maxFrames: number) {
    this.supported = device.features.has("timestamp-query");
    this.has = new Uint8Array(maxFrames);
    this.cap = maxFrames;
    if (!this.supported) return;
    this.querySet = device.createQuerySet({ label: "bench.frameTimer", type: "timestamp", count: 2 });
    this.resolve = device.createBuffer({ label: "bench.frameTimer.resolve", size: 256, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    // Prime the query set: the first timestamp written to a fresh query set
    // came back stale (a span of 0.5-211 s, or end < begin) on Intel Xe-LPG /
    // Chromium 149, so the first traced frame of every fresh page was wrong.
    const enc = device.createCommandEncoder({ label: "bench.frameTimer.prime" });
    enc.beginComputePass({ timestampWrites: { querySet: this.querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } }).end();
    enc.resolveQuerySet(this.querySet, 0, 2, this.resolve, 0);
    device.queue.submit([enc.finish()]);
  }

  start(): void {
    this.ring?.destroy();
    this.has.fill(0);
    this.open = -1;
    if (!this.supported) return;
    this.ring = this.device.createBuffer({ label: "bench.frameTimer.ring", size: this.cap * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  }

  /** Before frame i's first submit. */
  begin(i: number): void {
    if (!this.ring || !this.querySet || i >= this.cap) return;
    const enc = this.device.createCommandEncoder({ label: "bench.frameTimer.begin" });
    enc.beginComputePass({ timestampWrites: { querySet: this.querySet, beginningOfPassWriteIndex: 0 } }).end();
    this.device.queue.submit([enc.finish()]);
    this.open = i;
  }

  /** After frame i's last submit. */
  end(i: number): void {
    if (!this.ring || !this.querySet || !this.resolve || this.open !== i) return;
    this.open = -1;
    const enc = this.device.createCommandEncoder({ label: "bench.frameTimer.end" });
    enc.beginComputePass({ timestampWrites: { querySet: this.querySet, endOfPassWriteIndex: 1 } }).end();
    enc.resolveQuerySet(this.querySet, 0, 2, this.resolve, 0);
    enc.copyBufferToBuffer(this.resolve, 0, this.ring, i * 16, 16);
    this.device.queue.submit([enc.finish()]);
    this.has[i] = 1;
  }

  /** Read the ring back (one mapAsync) for frames [0, n). */
  async stop(n: number): Promise<{ spanMs: (number | null)[]; intervalMs: (number | null)[] } | null> {
    const ring = this.ring;
    this.ring = null;
    if (!ring) return null;
    try {
      await ring.mapAsync(GPUMapMode.READ);
      const t = new BigUint64Array(ring.getMappedRange());
      const ms = (a: bigint, b: bigint) => Number(b - a) / 1e6;
      const ok = (i: number) => i >= 0 && i < Math.min(n, this.cap) && this.has[i] === 1 && t[i * 2] > 0n && t[i * 2 + 1] >= t[i * 2];
      const spanMs = Array.from({ length: n }, (_, i) => (ok(i) ? ms(t[i * 2], t[i * 2 + 1]) : null));
      const intervalMs = Array.from({ length: n }, (_, i) => (ok(i) && ok(i - 1) && t[i * 2 + 1] >= t[i * 2 - 1] ? ms(t[i * 2 - 1], t[i * 2 + 1]) : null));
      ring.unmap();
      return { spanMs, intervalMs };
    } finally {
      ring.destroy();
    }
  }
}
