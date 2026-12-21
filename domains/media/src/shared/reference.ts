import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ContentBlock } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { normalizeApiBaseUrl } from "../../../../platform/config/envLoader.js";
import { ResourceDisabledError } from "../../../../platform/config/runtimeContext.js";
import { sanitizeWorkerEnv } from "../../../../platform/workers/processUtils.js";
import { generateAgyImage } from "../image/agyImage.js";
import { generateCodexImage } from "../image/codexImage.js";
import { probeMedia } from "../video-code/qc.js";
import {
  allImageProviders,
  collectMcpCapableResources,
  type DiffusionProviderPlugin,
  type PluginRegistryConfig,
  REFERENCE_PROTOCOL_VERSION,
  type ReferenceProtocolRequest,
  ReferenceProtocolRequestSchema,
  type ReferenceProtocolResponse,
  ReferenceProtocolResponseSchema,
} from "./contracts/plugins.js";
import type { AssetRecord, ProjectState } from "./contracts/project.js";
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
import { resolveContainedPath } from "./paths.js";
import { resolveDiffusionEnvCredentials, resolveRuntimeToolCommand } from "./pluginRegistry.js";
import { findPreset, resolvePresetFile } from "./presetCatalog.js";
import { compilePromptBlueprint } from "./promptCompiler/registry.js";

const SIDE = 64;
const PIXELS = SIDE * SIDE;
const REGIONS = [
  "top-left",
  "top-center",
  "top-right",
  "middle-left",
  "center",
  "middle-right",
  "bottom-left",
  "bottom-center",
  "bottom-right",
] as const;
const round1 = (value: number) => Math.round(value * 10) / 10;

function ffmpeg(args: string[]): Buffer {
  const result = spawnSync(
    resolveRuntimeToolCommand("ffmpeg", "ffmpeg"),
    ["-hide_banner", "-nostdin", "-v", "error", ...args],
    {
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `FFmpeg exited with ${result.signal ?? result.status}: ${result.stderr.toString().trim()}`,
    );
  }
  return result.stdout;
}

/** Shared sample grid for visual tokens, inter-frame motion and still comparison. */
export function readReferencePixels(imagePath: string) {
  const rgb = ffmpeg([
    "-i",
    path.resolve(imagePath),
    "-frames:v",
    "1",
    "-vf",
    "scale=64:64:flags=area",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    "pipe:1",
  ]);
  if (rgb.length !== PIXELS * 3) throw new Error("Expected one complete 64x64 RGB frame");
  const luma = new Float64Array(PIXELS);
  for (let i = 0; i < PIXELS; i++) {
    luma[i] = 0.2126 * rgb[3 * i]! + 0.7152 * rgb[3 * i + 1]! + 0.0722 * rgb[3 * i + 2]!;
  }
  return { rgb, luma };
}

