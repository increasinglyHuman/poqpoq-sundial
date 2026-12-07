// Sun sweeps for the Ephemeris B0 baseline: what do sun-driven level refreshes
// cost while the sun moves? Off unless ?sweep= is set.
//
//   ?sweep=az|el|tod   azimuth (control), elevation, time of day (az + el together)
//   ?rate=static|slow|fast|<deg/s>
//                      the sun's angular speed across the sky: slow is the real
//                      day rate (15°/h), fast crosses the daylight arc in ~60 s
//   ?sweepDt=<s>       fixed sweep time per frame (replays the same angles frame
//                      by frame); default: the wall clock
//   ?sweepWait=1       hold the start pose until start() (the bench starts it)
//   ?lat=40            latitude for tod (the sun is at the equinox)
//   ?elMin=5&elMax=45  the elevation sweep's range
//
// Every mode moves the sun at the same angular speed on the sky, so band
// crossings are comparable across modes. Angles are degrees; azimuth is the
// demo's (0 = +Z, 90 = +X), and the time-of-day sun takes +Z as north.

export type SweepKind = "az" | "el" | "tod";

export interface SweepOptions {
  kind: SweepKind;
  /** Angular speed of the sun across the sky, degrees per second (0 = static). */
  degPerSec: number;
  /** Fixed seconds of sweep time per frame, or null for the wall clock. */
  fixedDt: number | null;
  /** Azimuth and elevation of the demo's own sun (az and el sweeps start there). */
  azimuth: number;
  elevation: number;
  latitude: number;
  /** The elevation sweep's range (degrees); default EL_MIN..EL_MAX. */
  elMin?: number;
  elMax?: number;
}

/** Lowest elevation the time-of-day sweep reaches: below ~2° the shadows are all horizon. */
export const TOD_MIN_EL = 2;
/** The elevation sweep's range: real time at 5–20°, up to a midday-like 45°. */
export const EL_MIN = 5;
export const EL_MAX = 45;
/** The real day rate: 15° of hour angle per hour (on the sky, at the equinox). */
export const SLOW_DEG_PER_SEC = 15 / 3600;

const D = Math.PI / 180;

/** Hour angle (degrees from noon) at which the equinox sun at `lat` stands at `el`. */
function hourAngleAt(el: number, lat: number): number {
  const c = Math.sin(el * D) / Math.cos(lat * D);
  return Math.acos(Math.max(-1, Math.min(1, c))) / D;
}

/** The equinox sun at latitude `lat`, hour angle `h` (degrees, negative = morning). */
export function equinoxSun(h: number, lat: number): { az: number; el: number } {
  const el = Math.asin(Math.cos(lat * D) * Math.cos(h * D)) / D;
  // Azimuth from north (+Z) through east (+X): 180 at noon in the north.
  const az = Math.atan2(Math.sin(h * D), Math.cos(h * D) * Math.sin(lat * D)) / D + 180;
  return { az: (az + 360) % 360, el };
}

/** A triangle wave over [0, 1] with period 2 (0 -> 1 -> 0). */
const tri = (x: number) => {
  const m = ((x % 2) + 2) % 2;
  return m <= 1 ? m : 2 - m;
};

export function parseRate(v: string | null, fallback: string): number {
  const r = v ?? fallback;
  if (r === "static") return 0;
  if (r === "slow") return SLOW_DEG_PER_SEC;
  if (r === "fast") return fastRate();
  const n = Number(r);
  return Number.isFinite(n) ? n : 0;
}

/** Fast: the whole daylight arc of the equinox at 40°N (above TOD_MIN_EL) in 60 s. */
function fastRate(lat = 40): number {
  return (2 * hourAngleAt(TOD_MIN_EL, lat)) / 60;
}

export class SunSweep {
  /** Sweep time in seconds since start(). */
  t = 0;
  running: boolean;
  private t0 = 0;
  private readonly h0: number;
  private readonly hMax: number;

  constructor(readonly opts: SweepOptions, wait: boolean) {
    this.hMax = hourAngleAt(TOD_MIN_EL, opts.latitude);
    // Fast starts at sunrise, so a 60 s sample covers the whole arc. Slow (and
    // explicit rates under 1°/s) starts low in the morning sky, at 10°, where
    // the long shadows are.
    this.h0 = opts.degPerSec >= 1 ? -this.hMax : -hourAngleAt(10, opts.latitude);
    this.running = !wait;
    if (this.running) this.start();
  }

  start(): void {
    this.t = 0;
    this.t0 = performance.now();
    this.running = true;
  }

  /** Advance one frame; returns the sun for this frame. */
  step(): { az: number; el: number } {
    if (this.running) this.t = this.opts.fixedDt !== null ? this.t + this.opts.fixedDt : (performance.now() - this.t0) / 1000;
    return this.at(this.t);
  }

  /** The sun at sweep time `t` (pure: the same t gives the same angles). */
  at(t: number): { az: number; el: number } {
    const o = this.opts;
    const deg = o.degPerSec * t; // degrees travelled on the sky
    switch (o.kind) {
      case "az": {
        // Azimuth rate scaled so the sun moves `deg` on the sky at this elevation.
        const az = o.azimuth + deg / Math.max(0.05, Math.cos(o.elevation * D));
        return { az: ((az % 360) + 360) % 360, el: o.elevation };
      }
      case "el": {
        // Start at the low end, climb to EL_MAX, come back down: a triangle wave.
        const lo = o.elMin ?? EL_MIN;
        const span = (o.elMax ?? EL_MAX) - lo;
        return { az: o.azimuth, el: lo + span * tri(deg / span) };
      }
      case "tod": {
        // At the equinox the sun moves 1° on the sky per 1° of hour angle.
        // Ping-pong across the daylight arc, so the sun never jumps.
        const span = 2 * this.hMax;
        const start = (this.h0 + this.hMax) / span; // 0..1 phase of the start
        const h = -this.hMax + span * tri(start + deg / span);
        return equinoxSun(h, o.latitude);
      }
    }
  }
}

export function sweepFromQuery(q: URLSearchParams, azimuth: number, elevation: number): SunSweep | null {
  const kind = q.get("sweep");
  if (kind !== "az" && kind !== "el" && kind !== "tod") return null;
  const dt = q.has("sweepDt") ? Number(q.get("sweepDt")) : NaN;
  return new SunSweep(
    {
      kind,
      degPerSec: parseRate(q.get("rate"), "fast"),
      fixedDt: Number.isFinite(dt) && dt > 0 ? dt : null,
      azimuth,
      elevation,
      latitude: q.has("lat") ? Number(q.get("lat")) : 40,
      elMin: q.has("elMin") ? Number(q.get("elMin")) : undefined,
      elMax: q.has("elMax") ? Number(q.get("elMax")) : undefined,
    },
    q.get("sweepWait") === "1",
  );
}
