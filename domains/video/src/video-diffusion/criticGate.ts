import fs from "node:fs";
import path from "node:path";
import type {
  PlatformVisualEvidenceBundle,
  PlatformVisualReviewReport,
  PluginRegistryConfig,
} from "../../../../platform/contracts/index.js";
import { sha256FileStream } from "../../../../platform/core/hash.js";
import {
  defaultBrainGatePort,
  defaultVisualReviewerRolePort,
  ExpertSlotConcurrencyError,
  type PlatformVisualReviewerExecutor,
} from "../../../../platform/roles/index.js";
import { getReadyRoleExecutors } from "../mcp/handlers/context.js";
import {
  type Shot,
  type Storyboard,
  type VisualReviewReport,
  VisualReviewReportSchema,
} from "../shared/contracts/index.js";
import type { VideoWorkspace } from "../shared/workspace.js";
import type { DiffusionJobRecord, DiffusionVisualReviewRef } from "./jobLedger.js";
import { hashText } from "./jobLedger.js";

export type KeyCriticalShotReason = "opening" | "closing" | "hero_action";

export interface KeyCriticalShotCheck {
  keyShot: boolean;
  reasons: KeyCriticalShotReason[];
}

export interface DiffusionCriticGateResult {
  status:
    | "executed"
    | "skipped_disabled"
    | "skipped_unavailable"
    | "skipped_no_evidence"
    | "locked"
    | "error";
  roleInstance: "video_keyframe_critic" | "video_clip_critic";
  keyShotReasons?: KeyCriticalShotReason[];
  reviewId?: string;
  stripSha256?: string;
  cacheHit?: boolean;
  durationMs?: number;
  verdict?: PlatformVisualReviewReport["verdict"];
  summary?: string;
  blockingIssueCount?: number;
  issues?: PlatformVisualReviewReport["issues"];
  skippedReason?: string;
  error?: string;
  visualReviewRef?: DiffusionVisualReviewRef;
}

function criticFailure(error: unknown): Pick<DiffusionCriticGateResult, "status" | "error"> {
  const message = error instanceof Error ? error.message : String(error);
  const locked =
    error instanceof ExpertSlotConcurrencyError ||
    (error instanceof Error && error.name === "ExpertSlotConcurrencyError") ||
    /\b(?:lock(?: is)?[ _-]busy|already locked for project|database (?:is )?locked)\b/i.test(
      message,
    );
  return { status: locked ? "locked" : "error", error: message };
}

function asShotRoleToken(value: unknown): KeyCriticalShotReason | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "opening" || normalized === "closing" || normalized === "hero_action") {
    return normalized;
  }
  return undefined;
}

export function resolveKeyCriticalShot(
  args: Record<string, unknown>,
  shot?: Shot,
  storyboard?: Storyboard,
): KeyCriticalShotCheck {
  const reasons = new Set<KeyCriticalShotReason>();
  if (shot && storyboard?.shots.length) {
    const index = storyboard.shots.findIndex((entry) => entry.id === shot.id);
    if (index === 0) reasons.add("opening");
    if (index === storyboard.shots.length - 1) reasons.add("closing");
  }
  if (shot?.shotRole === "hero_action") {
    reasons.add("hero_action");
  }
  if (!shot) {
    const explicitRole = asShotRoleToken(args.shotRole);
    if (explicitRole) reasons.add(explicitRole);
  }
  return {
    keyShot: reasons.size > 0,
    reasons: [...reasons],
  };
}

export function shouldRunKeyframeVisualCritic(
  args: Record<string, unknown>,
  shot?: Shot,
  storyboard?: Storyboard,
): { run: boolean; keyShotReasons: KeyCriticalShotReason[]; reason: string } {
  const check = resolveKeyCriticalShot(args, shot, storyboard);
  if (args.enableKeyframeVisualCritic === false) {
    return { run: false, keyShotReasons: check.reasons, reason: "explicitly_disabled" };
  }
  if (args.enableKeyframeVisualCritic === true) {
    return { run: true, keyShotReasons: check.reasons, reason: "explicitly_enabled" };
  }
  return check.keyShot
    ? {
        run: true,
        keyShotReasons: check.reasons,
        reason: `default_key_shot:${check.reasons.join(",")}`,
      }
    : { run: false, keyShotReasons: [], reason: "non_key_shot_default" };
}

export function shouldRunClipVisualCritic(args: Record<string, unknown>): boolean {
  return args.enableClipVisualCritic !== false;
}

