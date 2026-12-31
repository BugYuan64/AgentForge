import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  type ApprovalCandidate,
  type AttemptedEnabledResource,
  isToolDisabled,
  ResourceDisabledError,
  ResourceFallbackExhaustedError,
} from "../../../../platform/config/runtimeContext.js";
import {
  type DiffusionProviderPlugin,
  DiffusionProviderPluginSchema,
  type ImageGenerationStage,
  ImageGenerationStageSchema,
  type ImageQuality,
  ImageQualitySchema,
  type ImageResolutionProfile,
  type ImageResolutionTier,
  ImageResolutionTierSchema,
  PluginRegistryConfigSchema,
} from "../../../../platform/contracts/pluginRegistry.js";
import { runFfmpeg } from "../../../../platform/drivers/ffmpegDriver.js";
import {
  defaultWorkerCircuitBreaker,
  type WorkerCircuitBreaker,
} from "../../../../platform/executors/circuitBreaker.js";
import { probeImageDimensions } from "../../../../platform/media-utils/imageMetrics.js";
import {
  buildCardInputFromImageProvider,
  buildResourceCardDetail,
  buildResourceCardSummary,
  type ResourceCardDetail,
} from "../../../../platform/resources/resourceCard.js";
import {
  type AppliedImageReferenceRecord,
  type DroppedImageReferenceRecord,
  defaultImageProviderRegistry,
  type ImageReferenceEntryLike,
  resolveImageProviderBinary,
  resolveImageProviderEnvCredentials,
  resolveProviderImageProfiles,
  resolveProviderMaxLongEdge,
  runAgyCliImageGeneration,
  runCliAgentImageGeneration,
  runCodexCliImageGeneration,
  runHttpProtocolImageGeneration,
  runMcpToolImageGeneration,
  runOpenAiCompatibleImageGeneration,
  verifyLocalImageFile,
  writeBase64ImageFile,
} from "../../../../resources/src/imageProviders/index.js";
import {
  assertReferenceCapacity,
  evaluateMcpTemplateRefBinding,
  evaluateReferenceCapacity,
} from "../../../../resources/src/imageProviders/shared.js";

export function normalizeImageProviders(
  providers: readonly Record<string, unknown>[],
): DiffusionProviderPlugin[] {
  return providers.map((entry) => DiffusionProviderPluginSchema.parse(entry));
}

export interface ImageProviderProbeStatus {
  providerId: string;
  name: string;
  kind: DiffusionProviderPlugin["kind"];
  enabled: boolean;
  isDefault: boolean;
  available: boolean;
  status: "ready" | "disabled" | "blocked";
  resolvedCommand?: string;
  detail: string;
  circuitOpen?: boolean;
  circuitCooldownUntil?: string;
  defaultModel?: string;
  summary: string;
  maxLongEdge?: number;
  defaultDraftTier?: ImageResolutionTier;
  defaultFinalTier?: ImageResolutionTier;
  resolutionProfiles?: ImageResolutionProfile[];
  referenceMode?: string;
  outputFormats?: string[];
  setupHint?: string;
}

export const ImageReferenceInputSchema = z.object({
  sourcePath: z.string().min(1),
  role: z.string().min(1).max(64).default("style_reference"),
  label: z.string().max(120).optional(),
  gridCell: z.string().max(32).optional(),
  notes: z.string().max(300).optional(),
});
export type ImageReferenceInput = z.infer<typeof ImageReferenceInputSchema>;

export const ImageFitModeSchema = z.enum(["preserve", "exact_resize", "exact_crop"]);
export type ImageFitMode = z.infer<typeof ImageFitModeSchema>;

export interface ImageFallbackTrailEntry {
  providerId: string;
  status: "failed" | "skipped_circuit_open" | "skipped_delegated";
  detail: string;
}

export interface ImageResolutionMismatchInfo {
  requestedWidth: number;
  requestedHeight: number;
  actualWidth: number;
  actualHeight: number;
}

export const ImageGenerateRequestSchema = z.object({
  projectId: z.string().min(1),
  prompt: z.string().trim().min(1),
  negativePrompt: z.string().optional(),
  providerId: z.string().min(1).optional(),
  width: z.number().int().positive().max(16384),
  height: z.number().int().positive().max(16384),
  stage: ImageGenerationStageSchema.default("final"),
  resolutionTier: ImageResolutionTierSchema.optional(),
  quality: ImageQualitySchema.optional(),
  sizeOverride: z.string().min(3).max(32).optional(),
  model: z.string().min(1).optional(),
  seed: z.number().int().optional(),
  role: z.string().min(1).max(64).optional(),
  styleAnchorId: z.string().min(1).max(120).optional(),
  assetId: z.string().min(1).max(120).optional(),
  referencePaths: z.array(z.string().min(1)).max(8).optional(),
  references: z.array(ImageReferenceInputSchema).max(16).optional(),
  allowFallback: z.boolean().default(false),
  allowDropExcessRefs: z.boolean().optional(),
  fitMode: ImageFitModeSchema.default("preserve"),
  outputPath: z.string().min(1),
});
export type ImageGenerateRequest = z.infer<typeof ImageGenerateRequestSchema>;

