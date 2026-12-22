import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import type {
  AdapterEnvironmentProbe,
  AdapterProbeOptions,
  AdapterTaskContext,
  AdapterTaskExecutionResult,
  CapabilityDeclaration,
  DomainAdapter,
} from "../../../../platform/contracts/index.js";
import { VideoGenModeSchema } from "../../../../platform/contracts/index.js";
import type { PluginRegistryConfig, VideoProviderPlugin } from "../shared/contracts/index.js";
import {
  BUILT_IN_VIDEO_PROVIDER_TEMPLATES,
  VIDEO_DIFFUSION_ADAPTER_ID,
  VIDEO_DIFFUSION_CAPABILITY,
} from "./videoGenProviders.js";
import {
  defaultVideoGenProviderRegistry,
  type VideoGenProviderRegistry,
} from "./videoGenRegistry.js";

const DiffusionTaskParamsSchema = z.object({
  prompt: z.string().min(1).max(16000),
  negativePrompt: z.string().max(4000).optional(),
  mode: VideoGenModeSchema.default("i2v"),
  providerId: z.string().min(1).max(64).optional(),
  durationSec: z.number().positive().max(120).optional(),
  aspectRatio: z.string().min(1).max(32).optional(),
  seed: z.number().int().optional(),
  model: z.string().max(120).optional(),
  generateAudio: z.boolean().optional(),
  draftOnly: z.boolean().optional(),
  sourceWorkRef: z.string().min(1).max(400).optional(),
  workflowId: z.string().min(1).max(120).optional(),
  outputFilename: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.mp4$/)
    .default("diffusion-clip.mp4"),
  referenceUrls: z
    .array(z.object({ role: z.string().min(1), url: z.string().url() }))
    .max(12)
    .optional(),
});

export interface VideoDiffusionAdapterOptions {
  repoRoot: string;
  dataRoot: string;
  getPluginRegistryConfig?: () => PluginRegistryConfig;
  providerRegistry?: VideoGenProviderRegistry;
}

export class VideoDiffusionDomainAdapter implements DomainAdapter {
  readonly id = VIDEO_DIFFUSION_ADAPTER_ID;
  readonly workspaceKind = "video" as const;
  private readonly getConfig?: () => PluginRegistryConfig;
  private readonly providerRegistry: VideoGenProviderRegistry;

  constructor(options: VideoDiffusionAdapterOptions) {
    this.getConfig = options.getPluginRegistryConfig;
    this.providerRegistry = options.providerRegistry ?? defaultVideoGenProviderRegistry;
  }

  private providers(): VideoProviderPlugin[] {
    const configured = this.getConfig?.().videoProviders;
    return configured?.length ? configured : BUILT_IN_VIDEO_PROVIDER_TEMPLATES;
  }

  capabilities(): CapabilityDeclaration[] {
    return [
      {
        adapterId: this.id,
        capability: VIDEO_DIFFUSION_CAPABILITY,
        description:
          "Generate a diffusion video clip (t2v/i2v/first_last/full_ref) through an enabled videoProviders entry.",
        workspaceKind: this.workspaceKind,
        outputKinds: ["video_clip"],
        requiredTools: [],
        optionalTools: [],
        mutatesWorkspace: false,
        requiredWriteClaims: [],
        supportsWorkers: false,
      },
    ];
  }

  probe(options?: AdapterProbeOptions): AdapterEnvironmentProbe {
    const requested = options?.requiredTools?.length ? new Set(options.requiredTools) : undefined;
    const list = this.providers().filter((p) => !requested || requested.has(p.id));
    const tools = list.map((provider) => {
      const result = this.providerRegistry.probeProvider(provider);
      return {
        toolId: provider.id,
        available: result.available,
        required: false,
        resolvedPath: result.resolvedCommand,
        detail: result.detail,
      };
    });
    return {
      adapterId: this.id,
      workspaceKind: this.workspaceKind,
      available: true,
      tools,
      capabilities: this.capabilities(),
      notes:
        "Independent diffusion video sub-domain sharing workspaceKind='video'. All providers default to enabled=false and fall back to plate_animated at routing time.",
    };
  }