function existingFilePaths(paths: Array<string | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const candidate of paths) {
    if (!candidate) continue;
    const resolved = path.resolve(candidate);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    if (fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) {
      seen.add(key);
      out.push(resolved);
    }
  }
  return out;
}

function mapMediaReviewCategory(
  category: string,
): VisualReviewReport["issues"][number]["category"] {
  if (
    category === "layout" ||
    category === "legibility" ||
    category === "timing" ||
    category === "brand" ||
    category === "content"
  ) {
    return category;
  }
  return "other";
}

function collectEntityTruthReferencePaths(
  projectDir: string | undefined,
  workspace: VideoWorkspace,
  projectId: string,
  shot?: Shot,
): { referencePaths: string[]; entityTruthsContext?: Record<string, unknown> } {
  if (!projectDir || !projectId || !workspace.projectExists(projectId)) {
    return { referencePaths: [] };
  }
  const project = workspace.loadProject(projectId);
  const bible = project.visualBibleLock ?? project.storyboard.visualBibleLock;
  if (!bible) return { referencePaths: [] };
  const shotEntityIds = new Set(shot?.entityIds ?? []);
  const matchingEntities = (bible.entityTruths ?? []).filter(
    (entity) => shotEntityIds.size === 0 || shotEntityIds.has(entity.entityId),
  );
  const refIds = new Set<string>();
  if (bible.styleReferenceRefId) refIds.add(bible.styleReferenceRefId);
  if (bible.identityTruthRefId) refIds.add(bible.identityTruthRefId);
  for (const entity of matchingEntities) {
    if (entity.refId) refIds.add(entity.refId);
  }
  const referencePaths = existingFilePaths(
    [...refIds].map((refId) => {
      const ref = project.references.find((entry) => entry.id === refId);
      return ref ? path.resolve(projectDir, ref.relativePath) : undefined;
    }),
  ).slice(0, 4);
  return {
    referencePaths,
    entityTruthsContext: {
      worldStyleNotes: bible.worldStyleNotes,
      antiDriftNegatives: bible.antiDriftNegatives ?? [],
      entityTruths: matchingEntities,
    },
  };
}

function persistMicroCriticReview(input: {
  workspace: VideoWorkspace;
  projectId: string;
  action: string;
  roleInstance: "video_keyframe_critic" | "video_clip_critic";
  targetId?: string;
  startedAt: string;
  completedAt: string;
  report: PlatformVisualReviewReport;
  selectedExecutorId?: string;
  effectiveModel?: string;
  stripSha256?: string;
}): DiffusionVisualReviewRef {
  const { workspace, projectId, report } = input;
  const hasProject = Boolean(projectId && workspace.projectExists(projectId));
  if (hasProject && report.multimodalVerified) {
    const reviewScope = input.roleInstance === "video_keyframe_critic" ? "keyframe" : "clip";
    const existingMaxRound = workspace
      .listVisualReviews(projectId)
      .filter((item) => item.reviewScope === reviewScope && item.targetId === input.targetId)
      .reduce((max, item) => Math.max(max, item.round), 0);
    const mediaReview = VisualReviewReportSchema.parse({
      reviewId: report.reviewId,
      projectId,
      reviewScope,
      targetId: input.targetId,
      round: existingMaxRound + 1,
      reviewerExecutor: report.reviewerExecutor,
      contentHash: workspace.computeLiveContentHash(projectId),
      verdict: report.verdict,
      ...(report.aestheticScorecard ? { aestheticScorecard: report.aestheticScorecard } : {}),
      summary: report.summary.slice(0, 2000),
      issues: report.issues.map((iss) => ({
        shotId: iss.targetId || "project",
        severity: iss.severity,
        category: mapMediaReviewCategory(iss.category),
        message: iss.message.slice(0, 2000),
        suggestedFix: iss.suggestedFix.slice(0, 2000),
      })),
      affectedShotIds: report.affectedTargetIds,
      createdAt: report.createdAt,
      startedAt: input.startedAt,
      completedAt: input.completedAt,
      recordedAt: new Date().toISOString(),
    });
    workspace.saveVisualReview(projectId, mediaReview);
  }
  if (hasProject) {
    const roleProvenance = defaultBrainGatePort.evaluateRoleDispatchGate({
      role: "visual_reviewer",
      roleInstance: input.roleInstance,
      action: input.action,
      roleEnabled: true,
      readyExecutorIds: input.selectedExecutorId ? [input.selectedExecutorId] : [],
      usedPlatformRole: true,
      executorId: input.selectedExecutorId,
      model: input.effectiveModel,
      runId: report.reviewId,
    }).provenance;
    workspace.recordRoleProvenance?.(projectId, roleProvenance);
  }
  return {
    reviewId: report.reviewId,
    ...(input.stripSha256 ? { stripSha256: input.stripSha256 } : {}),
    verdict: report.verdict,
    notes: report.summary.slice(0, 500),
    reviewedAt: report.createdAt,
  };
}

