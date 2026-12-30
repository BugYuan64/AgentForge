import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  DiffusionDefaultsStore,
  resolveDiffusionDefaultsPath,
} from "../../../../platform/config/diffusionDefaultsStore.js";
import {
  type ApprovalCandidate,
  isToolDisabled,
  ResourceDisabledError,
  ResourceFallbackExhaustedError,
} from "../../../../platform/config/runtimeContext.js";
import type {
  AdapterTaskContext,
  DiffusionDefaultsWritebackResult,
  DiffusionParamSource,
  DiffusionReusableParams,
  DiffusionWritebackContext,
  ProjectBible,
  PromptSpecInput,
  VideoGenMode,
  VideoResolution,
} from "../../../../platform/contracts/index.js";
import { sha256FileStream } from "../../../../platform/core/hash.js";
import type { WorkerCircuitBreaker } from "../../../../platform/executors/circuitBreaker.js";
import { adaptPromptForTarget, compilePromptSpec } from "../../../../platform/prompt/index.js";
import { verifyDraftFinalConsistency } from "../shared/clipVerify.js";
import type {
  VisualBibleLock as ProjectVisualBibleLock,
  StyleBible,
  VideoProviderPlugin,
} from "../shared/contracts/index.js";
import { resolveContainedPath } from "../shared/paths.js";
import { videoPromptSpecToCinematicBlueprint } from "../shared/promptBridge.js";
import { compilePromptBlueprint } from "../shared/promptCompiler/index.js";
import { highestSupportedResolution } from "./diffusionDefaults.js";
import {
  computeDiffusionCacheKey,
  type DiffusionJobLedger,
  type DiffusionJobRecord,
  hashText,
} from "./jobLedger.js";
import { describeVideoProviderCapabilities } from "./videoGenProviders.js";
import { classifyVideoProviderFailure, VideoGenExecutionError } from "./videoGenRegistry.js";

type InputArtifact = AdapterTaskContext["inputArtifacts"][string];
type PromptBible = ProjectBible;

const MULTI_TILE_ROLES = new Set([
  "reference-sheet",
  "reference_sheet",
  "contact_sheet",
  "contact-sheet",
]);
const MULTI_TILE_FILENAME_RE = /(?:reference[_-]?sheet|contact[_-]?sheet|preview[_-]?sheet)/i;

export class AnchorRequiredError extends Error {
  readonly code = "ANCHOR_REQUIRED_NO_SILENT_T2V";
  readonly shotId?: string;
  readonly requestedMode: VideoGenMode;
  readonly visualBibleLocked: boolean;
  readonly suggestedActions: string[];

  constructor(input: {
    message: string;
    shotId?: string;
    requestedMode: VideoGenMode;
    visualBibleLocked: boolean;
    suggestedActions?: string[];
  }) {
    super(input.message);
    this.name = "AnchorRequiredError";
    this.shotId = input.shotId;
    this.requestedMode = input.requestedMode;
    this.visualBibleLocked = input.visualBibleLocked;
    this.suggestedActions = input.suggestedActions ?? [
      "Generate or import a 'first_frame' anchor inheriting the locked VisualBible using enabled imageProviders (never auto-enable disabled providers).",
      "Switch productionTrack to 'code_motion' pure procedural rendering or ask user approval (Option B) to enable a diffusion provider.",
      "Request explicit user approval before enabling any disabled image or video provider.",
    ];
  }
}

export function assertNoSilentT2vDowngrade(input: {
  shotId?: string;
  requestedMode?: VideoGenMode;
  resolvedMode: VideoGenMode;
  shotVisualDriver?: string;
  requireAnchorStill?: boolean;
  visualBibleLock?: ProjectVisualBibleLock;
  availableRefRoles: readonly string[];
  allowUnanchoredT2v?: boolean;
}): void {
  const roles = new Set(input.availableRefRoles.map((r) => r.trim().toLowerCase()));
  const hasFirst = roles.has("first_frame") || roles.has("subject_image");
  const hasLast = roles.has("last_frame");
  const bibleForbidsT2v = Boolean(
    input.visualBibleLock?.locked && input.visualBibleLock.allowUnanchoredT2v !== true,
  );
  const driverRequiresAnchor =
    input.shotVisualDriver === "diffusion_i2v" ||
    input.shotVisualDriver === "diffusion_first_last" ||
    input.requireAnchorStill === true;
  const errorContext = {
    shotId: input.shotId,
    requestedMode: input.requestedMode ?? input.resolvedMode,
    visualBibleLocked: input.visualBibleLock?.locked === true,
  };

  if (
    input.resolvedMode === "t2v" &&
    (bibleForbidsT2v ||
      driverRequiresAnchor ||
      input.requestedMode === "i2v" ||
      input.requestedMode === "first_last") &&
    !(input.allowUnanchoredT2v === true && !bibleForbidsT2v)
  ) {
    throw new AnchorRequiredError({
      ...errorContext,
      message: "This diffusion run requires anchor references. Unanchored 't2v' is blocked.",
    });
  }

  if (
    (input.resolvedMode === "i2v" &&
      !hasFirst &&
      (bibleForbidsT2v || driverRequiresAnchor || input.requestedMode === "i2v")) ||
    (input.resolvedMode === "first_last" && !(hasFirst && hasLast))
  ) {
    const requiredRoles =
      input.resolvedMode === "first_last" ? "'first_frame' and 'last_frame'" : "'first_frame'";
    throw new AnchorRequiredError({
      ...errorContext,
      message: `Diffusion mode '${input.resolvedMode}' requires ${requiredRoles} references.`,
    });
  }
}

export function isDraftClipRole(role: string): boolean {
  const normalized = role.trim().toLowerCase();
  return normalized === "draft_clip" || normalized === "draft-clip";
}

