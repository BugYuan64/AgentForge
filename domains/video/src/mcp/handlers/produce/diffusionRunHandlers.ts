import type { MediaToolOutcome } from "../context.js";
import { createDiffusionBatchHandler } from "./diffusionBatchHandler.js";
import { createExtendClipHandler } from "./diffusionExtendHandler.js";
import {
  isUpstreamMissingJobError,
  updateDiffusionCompletionEvidence,
} from "./diffusionRunTypes.js";
import {
  createDiffusionRuntimeSupport,
  type DiffusionRunHandlerContext,
} from "./diffusionRuntimeSupport.js";
import { createDiffusionSingleRun } from "./diffusionSingleRun.js";

export { isUpstreamMissingJobError, updateDiffusionCompletionEvidence };

export function createProduceDiffusionRunHandlers(
  ctx: DiffusionRunHandlerContext,
): Record<
  string,
  (
    projectId: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<MediaToolOutcome>
> {
  const runtime = createDiffusionRuntimeSupport(ctx);
  const singleRun = createDiffusionSingleRun(ctx, runtime);
  const diffusionBatch = createDiffusionBatchHandler(ctx, runtime, singleRun);
  const extendClip = createExtendClipHandler(ctx, runtime, singleRun.diffusionVideo);

  return {
    diffusion_video: singleRun.diffusionVideo,
    diffusion_batch: diffusionBatch,
    extend_clip: extendClip,
  };
}
