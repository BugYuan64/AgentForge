import { COLAB_COMPUTE_DRIVER_ID } from "../../../platform/drivers/colabComputeDriver.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverSlotConfig,
} from "../../../platform/plugins/toolDriver.js";
import {
  RESOURCE_CATEGORY_TAGS,
  type ResourceAdapterPlugin,
  type ResourcePoolEntry,
} from "../../../platform/resources/contracts.js";

function toComputeDriverSlot(entry: ResourcePoolEntry): ToolDriverSlotConfig {
  const b = entry.binding;
  return {
    id: entry.id,
    enabled: entry.enabled,
    url: b.kind === "http_api" ? b.endpointUrl : undefined,
    env: "env" in b ? b.env : undefined,
    passEnv: "passEnv" in b ? b.passEnv : undefined,
    config: {
      ...entry.config,
      ...(b.kind === "http_api" && b.apiKeyEnv ? { apiKeyEnv: b.apiKeyEnv } : {}),
      ...(b.kind === "http_api" && b.baseUrlEnv ? { baseUrlEnv: b.baseUrlEnv } : {}),
    },
  };
}

export const COMPUTE_RESOURCE_ADAPTERS: readonly ResourceAdapterPlugin[] = [
  {
    adapterId: "colab_http_api",
    name: "Google Colab HTTP API Compute Adapter",
    bindingKind: "http_api",
    canonicalTags: [
      RESOURCE_CATEGORY_TAGS.compute_backend,
      "transport:http_api",
      "capability:remote_gpu",
      "governance:requires_oauth",
    ],
    allowedInstanceTagPrefixes: ["domain:", "capability:", "governance:"],
    licenseBoundary: "standard",
    workerSkillRefs: [{ skillId: "3d-blender-modeling" }],
    validateConfig(config) {
      for (const [key, value] of Object.entries(config)) {
        if (
          /^(token|accessToken|apiKey|secret|password|credential)$/i.test(key) &&
          typeof value === "string" &&
          value.length > 0
        ) {
          throw new Error(
            "Colab credentials must be configured through environment variable names.",
          );
        }
      }

      const { maxRuntimeSec, idleShutdownSec } = config;
      if (
        maxRuntimeSec !== undefined &&
        (typeof maxRuntimeSec !== "number" ||
          !Number.isInteger(maxRuntimeSec) ||
          maxRuntimeSec < 60 ||
          maxRuntimeSec > 14400)
      ) {
        throw new Error("maxRuntimeSec must be an integer between 60 and 14400.");
      }
      if (
        idleShutdownSec !== undefined &&
        (typeof idleShutdownSec !== "number" ||
          !Number.isInteger(idleShutdownSec) ||
          idleShutdownSec < 60 ||
          idleShutdownSec > 3600)
      ) {
        throw new Error("idleShutdownSec must be an integer between 60 and 3600.");
      }
    },
    probe(entry, ctx) {
      return defaultToolDriverRegistry.probe(
        COLAB_COMPUTE_DRIVER_ID,
        toComputeDriverSlot(entry),
        ctx,
      );
    },
    invoke(entry, req) {
      return defaultToolDriverRegistry.invoke(
        COLAB_COMPUTE_DRIVER_ID,
        toComputeDriverSlot(entry),
        req,
      );
    },
    verifyArtifact(input) {
      return (
        defaultToolDriverRegistry.get(COLAB_COMPUTE_DRIVER_ID)?.verifyArtifact?.(input) ?? {
          ok: false,
          blockingIssues: ["Layer-2A driver not loaded."],
          warnings: [],
        }
      );
    },
  },
];
