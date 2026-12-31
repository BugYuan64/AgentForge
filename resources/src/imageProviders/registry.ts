import fs from "node:fs";
import { z } from "zod";
import { loadRootPluginRegistry } from "../../../platform/config/registryKernel.js";
import { isToolDisabled, ResourceDisabledError } from "../../../platform/config/runtimeContext.js";
import type { ResourceSet } from "../../../platform/contracts/index.js";
import {
  allImageProviders,
  collectMcpCapableResources,
  type DiffusionProviderPlugin,
  ImageGenerationStageSchema,
  ImageQualitySchema,
  ImageResolutionTierSchema,
  type PluginRegistryConfig,
  PluginRegistryConfigSchema,
  REFERENCE_PROTOCOL_VERSION,
} from "../../../platform/contracts/pluginRegistry.js";
import { callCompanionMcpTool } from "../../../platform/mcp/companionClient.js";
import {
  buildResourceProviderFromMeta,
  buildResourceSetFromProviders,
  type CapabilityProviderProbeResult,
} from "../../../platform/plugins/capabilityProvider.js";
import { buildCardInputFromImageProvider } from "../../../platform/resources/resourceCard.js";
import { runAgyCliImageGeneration } from "./agyImage.js";
import { type ImageReferenceEntryLike, runCodexCliImageGeneration } from "./codexImage.js";
import { comfyuiHttpImageModule } from "./comfyuiHttpImage.js";
import { googleFlowImageModule } from "./googleFlowImage.js";
import {
  expandMcpArgsTemplate,
  extractMcpOutputs,
  extractMcpTextOutputs,
  isVerifiedLocalMediaFile,
} from "./mcpTemplateUtils.js";
import { formatPixelSize } from "./resolution.js";
import {
  assertReferenceCapacity,
  evaluateMcpTemplateRefBinding,
  evaluateReferenceCapacity,
  resolveDiffusionEnvCredentials,
  resolveImageProviderBinary,
  resolveImageProviderEnvCredentials,
  runCliAgentImageGeneration,
  runHttpProtocolImageGeneration,
  runMcpToolImageGeneration,
  runOpenAiCompatibleImageGeneration,
} from "./shared.js";

export const IMAGE_REFERENCE_RESOURCE_SET_ID = "image.generate_reference" as const;
export const IMAGE_REFERENCE_CAPABILITY = "image.generate_reference" as const;

const PROVIDER_HELP =
  "Use an enabled image provider in resources/registry/agentforge.resources.json or pass an externally generated file to import_reference.";

const ReferenceImageGenerationOptionsSchema = z.object({
  stage: ImageGenerationStageSchema.optional(),
  resolutionTier: ImageResolutionTierSchema.optional(),
  quality: ImageQualitySchema.optional(),
});

const ReferenceProtocolResponseSchema = z.object({
  protocol: z.literal(REFERENCE_PROTOCOL_VERSION).default(REFERENCE_PROTOCOL_VERSION),
  ok: z.boolean(),
  outputPath: z.string().min(1).optional(),
  imageBase64: z.string().min(1).optional(),
  mimeType: z.string().min(1).optional(),
  model: z.string().optional(),
  seed: z.number().int().optional(),
  revisedPrompt: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  error: z.string().optional(),
});

export type ImageProviderProtocolRequest = {
  protocol?: typeof REFERENCE_PROTOCOL_VERSION;
  projectId: string;
  scope?: "project";
  shotId?: string;
  prompt: string;
  negativePrompt?: string;
  role?: string;
  mediaKind: "image" | "video";
  width: number;
  height: number;
  outputPath: string;
  model?: string;
  seed?: number;
  referencePaths?: readonly string[];
  referenceImages?: readonly ImageReferenceEntryLike[];
  extra?: Record<string, unknown>;
};

export type ImageProviderProtocolResponse = z.infer<typeof ReferenceProtocolResponseSchema>;

function resolveBinary(command: string): string | undefined {
  return resolveImageProviderBinary(command);
}

export function evaluateImageProviderReferenceCapacity(
  provider: DiffusionProviderPlugin,
  referenceCount: number,
) {
  return evaluateReferenceCapacity(imageProviderReferenceLimits(provider), referenceCount);
}