export type ImageGenerateResult =
  | {
      status: "delegate_to_brain";
      providerId: string;
      promptHash: string;
      stage?: ImageGenerationStage;
      resolutionTier?: ImageResolutionTier;
      quality?: ImageQuality;
      instruction: string;
      fallbackProviders: string[];
      request: {
        prompt: string;
        negativePrompt?: string;
        width: number;
        height: number;
        model?: string;
        seed?: number;
        referencePaths: string[];
        references: ImageReferenceInput[];
      };
      appliedReferences: AppliedImageReferenceRecord[];
      droppedReferences: DroppedImageReferenceRecord[];
      fallbackTrail: ImageFallbackTrailEntry[];
      nextTool: "image_generate";
      nextArgumentsTemplate: Record<string, unknown>;
    }
  | {
      status: "completed";
      providerId: string;
      kind: DiffusionProviderPlugin["kind"];
      outputPath: string;
      promptHash: string;
      stage?: ImageGenerationStage;
      resolutionTier?: ImageResolutionTier;
      quality?: ImageQuality;
      model?: string;
      seed?: number;
      revisedPrompt?: string;
      appliedReferences: AppliedImageReferenceRecord[];
      droppedReferences: DroppedImageReferenceRecord[];
      fallbackTrail: ImageFallbackTrailEntry[];
      actualWidth?: number;
      actualHeight?: number;
      resolutionMismatch?: ImageResolutionMismatchInfo;
      fitApplied?: "exact_resize" | "exact_crop";
    };

export interface ImageGenerationOptions {
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  circuitBreaker?: WorkerCircuitBreaker;
  preferAutomatedOverDelegation?: boolean;
  /** Optional provider invocation override for deterministic unit testing. */
  invokeProvider?: (
    provider: DiffusionProviderPlugin,
    input: {
      request: ImageGenerateRequest;
      outputPath: string;
      validReferences: ImageReferenceEntryLike[];
      validRefPaths: string[];
      signal?: AbortSignal;
      env: NodeJS.ProcessEnv;
    },
  ) => Promise<{
    outputPath: string;
    model?: string;
    seed?: number;
    revisedPrompt?: string;
    appliedReferences: AppliedImageReferenceRecord[];
    droppedReferences: DroppedImageReferenceRecord[];
  }>;
}

function isDelegatedKind(kind: DiffusionProviderPlugin["kind"]): boolean {
  return kind === "external_brain_agent" || kind === "external_agent_import";
}

function disabledApprovalCandidates(
  providers: readonly DiffusionProviderPlugin[],
): ApprovalCandidate[] {
  return providers
    .filter((p) => !p.enabled || isToolDisabled(p.id))
    .map((p) => ({
      category: "imageProviders",
      id: p.id,
      reason: p.purpose ?? p.name,
    }));
}

export function probeImageProviders(
  rawProviders: readonly (DiffusionProviderPlugin | Record<string, unknown>)[],
  env: NodeJS.ProcessEnv = process.env,
  circuitBreaker: WorkerCircuitBreaker = defaultWorkerCircuitBreaker,
): ImageProviderProbeStatus[] {
  const providers = normalizeImageProviders(rawProviders);
  return providers.map((provider) => {
    const probe = probeImageProvider(provider, env, circuitBreaker);
    const cardInput = buildImageProviderCardInput(provider, probe);
    const { summary, setupHint } = buildResourceCardSummary(cardInput);
    const { resolutionProfiles, maxLongEdge } = cardInput.capabilities;
    return {
      ...probe,
      summary,
      maxLongEdge,
      resolutionProfiles,
      defaultModel: provider.defaultModel,
      defaultDraftTier: provider.defaultDraftTier,
      defaultFinalTier: provider.defaultFinalTier,
      referenceMode: provider.referenceMode,
      outputFormats: provider.outputFormats,
      ...(setupHint ? { setupHint } : {}),
    };
  });
}

type ImageProviderProbe = Pick<
  ImageProviderProbeStatus,
  "enabled" | "available" | "status" | "resolvedCommand" | "detail"
>;

export function buildImageProviderCardInput(
  provider: DiffusionProviderPlugin,
  probe: ImageProviderProbe,
) {
  const cardInput = buildCardInputFromImageProvider(
    { ...provider, enabled: probe.enabled },
    {
      available: probe.available,
      status: probe.status,
      resolvedPath: probe.resolvedCommand?.slice(0, 500),
      detail: probe.detail.slice(0, 400),
    },
  );
  const maxLongEdge = resolveProviderMaxLongEdge(provider);
  const resolutionProfiles = [...resolveProviderImageProfiles(provider)];
  return {
    ...cardInput,
    quickCapabilities: { ...cardInput.quickCapabilities, maxLongEdge },
    capabilities: { ...cardInput.capabilities, maxLongEdge, resolutionProfiles },
  };
}

