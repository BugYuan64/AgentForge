import {
  DEFAULT_FLOW2API_VIDEO_MODEL,
  GOOGLE_FLOW_DRIVER_ID,
} from "../../../../platform/drivers/googleFlowDriver.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverSlotConfig,
} from "../../../../platform/plugins/toolDriver.js";
import type { VideoProviderPlugin } from "../shared/contracts/index.js";
import {
  classifyVideoProviderFailure,
  VideoGenExecutionError,
  type VideoGenJobInput,
  type VideoGenJobResult,
  type VideoGenProbeResult,
  type VideoGenProviderModule,
} from "./videoGenRegistry.js";

function toFlowVideoSlot(provider: VideoProviderPlugin): ToolDriverSlotConfig {
  return {
    id: provider.id,
    enabled: provider.enabled,
    url: provider.url,
    env: provider.env,
    passEnv: provider.passEnv,
    timeoutSec: provider.timeoutSec,
    config: {
      baseUrlEnv: provider.baseUrlEnv ?? "FLOW2API_BASE_URL",
      apiKeyEnv: provider.apiKeyEnv ?? "FLOW2API_API_KEY",
      videoModelEnv: provider.modelEnv ?? "FLOW2API_VIDEO_MODEL",
      defaultVideoModel: provider.defaultModel ?? DEFAULT_FLOW2API_VIDEO_MODEL,
      maxConcurrency: provider.maxConcurrency ?? 5,
      timeoutSec: provider.timeoutSec,
    },
  };
}

export function createGoogleFlowVideoProviderModule(): VideoGenProviderModule {
  return {
    id: "google-flow",
    kind: "http_api",
    probe(
      provider: VideoProviderPlugin,
      env: NodeJS.ProcessEnv = process.env,
    ): VideoGenProbeResult {
      if (!provider.enabled) {
        return {
          available: false,
          status: "disabled",
          detail: `Google Flow video provider '${provider.id}' is disabled (enabled: false).`,
        };
      }
      const driver = defaultToolDriverRegistry.get(GOOGLE_FLOW_DRIVER_ID);
      if (!driver) {
        return {
          available: false,
          status: "unavailable",
          detail: "Layer-2A google-flow-http driver is not registered.",
        };
      }
      const baseUrlEnv = provider.baseUrlEnv ?? "FLOW2API_BASE_URL";
      const apiKeyEnv = provider.apiKeyEnv ?? "FLOW2API_API_KEY";
      const modelEnv = provider.modelEnv ?? "FLOW2API_VIDEO_MODEL";
      const hasBase = Boolean(env[baseUrlEnv]?.trim() || provider.url?.trim());
      const hasKey = Boolean(env[apiKeyEnv]?.trim());
      if (!hasBase || !hasKey) {
        return {
          available: false,
          status: "optional_unconfigured",
          detail: `Missing env var(s) for '${provider.id}': ${[!hasBase ? baseUrlEnv : "", !hasKey ? apiKeyEnv : ""].filter(Boolean).join(", ")}.`,
        };
      }
      const model = env[modelEnv]?.trim() || provider.defaultModel || DEFAULT_FLOW2API_VIDEO_MODEL;
      return {
        available: true,
        status: "ready",
        detail: `Google Flow video provider '${provider.id}' configured (${baseUrlEnv}, model=${model}, maxConcurrency=${provider.maxConcurrency ?? 5}).`,
      };
    },

    async discoverCapabilities(provider, env, options) {
      const slot = toFlowVideoSlot(provider);
      const res = await defaultToolDriverRegistry.invoke(GOOGLE_FLOW_DRIVER_ID, slot, {
        action: "list_models",
        env: env ?? process.env,
        timeoutMs: options?.timeoutMs ?? 20_000,
        signal: options?.signal,
      });
      if (!res.ok) {
        const classified = classifyVideoProviderFailure({ errorMessage: res.error });
        return {
          ok: false,
          providerId: provider.id,
          error: res.error,
          errorCode: classified.code,
        };
      }
      const rawModels = Array.isArray(res.data?.models) ? res.data.models : [];
      const models = rawModels
        .map((m) =>
          m && typeof m === "object" && "name" in m && typeof m.name === "string"
            ? m.name.replace(/^models\//, "")
            : undefined,
        )
        .filter((name): name is string => Boolean(name));
      return {
        ok: true,
        providerId: provider.id,
        models,
        defaultModels: {
          video: provider.defaultModel ?? DEFAULT_FLOW2API_VIDEO_MODEL,
        },
        rawSummary: { count: models.length },
      };
    },

    async generate(
      provider: VideoProviderPlugin,
      input: VideoGenJobInput,
      env: NodeJS.ProcessEnv = process.env,
    ): Promise<VideoGenJobResult> {
      const slot = toFlowVideoSlot(provider);
      const refPaths = (input.referencePaths ?? []).map((entry) => entry.path);
      const res = await defaultToolDriverRegistry.invoke(GOOGLE_FLOW_DRIVER_ID, slot, {
        action: "generate_video",
        env,
        signal: input.signal,
        timeoutMs: (input.pollTimeoutSec ?? provider.timeoutSec) * 1000,
        args: {
          prompt: input.prompt,
          model: input.model ?? provider.defaultModel ?? DEFAULT_FLOW2API_VIDEO_MODEL,
          aspectRatio: input.aspectRatio,
          durationSec: input.durationSec,
          resolution:
            input.resolution ??
            (input.draftOnly ? provider.defaultDraftResolution : provider.defaultFinalResolution),
          referencePaths: refPaths,
          outputPath: input.outputPath,
        },
      });
      if (!res.ok) {
        const classified = classifyVideoProviderFailure({ errorMessage: res.error });
        throw new VideoGenExecutionError(
          res.error ?? `Google Flow video generation failed for '${provider.id}'.`,
          {
            providerId: provider.id,
            errorCode: classified.code,
            retryable: classified.retryableOnSubmit,
            retryableOnSubmit: classified.retryableOnSubmit,
            retryAfterSec: classified.retryAfterSec,
          },
        );
      }
      const data = res.data ?? {};
      return {
        status: "succeeded",
        providerId: provider.id,
        model: typeof data.model === "string" ? data.model : input.model,
        outputPath: typeof data.outputPath === "string" ? data.outputPath : input.outputPath,
        ...(typeof data.mediaUrl === "string" ? { videoUrl: data.mediaUrl } : {}),
      };
    },
  };
}