export function imageProviderReferenceLimits(provider: DiffusionProviderPlugin) {
  const isSingleEdit =
    provider.kind === "openai_compatible_image" ||
    provider.referenceMode === "single_edit" ||
    provider.id === comfyuiHttpImageModule.id;
  const declaredMax = Math.min(
    provider.maxReferenceImages ?? Infinity,
    isSingleEdit ? 1 : Infinity,
  );
  // Test a count of two to distinguish no binding, a primary path, and all attachments.
  const mcpMax =
    provider.kind === "mcp_tool"
      ? evaluateMcpTemplateRefBinding(provider.mcpArgsTemplate, 2)
      : undefined;
  const max = mcpMax?.droppedCount ? Math.min(declaredMax, mcpMax.appliedCount) : declaredMax;
  return {
    id: provider.id,
    supportsReferenceImages:
      provider.referenceMode === "none" ? false : provider.supportsReferenceImages,
    maxReferenceImages: Number.isFinite(max) ? max : undefined,
  };
}

interface ImageProviderInvocationOptions {
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export interface ImageProviderExecutionContext extends ImageProviderInvocationOptions {
  registry: PluginRegistryConfig;
  provider: DiffusionProviderPlugin;
  request: ImageProviderProtocolRequest;
}

export interface ImageProviderModule {
  readonly id: string;
  readonly kind: DiffusionProviderPlugin["kind"];
  readonly name: string;
  readonly description: string;
  readonly features?: readonly string[];
  requiredToolsFor?(provider: DiffusionProviderPlugin): string[];
  probe(
    provider: DiffusionProviderPlugin,
    registry?: PluginRegistryConfig,
    env?: NodeJS.ProcessEnv,
  ): CapabilityProviderProbeResult;
  generate(ctx: ImageProviderExecutionContext): Promise<ImageProviderProtocolResponse>;
}

export const externalBrainImageModule: ImageProviderModule = {
  id: "external-brain-image-gen",
  kind: "external_brain_agent",
  name: "External Brain Image Agent",
  description: "Delegates reference generation to the active External Brain's native image agent.",
  features: ["delegation", "zero_local_deps"],
  requiredToolsFor: () => [],
  probe(provider): CapabilityProviderProbeResult {
    return {
      providerId: provider.id,
      available: true,
      status: "ready",
      detail: "Delegates to external Brain built-in image agent (no local binary required).",
    };
  },
  async generate({ provider }) {
    throw new Error(
      `Provider '${provider.id}' requires delegation. Use executeReferenceGenerationNode or import_reference.`,
    );
  },
};

export const externalAgentImportModule: ImageProviderModule = {
  id: "external-agent-import",
  kind: "external_agent_import",
  name: "External Agent Import",
  description: "Imports an externally authored reference plate from disk.",
  features: ["delegation", "import"],
  requiredToolsFor: () => [],
  probe(provider): CapabilityProviderProbeResult {
    return {
      providerId: provider.id,
      available: true,
      status: "ready",
      detail: "Imports user/agent-supplied reference images via import_reference.",
    };
  },
  async generate({ provider }) {
    throw new Error(
      `Provider '${provider.id}' requires delegation. Use executeReferenceGenerationNode or import_reference.`,
    );
  },
};

export const agyCliImageModule: ImageProviderModule = {
  id: "agy-image",
  kind: "agy_cli",
  name: "Antigravity CLI Image Generator",
  description:
    "Generates image plates through Antigravity CLI with structured rate-limit/quota reporting.",
  features: ["cli", "multimodal_references", "structured_quota_errors"],
  requiredToolsFor: (provider) => [provider.id],
  probe(provider): CapabilityProviderProbeResult {
    const cmd = provider.command?.trim() || "agy";
    const resolved = resolveBinary(cmd);
    return {
      providerId: provider.id,
      available: Boolean(resolved),
      status: resolved ? "ready" : "blocked",
      resolvedCommand: resolved,
      detail: resolved
        ? `agy CLI resolved at ${resolved}`
        : `agy CLI command '${cmd}' not found on PATH.`,
      missingTools: resolved ? undefined : [provider.id],
    };
  },
  async generate({ provider, request }) {
    if (request.mediaKind !== "image") {
      throw new Error("Antigravity image generation requires an image request");
    }
    const result = await runAgyCliImageGeneration(provider, {
      prompt: request.prompt,
      negativePrompt: request.negativePrompt,
      width: request.width,
      height: request.height,
      model: request.scope === "project" ? (request.model ?? provider.defaultModel) : request.model,
      outputPath: request.outputPath,
      referenceImages: request.referenceImages,
    });
    return ReferenceProtocolResponseSchema.parse({
      ok: true,
      outputPath: result.outputPath,
      model: result.model,
      metadata: {
        appliedReferences: result.appliedReferences,
        droppedReferences: result.droppedReferences,
      },
    });
  },
};

export const codexCliImageModule: ImageProviderModule = {
  id: "codex-image",
  kind: "codex_cli",
  name: "Codex CLI Image Generator",
  description: "Generates image plates through an isolated Codex CLI Zero-MCP profile.",
  features: ["cli", "zero_mcp_isolated", "multimodal_references"],
  requiredToolsFor: (provider) => [provider.id],
  probe(provider): CapabilityProviderProbeResult {
    const cmd = provider.command?.trim() || "codex";
    const resolved = resolveBinary(cmd);
    return {
      providerId: provider.id,
      available: Boolean(resolved),
      status: resolved ? "ready" : "blocked",
      resolvedCommand: resolved,
      detail: resolved
        ? `codex CLI resolved at ${resolved}`
        : `codex CLI command '${cmd}' not found on PATH.`,
      missingTools: resolved ? undefined : [provider.id],
    };
  },
  async generate({ provider, request, env }) {
    // Preserve registry validation. The wrapper accepts callers with unvalidated extra options.
    if (request.mediaKind === "image") {
      ReferenceImageGenerationOptionsSchema.parse(request.extra ?? {});
    } else {
      throw new Error("Codex image generation requires an image request");
    }
    const stage = ImageGenerationStageSchema.safeParse(request.extra?.stage).data;
    const resolutionTier = ImageResolutionTierSchema.safeParse(request.extra?.resolutionTier).data;
    const quality = ImageQualitySchema.safeParse(request.extra?.quality).data;
    const result = await runCodexCliImageGeneration(provider, {
      prompt: request.prompt,
      negativePrompt: request.negativePrompt,
      width: request.width,
      height: request.height,
      ...(stage ? { stage } : {}),
      ...(resolutionTier ? { resolutionTier } : {}),
      ...(quality ? { quality } : {}),
      model: request.scope === "project" ? (request.model ?? provider.defaultModel) : request.model,
      seed: request.seed,
      outputPath: request.outputPath,
      referenceImages: request.referenceImages,
      env,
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
        appliedReferences: result.appliedReferences,
        droppedReferences: result.droppedReferences,
      },
    });
  },
};

