/**
 * Which way up a depth picture is.
 *
 * Babylon's WebGPU engine draws into every render target upside down (webgpuEngine `_draw`, yFactor -1), so that a
 * target sampled later matches the WebGL convention. The canvas and its depth are upright, and so is a target that
 * opts out (`_disableEngineYFlip`, used for XR layers). Page marking turns a depth pixel back into a world position,
 * and takes row 0 as the top of the view: read upside down, it orders the pages of the mirrored half of the screen.
 */

/** True when geometry drawn into `target` lands upside down; null = the canvas. */
export function comesOutUpsideDown(target: object | null | undefined): boolean {
  return !!target && !(target as { _disableEngineYFlip?: boolean })._disableEngineYFlip;
}

/** Make an inverse view-projection (column-major, in place) read an upside-down picture: negate what clip-space y adds. */
export function turnUpDown(invViewProj: ArrayLike<number>): void {
  const m = invViewProj as { [i: number]: number };
  for (let i = 4; i < 8; i++) m[i] = -m[i];
}
