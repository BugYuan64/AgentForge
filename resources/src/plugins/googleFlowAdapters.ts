import { GOOGLE_FLOW_DRIVER_ID } from "../../../platform/drivers/googleFlowDriver.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverSlotConfig,
} from "../../../platform/plugins/toolDriver.js";
import {
  RESOURCE_CATEGORY_TAGS,
  type ResourceAdapterPlugin,
  type ResourcePoolEntry,
} from "../../../platform/resources/contracts.js";

function toGoogleFlowDriverSlot(entry: ResourcePoolEntry): ToolDriverSlotConfig {
  const b = entry.binding;
  const timeoutRaw = entry.config?.timeoutSec;
  return {
    id: entry.id,
    enabled: entry.enabled,
    url: b.kind === "http_api" ? b.endpointUrl : undefined,
    env: "env" in b ? b.env : undefined,
    passEnv: "passEnv" in b ? b.passEnv : undefined,
    timeoutSec: typeof timeoutRaw === "number" ? timeoutRaw : undefined,
    config: {
      ...entry.config,
      ...(b.kind === "http_api" && b.baseUrlEnv ? { baseUrlEnv: b.baseUrlEnv } : {}),
      ...(b.kind === "http_api" && b.apiKeyEnv ? { apiKeyEnv: b.apiKeyEnv } : {}),
    },
  };
}

export const GOOGLE_FLOW_RESOURCE_ADAPTERS: readonly ResourceAdapterPlugin[] = [
  {
    adapterId: "google_flow_http_api",
    name: "Google Flow (Flow2API Gemini v1beta) Dual Image & Video Adapter",
    bindingKind: "http_api",
    canonicalTags: [
      RESOURCE_CATEGORY_TAGS.image_provider,
      RESOURCE_CATEGORY_TAGS.video_provider,
      "transport:http_api",
    ],
    allowedInstanceTagPrefixes: ["domain:", "capability:", "governance:"],
    licenseBoundary: "standard",
    workerSkillRefs: [
      { skillId: "image-generation-pipeline" },
      { skillId: "diffusion-video-pipeline" },
    ],
    validateConfig(config) {
      for (const [key, value] of Object.entries(config)) {
        if (
          /^(token|accessToken|apiKey|secret|password|credential)$/i.test(key) &&
          typeof value === "string" &&
          value.length > 0
        ) {
          throw new Error(
            "Google Flow credentials must be configured through environment variable names.",
          );
        }
      }
      const { maxConcurrency } = config;
      if (
        maxConcurrency !== undefined &&
        (typeof maxConcurrency !== "number" ||
          !Number.isInteger(maxConcurrency) ||
          maxConcurrency < 1 ||
          maxConcurrency > 32)
      ) {
        throw new Error("maxConcurrency must be an integer between 1 and 32.");
      }
    },
    probe(entry, ctx) {
      return defaultToolDriverRegistry.probe(
        GOOGLE_FLOW_DRIVER_ID,
        toGoogleFlowDriverSlot(entry),
        ctx,
      );
    },
    invoke(entry, req) {
      return defaultToolDriverRegistry.invoke(
        GOOGLE_FLOW_DRIVER_ID,
        toGoogleFlowDriverSlot(entry),
        req,
      );
    },
    verifyArtifact(input) {
      return (
        defaultToolDriverRegistry.get(GOOGLE_FLOW_DRIVER_ID)?.verifyArtifact?.(input) ?? {
          ok: false,
          blockingIssues: ["Layer-2A google-flow-http driver not loaded."],
          warnings: [],
        }
      );
    },
  },
];