interface CommonCriticParams {
  repoRoot: string;
  dataRoot: string;
  workspace: VideoWorkspace;
  projectId: string;
  projectDir?: string;
  readLegacyConfig: () => PluginRegistryConfig;
  shot?: Shot;
  shotId?: string;
  prompt?: string;
  executorOverride?: PlatformVisualReviewerExecutor;
  signal?: AbortSignal;
}

interface KeyframeCriticCacheEntry {
  cacheKey: string;
  reviewId: string;
  verdict: PlatformVisualReviewReport["verdict"];
  summary: string;
  blockingIssueCount: number;
  issues: PlatformVisualReviewReport["issues"];
  visualReviewRef?: DiffusionVisualReviewRef;
  cachedAt: string;
}

function keyframeCriticCachePath(projectDir: string): string {
  return path.join(projectDir, "diffusion", "keyframe-critic-cache.json");
}

function computeKeyframeCriticCacheKey(input: {
  anchorImages: string[];
  entityTruthsContext?: Record<string, unknown>;
  prompt?: string;
  shotId?: string;
}): string {
  const anchorHashes = input.anchorImages.map((filePath) => sha256FileStream(filePath).sha256);
  const bibleHash = hashText(JSON.stringify(input.entityTruthsContext ?? {}));
  const promptHash = hashText(input.prompt?.trim() ?? "");
  return hashText(JSON.stringify({ anchorHashes, bibleHash, promptHash, shotId: input.shotId }));
}

function readKeyframeCriticCache(projectDir: string | undefined, cacheKey: string) {
  if (!projectDir) return undefined;
  const cacheFile = keyframeCriticCachePath(projectDir);
  if (!fs.statSync(cacheFile, { throwIfNoEntry: false })?.isFile()) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as Record<
      string,
      KeyframeCriticCacheEntry
    >;
    return parsed[cacheKey];
  } catch {
    return undefined;
  }
}

function writeKeyframeCriticCache(
  projectDir: string | undefined,
  entry: KeyframeCriticCacheEntry,
): void {
  if (!projectDir) return;
  const cacheFile = keyframeCriticCachePath(projectDir);
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    let existing: Record<string, KeyframeCriticCacheEntry> = {};
    if (fs.statSync(cacheFile, { throwIfNoEntry: false })?.isFile()) {
      existing = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as Record<
        string,
        KeyframeCriticCacheEntry
      >;
    }
    existing[entry.cacheKey] = entry;
    fs.writeFileSync(cacheFile, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
  } catch {
    // Non-fatal cache write failure.
  }
}

