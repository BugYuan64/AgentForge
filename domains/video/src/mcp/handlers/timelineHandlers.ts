import type { MediaHandlerContext, MediaToolOutcome } from "./context.js";
import { createAssetManageHandlers } from "./timeline/assetManageHandlers.js";
import { createAudioManageHandlers } from "./timeline/audioManageHandlers.js";
import { createShotCodeHandlers } from "./timeline/shotCodeHandlers.js";
import { createStoryboardHandlers } from "./timeline/storyboardHandlers.js";

export function createTimelineHandlers(
  ctx: MediaHandlerContext,
): Record<string, (args: Record<string, unknown>) => Promise<MediaToolOutcome>> {
  return {
    ...createStoryboardHandlers(ctx),
    ...createShotCodeHandlers(ctx),
    ...createAssetManageHandlers(ctx),
    ...createAudioManageHandlers(ctx),
  };
}
