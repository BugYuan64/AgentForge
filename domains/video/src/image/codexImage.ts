import {
  CodexImageError,
  type CodexImageErrorCode,
  classifyCodexImageFailure,
  codexArtifact,
  runCodexCliImageGeneration,
} from "../../../../resources/src/imageProviders/codexImage.js";
import {
  type DiffusionProviderPlugin,
  type ReferenceProtocolRequest,
  ReferenceProtocolResponseSchema,
} from "../shared/contracts/plugins.js";
import {
  AppliedReferenceSchema,
  DroppedReferenceSchema,
} from "../shared/contracts/promptBlueprint.js";

export { CodexImageError, type CodexImageErrorCode, classifyCodexImageFailure, codexArtifact };

export async function generateCodexImage(
  provider: DiffusionProviderPlugin,
  request: ReferenceProtocolRequest,
) {
  if (request.mediaKind !== "image") {
    throw new Error("Codex image generation requires an image request");
  }
  const result = await runCodexCliImageGeneration(provider, {
    prompt: request.prompt,
    negativePrompt: request.negativePrompt,
    width: request.width,
    height: request.height,
    model: request.model,
    seed: request.seed,
    outputPath: request.outputPath,
    referenceImages: request.referenceImages,
    fitToTargetResolution: request.extra?.fitToTargetResolution === true,
    legacyReferencePath:
      typeof request.extra?.referenceImagePath === "string"
        ? request.extra.referenceImagePath
        : undefined,
  });
  return ReferenceProtocolResponseSchema.parse({
    ok: true,
    outputPath: result.outputPath,
    model: result.model,
    metadata: {
      appliedReferences: AppliedReferenceSchema.array().parse(result.appliedReferences),
      droppedReferences: DroppedReferenceSchema.array().parse(result.droppedReferences),
    },
  });
}
