import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  type ApprovalCandidate,
  buildApprovalRequiredHint,
  isToolDisabled,
  ResourceDisabledError,
  ResourceFallbackExhaustedError,
} from "../../../../platform/config/runtimeContext.js";
import type {
  ImageGenerationStage,
  ImageQuality,
  ImageResolutionTier,
} from "../../../../platform/contracts/pluginRegistry.js";
import { runFfmpegSync } from "../../../../platform/drivers/ffmpegDriver.js";
import {
  computeComposition3x3,
  extractPaletteFromRgb64,
  readImagePixels64x64,
} from "../../../../platform/media-utils/imageMetrics.js";
import { resolveImageRequestResolution } from "../../../../resources/src/imageProviders/resolution.js";
import { assertReferenceCapacity } from "../../../../resources/src/imageProviders/shared.js";
import {
  defaultImageProviderRegistry,
  evaluateImageProviderReferenceCapacity,
  imageProviderReferenceLimits,
} from "../image/imageProviderRegistry.js";
import {
  allImageProviders,
  type DiffusionProviderPlugin,
  type PluginRegistryConfig,
  REFERENCE_PROTOCOL_VERSION,
  ReferenceImageGenerationOptionsSchema,
  type ReferenceProtocolRequest,
  ReferenceProtocolRequestSchema,
  type ReferenceProtocolResponse,
} from "./contracts/plugins.js";
import {
  type AssetRecord,
  type ProjectState,
  type VisualBibleLock,
  VisualBibleLockSchema,
} from "./contracts/project.js";
import {
  type AppliedReference,
  AppliedReferenceSchema,
  type DroppedReference,
  DroppedReferenceSchema,
  type PromptBlueprintInput,
  type PromptLintIssue,
  type ReferenceImageInput,
  type ReferenceImageRole,
  ReferenceImageRoleSchema,
  type TargetModelMode,
} from "./contracts/promptBlueprint.js";
import {
  type MotionSample,
  type ReferenceArtifact,
  ReferenceArtifactSchema,
  type ReferenceDelegation,
  ReferenceDelegationSchema,
  type ReferenceRole,
  type ReferenceScope,
  type VisualTokenSummary,
  VisualTokenSummarySchema,
} from "./contracts/reference.js";
import { COMPONENT_PROP_SCHEMAS, type ComponentId } from "./contracts/templates.js";
import { sha256File, sha256Json, shortId } from "./hash.js";
import type { IVideoWorkspace } from "./interfaces.js";
import { extractVideoFrameAsset } from "./mediaEdit.js";
import { probeMedia } from "./mediaProbe.js";
import { resolveContainedPath } from "./paths.js";
import { resolveDiffusionEnvCredentials } from "./pluginRegistry.js";
import { findPreset, resolvePresetFile } from "./presetCatalog.js";
import { compilePromptBlueprint } from "./promptCompiler/registry.js";

const SIDE = 64;
const PIXELS = SIDE * SIDE;
const round1 = (value: number) => Math.round(value * 10) / 10;
const INHERITABLE_PROJECT_ANCHOR_ROLES = new Set<ReferenceImageRole>([
  "identity_truth",
  "style_reference",
  "prop_sheet",
  "texture_anchor",
]);
const MAX_MERGED_REFERENCES = 8;

function ffmpeg(args: string[]): Buffer {
  const result = runFfmpegSync(["-hide_banner", "-nostdin", "-v", "error", ...args], {
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `FFmpeg exited with ${result.signal ?? result.status}: ${result.stderr.toString().trim()}`,
    );
  }
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? "");
}

/** Shared sample grid for visual tokens, inter-frame motion and still comparison. */
export function readReferencePixels(imagePath: string) {
  return readImagePixels64x64(imagePath);
}

/** Extracts area-dominant swatches, border-voted background, and vibrant accent from a 64x64 RGB24 buffer. */
export function extractPaletteFromRgb(rgb: Buffer): {
  dominantColors: string[];
  suggestedBackgroundHex: string;
  suggestedAccentHex: string;
} {
  return extractPaletteFromRgb64(rgb);
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}
function mean(luma: Float64Array) {
  return luma.reduce((sum, value) => sum + value, 0) / luma.length;
}

export function extractImageVisualTokens(imagePath: string): VisualTokenSummary {
  const { width, height } = probeMedia(imagePath);
  const divisor = gcd(width, height);
  const { rgb, luma } = readImagePixels64x64(imagePath);
  const average = mean(luma);
  const meanLuma = round1(average);
  const variance = luma.reduce((sum, value) => sum + (value - average) ** 2, 0) / PIXELS;
  return VisualTokenSummarySchema.parse({
    width,
    height,
    aspectRatio: `${width / divisor}:${height / divisor}`,
    ...extractPaletteFromRgb64(rgb),
    meanLuma,
    polarity: meanLuma < 128 ? "dark" : "light",
    // Equal parts black and white reach the maximum standard deviation of 127.5.
    contrastScore: round1((Math.sqrt(variance) * 100) / 127.5),
    ...computeComposition3x3(luma),
  });
}

export function analyzeVideoReference(
  videoPath: string,
  outDir: string,
): {
  keyframePaths: string[];
  previewImagePath: string;
  visualTokens: VisualTokenSummary;
} {
  const { durationSec, fps, width, height } = probeMedia(videoPath);
  if (!(durationSec > 0 && width > 0 && height > 0))
    throw new Error("Expected a video with positive duration and dimensions");
  fs.mkdirSync(outDir, { recursive: true });
  const frameCount = fps > 0 ? Math.max(1, Math.round(durationSec * fps)) : undefined;
  const count = Math.min(6, frameCount ?? 6);
  const keyframePaths: string[] = [];
  const samples: MotionSample[] = [];
  let previous: Buffer | undefined;
  for (let index = 0; index < count; index++) {
    const fraction = (index + 0.5) / count;
    const time = frameCount ? Math.floor(fraction * frameCount) / fps : fraction * durationSec;
    const timeSec = Math.floor(time * 1e6) / 1e6;
    const filename = `ref-kf-${String(samples.length + 1).padStart(2, "0")}.png`;
    const target = resolveContainedPath(outDir, filename);
    ffmpeg([
      "-n",
      "-ss",
      timeSec.toFixed(6),
      "-i",
      path.resolve(videoPath),
      "-frames:v",
      "1",
      "-threads",
      "1",
      "-update",
      "1",
      target,
    ]);
    // A longer audio stream can extend the container past the last video frame.
    if (!fs.existsSync(target)) break;
    const { rgb, luma } = readReferencePixels(target);
    let delta = 0;
    if (previous) {
      for (let i = 0; i < rgb.length; i++) delta += Math.abs(rgb[i]! - previous[i]!);
    }
    samples.push({
      timeSec,
      meanLuma: round1(mean(luma)),
      motionEnergy: round1((delta * 100) / (255 * rgb.length)),
    });
    keyframePaths.push(target);
    previous = rgb;
  }
  if (samples.length === 0) throw new Error("No video frames could be extracted");
  const previewImagePath = keyframePaths[Math.floor(keyframePaths.length / 2)]!;
  const visualTokens = extractImageVisualTokens(previewImagePath);
  // The first frame has no predecessor, so average over transitions only.
  const averageMotionEnergy = round1(
    samples.reduce((sum, s) => sum + s.motionEnergy, 0) / Math.max(1, samples.length - 1),
  );
  const peak = samples.reduce((a, b) => (b.motionEnergy > a.motionEnergy ? b : a));
  visualTokens.motionSummary = {
    durationSec,
    samples,
    averageMotionEnergy,
    peakMotionTimeSec: peak.timeSec,
    pacingHint:
      averageMotionEnergy < 5 ? "calm" : averageMotionEnergy < 15 ? "moderate" : "energetic",
  };
  return {
    keyframePaths,
    previewImagePath,
    visualTokens: VisualTokenSummarySchema.parse(visualTokens),
  };
}

export interface ImportReferenceInput {
  /** Reference scope; defaults to `shot` when `shotId` is supplied, otherwise `project`. */
  scope?: ReferenceScope;
  shotId?: string;
  sourcePath: string;
  providerId?: string;
  role?: ReferenceRole;
  prompt?: string;
  model?: string;
  seed?: number;
  notes?: string;
  promoteToAsset?: boolean;
  assetId?: string;
  bindToShotProp?: string;
  autoBindShot?: boolean;
}