export function isReferenceSheetRole(role: string): boolean {
  return MULTI_TILE_ROLES.has(role.trim().toLowerCase());
}

export function assertIsolatedReferenceRole(role: string, filePath?: string): void {
  const normalized = role.trim().toLowerCase();
  if (MULTI_TILE_ROLES.has(normalized)) {
    throw new Error(
      `Multi-tile contact sheet role '${role}' cannot be passed as a diffusion frame reference. Pass isolated single-frame images (e.g. 'first_frame' or 'last_frame') instead.`,
    );
  }
  if (
    filePath &&
    (normalized === "first_frame" || normalized === "last_frame") &&
    MULTI_TILE_FILENAME_RE.test(path.basename(filePath))
  ) {
    throw new Error(
      `Reference file '${path.basename(filePath)}' appears to be a multi-tile sheet and cannot be bound to '${role}'. Pass an isolated single-frame image instead.`,
    );
  }
}

export interface DraftPromotionHint {
  draftJobId?: string;
  sourceWorkRef?: string;
}

/**
 * Extracts draft promotion metadata from `inputArtifacts` (specifically `alias: "draft_clip"`),
 * preventing callers from accidentally passing an MP4 clip as `--image`.
 */
export function extractDraftPromotionHint(
  inputArtifacts: Record<string, InputArtifact>,
): DraftPromotionHint {
  for (const [role, artifact] of Object.entries(inputArtifacts)) {
    if (!isDraftClipRole(role)) continue;
    const meta = artifact.metadata ?? {};
    const draftJobId =
      typeof meta.draftJobId === "string" && meta.draftJobId.trim()
        ? meta.draftJobId.trim()
        : typeof meta.jobId === "string" && meta.jobId.trim()
          ? meta.jobId.trim()
          : undefined;
    const sourceWorkRef =
      typeof meta.sourceWorkRef === "string" && meta.sourceWorkRef.trim()
        ? meta.sourceWorkRef.trim()
        : typeof meta.workRef === "string" && meta.workRef.trim()
          ? meta.workRef.trim()
          : undefined;
    return { draftJobId, sourceWorkRef };
  }
  return {};
}

export function listDisabledVideoApprovalCandidates(
  providers: readonly VideoProviderPlugin[],
  options?: {
    mode?: VideoGenMode;
    durationSec?: number;
    resolution?: VideoResolution;
    requiresDraftToFinal?: boolean;
    excludeIds?: readonly string[];
  },
): ApprovalCandidate[] {
  const excluded = new Set(options?.excludeIds ?? []);
  return providers
    .filter((entry) => {
      if (excluded.has(entry.id)) return false;
      if (entry.enabled && !isToolDisabled(entry.id)) return false;
      if (options?.mode && !entry.modes.includes(options.mode)) return false;
      if (options?.requiresDraftToFinal && entry.supportsDraftToFinal === false) return false;
      const minDur = entry.minDurationSec ?? entry.durationRangeSec?.[0];
      if (options?.durationSec !== undefined) {
        if (minDur !== undefined && options.durationSec < minDur) return false;
        if (entry.durationRangeSec && options.durationSec > entry.durationRangeSec[1]) return false;
      }
      if (
        options?.resolution &&
        entry.supportedResolutions?.length &&
        !entry.supportedResolutions.includes(options.resolution)
      ) {
        return false;
      }
      return true;
    })
    .map((entry) => ({
      category: "videoProviders",
      id: entry.id,
      reason: `Disabled in plugin registry (enabled=false); modes=[${entry.modes.join(", ")}]${entry.durationRangeSec ? `, duration=${entry.durationRangeSec[0]}-${entry.durationRangeSec[1]}s` : ""}.`,
    }));
}