export const mcpToolImageModule: ImageProviderModule = {
  id: "comfyui-mcp",
  kind: "mcp_tool",
  name: "MCP Tool Image Generator",
  description:
    "Invokes an internalized stdio or HTTP companion MCP image tool via platform companionClient.",
  features: ["mcp", "stdio", "http", "workflow"],
  requiredToolsFor: (provider) => [provider.id],
  probe(provider, registry): CapabilityProviderProbeResult {
    const mcp = provider.transport
      ? provider
      : provider.mcpServerId && registry
        ? collectMcpCapableResources(registry).find((s) => s.id === provider.mcpServerId)
        : undefined;
    if (!mcp?.transport) {
      return {
        providerId: provider.id,
        available: false,
        status: "blocked",
        detail: `No transport configured for MCP image provider '${provider.id}'.`,
        missingTools: [provider.id],
      };
    }
    if (mcp.transport === "http") {
      const ok = Boolean(mcp.url && /^https?:\/\//i.test(mcp.url));
      return {
        providerId: provider.id,
        available: ok,
        status: ok ? "ready" : "blocked",
        resolvedCommand: mcp.url,
        detail: ok
          ? `HTTP companion MCP endpoint configured (${mcp.url}).`
          : `Missing or invalid HTTP URL for MCP image provider '${provider.id}'.`,
        missingTools: ok ? undefined : [provider.id],
      };
    }
    const cmd = mcp.command?.trim() || "";
    const resolved = cmd ? resolveBinary(cmd) : undefined;
    return {
      providerId: provider.id,
      available: Boolean(resolved),
      status: resolved ? "ready" : "blocked",
      resolvedCommand: resolved,
      detail: resolved
        ? `Stdio MCP command '${cmd}' resolved at ${resolved}.`
        : `Stdio MCP command '${cmd || "(unset)"}' not found on PATH.`,
      missingTools: resolved ? undefined : [provider.id],
    };
  },
  async generate({ registry, provider, request }) {
    const mcp = provider.transport
      ? provider
      : provider.mcpServerId
        ? collectMcpCapableResources(registry).find((server) => server.id === provider.mcpServerId)
        : undefined;
    if (!mcp?.transport) {
      throw new Error(
        `Configure an embedded MCP transport or an existing mcpServerId for '${provider.id}'.`,
      );
    }
    if (mcp.enabled !== true) {
      throw new ResourceDisabledError(
        "sourcePool" in mcp ? mcp.sourcePool : "imageProviders",
        mcp.id,
      );
    }
    if (!provider.mcpToolName?.trim()) throw new Error(`Missing mcpToolName for '${provider.id}'.`);

    if (request.scope === "project" && request.mediaKind === "image") {
      const { extra: _extra, ...payload } = request;
      const result = await runMcpToolImageGeneration({
        provider,
        mcpTransport: { ...mcp, transport: mcp.transport, pool: "imageProviders" },
        templateVars: {
          ...payload,
          model: request.model ?? provider.defaultModel,
          primaryReferencePath:
            request.referencePaths?.[0] ?? request.referenceImages?.[0]?.sourcePath,
        },
        outputPath: request.outputPath,
        model: request.model,
      });
      return { protocol: REFERENCE_PROTOCOL_VERSION, ...result };
    }

    const primaryReferencePath =
      request.referenceImages?.find((entry) => entry.role === "edit_target")?.sourcePath ??
      request.referenceImages?.[0]?.sourcePath;
    const toolArgs = expandMcpArgsTemplate(provider.mcpArgsTemplate ?? { prompt: "{{prompt}}" }, {
      prompt: request.prompt,
      negativePrompt: request.negativePrompt,
      width: request.width,
      height: request.height,
      outputPath: request.outputPath,
      seed: request.seed,
      model: request.model,
      shotId: request.shotId,
      shotPairId: request.extra?.shotPairId,
      role: request.role,
      projectId: request.projectId,
      referenceImages: request.referenceImages ?? [],
      referencePaths: request.referenceImages?.map((entry) => entry.sourcePath) ?? [],
      primaryReferencePath,
    });

    const result = await callCompanionMcpTool(
      {
        id: mcp.id,
        pool: "sourcePool" in mcp ? mcp.sourcePool : "imageProviders",
        enabled: true,
        transport: mcp.transport,
        command: mcp.command,
        args: mcp.args ?? [],
        url: mcp.url,
        env: mcp.env,
        passEnv: mcp.passEnv,
        timeoutSec: provider.timeoutSec,
      },
      provider.mcpToolName,
      toolArgs,
      { clientName: "videocreator-diffusion-client", bypassEnableCheck: true },
    );
    const snippet = result.text.slice(0, 400) || "(no text returned)";
    const label = `MCP diffusion tool '${mcp.id}/${provider.mcpToolName}'`;
    if (result.isError) throw new Error(`${label} failed: ${snippet}`);

    const { outputPath, mediaKind, model } = request;
    const fileResponse = () =>
      ReferenceProtocolResponseSchema.parse({ ok: true, outputPath, model });
    if (isVerifiedLocalMediaFile(outputPath, mediaKind)) return fileResponse();

    const imageBlock = result.content.find(
      (block) => block.type === "image" && typeof block.data === "string",
    );
    if (mediaKind === "image" && imageBlock && typeof imageBlock.data === "string") {
      return ReferenceProtocolResponseSchema.parse({
        ok: true,
        imageBase64: imageBlock.data,
        mimeType: typeof imageBlock.mimeType === "string" ? imageBlock.mimeType : undefined,
        model,
      });
    }
    const textBlocks = result.content
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text as string);
    for (const outputs of [
      extractMcpOutputs(result.structuredContent),
      ...textBlocks.map(extractMcpTextOutputs),
    ]) {
      for (const candidate of outputs) {
        if ("imageBase64" in candidate) {
          if (mediaKind !== "image") continue;
          return ReferenceProtocolResponseSchema.parse({ ok: true, ...candidate, model });
        }
        if (!isVerifiedLocalMediaFile(candidate.file, mediaKind)) continue;
        fs.copyFileSync(candidate.file, outputPath, fs.constants.COPYFILE_EXCL);
        return fileResponse();
      }
    }
    throw new Error(
      `${label} returned no usable ${mediaKind}. Check that the workflow is installed and running and returns a local file or image. Response: ${snippet}`,
    );
  },
};

