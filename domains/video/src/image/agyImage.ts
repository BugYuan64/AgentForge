import {
  type AgyImageOptions,
  agyArtifact,
  type ClassifiedImageProviderError,
  classifyAgyImageFailure,
  ImageProviderError,
  type ImageProviderErrorCode,
  runAgyCliImageGeneration,
} from "../../../../resources/src/imageProviders/agyImage.js";
import {
  type DiffusionProviderPlugin,
  type ReferenceProtocolRequest,
  ReferenceProtocolResponseSchema,
} from "../shared/contracts/plugins.js";

export {
  type AgyImageOptions,
  agyArtifact,
  type ClassifiedImageProviderError,
  classifyAgyImageFailure,
  ImageProviderError,
  type ImageProviderErrorCode,
};

export async function generateAgyImage(
  provider: DiffusionProviderPlugin,
  request: ReferenceProtocolRequest,
  options: AgyImageOptions = {},
) {
  if (request.mediaKind !== "image") {
    throw new Error("Antigravity image generation requires an image request");
  }
  const result = await runAgyCliImageGeneration(
    provider,
    {
      prompt: request.prompt,
      negativePrompt: request.negativePrompt,
      width: request.width,
      height: request.height,
      model: request.model,
      outputPath: request.outputPath,
      referenceImages: request.referenceImages,
    },
    options,
  );
  return ReferenceProtocolResponseSchema.parse({
    ok: true,
    outputPath: result.outputPath,
    model: result.model,
    metadata: {
      appliedReferences: result.appliedReferences,
      droppedReferences: result.droppedReferences,
    },
  });
}