export function resolveTargetVideoProvider(
  providers: VideoProviderPlugin[],
  requestedId: string | undefined,
  mode: VideoGenMode,
  options?: {
    durationSec?: number;
    resolution?: VideoResolution;
    requiresDraftToFinal?: boolean;
    allowFallback?: boolean;
    excludeIds?: readonly string[];
  },
): VideoProviderPlugin {
  const durationSec = options?.durationSec;
  const resolution = options?.resolution;
  const requiresDraftToFinal = options?.requiresDraftToFinal === true;
  const excluded = new Set(options?.excludeIds ?? []);

  const validateConstraints = (entry: VideoProviderPlugin): string | undefined => {
    if (!entry.modes.includes(mode)) {
      return `does not support mode '${mode}'`;
    }
    const minDuration = entry.minDurationSec ?? entry.durationRangeSec?.[0];
    if (durationSec !== undefined && minDuration !== undefined && durationSec < minDuration) {
      return `requires durationSec >= ${minDuration}s (got ${durationSec}s)`;
    }
    if (durationSec !== undefined && entry.durationRangeSec) {
      const [min, max] = entry.durationRangeSec;
      if (durationSec < min || durationSec > max) {
        return `does not support durationSec=${durationSec} (supported range: ${min}-${max}s)`;
      }
    }
    if (
      durationSec !== undefined &&
      entry.supportedDurations?.length &&
      !entry.supportedDurations.some((allowed) => Math.abs(allowed - durationSec) <= 0.01)
    ) {
      return `does not support durationSec=${durationSec} (supported durations: ${entry.supportedDurations.join(", ")}s)`;
    }
    if (
      resolution !== undefined &&
      entry.supportedResolutions?.length &&
      !entry.supportedResolutions.includes(resolution)
    ) {
      return `does not support resolution '${resolution}' (supported: ${entry.supportedResolutions.join(", ")})`;
    }
    if (requiresDraftToFinal && entry.supportsDraftToFinal === false) {
      return "does not support draft_to_final_video promotion";
    }
    return undefined;
  };

  const disabledCandidates = listDisabledVideoApprovalCandidates(providers, {
    mode,
    durationSec,
    resolution,
    requiresDraftToFinal,
    excludeIds: requestedId ? [requestedId, ...excluded] : [...excluded],
  });

  if (requestedId) {
    const match = providers.find((entry) => entry.id === requestedId);
    if (!match) {
      throw new Error(`Video provider '${requestedId}' is not registered in videoProviders.`);
    }
    if (!match.enabled || isToolDisabled(match.id)) {
      throw new ResourceDisabledError("videoProviders", match.id, undefined, disabledCandidates);
    }
    const reason = validateConstraints(match);
    if (reason) {
      if (options?.allowFallback) {
        const alt = providers.find(
          (entry) =>
            entry.id !== match.id &&
            !excluded.has(entry.id) &&
            entry.enabled &&
            !isToolDisabled(entry.id) &&
            validateConstraints(entry) === undefined,
        );
        if (alt) return alt;
        throw new ResourceFallbackExhaustedError(
          "videoProviders",
          [{ id: match.id, error: reason }],
          disabledCandidates,
        );
      }
      throw new Error(`Video provider '${match.id}' ${reason}.`);
    }
    return match;
  }

  const eligible = providers.filter((entry) => {
    if (excluded.has(entry.id)) return false;
    if (!entry.enabled || isToolDisabled(entry.id)) return false;
    return validateConstraints(entry) === undefined;
  });
  const chosen = eligible.find((entry) => entry.isDefault) ?? eligible[0];
  if (!chosen) {
    const details = [
      `mode '${mode}'`,
      durationSec !== undefined ? `${durationSec}s` : undefined,
      resolution ? `resolution '${resolution}'` : undefined,
      requiresDraftToFinal ? "draft-to-final promotion" : undefined,
    ]
      .filter(Boolean)
      .join(", ");
    throw new ResourceFallbackExhaustedError(
      "videoProviders",
      [],
      disabledCandidates,
      `No enabled compatible videoProviders entry supports ${details}. Switch productionTrack to 'code_motion' pure procedural rendering or ask user approval (Option B) to enable a diffusion provider.`,
    );
  }
  return chosen;
}

export function stageDiffusionReferences(
  rawRefs: Record<string, string>,
  inputsDir: string,
  makeArtifactId: () => string,
): {
  inputArtifacts: Record<string, InputArtifact>;
  refHashes: Record<string, string>;
} {
  fs.mkdirSync(inputsDir, { recursive: true });
  const inputArtifacts: Record<string, InputArtifact> = {};
  const refHashes: Record<string, string> = {};
  for (const [role, src] of Object.entries(rawRefs)) {
    const abs = path.resolve(src);
    const kind = inferReferenceArtifactKind(role, abs);
    if (kind === "image_png") {
      assertIsolatedReferenceRole(role, abs);
    }
    const sha256 = sha256FileStream(abs).sha256;
    const safeRole = role.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "ref";
    const safeBase = path.basename(abs).replace(/[^a-zA-Z0-9._-]/g, "_");
    const stagedName = `${safeRole}-${sha256.slice(0, 8)}-${safeBase}`;
    const dest = path.join(inputsDir, stagedName);
    fs.copyFileSync(abs, dest);
    refHashes[role] = sha256;
    inputArtifacts[role] = {
      artifactId: makeArtifactId(),
      kind,
      filename: stagedName,
      sha256,
      stagedInputPath: dest,
      metadata: {},
    };
  }
  return { inputArtifacts, refHashes };
}

export function inferReferenceArtifactKind(
  role: string,
  filePath?: string,
): "video_clip" | "audio" | "image_png" {
  const normalizedRole = role.trim().toLowerCase();
  const ext = path.extname(filePath ?? "").toLowerCase();
  if (
    isDraftClipRole(normalizedRole) ||
    ["pacing_video", "motion_video", "video"].includes(normalizedRole) ||
    [".mp4", ".mov", ".webm", ".mkv"].includes(ext)
  ) {
    return "video_clip";
  }
  if (
    ["audio_ref", "audio"].includes(normalizedRole) ||
    [".wav", ".mp3", ".ogg", ".flac"].includes(ext)
  ) {
    return "audio";
  }
  return "image_png";
}

export interface CompiledDiffusionShotInfo {
  positivePrompt?: string;
  negativePrompt?: string;
  providerId?: string;
  videoMode?: VideoGenMode;
  targetModelMode?: string;
  model?: string;
  durationSec?: number;
  aspectRatio?: string;
  resolution?: VideoResolution;
  stage?: "draft" | "final";
  enableAudio?: boolean;
  noWatermark?: boolean;
  hdr?: "none" | "hdr";
  imageCount?: number;
  keepOriginalSound?: boolean;
  workflowId?: string;
  seed?: number;
  paramSources?: Record<string, DiffusionParamSource>;
  executionTokens?: Record<string, unknown>;
  referenceBindings?: Record<string, string>;
}

export function extractCompiledShotDiffusionParams(
  info: CompiledDiffusionShotInfo | undefined,
): DiffusionReusableParams | undefined {
  if (!info) return undefined;
  const params: DiffusionReusableParams = {};
  if (info.providerId) params.providerId = info.providerId;
  if (info.model) params.model = info.model;
  if (info.videoMode) params.mode = info.videoMode;
  if (info.durationSec !== undefined) params.durationSec = info.durationSec;
  if (info.aspectRatio) params.aspectRatio = info.aspectRatio;
  if (info.resolution) params.resolution = info.resolution;
  if (info.stage) params.stage = info.stage;
  if (info.enableAudio !== undefined) params.enableAudio = info.enableAudio;
  if (info.noWatermark !== undefined) params.noWatermark = info.noWatermark;
  if (info.hdr) params.hdr = info.hdr;
  if (info.imageCount !== undefined) params.imageCount = info.imageCount;
  if (info.keepOriginalSound !== undefined) params.keepOriginalSound = info.keepOriginalSound;
  if (info.workflowId) params.workflowId = info.workflowId;
  if (info.seed !== undefined) params.seed = info.seed;
  return Object.keys(params).length > 0 ? params : undefined;
}