export const openaiCompatibleImageModule: ImageProviderModule = {
  id: "openai-compatible-image",
  kind: "openai_compatible_image",
  name: "OpenAI-Compatible Image API",
  description: "Generates or edits images via an OpenAI-compatible HTTP images endpoint.",
  features: ["http", "cloud", "edits"],
  requiredToolsFor: (provider) => [provider.id],
  probe(provider, _registry, env): CapabilityProviderProbeResult {
    const { baseUrl, apiKey, model } = resolveImageProviderEnvCredentials(provider, env);
    const ok = Boolean(baseUrl && apiKey && (model || provider.defaultModel));
    return {
      providerId: provider.id,
      available: ok,
      status: ok ? "ready" : "blocked",
      detail: ok
        ? `OpenAI-compatible image endpoint configured (${provider.baseUrlEnv ?? "default"}).`
        : `Missing base URL, API key, or model env for '${provider.id}'.`,
      missingTools: ok ? undefined : [provider.id],
    };
  },
  async generate({ provider, request, signal, env }) {
    if (request.mediaKind === "video") {
      throw new Error(`Provider '${provider.id}' does not support video.`);
    }
    const { baseUrl, apiKey } = resolveDiffusionEnvCredentials(provider, env);
    if (request.scope !== "project" && (!baseUrl || !apiKey || !request.model)) {
      throw new Error(
        `Set the diffusion base URL, API key and model for '${provider.id}'. ${PROVIDER_HELP}`,
      );
    }
    const result = await runOpenAiCompatibleImageGeneration({
      provider,
      prompt: request.prompt,
      width: request.width,
      height: request.height,
      ...ReferenceImageGenerationOptionsSchema.parse(request.extra ?? {}),
      model: request.model,
      sizeOverride:
        typeof request.extra?.size === "string"
          ? request.extra.size
          : request.scope === "project"
            ? undefined
            : formatPixelSize(request.width, request.height),
      outputPath: request.outputPath,
      referenceImages: request.referenceImages,
      signal,
      env,
      legacyReferencePath:
        typeof request.extra?.referenceImagePath === "string"
          ? request.extra.referenceImagePath
          : undefined,
    });
    return ReferenceProtocolResponseSchema.parse({
      ok: true,
      outputPath: result.outputPath,
      model: result.model,
      imageBase64: result.imageBase64,
      mimeType: result.mimeType,
      revisedPrompt: result.revisedPrompt,
      metadata: {
        appliedReferences: result.appliedReferences,
        droppedReferences: result.droppedReferences,
      },
    });
  },
};

