import fs from "node:fs";
import { z } from "zod";
import {
  renderImageTemplate,
  renderManimScene,
  renderShader,
} from "../../../shared/productionPresets.js";
import type { MediaToolOutcome } from "../context.js";
import type { MediaProduceHandlerContext } from "./shared.js";

const PresetOutputSchema = z.object({
  presetId: z.string(),
  assetId: z.string().optional(),
});

const ShaderOptionsSchema = PresetOutputSchema.extend({
  output: z.enum(["image", "video"]).optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  fps: z.number().optional(),
  durationSec: z.number().optional(),
  timeSec: z.number().optional(),
  fromAssetId: z.string().optional(),
  toAssetId: z.string().optional(),
});

const ManimOptionsSchema = PresetOutputSchema.extend({
  quality: z.enum(["preview", "high"]).optional(),
});

export function createProduceTemplateHandlers(
  ctx: MediaProduceHandlerContext,
): Record<string, (projectId: string, args: Record<string, unknown>) => Promise<MediaToolOutcome>> {
  const { repoRoot, workspace } = ctx;
  return {
    image_template: async (projectId, args) => {
      const res = await renderImageTemplate(workspace, repoRoot, projectId, {
        presetId: String(args.presetId ?? "launch-orbit"),
        props: args.props as Record<string, string> | undefined,
        imageAssetId: typeof args.imageAssetId === "string" ? args.imageAssetId : undefined,
        fontId: typeof args.fontId === "string" ? args.fontId : undefined,
        assetId: typeof args.assetId === "string" ? args.assetId : undefined,
      });
      const abs = workspace.resolveAssetAbsolutePath(projectId, res.asset.id);
      return {
        data: res,
        inlineImages:
          args.returnImage !== false ? [{ path: abs, mimeType: "image/png" }] : undefined,
      };
    },
    shader: async (projectId, args) => {
      const res = await renderShader(
        workspace,
        repoRoot,
        projectId,
        ShaderOptionsSchema.parse(args),
      );
      const abs = workspace.resolveAssetAbsolutePath(projectId, res.asset.id);
      return {
        data: res,
        inlineImages:
          args.returnImage !== false && res.asset.kind === "image" && fs.existsSync(abs)
            ? [{ path: abs, mimeType: "image/png" }]
            : undefined,
      };
    },
    manim: async (projectId, args) => {
      return {
        data: await renderManimScene(
          workspace,
          repoRoot,
          projectId,
          ManimOptionsSchema.parse(args),
        ),
      };
    },
  };
}