export async function runKeyframeVisualCriticGate(
  params: CommonCriticParams & {
    anchorPaths: Array<string | undefined>;
    keyShotReasons: KeyCriticalShotReason[];
    cachedOnly?: boolean;
  },
): Promise<DiffusionCriticGateResult> {
  const roleInstance = "video_keyframe_critic" as const;
  if (params.signal?.aborted) {
    return {
      status: "error",
      roleInstance,
      keyShotReasons: params.keyShotReasons,
      error: "Keyframe critic cancelled.",
    };
  }
  const shotId = params.shotId || params.shot?.id;
  const anchorImages = existingFilePaths(params.anchorPaths);
  if (anchorImages.length === 0) {
    return {
      status: "skipped_no_evidence",
      roleInstance,
      keyShotReasons: params.keyShotReasons,
      skippedReason: "No pre-video anchor frame image was staged for keyframe critique.",
    };
  }
  const { referencePaths, entityTruthsContext } = collectEntityTruthReferencePaths(
    params.projectDir,
    params.workspace,
    params.projectId,
    params.shot,
  );
  const cacheKey = computeKeyframeCriticCacheKey({
    anchorImages,
    entityTruthsContext,
    prompt: params.prompt,
    shotId,
  });
  const cached = readKeyframeCriticCache(params.projectDir, cacheKey);
  if (cached) {
    return {
      status: "executed",
      roleInstance,
      keyShotReasons: params.keyShotReasons,
      reviewId: cached.reviewId,
      cacheHit: true,
      durationMs: 0,
      verdict: cached.verdict,
      summary: cached.summary,
      blockingIssueCount: cached.blockingIssueCount,
      issues: cached.issues,
      visualReviewRef: cached.visualReviewRef,
    };
  }
  if (params.cachedOnly) {
    return {
      status: "skipped_disabled",
      roleInstance,
      keyShotReasons: params.keyShotReasons,
      durationMs: 0,
      skippedReason: "keyframeCriticMode='cached_only' and no matching anchor SHA cache hit.",
    };
  }
  if (!params.executorOverride) {
    const reviewerState = getReadyRoleExecutors(params.readLegacyConfig(), "visualReviewer");
    if (!reviewerState.enabled || reviewerState.readyExecutorIds.length === 0) {
      return {
        status: "skipped_unavailable",
        roleInstance,
        keyShotReasons: params.keyShotReasons,
        skippedReason: reviewerState.enabled
          ? "No enabled visualReviewer executor is ready on this host."
          : "visualReviewer role is disabled in registry config.",
      };
    }
  }
  const evidence: PlatformVisualEvidenceBundle = {
    domain: "video",
    projectId: params.projectId || "diffusion-keyframe",
    reviewScope: "keyframe",
    targetId: shotId,
    round: 1,
    qcPassed: true,
    evidenceImages: anchorImages.map((imgPath, idx) => ({
      path: imgPath,
      kind: "keyframe" as const,
      label: idx === 0 ? "primary_anchor" : `anchor_${idx + 1}`,
    })),
    referenceImagePaths: referencePaths,
    styleFidelityChecks: [
      "Required motif prop is present and clearly readable for key shots.",
      "Opening ECU framing matches the locked shot plan when flagged as opening.",
      "Helmet, armor, costume, and silhouette match entityTruths without drift.",
      "Zero visible text, watermarks, UI chrome, or letterboxing borders.",
    ],
    previousIssues: [],
  };
  try {
    params.signal?.throwIfAborted();
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const result = await defaultVisualReviewerRolePort.review({
      repoRoot: params.repoRoot,
      dataRoot: params.dataRoot,
      taskMode: "keyframe_critic",
      roleInstance,
      evidence,
      executorOverride: params.executorOverride,
      signal: params.signal,
      contextFiles: {
        "keyframe-critic-context.json": {
          kind: "inline",
          content: `${JSON.stringify(
            {
              shotId,
              shotRole: params.shot?.shotRole,
              keyShotReasons: params.keyShotReasons,
              prompt: params.prompt,
              ...(entityTruthsContext ? { visualBible: entityTruthsContext } : {}),
            },
            null,
            2,
          )}\n`,
        },
      },
      brief: `Pre-video keyframe audit for shot '${shotId ?? "unknown"}' (${params.keyShotReasons.join(", ") || "explicit"}). Inspect staged anchor frames against entityTruths before spending video generation credits.`,
    });
    params.signal?.throwIfAborted();
    const completedAtMs = Date.now();
    const completedAt = new Date(completedAtMs).toISOString();
    const durationMs = Math.max(0, completedAtMs - startedAtMs);
    const report = result.mode === "executed" ? result.report : undefined;
    if (!report) {
      return {
        status: "skipped_unavailable",
        roleInstance,
        keyShotReasons: params.keyShotReasons,
        durationMs,
        skippedReason: "Keyframe critic returned dry_run without report.",
      };
    }
    const visualReviewRef = persistMicroCriticReview({
      workspace: params.workspace,
      projectId: params.projectId,
      action: "media_produce(diffusion_video:keyframe_critic)",
      roleInstance,
      targetId: shotId,
      startedAt,
      completedAt,
      report,
      selectedExecutorId: result.selectedExecutorId,
      effectiveModel: result.effectiveModel,
    });
    const blockingIssueCount = report.issues.filter((i) => i.severity === "blocking").length;
    writeKeyframeCriticCache(params.projectDir, {
      cacheKey,
      reviewId: report.reviewId,
      verdict: report.verdict,
      summary: report.summary,
      blockingIssueCount,
      issues: report.issues,
      visualReviewRef,
      cachedAt: completedAt,
    });
    return {
      status: "executed",
      roleInstance,
      keyShotReasons: params.keyShotReasons,
      reviewId: report.reviewId,
      cacheHit: false,
      durationMs,
      verdict: report.verdict,
      summary: report.summary,
      blockingIssueCount,
      issues: report.issues,
      visualReviewRef,
    };
  } catch (error) {
    return {
      roleInstance,
      keyShotReasons: params.keyShotReasons,
      ...criticFailure(error),
    };
  }
}

