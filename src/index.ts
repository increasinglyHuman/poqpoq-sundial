// @poqpoq/sundial — engine-agnostic core. Talks only to a GPUDevice.
export { PagedShadowCore } from "./core/PagedShadowCore";
export type {
  DepthInput,
  FrameInput,
  FrameTrace,
  InstanceGroup,
  PagedShadowOptions,
  Stats,
  Tuning,
  Vec3,
} from "./core/PagedShadowCore";
export type { GeometryInput } from "./core/geometry";
export type { SkinInput } from "./core/skin";
export { COMMON_WGSL, RECEIVER_WGSL, MAX_LEVELS } from "./core/wgsl";