interface ProjectDiffusionState {
  visualBibleLock?: VisualBibleLock;
  storyboard?: {
    visualBibleLock?: VisualBibleLock;
    diffusionDefaults?: DiffusionReusableParams;
    shots?: Array<{ id: string; entityIds?: string[]; diffusionParams?: DiffusionReusableParams }>;
  };
}

function readProjectDiffusionState(projectDir: string): ProjectDiffusionState | undefined {
  try {
    const statePath = resolveContainedPath(projectDir, "state.json");
    if (fs.statSync(statePath, { throwIfNoEntry: false })?.isFile()) {
      return JSON.parse(fs.readFileSync(statePath, "utf8")) as ProjectDiffusionState;
    }
  } catch {
    // Project-specific defaults are optional for standalone diffusion calls.
  }
  return undefined;
}

export function readProjectDiffusionParams(
  projectDir: string | undefined,
  shotId: string | undefined,
): {
  storyboardDefaults?: DiffusionReusableParams;
  shotParams?: DiffusionReusableParams;
} {
  const storyboard = projectDir ? readProjectDiffusionState(projectDir)?.storyboard : undefined;
  const storyboardDefaults = storyboard?.diffusionDefaults;
  const shotParams = shotId
    ? storyboard?.shots?.find((entry) => entry.id === shotId)?.diffusionParams
    : undefined;
  return {
    ...(storyboardDefaults ? { storyboardDefaults } : {}),
    ...(shotParams ? { shotParams } : {}),
  };
}

interface CompiledDiffusionPromptFile {
  antiDriftNegatives?: string[];
  shots?: Record<
    string,
    Omit<CompiledDiffusionShotInfo, "referenceBindings"> & { referenceBindings?: unknown }
  >;
}

export function normalizeCompiledReferenceBindings(
  raw: unknown,
): Record<string, string> | undefined {
  const bindings = new Map<string, string>();
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") continue;
      const { role, sourcePath, path: fallbackPath, included } = entry as Record<string, unknown>;
      const roleKey = typeof role === "string" ? role.trim() : "";
      if (included === false || !roleKey || bindings.has(roleKey)) {
        continue;
      }
      const filePath =
        typeof sourcePath === "string" && sourcePath.trim() ? sourcePath.trim() : fallbackPath;
      if (typeof filePath === "string" && filePath.trim()) {
        bindings.set(roleKey, filePath.trim());
      }
    }
  } else if (raw && typeof raw === "object") {
    for (const [role, filePath] of Object.entries(raw)) {
      const roleKey = role.trim();
      if (roleKey && typeof filePath === "string" && filePath.trim()) {
        bindings.set(roleKey, filePath.trim());
      }
    }
  }
  return bindings.size > 0 ? Object.fromEntries(bindings) : undefined;
}

export function readCompiledShotPromptInfo(
  projectDir: string,
  shotId: string,
): { info: CompiledDiffusionShotInfo; antiDriftNegatives: string[] } | undefined {
  const shotKey = shotId.trim();
  if (!shotKey) return undefined;
  try {
    const diffPath = resolveContainedPath(projectDir, "prompts/compiled-diffusion-shots.json");
    if (fs.statSync(diffPath, { throwIfNoEntry: false })?.isFile()) {
      const compiledDiff = JSON.parse(
        fs.readFileSync(diffPath, "utf8"),
      ) as CompiledDiffusionPromptFile;
      const entry = compiledDiff.shots?.[shotKey];
      if (entry?.positivePrompt) {
        return {
          info: {
            ...entry,
            referenceBindings: normalizeCompiledReferenceBindings(entry.referenceBindings),
          },
          antiDriftNegatives: Array.isArray(compiledDiff.antiDriftNegatives)
            ? compiledDiff.antiDriftNegatives
            : [],
        };
      }
    }
  } catch {
    // Fall back to compiled-storyboard.json below.
  }
  try {
    const sbPath = resolveContainedPath(projectDir, "prompts/compiled-storyboard.json");
    if (fs.statSync(sbPath, { throwIfNoEntry: false })?.isFile()) {
      const compiledSb = JSON.parse(fs.readFileSync(sbPath, "utf8")) as CompiledDiffusionPromptFile;
      const entry = compiledSb.shots?.[shotKey];
      if (entry?.positivePrompt) {
        return {
          info: {
            ...entry,
            referenceBindings: normalizeCompiledReferenceBindings(entry.referenceBindings),
          },
          antiDriftNegatives: Array.isArray(compiledSb.antiDriftNegatives)
            ? compiledSb.antiDriftNegatives
            : [],
        };
      }
    }
  } catch {
    // Optional fallback only.
  }
  return undefined;
}

type VisualBibleLock = Omit<ProjectVisualBibleLock, "antiDriftNegatives"> & {
  identityAnchorPrompt?: string;
  styleAnchorPrompt?: string;
  antiDriftNegatives?: readonly string[];
};