export async function runClipVisualCriticGate(
  params: CommonCriticParams & {
    job: DiffusionJobRecord;
    stripPath?: string;
    anchorPaths?: Array<string | undefined>;
    qcPassed?: boolean;
  },
): Promise<DiffusionCriticGateResult> {
  const roleInstance = "video_clip_critic" as const;
  if (params.signal?.aborted) {
    return { status: "error", roleInstance, error: "Clip critic cancelled." };
  }
  const shotId = params.shotId || params.shot?.id || params.job.shotId || undefined;
  const stripImages = existingFilePaths([params.stripPath]);
  if (stripImages.length === 0) {
    return {
      status: "skipped_no_evidence",
      roleInstance,
      skippedReason: "No verify strip image is available for single-clip multimodal critique.",
    };
  }
  const stripFile = stripImages[0]!;
  const stripSha256 = sha256FileStream(stripFile).sha256;
  if (!params.executorOverride) {
    const reviewerState = getReadyRoleExecutors(params.readLegacyConfig(), "visualReviewer");
    if (!reviewerState.enabled || reviewerState.readyExecutorIds.length === 0) {
      return {
        status: "skipped_unavailable",
        roleInstance,
        stripSha256,
        skippedReason: reviewerState.enabled
          ? "No enabled visualReviewer executor is ready on this host."
          : "visualReviewer role is disabled in registry config.",
      };
    }
  }
  const { referencePaths, entityTruthsContext } = collectEntityTruthReferencePaths(
    params.projectDir,
    params.workspace,
    params.projectId,
    params.shot,
  );
  const combinedRefs = existingFilePaths([...(params.anchorPaths ?? []), ...referencePaths]).slice(
    0,
    6,
  );
  const evidence: PlatformVisualEvidenceBundle = {
    domain: "video",
    projectId: params.projectId || params.job.jobId,
    reviewScope: "clip",
    targetId: shotId,
    round: 1,
    qcPassed: params.qcPassed ?? params.job.verifySummary?.passed ?? true,
    evidenceImages: [{ path: stripFile, kind: "preview_strip", label: "verify_strip" }],
    referenceImagePaths: combinedRefs,
    styleFidelityChecks: [
      "No floating or disconnected props/weapons across sampled frames.",
      "Helmet, armor, costume, and identity match entityTruths and anchor frame.",
      "No unintended jump cuts, foreground occluder wipes, or mid-clip blur bursts.",
    ],
    previousIssues: params.job.verifySummary?.blockingIssues ?? [],
  };
  try {
    params.signal?.throwIfAborted();
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const result = await defaultVisualReviewerRolePort.review({
      repoRoot: params.repoRoot,
      dataRoot: params.dataRoot,
      taskMode: "clip_critic",
      roleInstance,
      evidence,
      executorOverride: params.executorOverride,
      signal: params.signal,
      contextFiles: {
        "clip-critic-context.json": {
          kind: "inline",
          content: `${JSON.stringify(
            {
              jobId: params.job.jobId,
              shotId,
              shotRole: params.shot?.shotRole,
              mode: params.job.mode,
              stage: params.job.stage,
              verifySummary: params.job.verifySummary,
              prompt: params.prompt,
              ...(entityTruthsContext ? { visualBible: entityTruthsContext } : {}),
            },
            null,
            2,
          )}\n`,
        },
      },
      brief: `Single-clip multimodal fast review for job '${params.job.jobId}' (shot '${shotId ?? "unknown"}'). Inspect verify strip for floating props, headgear/armor drift, jump cuts, and occluder wipes.`,
    });
    params.signal?.throwIfAborted();
    const completedAt = new Date().toISOString();
    const report = result.mode === "executed" ? result.report : undefined;
    if (!report) {
      return {
        status: "skipped_unavailable",
        roleInstance,
        stripSha256,
        skippedReason: "Clip critic returned dry_run without report.",
      };
    }
    const visualReviewRef = persistMicroCriticReview({
      workspace: params.workspace,
      projectId: params.projectId,
      action: "media_produce(diffusion_video:clip_critic)",
      roleInstance,
      targetId: shotId,
      startedAt,
      completedAt,
      report,
      selectedExecutorId: result.selectedExecutorId,
      effectiveModel: result.effectiveModel,
      stripSha256,
    });
    return {
      status: "executed",
      roleInstance,
      reviewId: report.reviewId,
      stripSha256,
      verdict: report.verdict,
      summary: report.summary,
      blockingIssueCount: report.issues.filter((i) => i.severity === "blocking").length,
      issues: report.issues,
      visualReviewRef,
    };
  } catch (error) {
    return {
      roleInstance,
      stripSha256,
      ...criticFailure(error),
    };
  }
}
