import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import type {
  AdapterTaskContext,
  ProjectBible,
  PromptSpecInput,
  VideoGenMode,
  VideoResolution,
} from "../../../../platform/contracts/index.js";
import { sha256FileStream } from "../../../../platform/core/hash.js";
import { adaptPromptForTarget, compilePromptSpec } from "../../../../platform/prompt/index.js";
import type { WorkerCircuitBreaker } from "../../../../platform/workers/circuitBreaker.js";
import { verifyDraftFinalConsistency } from "../shared/clipVerify.js";
import type { StyleBible, VideoProviderPlugin } from "../shared/contracts/index.js";
import { resolveContainedPath } from "../shared/paths.js";
import { videoPromptSpecToCinematicBlueprint } from "../shared/promptBridge.js";
import { compilePromptBlueprint } from "../shared/promptCompiler/index.js";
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

export function resolveTargetVideoProvider(
  providers: VideoProviderPlugin[],
  requestedId: string | undefined,
  mode: VideoGenMode,
  options?: {
    durationSec?: number;
    resolution?: VideoResolution;
    requiresDraftToFinal?: boolean;
  },
): VideoProviderPlugin {
  const durationSec = options?.durationSec;
  const resolution = options?.resolution;
  const requiresDraftToFinal = options?.requiresDraftToFinal === true;

  const validateConstraints = (entry: VideoProviderPlugin): string | undefined => {
    if (!entry.modes.includes(mode)) {
      return `does not support mode '${mode}'`;
    }
    if (durationSec !== undefined && entry.durationRangeSec) {
      const [min, max] = entry.durationRangeSec;
      if (durationSec < min || durationSec > max) {
        return `does not support durationSec=${durationSec} (supported range: ${min}-${max}s)`;
      }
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

  if (requestedId) {
    const match = providers.find((entry) => entry.id === requestedId);
    if (!match) {
      throw new Error(`Video provider '${requestedId}' is not registered in videoProviders.`);
    }
    if (!match.enabled || isToolDisabled(match.id)) {
      throw new ResourceDisabledError("videoProviders", match.id);
    }
    const reason = validateConstraints(match);
    if (reason) {
      throw new Error(`Video provider '${match.id}' ${reason}.`);
    }
    return match;
  }

  const eligible = providers.filter((entry) => {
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
    throw new ResourceDisabledError(
      "videoProviders",
      mode,
      `No enabled compatible videoProviders entry supports ${details}. Enable a provider with explicit user approval or use plate_animated fallback.`,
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
  executionTokens?: Record<string, unknown>;
  referenceBindings?: Record<string, string>;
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
      const compiledDiff = JSON.parse(fs.readFileSync(diffPath, "utf8")) as {
        antiDriftNegatives?: string[];
        shots?: Record<string, CompiledDiffusionShotInfo>;
      };
      const entry = compiledDiff.shots?.[shotKey];
      if (entry?.positivePrompt) {
        return {
          info: entry,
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
      const compiledSb = JSON.parse(fs.readFileSync(sbPath, "utf8")) as {
        antiDriftNegatives?: string[];
        shots?: Record<string, CompiledDiffusionShotInfo>;
      };
      const entry = compiledSb.shots?.[shotKey];
      if (entry?.positivePrompt) {
        return {
          info: entry,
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

export function resolveDiffusionPromptPackage(input: {
  prompt?: string;
  negativePrompt?: string;
  mode: VideoGenMode;
  promptSpec?: PromptSpecInput;
  bible?: PromptBible;
  styleBible?: StyleBible;
  repoRoot: string;
  projectDir?: string;
  shotId?: string;
  provider?: VideoProviderPlugin;
}): {
  positivePrompt: string;
  negativePrompt?: string;
  inheritedProviderId?: string;
  inheritedMode?: VideoGenMode;
  referenceBindings?: Record<string, string>;
} {
  const diffTarget = input.provider ? describeVideoProviderCapabilities(input.provider) : undefined;
  let positivePrompt = typeof input.prompt === "string" ? input.prompt : "";
  let negativePrompt =
    typeof input.negativePrompt === "string" && input.negativePrompt.trim()
      ? input.negativePrompt
      : undefined;
  let inheritedProviderId: string | undefined;
  let inheritedMode: VideoGenMode | undefined;
  let referenceBindings: Record<string, string> | undefined;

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
  } else if (!positivePrompt.trim() && input.projectDir && input.shotId) {
    const compiled = readCompiledShotPromptInfo(input.projectDir, input.shotId);
    if (compiled?.info.positivePrompt) {
      positivePrompt = compiled.info.positivePrompt;
      inheritedProviderId = compiled.info.providerId;
      inheritedMode = compiled.info.videoMode;
      referenceBindings = compiled.info.referenceBindings;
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

  if (input.provider?.negativeCharLimit === 0) {
    negativePrompt = undefined;
  }

  return {
    positivePrompt,
    negativePrompt,
    inheritedProviderId,
    inheritedMode,
    referenceBindings,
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
    refHashes: input.refHashes,
    cacheKey: input.cacheKey,
    ...(input.workRef ? { workRef: input.workRef } : {}),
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