export function describeImageProviderCard(
  provider: DiffusionProviderPlugin,
  probe: ImageProviderProbeStatus,
): ResourceCardDetail {
  return buildResourceCardDetail(buildImageProviderCardInput(provider, probe));
}

function probeImageProvider(
  provider: DiffusionProviderPlugin,
  env: NodeJS.ProcessEnv,
  circuitBreaker: WorkerCircuitBreaker,
): ImageProviderProbe &
  Pick<
    ImageProviderProbeStatus,
    "providerId" | "name" | "kind" | "isDefault" | "circuitOpen" | "circuitCooldownUntil"
  > {
  const enabled = provider.enabled && !isToolDisabled(provider.id);
  if (!enabled) {
    return {
      providerId: provider.id,
      name: provider.name,
      kind: provider.kind,
      enabled: false,
      isDefault: provider.isDefault,
      available: false,
      status: "disabled",
      detail: `Image provider '${provider.id}' is disabled (enabled=false).`,
    };
  }
  const circuit = circuitBreaker.check(provider.id, provider.defaultModel);
  const circuitMeta = circuit.open
    ? { circuitOpen: true, circuitCooldownUntil: circuit.cooldownUntil }
    : { circuitOpen: false };

  switch (provider.kind) {
    case "external_brain_agent":
    case "external_agent_import":
      return {
        providerId: provider.id,
        name: provider.name,
        kind: provider.kind,
        enabled: true,
        isDefault: provider.isDefault,
        available: true,
        status: "ready",
        ...circuitMeta,
        detail:
          "Delegates image generation to external Brain / local import (zero local dependencies).",
      };
    case "agy_cli":
    case "codex_cli":
    case "cli_agent": {
      const defaultCmd =
        provider.kind === "agy_cli" ? "agy" : provider.kind === "codex_cli" ? "codex" : "";
      const cmd = provider.command?.trim() || defaultCmd;
      const resolved = resolveImageProviderBinary(cmd);
      return {
        providerId: provider.id,
        name: provider.name,
        kind: provider.kind,
        enabled: true,
        isDefault: provider.isDefault,
        available: Boolean(resolved) && !circuit.open,
        status: resolved && !circuit.open ? "ready" : "blocked",
        resolvedCommand: resolved,
        ...circuitMeta,
        detail: circuit.open
          ? `Circuit open until ${circuit.cooldownUntil}: ${circuit.reason}`
          : resolved
            ? `CLI command resolved at ${resolved}`
            : `CLI command '${cmd || "(unset)"}' not found on PATH.`,
      };
    }
    case "mcp_tool": {
      if (provider.transport === "http") {
        const ok = Boolean(provider.url && /^https?:\/\//i.test(provider.url));
        return {
          providerId: provider.id,
          name: provider.name,
          kind: provider.kind,
          enabled: true,
          isDefault: provider.isDefault,
          available: ok && !circuit.open,
          status: ok && !circuit.open ? "ready" : "blocked",
          resolvedCommand: provider.url,
          ...circuitMeta,
          detail: circuit.open
            ? `Circuit open until ${circuit.cooldownUntil}: ${circuit.reason}`
            : ok
              ? `HTTP companion MCP configured (${provider.url}).`
              : "Missing or invalid HTTP MCP URL.",
        };
      }
      const resolved = resolveImageProviderBinary(provider.command);
      return {
        providerId: provider.id,
        name: provider.name,
        kind: provider.kind,
        enabled: true,
        isDefault: provider.isDefault,
        available: Boolean(resolved) && !circuit.open,
        status: resolved && !circuit.open ? "ready" : "blocked",
        resolvedCommand: resolved,
        ...circuitMeta,
        detail: circuit.open
          ? `Circuit open until ${circuit.cooldownUntil}: ${circuit.reason}`
          : resolved
            ? `Stdio MCP command resolved at ${resolved}`
            : `Stdio MCP command '${provider.command || "(unset)"}' not found on PATH.`,
      };
    }
    case "openai_compatible_image": {
      const { baseUrl, apiKey, model } = resolveImageProviderEnvCredentials(provider, env);
      const ok = Boolean(baseUrl && apiKey && model);
      return {
        providerId: provider.id,
        name: provider.name,
        kind: provider.kind,
        enabled: true,
        isDefault: provider.isDefault,
        available: ok && !circuit.open,
        status: ok && !circuit.open ? "ready" : "blocked",
        ...circuitMeta,
        detail: circuit.open
          ? `Circuit open until ${circuit.cooldownUntil}: ${circuit.reason}`
          : ok
            ? `OpenAI-compatible image endpoint configured (${provider.baseUrlEnv ?? "default"}).`
            : `Missing env vars (${[provider.baseUrlEnv, provider.apiKeyEnv, provider.modelEnv].filter(Boolean).join(", ")}).`,
      };
    }
    case "http_protocol": {
      const module = defaultImageProviderRegistry.get(provider.id);
      if (module) {
        const probe = module.probe(provider, undefined, env);
        const ok = probe.available;
        return {
          providerId: provider.id,
          name: provider.name,
          kind: provider.kind,
          enabled: true,
          isDefault: provider.isDefault,
          available: ok && !circuit.open,
          status: ok && !circuit.open ? "ready" : "blocked",
          resolvedCommand: probe.resolvedCommand ?? provider.endpointUrl,
          ...circuitMeta,
          detail: circuit.open
            ? `Circuit open until ${circuit.cooldownUntil}: ${circuit.reason}`
            : probe.detail,
        };
      }
      const ok = Boolean(provider.endpointUrl && /^https?:\/\//i.test(provider.endpointUrl));
      return {
        providerId: provider.id,
        name: provider.name,
        kind: provider.kind,
        enabled: true,
        isDefault: provider.isDefault,
        available: ok && !circuit.open,
        status: ok && !circuit.open ? "ready" : "blocked",
        resolvedCommand: provider.endpointUrl,
        ...circuitMeta,
        detail: circuit.open
          ? `Circuit open until ${circuit.cooldownUntil}: ${circuit.reason}`
          : ok
            ? `HTTP reference protocol endpoint (${provider.endpointUrl}).`
            : "Missing or invalid endpointUrl.",
      };
    }
    default:
      return {
        providerId: provider.id,
        name: provider.name,
        kind: provider.kind,
        enabled: true,
        isDefault: provider.isDefault,
        available: false,
        status: "blocked",
        ...circuitMeta,
        detail: `Unsupported image provider kind '${String(provider.kind)}'.`,
      };
  }
}

function selectProvider(
  providers: readonly DiffusionProviderPlugin[],
  requestedId?: string,
): DiffusionProviderPlugin {
  const candidates = disabledApprovalCandidates(providers);
  if (requestedId) {
    const found = providers.find((item) => item.id === requestedId);
    if (!found) {
      throw new Error(
        `Unknown image provider '${requestedId}'. Available: ${providers.map((p) => p.id).join(", ")}`,
      );
    }
    if (!found.enabled || isToolDisabled(found.id)) {
      throw new ResourceDisabledError("imageProviders", found.id, undefined, candidates);
    }
    return found;
  }
  const enabled = providers.filter((item) => item.enabled && !isToolDisabled(item.id));
  const selected = enabled.find((item) => item.isDefault) ?? enabled[0];
  if (!selected) {
    throw new ResourceDisabledError(
      "imageProviders",
      providers[0]?.id ?? "external-brain-image-gen",
      undefined,
      candidates,
    );
  }
  return selected;
}

function normalizeReferences(input: ImageGenerateRequest): {
  validReferences: ImageReferenceEntryLike[];
  validRefPaths: string[];
  structuredRequests: ImageReferenceInput[];
  initialDropped: DroppedImageReferenceRecord[];
} {
  const seen = new Set<string>();
  const validReferences: ImageReferenceEntryLike[] = [];
  const validRefPaths: string[] = [];
  const structuredRequests: ImageReferenceInput[] = [];
  const initialDropped: DroppedImageReferenceRecord[] = [];

  const combined: ImageReferenceInput[] = [
    ...(input.references ?? []),
    ...(input.referencePaths ?? []).map((sourcePath) => ({
      sourcePath,
      role: input.role ?? "style_reference",
    })),
  ];

  for (const entry of combined) {
    const resolved = path.resolve(entry.sourcePath);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const isValid =
      /\.(png|jpe?g|webp)$/i.test(resolved) &&
      Boolean(fs.lstatSync(resolved, { throwIfNoEntry: false })?.isFile());
    if (!isValid) {
      initialDropped.push({
        role: entry.role,
        ...(entry.label ? { label: entry.label } : {}),
        reason: "Reference file does not exist or is not a readable local PNG, JPEG, or WebP.",
      });
      continue;
    }
    validRefPaths.push(resolved);
    const normalized: ImageReferenceInput = {
      sourcePath: resolved,
      role: entry.role,
      ...(entry.label ? { label: entry.label } : {}),
      ...(entry.gridCell ? { gridCell: entry.gridCell } : {}),
      ...(entry.notes ? { notes: entry.notes } : {}),
    };
    structuredRequests.push(normalized);
    validReferences.push({
      role: normalized.role,
      sourcePath: normalized.sourcePath,
      ...(normalized.label ? { label: normalized.label } : {}),
      ...(normalized.gridCell ? { gridCell: normalized.gridCell } : {}),
      ...(normalized.notes ? { notes: normalized.notes } : {}),
    });
  }

  return { validReferences, validRefPaths, structuredRequests, initialDropped };
}

function getReferenceLimits(provider: DiffusionProviderPlugin, referenceCount: number) {
  const capacity = evaluateReferenceCapacity(provider, referenceCount);
  const bounded = {
    capacity,
    effective: capacity.maxAllowed,
    reason:
      (provider.supportsReferenceImages === false ? capacity.reason : undefined) ??
      `Provider '${provider.id}' supports at most ${capacity.maxAllowed} reference image(s) (referenceMode='${provider.referenceMode ?? "bounded"}').`,
  };
  if (provider.kind === "openai_compatible_image" && capacity.maxAllowed > 1) {
    return {
      ...bounded,
      effective: 1,
      reason: `Provider '${provider.id}' /images/edits accepts a single primary image.`,
    };
  }
  if (provider.kind !== "mcp_tool") return bounded;

  // The template expander substitutes placeholders in values only, without whitespace.
  const templateValues = JSON.stringify(provider.mcpArgsTemplate, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value) ? Object.values(value) : value,
  );
  const binding = evaluateMcpTemplateRefBinding({ values: templateValues }, capacity.maxAllowed);
  if (binding.droppedCount === 0) return bounded;
  return {
    ...bounded,
    effective: binding.appliedCount,
    reason:
      binding.appliedCount === 1
        ? `MCP provider '${provider.id}' args template binds only primaryReferencePath.`
        : `MCP provider '${provider.id}' args template does not bind reference images.`,
  };
}

function readPngHeaderDimensions(filePath: string): { width: number; height: number } | undefined {
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const header = Buffer.alloc(24);
      const read = fs.readSync(fd, header, 0, 24, 0);
      if (read < 24) return undefined;
      if (
        header[0] === 0x89 &&
        header[1] === 0x50 &&
        header[2] === 0x4e &&
        header[3] === 0x47 &&
        header.toString("ascii", 12, 16) === "IHDR"
      ) {
        const width = header.readUInt32BE(16);
        const height = header.readUInt32BE(20);
        if (width > 0 && height > 0) return { width, height };
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function safeProbeDimensions(filePath: string): { width: number; height: number } | undefined {
  try {
    return probeImageDimensions(filePath);
  } catch {
    return readPngHeaderDimensions(filePath);
  }
}

async function alignGeneratedResolution(
  filePath: string,
  targetWidth: number,
  targetHeight: number,
  fitMode: ImageFitMode,
  signal?: AbortSignal,
): Promise<{
  actualWidth?: number;
  actualHeight?: number;
  resolutionMismatch?: ImageResolutionMismatchInfo;
  fitApplied?: "exact_resize" | "exact_crop";
}> {
  const probed = safeProbeDimensions(filePath);
  if (!probed) return {};
  if (probed.width === targetWidth && probed.height === targetHeight) {
    return { actualWidth: probed.width, actualHeight: probed.height };
  }
  if (fitMode === "preserve") {
    return {
      actualWidth: probed.width,
      actualHeight: probed.height,
      resolutionMismatch: {
        requestedWidth: targetWidth,
        requestedHeight: targetHeight,
        actualWidth: probed.width,
        actualHeight: probed.height,
      },
    };
  }

  const parsed = path.parse(filePath);
  const alignedPath = path.join(parsed.dir, `${parsed.name}.aligned${parsed.ext || ".png"}`);
  const vf =
    fitMode === "exact_crop"
      ? `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=increase:flags=lanczos,crop=${targetWidth}:${targetHeight}`
      : `scale=${targetWidth}:${targetHeight}:flags=lanczos`;
  await runFfmpeg(
    [
      "-hide_banner",
      "-v",
      "error",
      "-nostdin",
      "-y",
      "-filter_threads",
      "1",
      "-i",
      filePath,
      "-vf",
      vf,
      "-frames:v",
      "1",
      "-threads",
      "1",
      "-update",
      "1",
      alignedPath,
    ],
    { signal },
  );
  fs.renameSync(alignedPath, filePath);
  const after = safeProbeDimensions(filePath);
  return {
    actualWidth: after?.width ?? targetWidth,
    actualHeight: after?.height ?? targetHeight,
    fitApplied: fitMode,
  };
}

async function invokeSingleAutomatedProvider(
  provider: DiffusionProviderPlugin,
  input: ImageGenerateRequest,
  outputPath: string,
  validReferences: ImageReferenceEntryLike[],
  validRefPaths: string[],
  signal: AbortSignal | undefined,
  env: NodeJS.ProcessEnv,
): Promise<{
  outputPath: string;
  model?: string;
  seed?: number;
  revisedPrompt?: string;
  appliedReferences: AppliedImageReferenceRecord[];
  droppedReferences: DroppedImageReferenceRecord[];
}> {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  if (fs.existsSync(outputPath)) {
    fs.rmSync(outputPath, { force: true });
  }

  const resolutionOptions = {
    stage: input.stage,
    resolutionTier: input.resolutionTier,
    quality: input.quality,
    sizeOverride: input.sizeOverride,
  };

  if (provider.kind === "openai_compatible_image") {
    const result = await runOpenAiCompatibleImageGeneration({
      provider,
      prompt: input.prompt,
      width: input.width,
      height: input.height,
      ...resolutionOptions,
      model: input.model,
      outputPath,
      referenceImages: validReferences,
      signal,
      env,
    });
    const finalPath = result.imageBase64
      ? writeBase64ImageFile(outputPath, result.imageBase64, result.mimeType)
      : (result.outputPath ?? outputPath);
    return {
      outputPath: finalPath,
      model: result.model,
      seed: input.seed,
      revisedPrompt: result.revisedPrompt,
      appliedReferences: result.appliedReferences,
      droppedReferences: result.droppedReferences,
    };
  }

  if (provider.kind === "http_protocol") {
    const specializedModule = defaultImageProviderRegistry.get(provider.id);
    const parsed = specializedModule
      ? await specializedModule.generate({
          registry: PluginRegistryConfigSchema.parse({ imageProviders: [provider] }),
          provider,
          signal,
          env,
          request: {
            projectId: input.projectId,
            scope: "project",
            mediaKind: "image",
            prompt: input.prompt,
            negativePrompt: input.negativePrompt,
            width: input.width,
            height: input.height,
            model: input.model ?? provider.defaultModel,
            seed: input.seed,
            referencePaths: validRefPaths,
            referenceImages: validReferences,
            outputPath,
            extra: {
              stage: input.stage,
              resolutionTier: input.resolutionTier,
              quality: input.quality,
            },
          },
        })
      : await runHttpProtocolImageGeneration({
          provider,
          payload: {
            projectId: input.projectId,
            scope: "project",
            mediaKind: "image",
            prompt: input.prompt,
            negativePrompt: input.negativePrompt,
            width: input.width,
            height: input.height,
            model: input.model ?? provider.defaultModel,
            seed: input.seed,
            referencePaths: validRefPaths,
            referenceImages: validReferences,
            outputPath,
          },
          signal,
          env,
        });
    if (!parsed.ok) {
      throw new Error(parsed.error || `HTTP image provider '${provider.id}' returned ok=false`);
    }
    const finalPath = parsed.imageBase64
      ? writeBase64ImageFile(outputPath, parsed.imageBase64, parsed.mimeType)
      : (parsed.outputPath ?? outputPath);
    if (!verifyLocalImageFile(finalPath)) {
      throw new Error(`Provider '${provider.id}' did not produce a valid image file`);
    }
    return {
      outputPath: finalPath,
      model: parsed.model ?? input.model,
      seed: parsed.seed ?? input.seed,
      revisedPrompt: parsed.revisedPrompt,
      appliedReferences: validReferences
        .filter((ref) => Boolean(ref.sourcePath))
        .map((ref) => ({
          role: ref.role,
          resolvedPath: ref.sourcePath!,
          ...(ref.label ? { label: ref.label } : {}),
          ...(ref.gridCell ? { gridCell: ref.gridCell } : {}),
        })),
      droppedReferences: [],
    };
  }

  if (provider.kind === "mcp_tool") {
    if (!provider.transport || !provider.mcpToolName?.trim()) {
      throw new Error(`MCP image provider '${provider.id}' requires transport and mcpToolName.`);
    }
    const parsed = await runMcpToolImageGeneration({
      provider,
      mcpTransport: {
        id: provider.id,
        pool: "imageProviders",
        transport: provider.transport,
        command: provider.command,
        args: provider.args,
        url: provider.url,
        env: provider.env,
        passEnv: provider.passEnv,
      },
      templateVars: {
        prompt: input.prompt,
        negativePrompt: input.negativePrompt,
        width: input.width,
        height: input.height,
        outputPath,
        seed: input.seed,
        model: input.model ?? provider.defaultModel,
        projectId: input.projectId,
        primaryReferencePath: validRefPaths[0],
        referencePaths: validRefPaths,
        referenceImages: validReferences,
      },
      outputPath,
      model: input.model,
    });
    const finalPath = parsed.imageBase64
      ? writeBase64ImageFile(outputPath, parsed.imageBase64, parsed.mimeType)
      : (parsed.outputPath ?? outputPath);
    return {
      outputPath: finalPath,
      model: parsed.model ?? input.model,
      seed: input.seed,
      appliedReferences: validReferences.map((ref) => ({
        role: ref.role,
        resolvedPath: ref.sourcePath!,
        ...(ref.label ? { label: ref.label } : {}),
        ...(ref.gridCell ? { gridCell: ref.gridCell } : {}),
      })),
      droppedReferences: [],
    };
  }

  if (provider.kind === "cli_agent") {
    const parsed = await runCliAgentImageGeneration({
      provider,
      payload: {
        projectId: input.projectId,
        scope: "project",
        mediaKind: "image",
        prompt: input.prompt,
        negativePrompt: input.negativePrompt,
        width: input.width,
        height: input.height,
        model: input.model ?? provider.defaultModel,
        seed: input.seed,
        referencePaths: validRefPaths,
        referenceImages: validReferences,
        outputPath,
      },
    });
    if (!parsed.ok) {
      throw new Error(parsed.error || `CLI image provider '${provider.id}' reported failure`);
    }
    const finalPath = parsed.imageBase64
      ? writeBase64ImageFile(outputPath, parsed.imageBase64, parsed.mimeType)
      : (parsed.outputPath ?? outputPath);
    if (!verifyLocalImageFile(finalPath)) {
      throw new Error(`CLI image provider '${provider.id}' did not write a valid image`);
    }
    return {
      outputPath: finalPath,
      model: parsed.model ?? input.model,
      seed: parsed.seed ?? input.seed,
      appliedReferences: validReferences
        .filter((ref) => Boolean(ref.sourcePath))
        .map((ref) => ({
          role: ref.role,
          resolvedPath: ref.sourcePath!,
          ...(ref.label ? { label: ref.label } : {}),
          ...(ref.gridCell ? { gridCell: ref.gridCell } : {}),
        })),
      droppedReferences: [],
    };
  }

  if (provider.kind === "codex_cli") {
    const result = await runCodexCliImageGeneration(provider, {
      prompt: input.prompt,
      negativePrompt: input.negativePrompt,
      width: input.width,
      height: input.height,
      ...resolutionOptions,
      model: input.model ?? provider.defaultModel,
      seed: input.seed,
      outputPath,
      referenceImages: validReferences,
      env,
    });
    return {
      outputPath: result.outputPath,
      model: result.model,
      seed: input.seed,
      appliedReferences: result.appliedReferences,
      droppedReferences: result.droppedReferences,
    };
  }

  // agy_cli
  const result = await runAgyCliImageGeneration(provider, {
    prompt: input.prompt,
    negativePrompt: input.negativePrompt,
    width: input.width,
    height: input.height,
    model: input.model ?? provider.defaultModel,
    outputPath,
    referenceImages: validReferences,
  });
  return {
    outputPath: result.outputPath,
    model: result.model,
    seed: input.seed,
    appliedReferences: result.appliedReferences,
    droppedReferences: result.droppedReferences,
  };
}

export async function generateImageWithProvider(
  rawProviders: readonly (DiffusionProviderPlugin | Record<string, unknown>)[],
  rawInput: z.input<typeof ImageGenerateRequestSchema>,
  options?: ImageGenerationOptions,
): Promise<ImageGenerateResult> {
  const providers = normalizeImageProviders(rawProviders);
  const input = ImageGenerateRequestSchema.parse(rawInput);
  const generationOptions = {
    stage: input.stage,
    resolutionTier: input.resolutionTier,
    quality: input.quality,
  };
  const env = options?.env ?? process.env;
  const breaker = options?.circuitBreaker ?? defaultWorkerCircuitBreaker;
  const primary = selectProvider(providers, input.providerId);
  const promptHash = createHash("sha256")
    .update(
      JSON.stringify({
        prompt: input.prompt,
        negativePrompt: input.negativePrompt ?? "",
        width: input.width,
        height: input.height,
        seed: input.seed ?? null,
      }),
    )
    .digest("hex");
  const { validReferences, validRefPaths, structuredRequests, initialDropped } =
    normalizeReferences(input);
  const fallbackTrail: ImageFallbackTrailEntry[] = [];

  const otherEnabled = providers.filter(
    (p) => p.id !== primary.id && p.enabled && !isToolDisabled(p.id),
  );
  const otherEnabledAutomated = otherEnabled.filter((p) => !isDelegatedKind(p.kind));

  const buildDelegationResult = (provider: DiffusionProviderPlugin): ImageGenerateResult => ({
    status: "delegate_to_brain",
    providerId: provider.id,
    promptHash,
    ...generationOptions,
    fallbackProviders: otherEnabled.filter((p) => p.id !== provider.id).map((p) => p.id),
    instruction:
      "Use the external Brain's built-in image generation tool to create this image, then call image_generate(action='import') with the generated file path.",
    request: {
      prompt: input.prompt,
      negativePrompt: input.negativePrompt,
      width: input.width,
      height: input.height,
      model: input.model ?? provider.defaultModel,
      seed: input.seed,
      referencePaths: validRefPaths,
      references: structuredRequests,
    },
    appliedReferences: validReferences
      .filter((ref) => Boolean(ref.sourcePath))
      .map((ref) => ({
        role: ref.role,
        resolvedPath: ref.sourcePath!,
        ...(ref.label ? { label: ref.label } : {}),
        ...(ref.gridCell ? { gridCell: ref.gridCell } : {}),
      })),
    droppedReferences: initialDropped,
    fallbackTrail,
    nextTool: "image_generate",
    nextArgumentsTemplate: {
      action: "import",
      projectId: input.projectId,
      sourcePath: "<path-to-generated-image>",
      providerId: provider.id,
      promptHash,
      ...(input.role ? { role: input.role } : {}),
      ...(input.seed !== undefined ? { seed: input.seed } : {}),
      ...(input.styleAnchorId ? { styleAnchorId: input.styleAnchorId } : {}),
      ...(input.assetId ? { assetId: input.assetId } : {}),
    },
  });

  if (isDelegatedKind(primary.kind)) {
    if (options?.preferAutomatedOverDelegation && otherEnabledAutomated.length > 0) {
      fallbackTrail.push({
        providerId: primary.id,
        status: "skipped_delegated",
        detail:
          "Skipped delegated external Brain provider in automated mode; routing to enabled automated providers.",
      });
    } else {
      return buildDelegationResult(primary);
    }
  }

  const candidates = isDelegatedKind(primary.kind)
    ? [...otherEnabledAutomated]
    : input.allowFallback
      ? [primary, ...otherEnabledAutomated]
      : [primary];
  const candidateChain = candidates.map((candidate) => {
    const referenceProvider =
      candidate.referenceMode === "none"
        ? { ...candidate, supportsReferenceImages: false }
        : candidate;
    return {
      candidate,
      referenceProvider,
      limits: getReferenceLimits(referenceProvider, validReferences.length),
    };
  });
  if (input.allowFallback && validReferences.length > 0) {
    const fits = (limit: number) => Number(limit >= validReferences.length);
    candidateChain.sort((a, b) => fits(b.limits.effective) - fits(a.limits.effective));
  }

  const attemptedEnabled: AttemptedEnabledResource[] = [];

  for (const { candidate, referenceProvider, limits } of candidateChain) {
    options?.signal?.throwIfAborted();
    if (!limits.capacity.ok && candidateChain.length === 1) {
      try {
        assertReferenceCapacity(referenceProvider, validReferences.length, input);
      } catch {
        const { maxAllowed, receivedCount, reason } = limits.capacity;
        if (referenceProvider.supportsReferenceImages === false) throw new Error(reason);
        throw new Error(
          `Provider '${candidate.id}' supports at most ${maxAllowed} reference image(s) (referenceMode='${candidate.referenceMode ?? "bounded"}'), received ${receivedCount}. Pass allowFallback=true to route to a multi-reference provider or allowDropExcessRefs=true to proceed with only the first ${maxAllowed}.`,
        );
      }
    }
    const effectiveModel = input.model ?? candidate.defaultModel;
    const circuit = breaker.check(candidate.id, effectiveModel);
    if (circuit.open) {
      const msg = `Circuit open until ${circuit.cooldownUntil}: ${circuit.reason}`;
      fallbackTrail.push({
        providerId: candidate.id,
        status: "skipped_circuit_open",
        detail: msg,
      });
      attemptedEnabled.push({ id: candidate.id, error: msg });
      if (!input.allowFallback && candidateChain.length === 1) {
        throw new Error(`Image provider '${candidate.id}' is temporarily blocked (${msg}).`);
      }
      continue;
    }

    const acceptedReferences = validReferences.slice(0, limits.effective);
    const acceptedRefPaths = validRefPaths.slice(0, limits.effective);
    const excessReferences = validReferences.slice(limits.effective).map((ref) => ({
      role: ref.role,
      ...(ref.label ? { label: ref.label } : {}),
      reason: limits.reason,
    }));
    try {
      const invoked = options?.invokeProvider
        ? await options.invokeProvider(candidate, {
            request: input,
            outputPath: input.outputPath,
            validReferences: acceptedReferences,
            validRefPaths: acceptedRefPaths,
            signal: options.signal,
            env,
          })
        : await invokeSingleAutomatedProvider(
            candidate,
            input,
            input.outputPath,
            acceptedReferences,
            acceptedRefPaths,
            options?.signal,
            env,
          );
      options?.signal?.throwIfAborted();
      const aligned = await alignGeneratedResolution(
        invoked.outputPath,
        input.width,
        input.height,
        input.fitMode,
        options?.signal,
      );
      options?.signal?.throwIfAborted();
      breaker.recordSuccess(candidate.id, effectiveModel);
      return {
        status: "completed",
        providerId: candidate.id,
        kind: candidate.kind,
        outputPath: invoked.outputPath,
        promptHash,
        ...generationOptions,
        model: invoked.model,
        seed: invoked.seed ?? input.seed,
        revisedPrompt: invoked.revisedPrompt,
        appliedReferences: invoked.appliedReferences,
        droppedReferences: [...initialDropped, ...excessReferences, ...invoked.droppedReferences],
        fallbackTrail,
        ...aligned,
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (
        options?.signal?.aborted ||
        (error as Error | undefined)?.name === "AbortError" ||
        error instanceof ResourceDisabledError ||
        code === "RESOURCE_DISABLED" ||
        code === "EEXIST" ||
        code === "CONTENT_FILTERED" ||
        /\b(?:CONTENT_FILTERED|EEXIST)\b/.test(detail)
      ) {
        throw error;
      }
      breaker.recordFailure(candidate.id, detail, effectiveModel);
      fallbackTrail.push({
        providerId: candidate.id,
        status: "failed",
        detail,
      });
      attemptedEnabled.push({ id: candidate.id, error: detail });
      if (!input.allowFallback && candidateChain.length === 1) {
        throw error;
      }
    }
  }

  throw new ResourceFallbackExhaustedError(
    "imageProviders",
    attemptedEnabled,
    disabledApprovalCandidates(providers),
  );
}
