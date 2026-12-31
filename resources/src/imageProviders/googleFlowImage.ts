import type { DiffusionProviderPlugin } from "../../../platform/contracts/pluginRegistry.js";
import { ImageResolutionTierSchema } from "../../../platform/contracts/pluginRegistry.js";
import {
  DEFAULT_FLOW2API_IMAGE_MODEL,
  GOOGLE_FLOW_DRIVER_ID,
} from "../../../platform/drivers/googleFlowDriver.js";
import type { CapabilityProviderProbeResult } from "../../../platform/plugins/capabilityProvider.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverSlotConfig,
} from "../../../platform/plugins/toolDriver.js";
import type { ImageProviderModule } from "./registry.js";

function toFlowImageSlot(provider: DiffusionProviderPlugin): ToolDriverSlotConfig {
  return {
    id: provider.id,
    enabled: provider.enabled,
    url: provider.endpointUrl,
    env: provider.env,
    passEnv: provider.passEnv,
    timeoutSec: provider.timeoutSec,
    config: {
      baseUrlEnv: provider.baseUrlEnv ?? "FLOW2API_BASE_URL",
      apiKeyEnv: provider.apiKeyEnv ?? "FLOW2API_API_KEY",
      imageModelEnv: provider.modelEnv ?? "FLOW2API_IMAGE_MODEL",
      defaultImageModel: provider.defaultModel ?? DEFAULT_FLOW2API_IMAGE_MODEL,
      maxConcurrency: provider.maxConcurrency ?? 5,
      timeoutSec: provider.timeoutSec,
    },
  };
}

export const googleFlowImageModule: ImageProviderModule = {
  id: "google-flow",
  kind: "http_protocol",
  name: "Google Flow (Flow2API Image)",
  description:
    "Generates and edits images via Flow2API Gemini v1beta generateContent (Nano Banana 3/2.1/Pro/Lite and Flow SVG/layers).",
  features: ["http", "cloud", "gemini_v1beta", "multimodal_references", "svg_layers"],
  requiredToolsFor: (provider) => [provider.id],
  probe(provider, _registry, env): CapabilityProviderProbeResult {
    const slot = toFlowImageSlot(provider);
    const driver = defaultToolDriverRegistry.get(GOOGLE_FLOW_DRIVER_ID);
    const resolvedEnv = env ?? process.env;
    const baseUrlKey = String(slot.config?.baseUrlEnv ?? "FLOW2API_BASE_URL");
    const apiKeyKey = String(slot.config?.apiKeyEnv ?? "FLOW2API_API_KEY");
    const modelKey = String(slot.config?.imageModelEnv ?? "FLOW2API_IMAGE_MODEL");
    const hasBase = Boolean(resolvedEnv[baseUrlKey]?.trim() || slot.url?.trim());
    const hasKey = Boolean(resolvedEnv[apiKeyKey]?.trim());
    const model =
      resolvedEnv[modelKey]?.trim() || provider.defaultModel || DEFAULT_FLOW2API_IMAGE_MODEL;
    const ok = Boolean(driver && hasBase && hasKey);
    return {
      providerId: provider.id,
      available: ok,
      status: ok ? "ready" : "blocked",
      detail: ok
        ? `Google Flow image provider configured (${baseUrlKey}, model=${model}).`
        : !driver
          ? "Layer-2A google-flow-http driver is not registered."
          : `Missing ${!hasBase ? baseUrlKey : apiKeyKey} env variable for '${provider.id}'.`,
      missingTools: ok ? undefined : [provider.id],
    };
  },
  async generate({ provider, request }) {
    if (request.mediaKind !== "image") {
      throw new Error(`Image module '${provider.id}' handles image requests only.`);
    }
    const slot = toFlowImageSlot(provider);
    const resolutionTier = ImageResolutionTierSchema.safeParse(request.extra?.resolutionTier).data;
    const refPaths = (request.referenceImages ?? [])
      .map((entry) => entry.sourcePath)
      .filter((p): p is string => typeof p === "string" && p.trim().length > 0);
    const result = await defaultToolDriverRegistry.invoke(GOOGLE_FLOW_DRIVER_ID, slot, {
      action: "generate_image",
      args: {
        prompt: request.prompt,
        width: request.width,
        height: request.height,
        model: request.model ?? provider.defaultModel ?? DEFAULT_FLOW2API_IMAGE_MODEL,
        outputPath: request.outputPath,
        referencePaths: refPaths,
        ...(resolutionTier ? { resolutionTier } : {}),
        ...(typeof request.extra?.aspectRatio === "string"
          ? { aspectRatio: request.extra.aspectRatio }
          : {}),
        ...(typeof request.extra?.thinkingLevel === "string"
          ? { thinkingLevel: request.extra.thinkingLevel }
          : {}),
      },
      timeoutMs: provider.timeoutSec * 1000,
    });
    if (!result.ok) {
      throw new Error(result.error ?? "Google Flow image generation failed.");
    }
    const data = result.data ?? {};
    return {
      protocol: "videocreator.reference.v1",
      ok: true,
      outputPath: typeof data.outputPath === "string" ? data.outputPath : request.outputPath,
      imageBase64: typeof data.imageBase64 === "string" ? data.imageBase64 : undefined,
      mimeType: typeof data.mimeType === "string" ? data.mimeType : undefined,
      model: typeof data.model === "string" ? data.model : request.model,
      revisedPrompt: typeof data.revisedText === "string" ? data.revisedText : undefined,
      metadata: {
        appliedReferences: refPaths.map((resolvedPath, idx) => ({
          role: request.referenceImages?.[idx]?.role ?? "style_reference",
          resolvedPath,
        })),
        droppedReferences: [],
        ...(typeof data.mediaUrl === "string" ? { mediaUrl: data.mediaUrl } : {}),
      },
    };
  },
};