/** Adds the missing project-level visual constraints to the resolved diffusion prompt. */
export function applyVisualBibleToDiffusionPrompt(
  basePrompt: string,
  visualBibleLock?: VisualBibleLock,
  negativePrompt?: string,
  options?: {
    provider?: Pick<VideoProviderPlugin, "promptCharLimit" | "negativeCharLimit">;
    shotEntityIds?: readonly string[];
  },
): { prompt: string; negativePrompt?: string; injected: boolean; warning?: string } {
  const { provider, shotEntityIds } = options ?? {};
  const inlineNegatives = provider?.negativeCharLimit === 0;
  if (visualBibleLock?.locked !== true) {
    return {
      prompt: basePrompt,
      negativePrompt: inlineNegatives ? undefined : negativePrompt,
      injected: false,
    };
  }

  const uniqueTerms = (values: readonly (string | undefined)[], existing = ""): string[] => {
    const terms = new Map<string, string>();
    for (const value of values) {
      const term = value?.trim();
      if (!term) continue;
      const key = term.toLowerCase();
      if (!existing.includes(key) && !terms.has(key)) terms.set(key, term);
    }
    return [...terms.values()];
  };

  const normalizedBase = basePrompt.toLowerCase();
  const entityTruths = visualBibleLock.entityTruths ?? [];
  const shotTruths =
    shotEntityIds === undefined
      ? entityTruths
      : entityTruths.filter(({ entityId }) => shotEntityIds.includes(entityId));
  // A project-wide description can name the whole cast or late-act anomalies.
  // When a shot explicitly declares entityIds, suppress unscoped characterDescription
  // even if visualBibleLock.entityTruths has not been bound yet.
  const hasScopedShotEntities = Boolean(shotEntityIds && shotEntityIds.length > 0);
  const rawProjectCharacterDesc =
    visualBibleLock.characterDescription?.trim() || visualBibleLock.identityAnchorPrompt;
  const suppressedUnscopedCharacterDesc =
    hasScopedShotEntities && entityTruths.length === 0 && Boolean(rawProjectCharacterDesc);
  const characterDescription = hasScopedShotEntities ? undefined : rawProjectCharacterDesc;
  const warning = suppressedUnscopedCharacterDesc
    ? "Suppressed unscoped visualBibleLock.characterDescription because shot declares entityIds without visualBibleLock.entityTruths bindings."
    : undefined;
  const anchors = uniqueTerms(
    [
      ...shotTruths.map(({ appearanceLock }) => appearanceLock),
      characterDescription,
      visualBibleLock.worldStyleNotes?.trim() || visualBibleLock.styleAnchorPrompt,
    ],
    normalizedBase,
  );
  const colors = uniqueTerms(visualBibleLock.colorPaletteHex ?? [], normalizedBase);
  const appearanceBans = uniqueTerms([
    ...shotTruths.flatMap(({ negativeDriftBans }) => negativeDriftBans ?? []),
    ...(visualBibleLock.antiDriftNegatives ?? []),
  ]);
  const promptLimit = provider?.promptCharLimit ?? 8000;
  const maxSuffixLength = Math.min(
    1800,
    Math.max(420, Math.floor(promptLimit * 0.25)),
    provider?.promptCharLimit === undefined
      ? Infinity
      : Math.max(0, promptLimit - basePrompt.length),
  );
  const separator = " | ";
  const paletteLabel = "Color palette lock: ";
  const paletteLength = colors.length
    ? separator.length + paletteLabel.length + colors.join(", ").length
    : 0;
  const paletteBudget = paletteLength <= maxSuffixLength ? paletteLength : 0;
  const constraintsLabel = "Strictly preserve: ";
  const bans: string[] = [];
  if (inlineNegatives) {
    let remaining = maxSuffixLength - separator.length - constraintsLabel.length;
    for (const ban of appearanceBans.slice(0, 6)) {
      const constraint = /^(no|avoid|without)\s/i.test(ban) ? ban : `no ${ban}`;
      if (normalizedBase.includes(constraint.toLowerCase())) continue;
      const cost = constraint.length + (bans.length ? 2 : 0);
      if (cost > remaining) continue;
      bans.push(constraint);
      remaining -= cost;
    }
  }
  const constraints = bans.length ? constraintsLabel + bans.join(", ") : "";
  const constraintsBudget = constraints ? separator.length + constraints.length : 0;
  const reservedPaletteBudget =
    paletteBudget + constraintsBudget <= maxSuffixLength ? paletteBudget : 0;
  let suffix = "";
  for (const [index, anchor] of anchors.entries()) {
    const prefix = basePrompt || suffix ? separator : "";
    const remaining =
      maxSuffixLength - suffix.length - prefix.length - reservedPaletteBudget - constraintsBudget;
    if (remaining <= 0) break;

    // Leave room for all remaining entity and style locks.
    const anchorsLeft = anchors.length - index;
    const budget = Math.floor((remaining - (anchorsLeft - 1) * separator.length) / anchorsLeft);
    if (budget <= 0) break;
    const clipped =
      anchor.length > budget
        ? anchor
            .slice(0, budget + 1)
            .replace(/\s+\S*$/, "")
            .slice(0, budget)
            .trimEnd()
        : anchor;
    if (clipped && !(normalizedBase + suffix.toLowerCase()).includes(clipped.toLowerCase())) {
      suffix += prefix + clipped;
    }
  }

  const missingColors = uniqueTerms(colors, suffix.toLowerCase());
  if (missingColors.length) {
    const prefix = basePrompt || suffix ? separator : "";
    const palette = `${prefix}${paletteLabel}${missingColors.join(", ")}`;
    if (suffix.length + palette.length + constraintsBudget <= maxSuffixLength) {
      suffix += palette;
    }
  }

  if (constraints) suffix += (basePrompt || suffix ? separator : "") + constraints;

  const negatives = uniqueTerms(
    [negativePrompt, ...appearanceBans].flatMap((entry) => entry?.split(",") ?? []),
  );
  return {
    prompt: basePrompt + suffix,
    negativePrompt: !inlineNegatives && negatives.length ? negatives.join(", ") : undefined,
    injected: true,
    ...(warning ? { warning } : {}),
  };
}