  private resolveTargetProvider(
    requestedId: string | undefined,
    mode: z.infer<typeof VideoGenModeSchema>,
    durationSec: number | undefined,
  ): VideoProviderPlugin {
    const list = this.providers();
    if (requestedId) {
      const match = list.find((entry) => entry.id === requestedId);
      if (!match) {
        throw new Error(`Video provider '${requestedId}' is not registered in videoProviders.`);
      }
      if (!match.enabled || isToolDisabled(match.id)) {
        throw new ResourceDisabledError("videoProviders", match.id);
      }
      if (!match.modes.includes(mode)) {
        throw new Error(`Video provider '${match.id}' does not support mode '${mode}'.`);
      }
      return match;
    }
    const eligible = list.filter((entry) => {
      if (!entry.enabled || isToolDisabled(entry.id)) return false;
      if (!entry.modes.includes(mode)) return false;
      if (durationSec !== undefined && entry.durationRangeSec) {
        const [min, max] = entry.durationRangeSec;
        return durationSec >= min && durationSec <= max;
      }
      return true;
    });
    const chosen = eligible.find((entry) => entry.isDefault) ?? eligible[0];
    if (!chosen) {
      throw new ResourceDisabledError(
        "videoProviders",
        mode,
        `No enabled compatible videoProviders entry supports mode '${mode}'${durationSec !== undefined ? ` at ${durationSec}s` : ""}. Enable a provider with explicit user approval or use plate_animated fallback.`,
      );
    }
    return chosen;
  }

  async executeTask(context: AdapterTaskContext): Promise<AdapterTaskExecutionResult> {
    if (context.task.capability !== VIDEO_DIFFUSION_CAPABILITY) {
      throw new Error(`Unsupported video-diffusion capability '${context.task.capability}'.`);
    }
    const params = DiffusionTaskParamsSchema.parse(context.task.parameters);
    const requestedId =
      params.providerId ??
      (typeof context.task.executorPolicy.providerId === "string"
        ? context.task.executorPolicy.providerId
        : undefined);
    const provider = this.resolveTargetProvider(requestedId, params.mode, params.durationSec);
    const outputPath = path.join(context.stagingDir, params.outputFilename);
    fs.mkdirSync(context.stagingDir, { recursive: true });

    const referencePaths = Object.entries(context.inputArtifacts).map(([role, artifact]) => ({
      role,
      path: artifact.stagedInputPath,
    }));

    const result = await this.providerRegistry.resolveForProvider(provider).generate(provider, {
      prompt: params.prompt,
      negativePrompt: params.negativePrompt,
      mode: params.mode,
      durationSec: params.durationSec,
      aspectRatio: params.aspectRatio,
      seed: params.seed,
      model: params.model,
      generateAudio: params.generateAudio,
      draftOnly: params.draftOnly,
      sourceWorkRef: params.sourceWorkRef,
      workflowId: params.workflowId,
      referencePaths,
      referenceUrls: params.referenceUrls,
      outputPath,
      signal: context.signal,
    });

    if (result.status !== "succeeded" || !result.outputPath || !fs.existsSync(result.outputPath)) {
      throw new Error(
        `Diffusion video task via '${provider.id}' ended with status '${result.status}'${result.jobId ? ` (jobId=${result.jobId})` : ""}${result.logs ? `: ${result.logs.slice(0, 300)}` : ""}.`,
      );
    }

    const stat = fs.statSync(result.outputPath);
    return {
      submission: {
        taskId: context.task.id,
        attemptId: context.attempt.attemptId,
        summary: `Generated diffusion video clip via '${provider.id}' (${params.mode}).`,
        outputs: [
          {
            kind: "video_clip",
            filename: params.outputFilename,
            stagedRelativePath: params.outputFilename,
            mimeType: "video/mp4",
            metadata: {
              size: stat.size,
              providerId: provider.id,
              mode: params.mode,
              ...(result.jobId ? { jobId: result.jobId } : {}),
              ...(result.videoUrl ? { videoUrl: result.videoUrl } : {}),
              ...(result.sampleInfo ? { sampleInfo: result.sampleInfo } : {}),
              ...(result.canUpscaleFinal !== undefined
                ? { canUpscaleFinal: result.canUpscaleFinal }
                : {}),
              ...(result.workRef ? { workRef: result.workRef } : {}),
            },
          },
        ],
        patches: [],
        selfChecks: [
          {
            name: "output_file_exists",
            passed: stat.size > 0,
            detail: `${params.outputFilename} (${stat.size} bytes)`,
          },
        ],
      },
      logs: result.logs,
    };
  }
}