export interface GenerateReferenceInput extends Omit<ImportReferenceInput, "sourcePath"> {
  prompt?: string;
  negativePrompt?: string;
  blueprint?: PromptBlueprintInput;
  referenceImages?: ReferenceImageInput[];
  entityIds?: string[];
  shotPairId?: string;
  inheritStyleBible?: boolean;
  /** Append project-scoped image references after explicit `referenceImages` (default false). */
  inheritProjectReferences?: boolean;
  /** Allow generation even when prompt lint returns severity="error" issues (default false). */
  allowLintErrors?: boolean;
  /** Defaults to true when providerId is omitted. */
  allowFallback?: boolean;
  targetModelMode?: TargetModelMode;
  mediaKind?: "image" | "video";
  width?: number;
  height?: number;
  stage?: ImageGenerationStage;
  resolutionTier?: ImageResolutionTier;
  quality?: ImageQuality;
  extra?: Record<string, unknown>;
}

function resolveReferenceImageRequest(
  provider: DiffusionProviderPlugin,
  storyboard: ProjectState["storyboard"],
  input: GenerateReferenceInput,
) {
  const supplied = ReferenceImageGenerationOptionsSchema.parse({
    stage: input.stage ?? input.extra?.stage,
    resolutionTier: input.resolutionTier ?? input.extra?.resolutionTier,
    quality: input.quality ?? input.extra?.quality,
  });
  const resolved = resolveImageRequestResolution(provider, {
    fallbackWidth: storyboard.width,
    fallbackHeight: storyboard.height,
    ...supplied,
  });
  const useProviderDimensions = input.width === undefined && input.height === undefined;
  return {
    width: input.width ?? (useProviderDimensions ? resolved.width : storyboard.width),
    height: input.height ?? (useProviderDimensions ? resolved.height : storyboard.height),
    stage: resolved.stage,
    resolutionTier: supplied.resolutionTier,
    quality: resolved.quality,
  };
}

function loadShotProject(workspace: IVideoWorkspace, projectId: string, shotId: string) {
  const project = workspace.loadProject(projectId);
  if (project.id !== projectId || !project.storyboard.shots.some((shot) => shot.id === shotId)) {
    throw new Error(`Shot '${shotId}' not found in project '${projectId}'`);
  }
  return project;
}

/** Resolves reference scope/owner; an omitted `shotId` defaults to project scope. */
function resolveReferenceScope(input: { scope?: ReferenceScope; shotId?: string }): {
  scope: ReferenceScope;
  shotId: string | undefined;
} {
  const shotId = input.shotId?.trim() || undefined;
  if (input.scope !== undefined && input.scope !== "project" && input.scope !== "shot") {
    throw new Error(`Invalid reference scope '${String(input.scope)}'. Use 'project' or 'shot'.`);
  }
  if (input.scope === "project") return { scope: "project", shotId: undefined };
  if (input.scope === "shot") {
    if (!shotId) {
      throw new Error(
        "Shot-scoped references require a shotId (set scope='project' for project-level references).",
      );
    }
    return { scope: "shot", shotId };
  }
  return shotId ? { scope: "shot", shotId } : { scope: "project", shotId: undefined };
}

function loadScopedProject(
  workspace: IVideoWorkspace,
  projectId: string,
  scope: ReferenceScope,
  shotId?: string,
) {
  const project = workspace.loadProject(projectId);
  if (scope === "shot") {
    if (!shotId) {
      throw new Error(
        "Shot-scoped references require a shotId (set scope='project' for project-level references).",
      );
    }
    if (project.id !== projectId || !project.storyboard.shots.some((shot) => shot.id === shotId)) {
      throw new Error(`Shot '${shotId}' not found in project '${projectId}'`);
    }
  }
  return project;
}

/**
 * Canonical roles accepted by prompt compilation. Legacy pre-unification roles
 * (`style_anchor`, `motion_anchor`, `backdrop_candidate`) are not emitted except
 * `style_anchor`, which upgrades to `style_reference`.
 */
function canonicalPromptRole(role: ReferenceRole | undefined): ReferenceImageRole | undefined {
  if (!role) return "style_reference";
  const canonical = ReferenceImageRoleSchema.safeParse(role);
  if (canonical.success) return canonical.data;
  return role === "style_anchor" ? "style_reference" : undefined;
}

function mediaKindOf(filename: string): ReferenceArtifact["mediaKind"] {
  const ext = path.extname(filename).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".webp"].includes(ext)) return "image";
  if ([".mp4", ".mov", ".webm", ".mkv"].includes(ext)) return "video";
  throw new Error(
    `Unsupported reference extension '${ext}'. Use PNG, JPEG, WebP, MP4, MOV, WebM or MKV.`,
  );
}

const REFERENCE_IMAGE_MIME_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
} as const;