export interface ResolveDiffusionPromptInput {
  prompt?: string;
  negativePrompt?: string;
  mode: VideoGenMode;
  promptSpec?: PromptSpecInput;
  bible?: PromptBible;
  styleBible?: StyleBible;
  visualBibleLock?: VisualBibleLock;
  repoRoot: string;
  projectDir?: string;
  shotId?: string;
  shotEntityIds?: readonly string[];
  provider?: VideoProviderPlugin;
}

export function resolveDiffusionPromptPackage(input: ResolveDiffusionPromptInput): {
  positivePrompt: string;
  negativePrompt?: string;
  inheritedProviderId?: string;
  inheritedMode?: VideoGenMode;
  inheritedParams?: DiffusionReusableParams;
  referenceBindings?: Record<string, string>;
  bibleWarning?: string;
} {
  const diffTarget = input.provider ? describeVideoProviderCapabilities(input.provider) : undefined;
  let positivePrompt = typeof input.prompt === "string" ? input.prompt : "";
  let negativePrompt =
    typeof input.negativePrompt === "string" && input.negativePrompt.trim()
      ? input.negativePrompt
      : undefined;
  let inheritedProviderId: string | undefined;
  let inheritedMode: VideoGenMode | undefined;
  let inheritedParams: DiffusionReusableParams | undefined;
  let referenceBindings: Record<string, string> | undefined;

  if (input.projectDir && input.shotId) {
    const compiled = readCompiledShotPromptInfo(input.projectDir, input.shotId);
    if (compiled?.info) {
      inheritedProviderId = compiled.info.providerId;
      inheritedMode = compiled.info.videoMode;
      inheritedParams = extractCompiledShotDiffusionParams(compiled.info);
      referenceBindings = compiled.info.referenceBindings;
      if (!positivePrompt.trim() && !input.promptSpec && compiled.info.positivePrompt) {
        positivePrompt = compiled.info.positivePrompt;
        const mergedNeg = [
          ...new Set(
            [negativePrompt, compiled.info.negativePrompt, ...compiled.antiDriftNegatives].filter(
              (s): s is string => typeof s === "string" && s.trim().length > 0,
            ),
          ),
        ];
        negativePrompt = mergedNeg.length > 0 ? mergedNeg.join(", ") : undefined;
      }
    }
  }

  if (!positivePrompt.trim() && input.promptSpec) {
    const rawSpec = input.promptSpec;
    if (rawSpec.domain === "video") {
      const targetModelMode =
        input.mode === "first_last"
          ? "first_last_frame"
          : input.mode === "full_ref"
            ? "full_ref"
            : input.mode === "t2v"
              ? "text_to_video"
              : "single_i2v";
      const bp = videoPromptSpecToCinematicBlueprint(rawSpec, input.bible, {
        targetModelMode,
      });
      const trackB = compilePromptBlueprint(bp, {
        repoRoot: input.repoRoot,
        styleBible: input.styleBible,
      });
      const basePkg = compilePromptSpec(rawSpec, {
        bible: input.bible,
        target: diffTarget,
      });
      const adapted = diffTarget
        ? adaptPromptForTarget(
            {
              ...basePkg,
              positivePrompt: trackB.prompt,
              negativePrompt: trackB.negativePrompt,
            },
            diffTarget,
          )
        : {
            ...basePkg,
            positivePrompt: trackB.prompt,
            negativePrompt: trackB.negativePrompt,
          };
      positivePrompt = adapted.positivePrompt;
      negativePrompt = negativePrompt || adapted.negativePrompt || undefined;
    } else {
      const compiled = compilePromptSpec(rawSpec, {
        bible: input.bible,
        target: diffTarget,
      });
      positivePrompt = compiled.positivePrompt;
      const merged = [negativePrompt, compiled.negativePrompt].filter(
        (s): s is string => typeof s === "string" && s.trim().length > 0,
      );
      negativePrompt = merged.length > 0 ? merged.join(", ") : undefined;
    }
  }

  const state =
    input.projectDir && (!input.visualBibleLock || (input.shotId && !input.shotEntityIds))
      ? readProjectDiffusionState(input.projectDir)
      : undefined;
  const shot = input.shotId
    ? state?.storyboard?.shots?.find(({ id }) => id === input.shotId)
    : undefined;
  const lockedPrompt = applyVisualBibleToDiffusionPrompt(
    positivePrompt,
    input.visualBibleLock ?? state?.visualBibleLock ?? state?.storyboard?.visualBibleLock,
    negativePrompt,
    { provider: input.provider, shotEntityIds: input.shotEntityIds ?? shot?.entityIds },
  );

  return {
    positivePrompt: lockedPrompt.prompt,
    negativePrompt: lockedPrompt.negativePrompt,
    inheritedProviderId,
    inheritedMode,
    inheritedParams,
    referenceBindings,
    ...(lockedPrompt.warning ? { bibleWarning: lockedPrompt.warning } : {}),
  };
}

export function normalizeReferenceUrls(
  raw: unknown,
): Array<{ role: string; url: string }> | undefined {
  if (Array.isArray(raw)) {
    return raw as Array<{ role: string; url: string }>;
  }
  if (raw && typeof raw === "object") {
    return Object.entries(raw as Record<string, string>).map(([role, url]) => ({ role, url }));
  }
  return undefined;
}

