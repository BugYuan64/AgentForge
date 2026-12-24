import fs from "node:fs";
import {
  renderImageTemplate,
  renderManimScene,
  renderShader,
} from "../../../shared/productionPresets.js";
import type { MediaToolOutcome } from "../context.js";
import type { MediaProduceHandlerContext } from "./shared.js";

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
      const res = await renderShader(workspace, repoRoot, projectId, args as any);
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
      return { data: await renderManimScene(workspace, repoRoot, projectId, args as any) };
    },
  };
}