function imageExtension(
  data: Buffer,
  mimeType?: string,
): keyof typeof REFERENCE_IMAGE_MIME_TYPES | undefined {
  if (data.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return ".png";
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return ".jpg";
  if (data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") {
    return ".webp";
  }
  switch (mimeType?.split(";", 1)[0]?.trim().toLowerCase()) {
    case "image/png":
      return ".png";
    case "image/jpeg":
    case "image/jpg":
      return ".jpg";
    case "image/webp":
      return ".webp";
    default:
      return undefined;
  }
}

function readImageHeader(filename: string): Buffer {
  const fd = fs.openSync(filename, "r");
  try {
    const header = Buffer.alloc(12);
    const size = fs.readSync(fd, header);
    return header.subarray(0, size);
  } finally {
    fs.closeSync(fd);
  }
}

function requireFile(filename: string) {
  if (!fs.lstatSync(filename, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Expected an existing regular reference file: ${filename}`);
  }
  return filename;
}

function referenceLocation(
  workspace: IVideoWorkspace,
  projectId: string,
  scope: ReferenceScope = "project",
  shotId?: string,
) {
  if (scope !== "project" && scope !== "shot") {
    throw new Error(`Invalid reference scope '${String(scope)}'. Use 'project' or 'shot'.`);
  }
  const effectiveScope: ReferenceScope = scope === "project" || !shotId ? "project" : "shot";
  loadScopedProject(workspace, projectId, effectiveScope, shotId);
  const { projectDir } = workspace.getProjectPaths(projectId);
  const id = shortId("ref");
  const subdir = effectiveScope === "project" ? `_project/${id}` : `${shotId}/${id}`;
  const directory = resolveContainedPath(projectDir, `references/${subdir}`);
  return {
    projectDir,
    directory,
    id,
    scope: effectiveScope,
    shotId: effectiveScope === "shot" ? shotId : undefined,
  };
}

function recordMedia(
  workspace: IVideoWorkspace,
  projectId: string,
  location: ReturnType<typeof referenceLocation>,
  filename: string,
  input: Omit<ImportReferenceInput, "sourcePath"> & {
    revisedPrompt?: string;
    appliedReferences?: AppliedReference[];
    droppedReferences?: DroppedReference[];
    lintIssues?: PromptLintIssue[];
  },
): ReferenceArtifact {
  const { projectDir, directory, id } = location;
  const { scope, shotId } = resolveReferenceScope({
    scope: input.scope ?? location.scope,
    shotId: input.shotId ?? location.shotId,
  });
  const relative = (file: string) => path.relative(projectDir, file).replaceAll("\\", "/");
  const relativePath = relative(filename);
  requireFile(resolveContainedPath(projectDir, relativePath));
  const mediaKind = mediaKindOf(filename);
  const video = mediaKind === "video" ? analyzeVideoReference(filename, directory) : undefined;
  const artifact = ReferenceArtifactSchema.parse({
    id,
    scope,
    shotId,
    role: input.role,
    mediaKind,
    providerId: input.providerId ?? "external-brain-image-gen",
    model: input.model,
    prompt: input.prompt,
    revisedPrompt: input.revisedPrompt,
    seed: input.seed,
    ...(input.appliedReferences ? { appliedReferences: input.appliedReferences } : {}),
    ...(input.droppedReferences ? { droppedReferences: input.droppedReferences } : {}),
    ...(input.lintIssues ? { lintIssues: input.lintIssues } : {}),
    notes: input.notes,
    relativePath,
    previewImageRelativePath: relative(video?.previewImagePath ?? filename),
    keyframeRelativePaths: video?.keyframePaths.map(relative) ?? [],
    visualTokens: video?.visualTokens ?? extractImageVisualTokens(filename),
    ...sha256File(filename),
    createdAt: new Date().toISOString(),
  });
  workspace.recordReference(projectId, artifact);
  const targetShotId = shotId ?? (input.shotId?.trim() || undefined);
  const recorded = input.promoteToAsset
    ? promoteReferenceToAsset(workspace, projectId, artifact.id, {
        assetId: input.assetId,
        bindToShotProp: input.bindToShotProp,
        targetShotId,
      }).reference
    : artifact;
  if (
    input.autoBindShot === true &&
    targetShotId &&
    (input.role === "first_frame" || input.role === "last_frame")
  ) {
    bindShotAnchor(workspace, projectId, targetShotId, recorded.id, input.role);
  }
  return recorded;
}

function bindShotAnchor(
  workspace: IVideoWorkspace,
  projectId: string,
  shotId: string,
  referenceId: string,
  role: "first_frame" | "last_frame",
): void {
  const latestTarget = workspace
    .loadProject(projectId)
    .storyboard.shots.find((shot) => shot.id === shotId);
  if (!latestTarget) throw new Error(`Shot '${shotId}' not found in project '${projectId}'.`);
  workspace.upsertShot(
    projectId,
    role === "last_frame"
      ? { ...latestTarget, endReferenceId: referenceId }
      : { ...latestTarget, referenceId },
  );
}

export function importReference(
  workspace: IVideoWorkspace,
  projectId: string,
  input: ImportReferenceInput,
): ReferenceArtifact {
  const { scope, shotId } = resolveReferenceScope(input);
  loadScopedProject(workspace, projectId, scope, shotId);
  if (input.autoBindShot === true && input.shotId?.trim() && !shotId) {
    loadShotProject(workspace, projectId, input.shotId.trim());
  }
  const source = requireFile(path.resolve(input.sourcePath));
  mediaKindOf(source);
  const location = referenceLocation(workspace, projectId, scope, shotId);
  fs.mkdirSync(location.directory, { recursive: true });
  const filename = resolveContainedPath(
    location.directory,
    `source${path.extname(source).toLowerCase()}`,
  );
  fs.copyFileSync(source, filename, fs.constants.COPYFILE_EXCL);
  return recordMedia(workspace, projectId, location, filename, {
    ...input,
    scope,
    shotId,
  });
}

const providerHelp =
  "Use an enabled image provider in resources/registry/agentforge.resources.json or pass an externally generated file to import_reference.";

function delegatesToBrain(provider: DiffusionProviderPlugin) {
  return provider.kind === "external_brain_agent" || provider.kind === "external_agent_import";
}

export function listEnabledImageFallbackProviders(
  registry: PluginRegistryConfig,
  mediaKind: "image" | "video" = "image",
  excludeIds: Iterable<string> = [],
): string[] {
  const excluded = new Set(excludeIds);
  return allImageProviders(registry)
    .filter(
      (provider) =>
        provider.enabled === true &&
        !isToolDisabled(provider.id) &&
        provider.mediaKinds.includes(mediaKind) &&
        !delegatesToBrain(provider) &&
        provider.protocolVersion === REFERENCE_PROTOCOL_VERSION &&
        !excluded.has(provider.id),
    )
    .map((provider) => provider.id);
}

export function listDisabledImageApprovalCandidates(
  registry: PluginRegistryConfig,
  mediaKind: "image" | "video" = "image",
): ApprovalCandidate[] {
  return allImageProviders(registry)
    .filter((provider) => !provider.enabled && provider.mediaKinds.includes(mediaKind))
    .map((provider) => ({
      category: "imageProviders",
      id: provider.id,
      reason: `Supports ${mediaKind} references and requires approval to enable.`,
    }));
}

export function resolveActiveDiffusionProvider(
  registry: PluginRegistryConfig,
  input: Pick<GenerateReferenceInput, "providerId" | "mediaKind">,
): DiffusionProviderPlugin {
  const kind = input.mediaKind ?? "image";
  const providers = allImageProviders(registry);
  let provider: DiffusionProviderPlugin | undefined;
  if (input.providerId !== undefined) {
    provider = providers.find((p) => p.id === input.providerId);
    if (!provider && input.providerId === "openai-compatible-image") {
      provider = providers.find((p) => p.id === "codex-image");
    } else if (!provider && input.providerId === "codex-image") {
      provider = providers.find((p) => p.id === "openai-compatible-image");
    }
    if (provider?.enabled === false) {
      throw new ResourceDisabledError(
        "imageProviders",
        provider.id,
        undefined,
        listDisabledImageApprovalCandidates(registry, kind),
      );
    }
  } else {
    const eligible = providers.filter((p) => p.enabled === true && p.mediaKinds.includes(kind));
    provider =
      eligible.find((p) => p.isDefault) ??
      eligible.find((p) => p.kind === "external_brain_agent") ??
      eligible[0];
    if (!provider) {
      const candidates = listDisabledImageApprovalCandidates(registry, kind);
      throw new ResourceFallbackExhaustedError(
        "imageProviders",
        [],
        candidates,
        `No enabled ${kind} provider is available in imageProviders. ${buildApprovalRequiredHint("imageProviders", candidates)}`,
      );
    }
  }
  if (provider?.enabled !== true)
    throw new Error(
      `No enabled ${kind} provider for '${input.providerId ?? "auto"}'. ${providerHelp}`,
    );
  if (!provider.mediaKinds.includes(kind)) {
    throw new Error(`Provider '${provider.id}' does not support ${kind}. ${providerHelp}`);
  }
  if (provider.protocolVersion !== REFERENCE_PROTOCOL_VERSION)
    throw new Error(`Expected ${REFERENCE_PROTOCOL_VERSION}`);
  return provider;
}

type ReferenceGenerationAttempt = { providerId: string; ok: boolean; error?: string };

export type ReferenceNodeResult =
  | {
      status: "completed";
      path: "external_mcp" | "external_cli" | "external_http";
      providerId: string;
      fallbackFrom?: string;
      attempts?: ReferenceGenerationAttempt[];
      reference: ReferenceArtifact;
      asset?: AssetRecord;
      boundShotProp?: string;
      project: ProjectState;
    }
  | (ReferenceDelegation & { disabledApprovalCandidates?: ApprovalCandidate[] });

const LOCAL_REFERENCE_IMAGE = /\.(?:png|jpe?g|webp)$/i;

function repositoryRootFromModule(): string {
  return fileURLToPath(new URL("../../../../", import.meta.url));
}

type PreparedReferenceGeneration = {
  prompt: string;
  negativePrompt: string;
  referenceImages: ReferenceImageInput[];
  resolvedReferenceImages: ReferenceImageInput[];
  appliedReferences: AppliedReference[];
  droppedReferences: DroppedReference[];
  lintIssues: PromptLintIssue[];
  targetModelMode?: TargetModelMode;
};

function resolvedReferenceFile(
  workspace: IVideoWorkspace,
  projectId: string,
  project: ProjectState,
  entry: ReferenceImageInput,
  repoRoot: string,
): string | undefined {
  const projectDir = workspace.getProjectPaths(projectId).projectDir;
  const attempts: Array<() => string | undefined> = [];
  if (entry.sourcePath?.trim()) {
    const source = entry.sourcePath.trim();
    attempts.push(() => {
      const candidates = path.isAbsolute(source)
        ? [path.resolve(source)]
        : [path.resolve(projectDir, source), path.resolve(repoRoot, source)];
      return candidates.find((candidate) =>
        fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile(),
      );
    });
  }
  if (entry.assetId?.trim()) {
    const assetId = entry.assetId.trim();
    attempts.push(() => {
      if (!project.assets.some((asset) => asset.id === assetId)) return undefined;
      return workspace.resolveAssetAbsolutePath(projectId, assetId);
    });
  }
  if (entry.styleAnchorId?.trim()) {
    const styleAnchorId = entry.styleAnchorId.trim();
    attempts.push(() =>
      resolvePresetFile(
        repoRoot,
        "style-anchors",
        findPreset(repoRoot, "style-anchors", styleAnchorId),
      ),
    );
  }
  if (entry.referenceId?.trim()) {
    const referenceId = entry.referenceId.trim();
    attempts.push(() => {
      const ref = project.references.find((item) => item.id === referenceId);
      if (!ref) return undefined;
      return resolveContainedPath(projectDir, ref.previewImageRelativePath || ref.relativePath);
    });
  }
  for (const attempt of attempts) {
    try {
      const candidate = attempt();
      if (candidate && fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile())
        return path.resolve(candidate);
    } catch {
      // Try the next identity supplied by the blueprint.
    }
  }
  return undefined;
}

function clipReferenceNote(raw: string | undefined, maxLen = 280): string | undefined {
  const note = raw?.trim();
  if (!note || note.length <= maxLen) return note || undefined;
  const lastCodeUnit = note.charCodeAt(maxLen - 1);
  const end = lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? maxLen - 1 : maxLen;
  return note.slice(0, end).trimEnd() || undefined;
}

export function prepareReferenceGeneration(
  workspace: IVideoWorkspace,
  projectId: string,
  project: ProjectState,
  input: GenerateReferenceInput,
  repoRoot: string,
): PreparedReferenceGeneration {
  let prompt = input.prompt?.trim() ?? "";
  let negativePrompt = input.negativePrompt ?? "";
  const lintIssues: PromptLintIssue[] = [];
  let targetModelMode = input.targetModelMode;
  const baseReferenceImages = input.blueprint
    ? (input.blueprint.referenceImages ?? [])
    : (input.referenceImages ?? []);
  if (input.blueprint && input.referenceImages?.length) {
    lintIssues.push({
      code: "REQUEST_REFERENCE_IMAGES_IGNORED",
      severity: "warning",
      field: "referenceImages",
      message:
        "Both blueprint and request-level referenceImages were supplied; blueprint.referenceImages is authoritative and request-level referenceImages were not merged.",
      suggestedFix: "Put all explicit reference images inside blueprint.referenceImages.",
    });
  }

  let referenceImages = baseReferenceImages;
  const overflowDropped: DroppedReference[] = [];
  const bibleLock = project.visualBibleLock ?? project.storyboard.visualBibleLock;
  const isShotGeneration = input.scope === "shot" || Boolean(input.shotId);
  let bibleCueParts: string[] = [];
  let bibleNegatives: string[] = [];
  let hasSelectedEntities = false;
  if (bibleLock?.locked && isShotGeneration && input.inheritProjectReferences !== false) {
    const entityIds = new Set(
      input.entityIds ??
        project.storyboard.shots.find((shot) => shot.id === input.shotId)?.entityIds,
    );
    const entities =
      bibleLock.entityTruths?.filter((entity) => entityIds.has(entity.entityId)) ?? [];
    hasSelectedEntities = entities.length > 0;
    const lockedEntries: ReferenceImageInput[] = [];
    const pushLockedRef = (
      refId: string | undefined,
      role: ReferenceImageRole,
      fallbackNote: string,
      label?: string,
    ) => {
      if (
        !refId ||
        [...lockedEntries, ...baseReferenceImages].some(
          (entry) => entry.role === role && entry.referenceId === refId,
        )
      )
        return;
      const notes = clipReferenceNote(fallbackNote);
      lockedEntries.push({
        role,
        referenceId: refId,
        ...(label ? { label } : {}),
        ...(notes ? { notes } : {}),
      });
    };
    for (const entity of entities) {
      pushLockedRef(
        entity.refId,
        "identity_truth",
        entity.appearanceLock || "Locked project entity identity truth",
        clipReferenceNote(entity.label ?? entity.entityId, 80),
      );
    }
    if (
      !hasSelectedEntities &&
      !baseReferenceImages.some((entry) => entry.role === "identity_truth")
    ) {
      pushLockedRef(
        bibleLock.identityTruthRefId,
        "identity_truth",
        bibleLock.characterDescription || "Locked project character identity truth",
      );
    }
    if (!baseReferenceImages.some((entry) => entry.role === "style_reference")) {
      pushLockedRef(
        bibleLock.styleReferenceRefId,
        "style_reference",
        bibleLock.worldStyleNotes || "Locked project world style reference",
      );
    }
    if (lockedEntries.length > 0) {
      referenceImages = [...lockedEntries, ...referenceImages];
    }
    bibleCueParts = [
      !hasSelectedEntities && bibleLock.characterDescription
        ? `Character lock: ${bibleLock.characterDescription}`
        : "",
      ...entities.flatMap((entity) =>
        entity.appearanceLock
          ? [`Entity lock (${entity.label ?? entity.entityId}): ${entity.appearanceLock}`]
          : [],
      ),
      bibleLock.worldStyleNotes ? `World style lock: ${bibleLock.worldStyleNotes}` : "",
      bibleLock.colorPaletteHex?.length
        ? `Palette lock: ${bibleLock.colorPaletteHex.join(", ")}`
        : "",
    ].filter(Boolean);
    bibleNegatives = [
      ...(bibleLock.antiDriftNegatives ?? []),
      ...entities.flatMap((entity) => entity.negativeDriftBans ?? []),
    ];
  }
  if (referenceImages.length > MAX_MERGED_REFERENCES) {
    throw new Error(
      `At most ${MAX_MERGED_REFERENCES} explicit and locked image references can be attached to a generation request. Received ${referenceImages.length}.`,
    );
  }
  if (input.inheritProjectReferences) {
    const explicitPaths = new Set(
      referenceImages
        .map((entry) => {
          const resolved = resolvedReferenceFile(workspace, projectId, project, entry, repoRoot);
          return resolved ? path.resolve(resolved) : undefined;
        })
        .filter((value): value is string => Boolean(value)),
    );
    const inherited: ReferenceImageInput[] = [];
    const projectDir = workspace.getProjectPaths(projectId).projectDir;
    for (const ref of project.references) {
      if ((ref.scope ?? (ref.shotId ? "shot" : "project")) !== "project") continue;
      if (ref.mediaKind !== "image") continue;
      const role = canonicalPromptRole(ref.role);
      if (!role || !INHERITABLE_PROJECT_ANCHOR_ROLES.has(role)) continue;
      if (hasSelectedEntities && role === "identity_truth") continue;
      let resolved: string;
      try {
        resolved = resolveContainedPath(
          projectDir,
          ref.previewImageRelativePath || ref.relativePath,
        );
      } catch {
        continue;
      }
      if (explicitPaths.has(path.resolve(resolved))) continue;
      explicitPaths.add(path.resolve(resolved));
      const notes = clipReferenceNote(ref.notes);
      inherited.push({
        sourcePath: resolved,
        role,
        referenceId: ref.id,
        ...(notes ? { notes } : {}),
      });
    }
    const merged = [...referenceImages, ...inherited];
    if (merged.length > MAX_MERGED_REFERENCES) {
      referenceImages = merged.slice(0, MAX_MERGED_REFERENCES);
      for (const extra of merged.slice(MAX_MERGED_REFERENCES)) {
        overflowDropped.push({
          role: extra.role,
          ...((extra.label ?? extra.referenceId)
            ? { label: extra.label ?? extra.referenceId }
            : {}),
          reason: `exceeded the limit of ${MAX_MERGED_REFERENCES} references after project inheritance`,
        });
      }
      lintIssues.push({
        code: "PROJECT_REFERENCES_OVER_LIMIT",
        severity: "warning",
        field: "referenceImages",
        message: `Project inheritance produced ${merged.length} merged references. The limit is ${MAX_MERGED_REFERENCES}, so ${overflowDropped.length} reference(s) were dropped.`,
        suggestedFix: `Keep at most ${MAX_MERGED_REFERENCES} active references per generation call.`,
      });
    } else {
      referenceImages = merged;
    }
  }

  // Compile blueprint AFTER merging inherited project references so role isolation,
  // anti-leakage clauses, and conflicting-role linting cover every reference actually sent.
  if (input.blueprint) {
    const styleBible =
      input.inheritStyleBible !== false ? project.storyboard.styleBible : undefined;
    const blueprintWithMergedRefs =
      referenceImages !== baseReferenceImages
        ? { ...input.blueprint, referenceImages }
        : input.blueprint;
    const compiled = compilePromptBlueprint(blueprintWithMergedRefs, {
      repoRoot,
      ...(styleBible ? { styleBible } : {}),
    });
    prompt = compiled.prompt;
    negativePrompt = compiled.negativePrompt;
    referenceImages = compiled.referenceImages;
    lintIssues.push(...compiled.lintIssues);
    targetModelMode = compiled.targetModelMode;
  }
  if (!prompt) throw new Error("prompt is required unless blueprint is provided");
  const newBibleCues = bibleCueParts.filter((cue) => !prompt.includes(cue));
  if (newBibleCues.length > 0) {
    prompt = `${prompt}\n[VisualBibleLock] ${newBibleCues.join("; ")}`;
  }
  negativePrompt = [...new Set([negativePrompt, ...bibleNegatives].filter(Boolean))].join(", ");

  const errorIssues = lintIssues.filter((issue) => issue.severity === "error");
  if (errorIssues.length > 0 && input.allowLintErrors !== true) {
    throw new Error(
      `Prompt blueprint validation failed with ${errorIssues.length} error(s): ${errorIssues
        .map((issue) => `[${issue.code}] ${issue.message}`)
        .join("; ")} (fix the issue or pass allowLintErrors=true to override).`,
    );
  }

  const resolvedReferenceImages: ReferenceImageInput[] = [];
  const appliedReferences: AppliedReference[] = [];
  const droppedReferences: DroppedReference[] = [...overflowDropped];
  for (const entry of referenceImages) {
    const resolvedPath = resolvedReferenceFile(workspace, projectId, project, entry, repoRoot);
    const label =
      entry.label ?? entry.assetId ?? entry.styleAnchorId ?? entry.referenceId ?? entry.sourcePath;
    if (!resolvedPath || !LOCAL_REFERENCE_IMAGE.test(resolvedPath)) {
      droppedReferences.push({
        role: entry.role,
        ...(label ? { label } : {}),
        reason: resolvedPath
          ? "reference is not a supported local PNG, JPEG, or WebP image"
          : "reference could not be resolved to an existing local image file",
      });
      continue;
    }
    resolvedReferenceImages.push({ ...entry, sourcePath: resolvedPath });
    appliedReferences.push({
      role: entry.role,
      resolvedPath,
      ...(entry.label ? { label: entry.label } : {}),
      ...(entry.gridCell ? { gridCell: entry.gridCell } : {}),
    });
  }
  return {
    prompt,
    negativePrompt,
    referenceImages,
    resolvedReferenceImages,
    appliedReferences,
    droppedReferences,
    lintIssues,
    targetModelMode,
  };
}

function providerReferenceReport(
  provider: DiffusionProviderPlugin,
  request: ReferenceProtocolRequest,
  metadata: Record<string, unknown>,
  resolvedReferences: ReferenceImageInput[],
  unresolvedDropped: DroppedReference[],
): { appliedReferences: AppliedReference[]; droppedReferences: DroppedReference[] } {
  if (!request.referenceImages?.length) {
    return { appliedReferences: [], droppedReferences: [...unresolvedDropped] };
  }
  const parsedApplied = z.array(AppliedReferenceSchema).safeParse(metadata.appliedReferences);
  const parsedDropped = z.array(DroppedReferenceSchema).safeParse(metadata.droppedReferences);
  const resolvedPaths = new Set(
    resolvedReferences.map((entry) => path.resolve(entry.sourcePath ?? "")),
  );
  const applied = parsedApplied.success
    ? parsedApplied.data.filter((entry) => resolvedPaths.has(path.resolve(entry.resolvedPath)))
    : [];
  const dropped = parsedDropped.success ? parsedDropped.data : [];
  if (!parsedApplied.success) {
    if (
      provider.kind === "cli_agent" ||
      provider.kind === "http_protocol" ||
      provider.kind === "mcp_tool"
    ) {
      return {
        appliedReferences: resolvedReferences.map((entry) => ({
          role: entry.role,
          resolvedPath: path.resolve(entry.sourcePath ?? ""),
          ...(entry.label ? { label: entry.label } : {}),
          ...(entry.gridCell ? { gridCell: entry.gridCell } : {}),
        })),
        droppedReferences: [...unresolvedDropped, ...dropped],
      };
    }
  }
  return { appliedReferences: applied, droppedReferences: [...unresolvedDropped, ...dropped] };
}

function shouldSkipFallback(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return (
    error instanceof ResourceDisabledError ||
    code === "EEXIST" ||
    code === "CONTENT_FILTERED" ||
    (error instanceof Error && /\bEEXIST\b|CONTENT_FILTERED/i.test(error.message))
  );
}

export async function executeReferenceGenerationNode(
  workspace: IVideoWorkspace,
  registry: PluginRegistryConfig,
  projectId: string,
  input: GenerateReferenceInput,
  repoRoot = repositoryRootFromModule(),
): Promise<ReferenceNodeResult> {
  const owner = resolveReferenceScope(input);
  const project = loadScopedProject(workspace, projectId, owner.scope, owner.shotId);
  const { storyboard } = project;
  const provider = resolveActiveDiffusionProvider(registry, input);
  if (input.autoBindShot === true && input.shotId?.trim() && !owner.shotId) {
    loadShotProject(workspace, projectId, input.shotId.trim());
  }
  const mediaKind = input.mediaKind ?? "image";
  const fallbackProviders = listEnabledImageFallbackProviders(registry, mediaKind, [provider.id]);
  const canFallback =
    input.allowFallback === true ||
    (input.allowFallback !== false && input.providerId === undefined);
  if (delegatesToBrain(provider)) {
    const prepared = prepareReferenceGeneration(workspace, projectId, project, input, repoRoot);
    const referenceCount = prepared.resolvedReferenceImages.length;
    const capacity = assertReferenceCapacity(
      imageProviderReferenceLimits(provider),
      referenceCount,
      {
        allowFallback: canFallback,
      },
    );
    const capableFallbacks = fallbackProviders.filter((providerId) => {
      const candidate = resolveActiveDiffusionProvider(registry, { providerId, mediaKind });
      return evaluateImageProviderReferenceCapacity(candidate, referenceCount).ok;
    });
    if (!capacity.ok) {
      return executeProviderReference(
        workspace,
        registry,
        projectId,
        input,
        repoRoot,
        provider,
        capableFallbacks,
        [{ providerId: provider.id, ok: false, error: capacity.reason }],
      );
    }
    const imageRequest = resolveReferenceImageRequest(provider, storyboard, input);
    const { shotId } = owner;
    const delegatedRole = input.role ?? "style_anchor";
    const disabledApprovalCandidates =
      capableFallbacks.length === 0 ? listDisabledImageApprovalCandidates(registry, mediaKind) : [];
    let instruction =
      "Use the external Brain's built-in image generation model/agent to generate this image, then call import_reference with the saved file path.";
    if (capableFallbacks.length > 0) {
      instruction += ` If the external Brain image tool is unavailable or hits quota/capacity limits (429/503), call reference_manage(action="generate") with an enabled fallback provider (${capableFallbacks.join(", ")}).`;
    } else {
      instruction += ` If the external Brain image tool fails, ${buildApprovalRequiredHint("imageProviders", disabledApprovalCandidates)}`;
    }
    const delegation = ReferenceDelegationSchema.parse({
      status: "delegate_to_brain",
      path: "brain_builtin_agent",
      providerId: provider.id,
      ...(capableFallbacks.length > 0 ? { fallbackProviders: capableFallbacks } : {}),
      scope: owner.scope,
      shotId,
      instruction,
      request: {
        prompt: prepared.prompt,
        negativePrompt: prepared.negativePrompt || undefined,
        role: delegatedRole,
        ...(input.shotPairId ? { shotPairId: input.shotPairId } : {}),
        ...imageRequest,
        model: input.model,
        seed: input.seed,
        referenceImages: prepared.resolvedReferenceImages,
        targetModelMode: prepared.targetModelMode,
      },
      appliedReferences: prepared.appliedReferences,
      droppedReferences: prepared.droppedReferences,
      lintIssues: prepared.lintIssues,
      nextTool: "import_reference",
      nextArgumentsTemplate: {
        projectId,
        scope: owner.scope,
        shotId,
        sourcePath: "<path-to-generated-image>",
        providerId: provider.id,
        role: delegatedRole,
        prompt: prepared.prompt,
        promoteToAsset: input.promoteToAsset ?? false,
        ...(input.autoBindShot === true ? { autoBindShot: true } : {}),
        ...(input.assetId ? { assetId: input.assetId } : {}),
        ...(input.bindToShotProp ? { bindToShotProp: input.bindToShotProp } : {}),
        ...(shotId ? { targetShotId: shotId } : {}),
      },
    });
    return {
      ...delegation,
      ...(disabledApprovalCandidates.length > 0 ? { disabledApprovalCandidates } : {}),
    };
  }

  return executeProviderReference(workspace, registry, projectId, input, repoRoot, provider, [
    provider.id,
    ...(canFallback ? fallbackProviders : []),
  ]);
}

async function executeProviderReference(
  workspace: IVideoWorkspace,
  registry: PluginRegistryConfig,
  projectId: string,
  input: GenerateReferenceInput,
  repoRoot: string,
  provider: DiffusionProviderPlugin,
  providerIds: string[],
  attempts: ReferenceGenerationAttempt[] = [],
): Promise<ReferenceNodeResult> {
  const canFallback = input.allowFallback ?? input.providerId === undefined;
  for (const providerId of providerIds) {
    const usedFallback = providerId !== provider.id;
    const attemptInput = { ...input, providerId };
    let reference: ReferenceArtifact;
    try {
      reference = await generateReference(workspace, registry, projectId, attemptInput, repoRoot);
    } catch (error) {
      if (shouldSkipFallback(error) || !canFallback) throw error;
      const message = error instanceof Error ? error.message : String(error);
      attempts.push({ providerId, ok: false, error: message });
      continue;
    }

    attempts.push({ providerId, ok: true });
    const { kind } = usedFallback
      ? resolveActiveDiffusionProvider(registry, attemptInput)
      : provider;
    const updatedProject = workspace.loadProject(projectId);
    return {
      status: "completed",
      path:
        kind === "mcp_tool"
          ? "external_mcp"
          : kind === "cli_agent" || kind === "agy_cli" || kind === "codex_cli"
            ? "external_cli"
            : "external_http",
      providerId,
      ...(usedFallback ? { fallbackFrom: provider.id, attempts } : {}),
      reference,
      asset: updatedProject.assets.find((asset) => asset.id === reference.promotedAssetId),
      boundShotProp: reference.boundShotProp,
      project: updatedProject,
    };
  }

  throw new ResourceFallbackExhaustedError(
    "imageProviders",
    attempts.map((attempt) => ({ id: attempt.providerId, error: attempt.error ?? "failed" })),
    listDisabledImageApprovalCandidates(registry, input.mediaKind ?? "image"),
  );
}

async function callProvider(
  registry: PluginRegistryConfig,
  provider: DiffusionProviderPlugin,
  request: ReferenceProtocolRequest,
): Promise<ReferenceProtocolResponse> {
  return defaultImageProviderRegistry.execute(registry, provider, request);
}

function providerOutput(request: ReferenceProtocolRequest, response: ReferenceProtocolResponse) {
  if (!response.ok) throw new Error(response.error || "Reference provider reported failure");
  const directory = path.dirname(request.outputPath);
  const output = response.outputPath ?? request.outputPath;
  const filename = resolveContainedPath(
    directory,
    path.isAbsolute(output) ? path.relative(directory, output) : output,
  );
  const base64 = response.imageBase64;
  const dataUrl = base64?.match(/^data:([^;,]+);base64,/i);
  const encoded = base64?.slice(dataUrl?.[0].length ?? 0).replace(/\s/g, "");
  const data = encoded === undefined ? undefined : Buffer.from(encoded, "base64");
  if (
    data &&
    (!data.length || data.toString("base64").replace(/=+$/, "") !== encoded?.replace(/=+$/, ""))
  ) {
    throw new Error("Invalid base64 reference data");
  }
  let target = filename;
  if (request.mediaKind === "image") {
    const header = data ?? readImageHeader(requireFile(filename));
    const ext = imageExtension(header, response.mimeType ?? dataUrl?.[1]);
    if (ext && path.extname(filename).toLowerCase() !== ext) {
      const relativePath = path.relative(
        directory,
        path.join(path.dirname(filename), `${path.parse(filename).name}${ext}`),
      );
      target = resolveContainedPath(directory, relativePath);
    }
  }
  if (mediaKindOf(target) !== request.mediaKind) {
    throw new Error("Provider output does not match requested media kind");
  }
  if (data) {
    fs.writeFileSync(target, data, { flag: "wx" });
  } else if (target !== filename) {
    fs.copyFileSync(filename, target, fs.constants.COPYFILE_EXCL);
    fs.unlinkSync(filename);
  }
  return requireFile(target);
}

export async function generateReference(
  workspace: IVideoWorkspace,
  registry: PluginRegistryConfig,
  projectId: string,
  input: GenerateReferenceInput,
  repoRoot = repositoryRootFromModule(),
): Promise<ReferenceArtifact> {
  const owner = resolveReferenceScope(input);
  const project = loadScopedProject(workspace, projectId, owner.scope, owner.shotId);
  const { storyboard } = project;
  const provider = resolveActiveDiffusionProvider(registry, input);
  if (delegatesToBrain(provider)) {
    throw new Error(
      `Provider '${provider.id}' requires delegation. Use executeReferenceGenerationNode or import_reference.`,
    );
  }
  if (provider.kind === "openai_compatible_image" && input.mediaKind === "video") {
    throw new Error(`Provider '${provider.id}' does not support video.`);
  }
  const prepared = prepareReferenceGeneration(workspace, projectId, project, input, repoRoot);
  assertReferenceCapacity(
    imageProviderReferenceLimits(provider),
    prepared.resolvedReferenceImages.length,
  );
  const location = referenceLocation(workspace, projectId, owner.scope, owner.shotId);
  const outputPath = resolveContainedPath(
    location.directory,
    input.mediaKind === "video" ? "source.mp4" : "source.png",
  );
  const { width, height, ...imageOptions } =
    input.mediaKind === "video"
      ? { width: input.width ?? storyboard.width, height: input.height ?? storyboard.height }
      : resolveReferenceImageRequest(provider, storyboard, input);
  const request = ReferenceProtocolRequestSchema.parse({
    ...input,
    scope: owner.scope,
    prompt: prepared.prompt,
    negativePrompt: prepared.negativePrompt || undefined,
    referenceImages: prepared.resolvedReferenceImages,
    targetModelMode: prepared.targetModelMode,
    protocol: REFERENCE_PROTOCOL_VERSION,
    projectId,
    ...(owner.shotId ? { shotId: owner.shotId } : {}),
    outputPath,
    width,
    height,
    extra: {
      ...input.extra,
      ...imageOptions,
      ...(input.shotPairId ? { shotPairId: input.shotPairId } : {}),
    },
    model:
      input.model ??
      (provider.kind === "agy_cli" || provider.kind === "codex_cli"
        ? provider.defaultModel
        : resolveDiffusionEnvCredentials(provider).model),
  });
  fs.mkdirSync(location.directory, { recursive: true });
  let response: ReferenceProtocolResponse;
  let filename: string;
  try {
    response = await callProvider(registry, provider, request);
    filename = providerOutput(request, response);
  } catch (error) {
    try {
      if (fs.readdirSync(location.directory).length === 0) {
        fs.rmdirSync(location.directory);
      }
    } catch {
      // Best-effort cleanup of empty orphan directory on failure.
    }
    throw error;
  }
  const providerReport = providerReferenceReport(
    provider,
    request,
    response.metadata,
    prepared.resolvedReferenceImages,
    prepared.droppedReferences,
  );
  return recordMedia(workspace, projectId, location, filename, {
    ...input,
    prompt: prepared.prompt,
    providerId: provider.id,
    model: response.model ?? request.model,
    seed: response.seed ?? request.seed,
    revisedPrompt: response.revisedPrompt,
    appliedReferences: providerReport.appliedReferences,
    droppedReferences: providerReport.droppedReferences,
    lintIssues: prepared.lintIssues,
  });
}

export function inspectReference(
  workspace: IVideoWorkspace,
  projectId: string,
  referenceId: string,
): {
  reference: ReferenceArtifact;
  absolutePath: string;
  previewAbsolutePath: string;
} {
  const id = referenceId.trim();
  if (!id) {
    throw new Error(
      "reference_manage(inspect) requires a non-empty 'referenceId'. Use action='sheet' or media_project(get) to list references.",
    );
  }
  const reference = workspace.listReferences(projectId).find((item) => item.id === id);
  if (!reference) throw new Error(`Reference '${id}' not found in project '${projectId}'`);
  const { projectDir } = workspace.getProjectPaths(projectId);
  return {
    reference,
    absolutePath: requireFile(resolveContainedPath(projectDir, reference.relativePath)),
    previewAbsolutePath: requireFile(
      resolveContainedPath(projectDir, reference.previewImageRelativePath),
    ),
  };
}

export interface RenderReferenceSheetOptions {
  scope?: "all" | "project" | "shot";
  shotIds?: string[];
  columns?: number;
  tileWidth?: number;
  tileHeight?: number;
}

export interface RenderReferenceSheetResult {
  absolutePath: string;
  relativePath: string;
  width: number;
  height: number;
  columns: number;
  rows: number;
  totalReferences: number;
  items: Array<{
    referenceId: string;
    scope: ReferenceScope;
    shotId?: string;
    role: ReferenceRole;
    providerId?: string;
    relativePath: string;
  }>;
  missingShotIds: string[];
  sharedMasterShots?: string[];
}

export function renderReferenceSheet(
  workspace: IVideoWorkspace,
  projectId: string,
  options?: RenderReferenceSheetOptions,
): RenderReferenceSheetResult {
  const project = workspace.loadProject(projectId);
  const { shots } = project.storyboard;
  const { scope = "all", shotIds, tileWidth = 480, tileHeight = 270 } = options ?? {};
  const includedShots = shotIds && new Set(shotIds);
  const projectImages: ReferenceArtifact[] = [];
  const imagesByShot = new Map<string, ReferenceArtifact[]>();
  for (const ref of project.references) {
    if (ref.mediaKind !== "image") continue;
    if (ref.scope === "project") {
      projectImages.push(ref);
    } else if (ref.shotId) {
      const existing = imagesByShot.get(ref.shotId);
      if (existing) existing.push(ref);
      else imagesByShot.set(ref.shotId, [ref]);
    }
  }
  const masterGroupByShotId = new Map<string, string[]>();
  for (const master of project.storyboard.masterPlan ?? []) {
    const memberIds = (master.cuts ?? []).map((cut) => cut.shotId);
    for (const id of memberIds) {
      masterGroupByShotId.set(id, memberIds);
    }
  }
  const shotHasOwnAnchor = (shotId: string) => {
    const shotObj = shots.find((s) => s.id === shotId);
    return Boolean(shotObj?.referenceId || imagesByShot.has(shotId));
  };
  const missingShotIds: string[] = [];
  const sharedMasterShots: string[] = [];
  for (const shot of shots) {
    if (shot.visualDriver === "code_only" || shotHasOwnAnchor(shot.id)) continue;
    const siblings = masterGroupByShotId.get(shot.id);
    if (siblings?.some((sid) => sid !== shot.id && shotHasOwnAnchor(sid))) {
      sharedMasterShots.push(shot.id);
    } else {
      missingShotIds.push(shot.id);
    }
  }
  const references = scope === "shot" ? [] : projectImages;
  if (scope !== "project") {
    for (const { id } of shots) {
      if (!includedShots || includedShots.has(id)) references.push(...(imagesByShot.get(id) ?? []));
    }
  }
  if (references.length === 0) {
    throw new Error(
      `No image references match the reference sheet selection for '${projectId}'. Generate or import a matching reference first.`,
    );
  }

  const totalReferences = references.length;
  const columns = options?.columns ?? Math.min(4, Math.ceil(Math.sqrt(totalReferences)));
  if (
    ![columns, tileWidth, tileHeight].every((value) => Number.isSafeInteger(value) && value > 0)
  ) {
    throw new Error(
      "Reference sheet columns, tileWidth, and tileHeight must be positive integers.",
    );
  }
  const rows = Math.ceil(totalReferences / columns);
  const padding = 12;
  const color = "0x101014";
  const width = columns * (tileWidth + padding) + padding;
  const height = rows * (tileHeight + padding) + padding;
  const { projectDir } = workspace.getProjectPaths(projectId);
  const items = references.map((ref) => ({
    referenceId: ref.id,
    scope: ref.scope,
    ...(ref.scope === "shot" && ref.shotId ? { shotId: ref.shotId } : {}),
    role: ref.role,
    providerId: ref.providerId,
    relativePath: ref.relativePath,
  }));
  const previews = references.map((ref) =>
    requireFile(resolveContainedPath(projectDir, ref.previewImageRelativePath || ref.relativePath)),
  );
  const hash = sha256Json({
    columns,
    tileWidth,
    tileHeight,
    images: previews.map((filename, index) => [
      items[index]!.referenceId,
      sha256File(filename).sha256,
    ]),
  });
  const relativePath = `renders/stills/reference-sheet-${hash.slice(0, 12)}.png`;
  const absolutePath = resolveContainedPath(projectDir, relativePath);
  const outputDir = path.dirname(absolutePath);
  fs.mkdirSync(outputDir, { recursive: true });
  const stagingDir = fs.mkdtempSync(path.join(outputDir, ".reference-sheet-"));
  try {
    // Normalize one file at a time so image formats can vary and large storyboards
    // stay within the Windows command-line length limit.
    for (const [index, preview] of previews.entries()) {
      ffmpeg([
        "-i",
        preview,
        "-filter_threads",
        "1",
        "-vf",
        `scale=${tileWidth}:${tileHeight}:force_original_aspect_ratio=decrease,format=rgb24,setsar=1,pad=${tileWidth}:${tileHeight}:(ow-iw)/2:(oh-ih)/2:${color}`,
        "-frames:v",
        "1",
        "-threads",
        "1",
        "-update",
        "1",
        path.join(stagingDir, `tile-${index}.png`),
      ]);
    }
    const stagedSheet = path.join(stagingDir, "sheet.png");
    ffmpeg([
      "-start_number",
      "0",
      "-i",
      path.join(stagingDir.replaceAll("%", "%%"), "tile-%d.png"),
      "-vf",
      `tile=${columns}x${rows}:padding=${padding}:margin=${padding}:color=${color}`,
      "-frames:v",
      "1",
      "-threads",
      "1",
      "-update",
      "1",
      stagedSheet,
    ]);
    fs.renameSync(stagedSheet, absolutePath);
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
  return {
    absolutePath,
    relativePath,
    width,
    height,
    columns,
    rows,
    totalReferences,
    items,
    missingShotIds,
    ...(sharedMasterShots.length > 0 ? { sharedMasterShots } : {}),
  };
}

function resolveAutoShotProp(componentId: ComponentId): string | undefined {
  switch (componentId) {
    case "title_card":
    case "motion_poster":
      return "backdropAssetId";
    case "ui_demo":
      return "assetId";
    case "marketing_card":
      return "productAssetId";
    case "model_3d_showcase":
      return "screenAssetId";
    default:
      return undefined;
  }
}

export function promoteReferenceToAsset(
  workspace: IVideoWorkspace,
  projectId: string,
  referenceId: string,
  options?: {
    assetId?: string;
    filename?: string;
    bindToShotProp?: string;
    targetShotId?: string;
  },
): {
  project: ProjectState;
  asset: AssetRecord;
  reference: ReferenceArtifact;
  boundShotProp?: string;
} {
  const { reference, previewAbsolutePath } = inspectReference(workspace, projectId, referenceId);
  let boundShotProp = options?.bindToShotProp?.trim() || undefined;
  const effectiveShotId = options?.targetShotId?.trim() || reference.shotId;
  if (boundShotProp) {
    if (!effectiveShotId) {
      throw new Error(
        `Binding project-level reference '${reference.id}' to a shot prop requires 'targetShotId'.`,
      );
    }
    const { storyboard } = loadShotProject(workspace, projectId, effectiveShotId);
    const shot = storyboard.shots.find((item) => item.id === effectiveShotId);
    if (boundShotProp === "auto") {
      boundShotProp = shot?.kind === "template" ? resolveAutoShotProp(shot.componentId) : undefined;
    } else if (
      shot?.kind !== "template" ||
      !Object.hasOwn(COMPONENT_PROP_SCHEMAS[shot.componentId].shape, boundShotProp) ||
      !/assetId$/i.test(boundShotProp)
    ) {
      throw new Error(`Invalid asset prop '${boundShotProp}' for shot '${effectiveShotId}'`);
    }
  }
  const { width, height } = reference.visualTokens;
  const { asset } = workspace.registerAssetFromFile(projectId, previewAbsolutePath, {
    kind: "image",
    id: options?.assetId,
    filename: options?.filename ?? `${reference.id}${path.extname(previewAbsolutePath)}`,
    origin: "generated_ai",
    width,
    height,
  });
  if (boundShotProp) {
    workspace.setShotProps(projectId, effectiveShotId!, { [boundShotProp]: asset.id });
  }
  const updated = ReferenceArtifactSchema.parse({
    ...reference,
    promotedAssetId: asset.id,
    boundShotProp,
  });
  const project = workspace.recordReference(projectId, updated);
  return { project, asset, reference: updated, boundShotProp };
}

export function lockVisualBible(
  workspace: IVideoWorkspace,
  projectId: string,
  options?: {
    identityTruthRefId?: string;
    styleReferenceRefId?: string;
    entityTruths?: VisualBibleLock["entityTruths"];
    antiDriftNegatives?: VisualBibleLock["antiDriftNegatives"];
    characterDescription?: string;
    worldStyleNotes?: string;
    colorPaletteHex?: string[];
    allowUnanchoredT2v?: boolean;
    locked?: boolean;
  },
): {
  project: ProjectState;
  visualBibleLock: VisualBibleLock;
  resolvedRefs: {
    identityTruth?: ReferenceArtifact;
    styleReference?: ReferenceArtifact;
  };
  warnings?: string[];
} {
  const project = workspace.loadProject(projectId);
  const previousLock = project.visualBibleLock ?? project.storyboard.visualBibleLock;
  if (options?.locked === false) {
    const unlocked = VisualBibleLockSchema.parse({
      ...previousLock,
      locked: false,
      allowUnanchoredT2v: options.allowUnanchoredT2v ?? false,
    });
    const saved = workspace.saveProject(
      {
        ...project,
        visualBibleLock: unlocked,
        storyboard: { ...project.storyboard, visualBibleLock: unlocked },
      },
      true,
    );
    return { project: saved, visualBibleLock: unlocked, resolvedRefs: {} };
  }

  const findRef = (refId: string, label: string): ReferenceArtifact => {
    const found = project.references.find((item) => item.id === refId);
    if (!found) {
      throw new Error(`VisualBibleLock ${label} '${refId}' not found in project '${projectId}'.`);
    }
    if (found.mediaKind !== "image") {
      throw new Error(`VisualBibleLock ${label} '${refId}' must be an image reference.`);
    }
    return found;
  };

  const identityTruth = options?.identityTruthRefId?.trim()
    ? findRef(options.identityTruthRefId.trim(), "identityTruthRefId")
    : (project.references.find(
        (ref) => ref.id === previousLock?.identityTruthRefId && ref.mediaKind === "image",
      ) ??
      [...project.references]
        .reverse()
        .find(
          (item) =>
            item.mediaKind === "image" &&
            item.scope === "project" &&
            item.role === "identity_truth",
        ));

  const styleReference = options?.styleReferenceRefId?.trim()
    ? findRef(options.styleReferenceRefId.trim(), "styleReferenceRefId")
    : (project.references.find(
        (ref) => ref.id === previousLock?.styleReferenceRefId && ref.mediaKind === "image",
      ) ??
      [...project.references]
        .reverse()
        .find(
          (item) =>
            item.mediaKind === "image" &&
            item.scope === "project" &&
            (item.role === "style_reference" || item.role === "style_anchor"),
        ));

  const characterDescription = options?.characterDescription?.trim() || undefined;
  const worldStyleNotes = options?.worldStyleNotes?.trim() || undefined;
  const { entityTruths, antiDriftNegatives } = VisualBibleLockSchema.parse({
    entityTruths: options?.entityTruths ?? previousLock?.entityTruths,
    antiDriftNegatives: options?.antiDriftNegatives ?? previousLock?.antiDriftNegatives,
  });
  for (const entity of entityTruths ?? []) findRef(entity.refId, "entityTruths.refId");
  if (
    !identityTruth &&
    !styleReference &&
    !characterDescription &&
    !worldStyleNotes &&
    !entityTruths?.length
  ) {
    throw new Error(
      "lockVisualBible requires at least one of entityTruths, identityTruthRefId, styleReferenceRefId (or imported project-scoped identity_truth/style_reference), characterDescription, or worldStyleNotes.",
    );
  }

  const colorPaletteHex =
    options?.colorPaletteHex?.filter((hexColor) => /^#[0-9a-fA-F]{6}$/.test(hexColor)) ??
    styleReference?.visualTokens.dominantColors.slice(0, 6);

  const visualBibleLock = VisualBibleLockSchema.parse({
    locked: true,
    ...(identityTruth ? { identityTruthRefId: identityTruth.id } : {}),
    ...(styleReference ? { styleReferenceRefId: styleReference.id } : {}),
    ...(entityTruths ? { entityTruths } : {}),
    ...(antiDriftNegatives ? { antiDriftNegatives } : {}),
    ...(characterDescription ? { characterDescription } : {}),
    ...(worldStyleNotes ? { worldStyleNotes } : {}),
    ...(colorPaletteHex?.length ? { colorPaletteHex } : {}),
    allowUnanchoredT2v: options?.allowUnanchoredT2v ?? false,
    lockedAt: new Date().toISOString(),
  });

  const warnings: string[] = [];
  const styleEntityCount = project.storyboard.styleBible?.entityTruths?.length ?? 0;
  if (styleEntityCount > 0 && !entityTruths?.length) {
    warnings.push(
      `storyboard.styleBible.entityTruths defines ${styleEntityCount} entity/entities without visualBibleLock.entityTruths bindings (refId required). Shots declaring entityIds will suppress unscoped characterDescription to prevent cross-shot leakage; bind entityTruths with refId or remove entity-specific spoilers from characterDescription.`,
    );
  }

  const saved = workspace.saveProject(
    {
      ...project,
      visualBibleLock,
      storyboard: { ...project.storyboard, visualBibleLock },
    },
    true,
  );
  return {
    project: saved,
    visualBibleLock,
    resolvedRefs: {
      ...(identityTruth ? { identityTruth } : {}),
      ...(styleReference ? { styleReference } : {}),
    },
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export async function chainShotAnchor(
  workspace: IVideoWorkspace,
  projectId: string,
  options: {
    sourceShotId?: string;
    sourceAssetId?: string;
    targetShotId: string;
    fromEndSec?: number;
    role?: ReferenceRole;
    bindToTargetShot?: boolean;
  },
): Promise<{
  reference: ReferenceArtifact;
  extractedAssetId?: string;
  sourceShotId?: string;
  targetShotId: string;
}> {
  const project = workspace.loadProject(projectId);
  const { projectDir } = workspace.getProjectPaths(projectId);
  const targetIndex = project.storyboard.shots.findIndex((s) => s.id === options.targetShotId);
  if (targetIndex < 0) {
    throw new Error(`Unknown target shot '${options.targetShotId}' in project '${projectId}'.`);
  }
  const targetShot = project.storyboard.shots[targetIndex]!;
  const sourceShot = options.sourceShotId?.trim()
    ? project.storyboard.shots.find((s) => s.id === options.sourceShotId!.trim())
    : targetIndex > 0
      ? project.storyboard.shots[targetIndex - 1]
      : undefined;
  if (options.sourceShotId && !sourceShot) {
    throw new Error(`Unknown source shot '${options.sourceShotId}' in project '${projectId}'.`);
  }

  let sourceImagePath: string | undefined;
  let extractedAssetId: string | undefined;

  const videoAssetId =
    options.sourceAssetId?.trim() ||
    (sourceShot && typeof sourceShot.props?.videoAssetId === "string"
      ? sourceShot.props.videoAssetId.trim()
      : undefined);

  if (videoAssetId) {
    const extracted = await extractVideoFrameAsset(workspace, projectId, {
      sourceAssetId: videoAssetId,
      fromEndSec: options.fromEndSec ?? 0.05,
    });
    sourceImagePath = extracted.absolutePath;
    extractedAssetId = extracted.asset.id;
  } else if (sourceShot && project.shotRenders[sourceShot.id]?.relativePath) {
    const renderAbs = resolveContainedPath(
      projectDir,
      project.shotRenders[sourceShot.id]!.relativePath,
    );
    if (fs.statSync(renderAbs, { throwIfNoEntry: false })?.isFile()) {
      const tmpAsset = workspace.registerAssetFromFile(projectId, renderAbs, {
        kind: "video",
        id: `chain-src-${sourceShot.id}`.slice(0, 64),
      });
      const extracted = await extractVideoFrameAsset(workspace, projectId, {
        sourceAssetId: tmpAsset.asset.id,
        fromEndSec: options.fromEndSec ?? 0.05,
      });
      sourceImagePath = extracted.absolutePath;
      extractedAssetId = extracted.asset.id;
    }
  } else if (sourceShot?.endReferenceId) {
    const ref = project.references.find((item) => item.id === sourceShot.endReferenceId);
    if (ref && ref.mediaKind === "image") {
      sourceImagePath = resolveContainedPath(projectDir, ref.relativePath);
    }
  } else if (sourceShot?.referenceId) {
    const ref = project.references.find((item) => item.id === sourceShot.referenceId);
    if (ref && ref.mediaKind === "image") {
      sourceImagePath = resolveContainedPath(projectDir, ref.relativePath);
    }
  }

  if (!sourceImagePath || !fs.statSync(sourceImagePath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(
      `Could not resolve a video asset or end reference from source shot '${sourceShot?.id ?? "previous"}' to chain into '${targetShot.id}'.`,
    );
  }

  const reference = importReference(workspace, projectId, {
    sourcePath: sourceImagePath,
    scope: "shot",
    shotId: targetShot.id,
    role: options.role ?? "first_frame",
    notes: `Chained anchor from ${sourceShot ? `shot '${sourceShot.id}'` : `asset '${videoAssetId}'`}`,
  });

  if (options.bindToTargetShot !== false) {
    bindShotAnchor(
      workspace,
      projectId,
      targetShot.id,
      reference.id,
      options.role === "last_frame" ? "last_frame" : "first_frame",
    );
  }

  return {
    reference,
    ...(extractedAssetId ? { extractedAssetId } : {}),
    ...(sourceShot ? { sourceShotId: sourceShot.id } : {}),
    targetShotId: targetShot.id,
  };
}