export async function computeDraftFinalConsistencySummary(
  approvedDraft: DiffusionJobRecord | undefined,
  effectiveStage: "draft" | "final",
  finalPath: string,
): Promise<DiffusionJobRecord["consistencySummary"] | undefined> {
  if (
    effectiveStage !== "final" ||
    !approvedDraft?.outputPath ||
    !fs.statSync(approvedDraft.outputPath, { throwIfNoEntry: false })?.isFile() ||
    path.extname(finalPath).toLowerCase() !== ".mp4"
  ) {
    return undefined;
  }
  try {
    const consistency = await verifyDraftFinalConsistency({
      draftPath: approvedDraft.outputPath,
      finalPath,
    });
    return {
      consistent: consistency.consistent,
      minHistogramSimilarity: consistency.minHistogramSimilarity,
      maxMeanRgbDiff: consistency.maxMeanRgbDiff,
      blockingIssues: consistency.blockingIssues,
      warnings: consistency.warnings,
      checkedAt: consistency.checkedAt,
    };
  } catch (consistencyErr) {
    return {
      consistent: false,
      minHistogramSimilarity: 0,
      maxMeanRgbDiff: 255,
      blockingIssues: [
        `Draft-to-final consistency check failed: ${consistencyErr instanceof Error ? consistencyErr.message : String(consistencyErr)}`,
      ],
      warnings: [],
      checkedAt: new Date().toISOString(),
    };
  }
}

export function buildDiffusionCacheKeyForRun(input: {
  providerId: string;
  model?: string;
  mode: VideoGenMode;
  stage: "draft" | "final";
  draftOnly?: boolean;
  resolution?: VideoResolution;
  prompt: string;
  negativePrompt?: string;
  durationSec?: number;
  aspectRatio?: string;
  seed?: number;
  workflowId?: string;
  generateAudio?: boolean;
  refHashes: Record<string, string>;
  referenceUrls?: Array<{ role: string; url: string }>;
  sourceWorkRef?: string;
}): string {
  return computeDiffusionCacheKey(input);
}

