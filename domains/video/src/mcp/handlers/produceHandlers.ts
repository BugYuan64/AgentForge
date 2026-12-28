import type { MediaToolOutcome } from "./context.js";
import { createProduceClipGateAndBindHandlers } from "./produce/clipGateAndBindHandlers.js";
import { createProduceDiffusionQueryHandlers } from "./produce/diffusionQueryHandlers.js";
import { createProduceDiffusionRunHandlers } from "./produce/diffusionRunHandlers.js";
import type { MediaProduceHandlerContext } from "./produce/shared.js";
import { createProduceTemplateHandlers } from "./produce/templateHandlers.js";

export type { MediaProduceHandlerContext };

export function createMediaProduceHandler(ctx: MediaProduceHandlerContext) {
  const actions: Record<
    string,
    (
      projectId: string,
      args: Record<string, unknown>,
      signal?: AbortSignal,
    ) => Promise<MediaToolOutcome>
  > = {
    ...createProduceTemplateHandlers(ctx),
    ...createProduceDiffusionQueryHandlers(ctx),
    ...createProduceClipGateAndBindHandlers(ctx),
    ...createProduceDiffusionRunHandlers(ctx),
  };

  return async (args: Record<string, unknown>, signal?: AbortSignal): Promise<MediaToolOutcome> => {
    const action = String(args.action ?? "image_template");
    const projectId = String(args.projectId ?? "");
    const fn = actions[action];
    if (!fn) {
      throw new Error(`Unknown media_produce action '${action}'`);
    }
    return fn(projectId, args, signal);
  };
}