function protocolPayload({
  extra,
  ...request
}: ImageProviderProtocolRequest): Record<string, unknown> {
  if (request.scope !== "project") return { ...request, extra };
  const { role: _role, ...payload } = request;
  return payload;
}

export const httpProtocolImageModule: ImageProviderModule = {
  id: "http-protocol-image",
  kind: "http_protocol",
  name: "HTTP Reference Protocol Provider",
  description: "Calls a generic videocreator.reference.v1 JSON HTTP endpoint.",
  features: ["http", "protocol_v1"],
  requiredToolsFor: (provider) => [provider.id],
  probe(provider): CapabilityProviderProbeResult {
    const ok = Boolean(provider.endpointUrl?.trim() && /^https?:\/\//i.test(provider.endpointUrl));
    return {
      providerId: provider.id,
      available: ok,
      status: ok ? "ready" : "blocked",
      resolvedCommand: provider.endpointUrl,
      detail: ok
        ? `HTTP reference protocol endpoint configured (${provider.endpointUrl}).`
        : `Missing or invalid endpointUrl for '${provider.id}'.`,
      missingTools: ok ? undefined : [provider.id],
    };
  },
  async generate({ provider, request, signal, env }) {
    if (!provider.endpointUrl?.trim()) {
      throw new Error(`Missing endpointUrl for '${provider.id}'. ${PROVIDER_HELP}`);
    }
    const parsed = await runHttpProtocolImageGeneration({
      provider,
      payload: protocolPayload({
        ...request,
        model:
          request.scope === "project" ? (request.model ?? provider.defaultModel) : request.model,
      }),
      signal,
      env,
    });
    return ReferenceProtocolResponseSchema.parse(parsed);
  },
};

export const cliAgentImageModule: ImageProviderModule = {
  id: "cli-agent-image",
  kind: "cli_agent",
  name: "CLI Reference Agent Provider",
  description: "Executes a stdin/stdout JSON CLI following videocreator.reference.v1.",
  features: ["cli", "protocol_v1"],
  requiredToolsFor: (provider) => [provider.id],
  probe(provider): CapabilityProviderProbeResult {
    const cmd = provider.command?.trim() || "";
    const resolved = cmd ? resolveBinary(cmd) : undefined;
    return {
      providerId: provider.id,
      available: Boolean(resolved),
      status: resolved ? "ready" : "blocked",
      resolvedCommand: resolved,
      detail: resolved
        ? `CLI image agent '${cmd}' resolved at ${resolved}.`
        : `CLI image agent '${cmd || "(unset)"}' not found on PATH.`,
      missingTools: resolved ? undefined : [provider.id],
    };
  },
  async generate({ provider, request }) {
    if (!provider.command?.trim()) {
      throw new Error(`Missing CLI command for '${provider.id}'. ${PROVIDER_HELP}`);
    }
    const parsed = await runCliAgentImageGeneration({
      provider,
      payload: protocolPayload({
        ...request,
        model:
          request.scope === "project" ? (request.model ?? provider.defaultModel) : request.model,
      }),
    });
    return ReferenceProtocolResponseSchema.parse(parsed);
  },
};

export class ImageProviderRegistry {
  private readonly byId = new Map<string, ImageProviderModule>();
  private readonly byKind = new Map<DiffusionProviderPlugin["kind"], ImageProviderModule>();

  register(module: ImageProviderModule, options: { asKindFallback?: boolean } = {}): void {
    this.byId.set(module.id, module);
    if (options.asKindFallback || !this.byKind.has(module.kind)) {
      this.byKind.set(module.kind, module);
    }
  }

  get(id: string): ImageProviderModule | undefined {
    return this.byId.get(id);
  }

  resolveForProvider(provider: DiffusionProviderPlugin): ImageProviderModule {
    const exact = this.byId.get(provider.id);
    if (exact) return exact;
    const fallback = this.byKind.get(provider.kind);
    if (fallback) return fallback;
    throw new Error(
      `No ImageProviderModule registered for provider '${provider.id}' (kind '${provider.kind}').`,
    );
  }

  list(): ImageProviderModule[] {
    return [...this.byId.values()];
  }

  requiredToolsFor(provider: DiffusionProviderPlugin): string[] {
    const mod = this.byId.get(provider.id) ?? this.byKind.get(provider.kind);
    if (mod?.requiredToolsFor) return mod.requiredToolsFor(provider);
    return provider.kind === "external_brain_agent" || provider.kind === "external_agent_import"
      ? []
      : [provider.id];
  }

  probeProvider(
    provider: DiffusionProviderPlugin,
    registry?: PluginRegistryConfig,
    env: NodeJS.ProcessEnv = process.env,
  ): CapabilityProviderProbeResult {
    if (!provider.enabled || isToolDisabled(provider.id)) {
      return {
        providerId: provider.id,
        available: false,
        status: "disabled",
        detail: `Image provider '${provider.id}' is disabled (enabled=false).`,
      };
    }
    try {
      return this.resolveForProvider(provider).probe(provider, registry, env);
    } catch (error) {
      return {
        providerId: provider.id,
        available: false,
        status: "blocked",
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async execute(
    registry: PluginRegistryConfig,
    provider: DiffusionProviderPlugin,
    request: ImageProviderProtocolRequest,
    options: ImageProviderInvocationOptions = {},
  ): Promise<ImageProviderProtocolResponse> {
    if (!provider.enabled || isToolDisabled(provider.id)) {
      throw new ResourceDisabledError("imageProviders", provider.id);
    }
    const legacyReferencePath = request.extra?.referenceImagePath;
    const hasLegacyReference =
      (provider.kind === "openai_compatible_image" || provider.kind === "codex_cli") &&
      typeof legacyReferencePath === "string" &&
      legacyReferencePath.trim().length > 0;
    assertReferenceCapacity(
      imageProviderReferenceLimits(provider),
      Math.max(request.referenceImages?.length ?? 0, request.referencePaths?.length ?? 0) +
        Number(hasLegacyReference),
    );
    return this.resolveForProvider(provider).generate({ registry, provider, request, ...options });
  }

  toResourceSet(config?: PluginRegistryConfig): ResourceSet {
    const effectiveConfig =
      config ??
      loadRootPluginRegistry(".", {
        defaultConfig: () => PluginRegistryConfigSchema.parse({}),
        hydrateContext: false,
      }).config;
    const providers = allImageProviders(effectiveConfig).map((entry, index) => {
      const requiredTools = this.requiredToolsFor(entry);
      const mod = this.byId.get(entry.id) ?? this.byKind.get(entry.kind);
      const cardInput = buildCardInputFromImageProvider(entry);
      return buildResourceProviderFromMeta(
        {
          id: entry.id,
          domain: "video",
          pool: "imageProviders",
          resourceSetId: IMAGE_REFERENCE_RESOURCE_SET_ID,
          adapterId: "video",
          name: entry.name,
          description:
            entry.purpose?.trim() ||
            entry.notes?.trim() ||
            `Reference image generation via '${entry.id}'.`,
          features: [
            ...new Set([
              "image",
              "reference",
              entry.kind,
              ...entry.mediaKinds,
              ...(mod?.features ?? []),
            ]),
          ],
          outputKinds: entry.mediaKinds.includes("video")
            ? ["image_png", "video_clip"]
            : ["image_png"],
          requiredTools,
          priority: entry.isDefault ? 120 : Math.max(10, 100 - index * 5),
          estimatedCost: entry.kind === "mcp_tool" ? "medium" : "low",
          toolId: entry.id,
          notes: entry.notes,
          setupHint: cardInput.setupHint,
          quickCapabilities: cardInput.quickCapabilities,
        },
        entry.enabled,
      );
    });
    return buildResourceSetFromProviders({
      id: IMAGE_REFERENCE_RESOURCE_SET_ID,
      name: "Reference image generation",
      description:
        "Independent image generation providers from imageProviders with explicit per-provider enabled governance.",
      capability: IMAGE_REFERENCE_CAPABILITY,
      workspaceKind: "video",
      providers,
    });
  }
}

export function createDefaultImageProviderRegistry(): ImageProviderRegistry {
  const registry = new ImageProviderRegistry();
  registry.register(externalBrainImageModule, { asKindFallback: true });
  registry.register(externalAgentImportModule, { asKindFallback: true });
  registry.register(agyCliImageModule, { asKindFallback: true });
  registry.register(codexCliImageModule, { asKindFallback: true });
  registry.register(mcpToolImageModule, { asKindFallback: true });
  registry.register(openaiCompatibleImageModule, { asKindFallback: true });
  registry.register(httpProtocolImageModule, { asKindFallback: true });
  registry.register(googleFlowImageModule);
  registry.register(comfyuiHttpImageModule);
  registry.register(cliAgentImageModule, { asKindFallback: true });
  return registry;
}

export const defaultImageProviderRegistry = createDefaultImageProviderRegistry();