export function tryWritebackDiffusionDefaults(input: {
  dataRoot: string;
  defaultsStorePath?: string;
  job: DiffusionJobRecord;
  resolvedModel?: string;
  resolvedSeed?: number;
  writebackContext?: DiffusionWritebackContext;
  allowDowngradeDefault?: boolean;
  minFinalResolution?: VideoResolution;
  provider?: VideoProviderPlugin;
}): DiffusionDefaultsWritebackResult {
  const ctx = input.writebackContext ?? input.job.writebackContext;
  if (!ctx) {
    return {
      ok: true,
      providerId: input.job.providerId,
      updatedFields: [],
      skippedFields: [],
      skippedReason: "no_writeback_context",
    };
  }
  if (!ctx.persistDefaults) {
    return {
      ok: true,
      providerId: ctx.providerId,
      updatedFields: [],
      skippedFields: [],
      skippedReason: "persist_disabled",
    };
  }
  if (input.job.status !== "completed") {
    return {
      ok: true,
      providerId: ctx.providerId,
      updatedFields: [],
      skippedFields: [],
      skippedReason: `status_${input.job.status}`,
    };
  }
  const mergedPatch: DiffusionWritebackContext["patch"] = {
    ...ctx.patch,
    ...(input.resolvedModel && !ctx.patch.model ? { model: input.resolvedModel } : {}),
    ...(input.resolvedSeed !== undefined && ctx.patch.seed === undefined
      ? { seed: input.resolvedSeed }
      : {}),
  };
  try {
    const filePath = resolveDiffusionDefaultsPath(input.dataRoot, input.defaultsStorePath);
    return new DiffusionDefaultsStore(filePath).recordVideoLastUsed({
      jobId: input.job.jobId,
      providerId: ctx.providerId,
      stage: ctx.stage,
      submittedAtMs: ctx.submittedAtMs,
      patch: mergedPatch,
      isDraftToFinal: ctx.isDraftToFinal,
      persistSeed: ctx.persistSeed,
      allowDowngradeDefault: input.allowDowngradeDefault === true,
      minFinalResolution:
        input.minFinalResolution ??
        (input.provider
          ? (highestSupportedResolution(input.provider) ??
            input.provider.defaultFinalResolution ??
            "1080p")
          : undefined),
    });
  } catch (error) {
    return {
      ok: false,
      providerId: ctx.providerId,
      updatedFields: [],
      skippedFields: [],
      warning: `Defaults write-back skipped due to store error (video job remains completed): ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export function ensureDiffusionJobRecordFromStart(
  ledger: DiffusionJobLedger,
  input: {
    jobId: string;
    shotId?: string;
    providerId: string;
    model?: string;
    mode: VideoGenMode;
    stage: "draft" | "final";
    resolution?: VideoResolution;
    durationSec?: number;
    aspectRatio?: string;
    seed?: number;
    workflowId?: string;
    prompt: string;
    negativePrompt?: string;
    refHashes: Record<string, string>;
    cacheKey: string;
    workRef?: string;
    sourceDraftJobId?: string;
    targetOutputPath?: string;
    submittedAtMs?: number;
    writebackContext?: DiffusionWritebackContext;
    now: string;
  },
): DiffusionJobRecord {
  const baseRecord: DiffusionJobRecord = {
    jobId: input.jobId,
    shotId: input.shotId,
    providerId: input.providerId,
    model: input.model,
    mode: input.mode,
    stage: input.stage,
    resolution: input.resolution,
    durationSec: input.durationSec,
    aspectRatio: input.aspectRatio,
    seed: input.seed,
    workflowId: input.workflowId,
    promptHash: hashText(input.prompt),
    negativePromptHash: input.negativePrompt ? hashText(input.negativePrompt) : undefined,
    prompt: input.prompt,
    ...(input.negativePrompt ? { negativePrompt: input.negativePrompt } : {}),
    refHashes: input.refHashes,
    cacheKey: input.cacheKey,
    ...(input.workRef ? { workRef: input.workRef } : {}),
    ...(input.targetOutputPath ? { targetOutputPath: input.targetOutputPath } : {}),
    ...(input.submittedAtMs !== undefined ? { submittedAtMs: input.submittedAtMs } : {}),
    ...(input.writebackContext ? { writebackContext: input.writebackContext } : {}),
    sourceDraftJobId: input.sourceDraftJobId,
    status: "running",
    createdAt: input.now,
    updatedAt: input.now,
  };
  return ledger.upsert(baseRecord);
}

export interface DiffusionBudgetConfig {
  maxTotalJobs?: number;
  maxDraftJobsPerShot?: number;
  maxTotalDurationSec?: number;
}

/**
 * Enforces optional project/shot diffusion generation caps before submitting a new non-cached job.
 * Cancelled jobs do not count against active caps except total duration when completed.
 */
export function assertDiffusionBudget(
  ledger: DiffusionJobLedger,
  request: {
    shotId?: string;
    stage: "draft" | "final";
    durationSec?: number;
    budget?: DiffusionBudgetConfig;
  },
): void {
  const budget = request.budget;
  if (!budget) return;
  const jobs = ledger.list();
  const activeJobs = jobs.filter((job) => job.status !== "cancelled");
  if (budget.maxTotalJobs !== undefined && activeJobs.length >= budget.maxTotalJobs) {
    throw new VideoGenExecutionError(
      `Diffusion budget exceeded: maxTotalJobs=${budget.maxTotalJobs} (current=${activeJobs.length}). Raise budget or clean up old attempts.`,
      { errorCode: "QUOTA_EXHAUSTED", retryable: false },
    );
  }
  if (budget.maxDraftJobsPerShot !== undefined && request.stage === "draft" && request.shotId) {
    const shotDrafts = activeJobs.filter(
      (job) => job.stage === "draft" && job.shotId === request.shotId,
    ).length;
    if (shotDrafts >= budget.maxDraftJobsPerShot) {
      throw new VideoGenExecutionError(
        `Diffusion budget exceeded for shot '${request.shotId}': maxDraftJobsPerShot=${budget.maxDraftJobsPerShot} (current=${shotDrafts}).`,
        { errorCode: "QUOTA_EXHAUSTED", retryable: false },
      );
    }
  }
  if (budget.maxTotalDurationSec !== undefined) {
    const accumulated = activeJobs.reduce((sum, job) => sum + (job.durationSec ?? 0), 0);
    const nextTotal = accumulated + (request.durationSec ?? 0);
    if (nextTotal > budget.maxTotalDurationSec + 1e-6) {
      throw new VideoGenExecutionError(
        `Diffusion budget exceeded: maxTotalDurationSec=${budget.maxTotalDurationSec}s (current=${accumulated}s, requested=${request.durationSec ?? 0}s).`,
        { errorCode: "QUOTA_EXHAUSTED", retryable: false },
      );
    }
  }
}

export async function executeWithDiffusionResilience<T>(
  provider: Pick<VideoProviderPlugin, "id">,
  model: string | undefined,
  fn: () => Promise<T>,
  options?: {
    circuitBreaker?: WorkerCircuitBreaker;
    operationKind?: "submit" | "poll" | "read";
    maxRetries?: number;
    baseBackoffMs?: number;
    maxBackoffMs?: number;
    signal?: AbortSignal;
  },
): Promise<T> {
  const opKind = options?.operationKind ?? "submit";
  const breaker = options?.circuitBreaker;
  if (breaker) {
    const state = breaker.check(provider.id, model);
    if (state.open) {
      const retryAfterSec =
        state.remainingMs !== undefined ? Math.max(1, Math.ceil(state.remainingMs / 1000)) : 60;
      throw new VideoGenExecutionError(
        `Video provider '${provider.id}' circuit breaker is open (${state.reason ?? state.kind}). Retry after ${retryAfterSec}s.`,
        {
          providerId: provider.id,
          errorCode: state.kind === "http_403_auth" ? "AUTH_ERROR" : "RATE_LIMITED",
          retryable: false,
          retryAfterSec,
        },
      );
    }
  }

  const maxRetries = Math.max(0, Math.min(3, options?.maxRetries ?? 0));
  const baseBackoffMs = Math.max(10, options?.baseBackoffMs ?? 500);
  const maxBackoffMs = Math.max(baseBackoffMs, options?.maxBackoffMs ?? 10_000);

  for (let attempt = 0; ; attempt += 1) {
    options?.signal?.throwIfAborted();
    try {
      const value = await fn();
      breaker?.recordSuccess(provider.id, model);
      return value;
    } catch (error) {
      if (options?.signal?.aborted) throw error;
      const genErr = error instanceof VideoGenExecutionError ? error : undefined;
      const msg = error instanceof Error ? error.message : String(error);
      const classified = genErr?.details.errorCode
        ? {
            code: genErr.details.errorCode,
            retryable:
              opKind === "submit"
                ? (genErr.details.retryableOnSubmit ??
                  (genErr.details.errorCode === "RATE_LIMITED" &&
                    genErr.details.retryable === true))
                : (genErr.details.retryableOnPoll ?? genErr.details.retryable === true),
            retryAfterSec: genErr.details.retryAfterSec,
          }
        : classifyVideoProviderFailure({
            stdout: genErr?.details.stdout,
            stderr: genErr?.details.stderr,
            errorMessage: msg,
            operationKind: opKind,
          });
      breaker?.recordFailure(provider.id, msg, model);
      if (!classified.retryable || attempt >= maxRetries) {
        throw error;
      }
      const backoffMs = Math.min(
        maxBackoffMs,
        classified.retryAfterSec !== undefined
          ? classified.retryAfterSec * 1000
          : baseBackoffMs * 2 ** attempt,
      );
      await sleep(backoffMs, undefined, { signal: options?.signal });
    }
  }
}