type Color = [number, number, number];
function distance(a: Color, b: Color) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}
function hex(color: Color) {
  return `#${Buffer.from(color).toString("hex").toUpperCase()}`;
}
function saturation(color: Color) {
  const max = Math.max(...color);
  return max === 0 ? 0 : (max - Math.min(...color)) / max;
}
function chroma(color: Color) {
  return Math.max(...color) - Math.min(...color);
}
function colorLuma([r, g, b]: Color) {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Extracts area-dominant swatches, border-voted background, and vibrant accent from a 64x64 RGB24 buffer. */
export function extractPaletteFromRgb(rgb: Buffer): {
  dominantColors: string[];
  suggestedBackgroundHex: string;
  suggestedAccentHex: string;
} {
  if (rgb.length !== PIXELS * 3) throw new Error("Expected one complete 64x64 RGB frame");
  // Keep bucket centroids so a solid swatch retains its original RGB values.
  const histogram = new Map<number, { count: number; r: number; g: number; b: number }>();
  const border: Color[] = [];
  for (let i = 0; i < PIXELS; i++) {
    const r = rgb[3 * i]!;
    const g = rgb[3 * i + 1]!;
    const b = rgb[3 * i + 2]!;
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    const bucket = histogram.get(key) ?? { count: 0, r: 0, g: 0, b: 0 };
    bucket.count++;
    bucket.r += r;
    bucket.g += g;
    bucket.b += b;
    histogram.set(key, bucket);
    if (i < SIDE || i >= PIXELS - SIDE || i % SIDE === 0 || i % SIDE === SIDE - 1) {
      border.push([r, g, b]);
    }
  }
  const sortedBuckets = [...histogram.values()].sort((a, b) => b.count - a.count);
  const colors: Color[] = [];
  for (const { count, r, g, b } of sortedBuckets) {
    const color: Color = [Math.round(r / count), Math.round(g / count), Math.round(b / count)];
    if (colors.every((other) => distance(color, other) >= 28)) colors.push(color);
    if (colors.length === 6) break;
  }
  // Each border pixel votes for its nearest swatch, with frequency breaking ties.
  const votes = colors.map(() => 0);
  for (const pixel of border) {
    const distances = colors.map((color) => distance(pixel, color));
    votes[distances.indexOf(Math.min(...distances))]!++;
  }
  const background = colors[votes.indexOf(Math.max(...votes))]!;
  const bgLuma = colorLuma(background);

  // Scan all non-noise buckets (count >= 2) so small high-saturation neon/accent highlights
  // (e.g. 0.2%-5% rim lights over dark scenes) win over dull dark shadow grays.
  let bestVibrant: { color: Color; score: number } | undefined;
  for (const { count, r, g, b } of sortedBuckets) {
    if (count < 2) continue;
    const color: Color = [Math.round(r / count), Math.round(g / count), Math.round(b / count)];
    const distBg = distance(color, background);
    const ch = chroma(color);
    const sat = saturation(color);
    const luma = colorLuma(color);
    if (distBg >= 42 && ch >= 45 && sat >= 0.3 && (bgLuma < 128 ? luma >= 55 : luma <= 215)) {
      const score = sat * (ch / 255) * Math.min(1, distBg / 160) * count ** 0.25;
      if (!bestVibrant || score > bestVibrant.score) {
        bestVibrant = { color, score };
      }
    }
  }

  let accent = bestVibrant?.color;
  if (accent && colors.length < 6 && colors.every((other) => distance(accent!, other) >= 28)) {
    colors.push(accent);
  }
  if (!accent) {
    const fallbackScore = (color: Color) => {
      const distBg = distance(color, background);
      const lumaDiff = Math.abs(colorLuma(color) - bgLuma);
      return (
        (distBg / 441.67) * 0.55 +
        (lumaDiff / 255) * 0.25 +
        saturation(color) * (chroma(color) / 255) * 0.2
      );
    };
    accent = colors
      .filter((color) => color !== background)
      .sort((a, b) => fallbackScore(b) - fallbackScore(a))[0];
  }

  return {
    dominantColors: colors.map(hex),
    suggestedBackgroundHex: hex(background),
    suggestedAccentHex: accent ? hex(accent) : bgLuma < 128 ? "#FFFFFF" : "#000000",
  };
}

function composition(luma: Float64Array) {
  const cells = REGIONS.map(() => ({ count: 0, sum: 0, squares: 0, gradient: 0 }));
  for (let i = 0; i < PIXELS; i++) {
    const x = i % SIDE;
    const y = Math.floor(i / SIDE);
    const cell = cells[3 * Math.floor((y * 3) / SIDE) + Math.floor((x * 3) / SIDE)]!;
    const value = luma[i]!;
    const dx = luma[x === SIDE - 1 ? i : i + 1]! - luma[x === 0 ? i : i - 1]!;
    const dy = luma[y === SIDE - 1 ? i : i + SIDE]! - luma[y === 0 ? i : i - SIDE]!;
    cell.count++;
    cell.sum += value;
    cell.squares += value * value;
    cell.gradient += Math.hypot(dx, dy);
  }
  // Per-cell averages compensate for the uneven thirds of a 64-pixel grid.
  const energy = cells.map(
    ({ count, sum, squares, gradient }) =>
      gradient / count + Math.sqrt(Math.max(0, squares / count - (sum / count) ** 2)),
  );
  const peak = Math.max(...energy);
  const compositionGrid3x3 = energy.map((value) =>
    peak < 0.001 ? 0 : round1((100 * value) / peak),
  );
  return { compositionGrid3x3, focalRegion: REGIONS[peak < 0.001 ? 4 : energy.indexOf(peak)]! };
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
  const { rgb, luma } = readReferencePixels(imagePath);
  const average = mean(luma);
  const meanLuma = round1(average);
  const variance = luma.reduce((sum, value) => sum + (value - average) ** 2, 0) / PIXELS;
  return VisualTokenSummarySchema.parse({
    width,
    height,
    aspectRatio: `${width / divisor}:${height / divisor}`,
    ...extractPaletteFromRgb(rgb),
    meanLuma,
    polarity: meanLuma < 128 ? "dark" : "light",
    // Equal parts black and white reach the maximum standard deviation of 127.5.
    contrastScore: round1((Math.sqrt(variance) * 100) / 127.5),
    ...composition(luma),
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
}

export interface GenerateReferenceInput extends Omit<ImportReferenceInput, "sourcePath"> {
  prompt?: string;
  negativePrompt?: string;
  blueprint?: PromptBlueprintInput;
  referenceImages?: ReferenceImageInput[];
  inheritStyleBible?: boolean;
  /** Append project-scoped image references after explicit `referenceImages` (default false). */
  inheritProjectReferences?: boolean;
  /** Allow generation even when prompt lint returns severity="error" issues (default false). */
  allowLintErrors?: boolean;
  targetModelMode?: TargetModelMode;
  mediaKind?: "image" | "video";
  width?: number;
  height?: number;
  extra?: Record<string, unknown>;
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
  if (input.promoteToAsset) {
    const targetShotId = shotId ?? (input.shotId?.trim() || undefined);
    return promoteReferenceToAsset(workspace, projectId, artifact.id, {
      assetId: input.assetId,
      bindToShotProp: input.bindToShotProp,
      targetShotId,
    }).reference;
  }
  return artifact;
}

export function importReference(
  workspace: IVideoWorkspace,
  projectId: string,
  input: ImportReferenceInput,
): ReferenceArtifact {
  const { scope, shotId } = resolveReferenceScope(input);
  loadScopedProject(workspace, projectId, scope, shotId);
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
  "Use an enabled imageProviders entry in agentforge.plugins.json or pass an externally generated file to import_reference.";

function delegatesToBrain(provider: DiffusionProviderPlugin) {
  return provider.kind === "external_brain_agent" || provider.kind === "external_agent_import";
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
      throw new ResourceDisabledError("imageProviders", provider.id);
    }
  } else {
    const eligible = providers.filter((p) => p.enabled === true && p.mediaKinds.includes(kind));
    provider =
      eligible.find((p) => p.isDefault) ??
      eligible.find((p) => p.kind === "external_brain_agent") ??
      eligible[0];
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

export type ReferenceNodeResult =
  | {
      status: "completed";
      path: "external_mcp" | "external_cli" | "external_http";
      providerId: string;
      reference: ReferenceArtifact;
      asset?: AssetRecord;
      boundShotProp?: string;
      project: ProjectState;
    }
  | ReferenceDelegation;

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

function prepareReferenceGeneration(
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
  if (input.inheritProjectReferences) {
    const explicitPaths = new Set(
      baseReferenceImages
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
      if (!role) continue;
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
      inherited.push({
        sourcePath: resolved,
        role,
        referenceId: ref.id,
        ...(ref.notes ? { notes: ref.notes } : {}),
      });
    }
    const merged = [...baseReferenceImages, ...inherited];
    if (input.blueprint && merged.length > 8) {
      referenceImages = merged.slice(0, 8);
      for (const extra of merged.slice(8)) {
        overflowDropped.push({
          role: extra.role,
          ...((extra.label ?? extra.referenceId)
            ? { label: extra.label ?? extra.referenceId }
            : {}),
          reason: "exceeded blueprint max of 8 referenceImages after inheriting project references",
        });
      }
      lintIssues.push({
        code: "PROJECT_REFERENCES_OVER_LIMIT",
        severity: "warning",
        field: "referenceImages",
        message: `Merged reference count (${merged.length}) exceeded the blueprint cap of 8; ${overflowDropped.length} inherited project reference(s) were dropped.`,
        suggestedFix: "Keep at most 8 active references per generation call.",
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
    if (provider.kind === "cli_agent" || provider.kind === "http_protocol") {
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
    if (provider.kind === "mcp_tool") {
      const template = JSON.stringify(provider.mcpArgsTemplate ?? {});
      const forwardsAll = template.includes("{{referenceImages}}");
      const forwardsPrimary = template.includes("{{primaryReferencePath}}");
      if (forwardsAll) {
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
      if (forwardsPrimary && resolvedReferences[0]?.sourcePath) {
        const primary = resolvedReferences[0];
        return {
          appliedReferences: [
            {
              role: primary.role,
              resolvedPath: path.resolve(primary.sourcePath ?? ""),
              ...(primary.label ? { label: primary.label } : {}),
              ...(primary.gridCell ? { gridCell: primary.gridCell } : {}),
            },
          ],
          droppedReferences: [
            ...unresolvedDropped,
            ...resolvedReferences.slice(1).map(
              (entry): DroppedReference => ({
                role: entry.role,
                ...(entry.label ? { label: entry.label } : {}),
                reason: "mcp_tool template only forwards primaryReferencePath",
              }),
            ),
            ...dropped,
          ],
        };
      }
      return {
        appliedReferences: [],
        droppedReferences: [
          ...unresolvedDropped,
          ...resolvedReferences.map(
            (entry): DroppedReference => ({
              role: entry.role,
              ...(entry.label ? { label: entry.label } : {}),
              reason:
                "mcp_tool arguments template does not include {{referenceImages}} or {{primaryReferencePath}}",
            }),
          ),
          ...dropped,
        ],
      };
    }
  }
  return { appliedReferences: applied, droppedReferences: [...unresolvedDropped, ...dropped] };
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
  if (delegatesToBrain(provider)) {
    const prepared = prepareReferenceGeneration(workspace, projectId, project, input, repoRoot);
    const { shotId } = owner;
    const delegatedRole = input.role ?? "style_anchor";
    return ReferenceDelegationSchema.parse({
      status: "delegate_to_brain",
      path: "brain_builtin_agent",
      providerId: provider.id,
      scope: owner.scope,
      shotId,
      instruction:
        "Use the external Brain's built-in image generation model/agent to generate this image, then call import_reference with the saved file path.",
      request: {
        prompt: prepared.prompt,
        negativePrompt: prepared.negativePrompt || undefined,
        role: delegatedRole,
        width: input.width ?? storyboard.width,
        height: input.height ?? storyboard.height,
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
        ...(input.assetId ? { assetId: input.assetId } : {}),
        ...(input.bindToShotProp ? { bindToShotProp: input.bindToShotProp } : {}),
        ...(shotId ? { targetShotId: shotId } : {}),
      },
    });
  }

  const reference = await generateReference(
    workspace,
    registry,
    projectId,
    { ...input, providerId: provider.id },
    repoRoot,
  );
  const updatedProject = workspace.loadProject(projectId);
  return {
    status: "completed",
    path:
      provider.kind === "mcp_tool"
        ? "external_mcp"
        : provider.kind === "cli_agent" ||
            provider.kind === "agy_cli" ||
            provider.kind === "codex_cli"
          ? "external_cli"
          : "external_http",
    providerId: provider.id,
    reference,
    asset: updatedProject.assets.find((asset) => asset.id === reference.promotedAssetId),
    boundShotProp: reference.boundShotProp,
    project: updatedProject,
  };
}

function postJson(url: string, body: unknown, signal: AbortSignal, token?: string) {
  return fetch(url, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function openAiImage(
  request: ReferenceProtocolRequest,
  baseUrl: string,
  apiKey: string,
  signal: AbortSignal,
) {
  const { width, height, prompt, model } = request;
  const size =
    typeof request.extra?.size === "string"
      ? request.extra.size
      : width === height
        ? "1024x1024"
        : width > height
          ? "1536x1024"
          : "1024x1536";
  const base = normalizeApiBaseUrl(baseUrl.replace(/\/chat\/completions\/*$/i, ""));
  const suppliedReferences = request.referenceImages ?? [];
  const legacyPath = request.extra?.referenceImagePath;
  const primaryIndex = Math.max(
    0,
    suppliedReferences.findIndex((entry) => entry.role === "edit_target"),
  );
  const primaryEntry = suppliedReferences[primaryIndex];
  const orderedCandidates: Array<{ path: string; entry?: ReferenceImageInput }> = [
    ...(primaryEntry?.sourcePath ? [{ path: primaryEntry.sourcePath, entry: primaryEntry }] : []),
    ...suppliedReferences
      .filter((_, index) => index !== primaryIndex)
      .filter((entry) => Boolean(entry.sourcePath))
      .map((entry) => ({ path: entry.sourcePath!, entry })),
    ...(typeof legacyPath === "string" && legacyPath.trim() ? [{ path: legacyPath.trim() }] : []),
  ];
  const validCandidates = orderedCandidates.flatMap((candidate) => {
    if (candidate.path.includes("\0") || /^[\\/]{2}/.test(candidate.path)) return [];
    const resolvedPath = path.resolve(candidate.path);
    if (!fs.lstatSync(resolvedPath, { throwIfNoEntry: false })?.isFile()) return [];
    const ext = imageExtension(readImageHeader(resolvedPath));
    return ext ? [{ ...candidate, resolvedPath, ext }] : [];
  });
  const primary = validCandidates[0];
  const referencePath = primary?.resolvedPath;
  const referenceExt = primary?.ext;
  const appliedReferences: AppliedReference[] = primary
    ? [
        {
          role: primary.entry?.role ?? "style_reference",
          resolvedPath: primary.resolvedPath,
          ...(primary.entry?.label ? { label: primary.entry.label } : {}),
          ...(primary.entry?.gridCell ? { gridCell: primary.entry.gridCell } : {}),
        },
      ]
    : [];
  const droppedReferences: DroppedReference[] = validCandidates.slice(1).map((candidate) => ({
    role: candidate.entry?.role ?? "style_reference",
    ...(candidate.entry?.label ? { label: candidate.entry.label } : {}),
    reason: "openai_compatible_image /images/edits accepts a single primary image",
  }));
  let response: Response;
  if (referencePath && referenceExt) {
    const form = new FormData();
    form.append("model", model ?? "");
    form.append("prompt", prompt);
    form.append("size", size);
    const image = new Blob([new Uint8Array(fs.readFileSync(referencePath))], {
      type: REFERENCE_IMAGE_MIME_TYPES[referenceExt],
    });
    form.append("image", image, `${path.parse(referencePath).name}${referenceExt}`);
    response = await fetch(`${base}/images/edits`, {
      method: "POST",
      signal,
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
    });
  } else {
    const endpoint = `${base}/images/generations`;
    const body = { model, prompt, n: 1, size };
    response = await postJson(endpoint, { ...body, response_format: "b64_json" }, signal, apiKey);
    if (response.status === 400) {
      await response.body?.cancel();
      response = await postJson(endpoint, body, signal, apiKey);
    }
  }
  if (!response.ok)
    throw new Error(
      `Image ${referenceExt ? "edit" : "generation"} failed (HTTP ${response.status})`,
    );
  const json = (await response.json()) as {
    data?: { b64_json?: string; url?: string; revised_prompt?: string }[];
  };
  const image = json.data?.[0];
  let mimeType: string | undefined;
  if (!image?.b64_json) {
    if (!image?.url || !/^https?:\/\//i.test(image.url))
      throw new Error("Missing image b64_json or HTTP(S) URL");
    // Signed image downloads use their own URL and never receive the gateway key.
    const download = await fetch(image.url, { signal });
    if (!download.ok) throw new Error(`Image download failed (HTTP ${download.status})`);
    mimeType = download.headers.get("content-type") ?? undefined;
    fs.writeFileSync(request.outputPath, Buffer.from(await download.arrayBuffer()), { flag: "wx" });
  }
  return ReferenceProtocolResponseSchema.parse({
    ok: true,
    model,
    imageBase64: image.b64_json || undefined,
    mimeType,
    revisedPrompt: image.revised_prompt,
    metadata: { appliedReferences, droppedReferences },
  });
}

async function cliResponse(provider: DiffusionProviderPlugin, request: ReferenceProtocolRequest) {
  const command = provider.command?.trim();
  if (!command) throw new Error(`Missing CLI command for '${provider.id}'. ${providerHelp}`);
  const input = JSON.stringify(request);
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      command,
      provider.args,
      {
        windowsHide: true,
        env: sanitizeWorkerEnv(undefined, {
          passEnv: provider.apiKeyEnv ? [provider.apiKeyEnv] : undefined,
        }),
        timeout: provider.timeoutSec * 1000,
        maxBuffer: 64 * 1024 * 1024,
        encoding: "utf8",
      },
      (error, output) => {
        if (error)
          reject(
            new Error(
              `CLI provider '${provider.id}' failed (${error.killed ? "timeout or killed" : error.code})`,
            ),
          );
        else resolve(output);
      },
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(`${input}\n`);
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`CLI provider '${provider.id}' returned invalid JSON`);
  }
  return ReferenceProtocolResponseSchema.parse(parsed);
}

function mcpToolArguments(provider: DiffusionProviderPlugin, request: ReferenceProtocolRequest) {
  const primaryReferencePath =
    request.referenceImages?.find((entry) => entry.role === "edit_target")?.sourcePath ??
    request.referenceImages?.[0]?.sourcePath;
  const variables: Record<string, unknown> = {
    prompt: request.prompt,
    negativePrompt: request.negativePrompt,
    width: request.width,
    height: request.height,
    outputPath: request.outputPath,
    seed: request.seed,
    model: request.model,
    shotId: request.shotId,
    projectId: request.projectId,
    referenceImages: request.referenceImages ?? [],
    primaryReferencePath,
  };
  function expand(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(expand).filter((item) => item !== undefined);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value)
          .map(([key, item]) => [key, expand(item)])
          .filter(([, item]) => item !== undefined),
      );
    }
    if (typeof value !== "string") return value;
    const exact = /^{{(\w+)}}$/.exec(value)?.[1];
    if (exact && Object.hasOwn(variables, exact)) return variables[exact];
    return value.replace(/{{(\w+)}}/g, (match, key: string) =>
      Object.hasOwn(variables, key) ? String(variables[key] ?? "") : match,
    );
  }
  return expand(provider.mcpArgsTemplate ?? { prompt: "{{prompt}}" }) as Record<string, unknown>;
}

// Only inspect known result fields. Diagnostic text and unrelated metadata are not files.
type McpOutput = { file: string } | { imageBase64: string; mimeType?: string };

function parseMcpOutput(value: string, isBase64 = false): McpOutput {
  const data = /data:(image\/[\w.+-]+);base64,([a-z\d+/=]+)/i.exec(value);
  if (data) return { imageBase64: data[2]!, mimeType: data[1] };
  // Some tools return bare PNG, JPEG or WebP bytes as images[0].
  if (isBase64 || /^(?:iVBORw0KGgo|\/9j\/|UklGR)[a-z\d+/=]+$/i.test(value)) {
    return { imageBase64: value };
  }
  const file = value.trim().replace(/^(?:output(?: path)?|image(?: path)?|saved to|file):\s+/i, "");
  return { file: file.replace(/^["']|["']$/g, "") };
}

function* mcpOutputs(value: unknown, depth = 0): Generator<McpOutput> {
  if (typeof value === "string") {
    yield parseMcpOutput(value);
  } else if (value && typeof value === "object" && depth < 5) {
    if (Array.isArray(value)) {
      yield* mcpOutputs(value[0], depth + 1);
      return;
    }
    const record = value as Record<string, unknown>;
    for (const key of ["imageBase64", "b64_json"]) {
      const encoded = record[key];
      if (typeof encoded === "string" && encoded) yield parseMcpOutput(encoded, true);
    }
    for (const key of [
      "outputPath",
      "output_path",
      "image_path",
      "imagePath",
      "path",
      "file",
      "images",
      "outputs",
      "files",
      "data",
    ]) {
      yield* mcpOutputs(record[key], depth + 1);
    }
  }
}

function* mcpTextOutputs(text: string): Generator<McpOutput> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    for (const line of text.split(/\r?\n/)) yield parseMcpOutput(line.trim());
    return;
  }
  yield* mcpOutputs(parsed);
}

function isMcpMediaFile(filename: string, kind: ReferenceProtocolRequest["mediaKind"]) {
  if (!filename || filename.includes("\0") || /^[\\/]{2}/.test(filename)) return false;
  try {
    if (mediaKindOf(filename) !== kind) return false;
    const { width, height, durationSec, videoCodec } = probeMedia(requireFile(filename));
    return (
      width > 0 &&
      height > 0 &&
      (kind === "video" ? durationSec > 0 : ["png", "mjpeg", "webp"].includes(videoCodec))
    );
  } catch {
    return false;
  }
}

async function callMcpToolProvider(
  registry: PluginRegistryConfig,
  provider: DiffusionProviderPlugin,
  request: ReferenceProtocolRequest,
): Promise<ReferenceProtocolResponse> {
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

  let transport: StdioClientTransport | StreamableHTTPClientTransport;
  if (mcp.transport === "stdio") {
    if (!mcp.command?.trim()) throw new Error(`Missing command for MCP server '${mcp.id}'.`);
    transport = new StdioClientTransport({
      command: mcp.command,
      args: mcp.args,
      env: sanitizeWorkerEnv(mcp.env, { passEnv: mcp.passEnv }) as Record<string, string>,
      stderr: "pipe",
      maxBufferSize: 64 * 1024 * 1024,
    });
    // Drain verbose server logs without forwarding them into the host's MCP stream.
    transport.stderr?.on("data", () => {});
  } else {
    if (!mcp.url) throw new Error(`Missing URL for MCP server '${mcp.id}'.`);
    const url = new URL(mcp.url);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(`Expected an HTTP(S) URL for MCP server '${mcp.id}'.`);
    }
    transport = new StreamableHTTPClientTransport(url);
  }

  const toolArgs = mcpToolArguments(provider, request);
  const client = new Client({ name: "videocreator-diffusion-client", version: "0.2.0" });
  try {
    await client.connect(transport, { timeout: provider.timeoutSec * 1000 });
    const result = await client.callTool(
      { name: provider.mcpToolName, arguments: toolArgs },
      undefined,
      { timeout: provider.timeoutSec * 1000 },
    );
    const blocks: ContentBlock[] = Array.isArray(result.content) ? result.content : [];
    const texts = blocks.filter((block) => block.type === "text").map((block) => block.text);
    const snippet = texts.join(" ").trim().slice(0, 400) || "(no text returned)";
    const label = `MCP diffusion tool '${mcp.id}/${provider.mcpToolName}'`;
    if (result.isError) throw new Error(`${label} failed: ${snippet}`);

    const { outputPath, mediaKind, model } = request;
    const fileResponse = () =>
      ReferenceProtocolResponseSchema.parse({ ok: true, outputPath, model });
    // A server can write the requested file AND return an image preview. Never overwrite it.
    if (isMcpMediaFile(outputPath, mediaKind)) return fileResponse();
    const image = blocks.find((block) => block.type === "image");
    if (mediaKind === "image" && image?.data) {
      return ReferenceProtocolResponseSchema.parse({
        ok: true,
        imageBase64: image.data,
        mimeType: image.mimeType,
        model,
      });
    }
    for (const outputs of [mcpOutputs(result.structuredContent), ...texts.map(mcpTextOutputs)]) {
      for (const candidate of outputs) {
        if ("imageBase64" in candidate) {
          if (mediaKind !== "image") continue;
          return ReferenceProtocolResponseSchema.parse({ ok: true, ...candidate, model });
        }
        if (!isMcpMediaFile(candidate.file, mediaKind)) continue;
        fs.copyFileSync(candidate.file, outputPath, fs.constants.COPYFILE_EXCL);
        return fileResponse();
      }
    }
    throw new Error(
      `${label} returned no usable ${mediaKind}. Check that the workflow is installed and running and returns a local file or image. Response: ${snippet}`,
    );
  } finally {
    await client.close();
  }
}

async function callProvider(
  registry: PluginRegistryConfig,
  provider: DiffusionProviderPlugin,
  request: ReferenceProtocolRequest,
): Promise<ReferenceProtocolResponse> {
  if (provider.kind === "mcp_tool") return callMcpToolProvider(registry, provider, request);
  if (provider.kind === "cli_agent") return cliResponse(provider, request);
  if (provider.kind === "agy_cli") return generateAgyImage(provider, request);
  if (provider.kind === "codex_cli") return generateCodexImage(provider, request);
  const signal = AbortSignal.timeout(provider.timeoutSec * 1000);
  if (provider.kind === "openai_compatible_image") {
    const { baseUrl, apiKey } = resolveDiffusionEnvCredentials(provider);
    if (!baseUrl || !apiKey || !request.model)
      throw new Error(
        `Set the diffusion base URL, API key and model for '${provider.id}'. ${providerHelp}`,
      );
    return openAiImage(request, baseUrl, apiKey, signal);
  }
  if (provider.kind !== "http_protocol" || !provider.endpointUrl?.trim())
    throw new Error(`Missing endpointUrl for '${provider.id}'. ${providerHelp}`);
  // Do not forward fallback OpenAI credentials to an unrelated HTTP plugin.
  const token =
    provider.apiKeyEnv && process.env[provider.apiKeyEnv]?.trim()
      ? resolveDiffusionEnvCredentials(provider).apiKey
      : undefined;
  const response = await postJson(provider.endpointUrl, request, signal, token);
  if (!response.ok)
    throw new Error(`HTTP provider '${provider.id}' failed (HTTP ${response.status})`);
  return ReferenceProtocolResponseSchema.parse(await response.json());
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
  const location = referenceLocation(workspace, projectId, owner.scope, owner.shotId);
  const outputPath = resolveContainedPath(
    location.directory,
    input.mediaKind === "video" ? "source.mp4" : "source.png",
  );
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
    width: input.width ?? storyboard.width,
    height: input.height ?? storyboard.height,
    model:
      input.model ??
      (provider.kind === "agy_cli" || provider.kind === "codex_cli"
        ? provider.defaultModel
        : resolveDiffusionEnvCredentials(provider).model),
  });
  fs.mkdirSync(location.directory, { recursive: true });
  const response = await callProvider(registry, provider, request);
  const filename = providerOutput(request, response);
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
  const reference = workspace.listReferences(projectId).find((item) => item.id === referenceId);
  if (!reference) throw new Error(`Reference '${referenceId}' not found in project '${projectId}'`);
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
  const missingShotIds = shots
    .filter(
      (shot) =>
        shot.visualDriver !== "code_only" && !shot.referenceId && !imagesByShot.has(shot.id),
    )
    .map(({ id }) => id);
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
