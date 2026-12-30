import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  DiffusionDefaultsWritebackResultSchema,
  DiffusionWritebackContextSchema,
  VideoProviderModeSchema,
  VideoResolutionSchema,
} from "../../../../platform/contracts/index.js";
import { sha256FileStream } from "../../../../platform/core/hash.js";
import { shortId } from "../shared/hash.js";

export const DiffusionJobStageSchema = z.enum(["draft", "final"]);
export type DiffusionJobStage = z.infer<typeof DiffusionJobStageSchema>;

export const DiffusionJobStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type DiffusionJobStatus = z.infer<typeof DiffusionJobStatusSchema>;

export const DiffusionDraftVerdictSchema = z.enum(["pending", "approved", "rejected"]);
export type DiffusionDraftVerdict = z.infer<typeof DiffusionDraftVerdictSchema>;

export const DiffusionVerifySummarySchema = z.object({
  passed: z.boolean(),
  blockingIssues: z.array(z.string()),
  warnings: z.array(z.string()),
  jitterAlert: z.boolean().optional(),
  flickerAlert: z.boolean().optional(),
  resolutionDowngraded: z.boolean().optional(),
  frozenFrameAlert: z.boolean().optional(),
  anchorDropped: z.boolean().optional(),
  firstFrameFidelityScore: z.number().optional(),
  anchorAlignmentCount: z.number().int().nonnegative().optional(),
  blankFrames: z.boolean().optional(),
  corruptClip: z.boolean().optional(),
  retryable: z.boolean().optional(),
  stripPath: z.string().optional(),
  clipSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  checkedAt: z.string(),
});

export const DiffusionConsistencySummarySchema = z.object({
  consistent: z.boolean(),
  minHistogramSimilarity: z.number(),
  maxMeanRgbDiff: z.number(),
  blockingIssues: z.array(z.string()),
  warnings: z.array(z.string()),
  checkedAt: z.string(),
});

export const DiffusionVisualReviewRefSchema = z.object({
  reviewId: z.string().min(1).optional(),
  stripSha256: z.string().length(64).optional(),
  verdict: z.enum(["approve", "revise", "needs_brain_visual_review"]).optional(),
  notes: z.string().optional(),
  reviewedAt: z.string().optional(),
});
export type DiffusionVisualReviewRef = z.infer<typeof DiffusionVisualReviewRefSchema>;

export const DiffusionJobRecordSchema = z.object({
  jobId: z.string().min(1),
  providerJobId: z.string().optional(),
  shotId: z.string().optional(),
  sourceProjectId: z.string().optional(),
  providerId: z.string().min(1),
  model: z.string().optional(),
  mode: VideoProviderModeSchema,
  stage: DiffusionJobStageSchema,
  resolution: VideoResolutionSchema.optional(),
  durationSec: z.number().positive().optional(),
  aspectRatio: z.string().optional(),
  seed: z.number().int().optional(),
  workflowId: z.string().optional(),
  promptHash: z.string().min(1),
  negativePromptHash: z.string().optional(),
  prompt: z.string().optional(),
  negativePrompt: z.string().optional(),
  refHashes: z.record(z.string(), z.string()).default({}),
  firstFrameRefPath: z.string().optional(),
  lastFrameRefPath: z.string().optional(),
  cacheKey: z.string().min(1),
  idempotencyKey: z.string().min(1).optional(),
  workRef: z.string().optional(),
  canUpscaleFinal: z.boolean().optional(),
  creditsConsumed: z.number().nonnegative().optional(),
  sampleInfo: z.record(z.string(), z.unknown()).optional(),
  videoUrl: z.string().optional(),
  urlWithoutWatermark: z.string().optional(),
  previewUrl: z.string().optional(),
  noWatermark: z.boolean().optional(),
  needsReconcile: z.boolean().optional(),
  taskTraceId: z.string().optional(),
  outputPath: z.string().optional(),
  targetOutputPath: z.string().optional(),
  outputSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  submittedAtMs: z.number().int().nonnegative().optional(),
  generationFinishedAt: z.string().optional(),
  verifiedAt: z.string().optional(),
  writebackContext: DiffusionWritebackContextSchema.optional(),
  defaultsWriteback: DiffusionDefaultsWritebackResultSchema.optional(),
  sourceDraftJobId: z.string().optional(),
  status: DiffusionJobStatusSchema,
  draftVerdict: DiffusionDraftVerdictSchema.optional(),
  draftVerdictNotes: z.string().optional(),
  draftVerdictAt: z.string().optional(),
  finalVerdict: DiffusionDraftVerdictSchema.optional(),
  finalVerdictNotes: z.string().optional(),
  finalWaiverReason: z.string().optional(),
  finalVerdictAt: z.string().optional(),
  keyframeReviewRef: DiffusionVisualReviewRefSchema.optional(),
  keyframeCriticSummary: z
    .object({
      status: z.string(),
      reviewId: z.string().optional(),
      verdict: z.string().optional(),
      keyShotReasons: z.array(z.string()).optional(),
      error: z.string().optional(),
      skippedReason: z.string().optional(),
    })
    .optional(),
  visualReviewRef: DiffusionVisualReviewRefSchema.optional(),
  verifySummary: DiffusionVerifySummarySchema.optional(),
  cacheEligible: z.boolean().optional(),
  consistencySummary: DiffusionConsistencySummarySchema.optional(),
  error: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DiffusionJobRecord = z.infer<typeof DiffusionJobRecordSchema>;

function isActiveJob(job: DiffusionJobRecord): boolean {
  return job.status === "queued" || job.status === "running";
}

function findActiveShotJob(
  jobs: DiffusionJobRecord[],
  shotId: string,
  stage: DiffusionJobStage,
  idempotencyKey?: string,
): DiffusionJobRecord | undefined {
  const matches = jobs.filter(
    (job) => job.shotId === shotId && job.stage === stage && isActiveJob(job),
  );
  const matchingKey =
    idempotencyKey === undefined
      ? undefined
      : matches.find((job) => job.idempotencyKey === idempotencyKey);
  return matchingKey ?? matches[0];
}

export function isDiffusionJobCacheEligible(job: DiffusionJobRecord): boolean {
  return (
    job.status === "completed" &&
    job.cacheEligible !== false &&
    job.verifySummary?.passed !== false &&
    job.verifySummary?.resolutionDowngraded !== true
  );
}

export const DiffusionJobLedgerSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  revision: z.number().int().min(0).default(0),
  updatedAt: z.string(),
  jobs: z.array(DiffusionJobRecordSchema).default([]),
});
export type DiffusionJobLedgerData = z.infer<typeof DiffusionJobLedgerSchema>;

const SECRET_KEY_RE =
  /(?:api[_-]?key|token|secret|password|credential|authorization|cookie|signature)/i;

function sanitizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeValue);
  if (value && typeof value === "object") {
    const clean: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(key)) continue;
      clean[key] = sanitizeValue(item);
    }
    return clean;
  }
  return value;
}

function sanitizeUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    for (const key of [...parsed.searchParams.keys()]) {
      if (SECRET_KEY_RE.test(key) || /^(?:x-amz-|ossaccesskeyid|expires|sig)$/i.test(key)) {
        parsed.searchParams.set(key, "[REDACTED]");
      }
    }
    return parsed.toString();
  } catch {
    return raw;
  }
}

function sanitizeRecord(record: DiffusionJobRecord): DiffusionJobRecord {
  return DiffusionJobRecordSchema.parse({
    ...record,
    videoUrl: sanitizeUrl(record.videoUrl),
    urlWithoutWatermark: sanitizeUrl(record.urlWithoutWatermark),
    previewUrl: sanitizeUrl(record.previewUrl),
    sampleInfo: record.sampleInfo
      ? (sanitizeValue(record.sampleInfo) as Record<string, unknown>)
      : undefined,
  });
}

export function hashText(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function computeDiffusionCacheKey(input: {
  providerId: string;
  model?: string;
  mode: string;
  stage: DiffusionJobStage;
  draftOnly?: boolean;
  resolution?: string;
  prompt: string;
  negativePrompt?: string;
  durationSec?: number;
  aspectRatio?: string;
  seed?: number;
  workflowId?: string;
  generateAudio?: boolean;
  refHashes?: Record<string, string>;
  referenceUrls?: Array<{ role: string; url: string }>;
  sourceWorkRef?: string;
}): string {
  const normalizedStage: DiffusionJobStage =
    input.stage === "draft" || input.draftOnly === true ? "draft" : input.stage;
  const sortedRefUrls = input.referenceUrls?.length
    ? [...input.referenceUrls]
        .map((entry) => ({ role: entry.role, url: entry.url }))
        .sort((a, b) => a.role.localeCompare(b.role) || a.url.localeCompare(b.url))
    : undefined;
  return hashText(
    canonicalJson({
      providerId: input.providerId,
      model: input.model,
      mode: input.mode,
      stage: normalizedStage,
      resolution: input.resolution,
      prompt: input.prompt,
      negativePrompt: input.negativePrompt,
      durationSec: input.durationSec,
      aspectRatio: input.aspectRatio,
      seed: input.seed,
      workflowId: input.workflowId,
      generateAudio: input.generateAudio,
      refHashes: input.refHashes ?? {},
      referenceUrls: sortedRefUrls,
      sourceWorkRef: input.sourceWorkRef,
    }),
  );
}

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, Math.max(1, ms));
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export class DiffusionJobLedger {
  readonly filePath: string;
  private readonly lockPath: string;

  constructor(readonly diffusionDir: string) {
    const resolved = path.resolve(diffusionDir);
    this.filePath = path.join(resolved, "jobs.json");
    this.lockPath = path.join(resolved, ".jobs.lock");
  }

  private withLock<T>(fn: () => T, timeoutMs = 15_000, staleMs = 30_000): T {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const deadline = Date.now() + timeoutMs;
    const token = `${process.pid}-${shortId("lk")}`;
    let acquired = false;
    while (!acquired) {
      try {
        const fd = fs.openSync(this.lockPath, "wx");
        try {
          fs.writeFileSync(
            fd,
            JSON.stringify({ pid: process.pid, token, acquiredAtMs: Date.now() }),
            "utf8",
          );
        } finally {
          fs.closeSync(fd);
        }
        acquired = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") {
          throw error;
        }
        let stale = false;
        try {
          const stat = fs.statSync(this.lockPath, { throwIfNoEntry: false });
          if (!stat) {
            continue;
          }
          if (Date.now() - stat.mtimeMs > staleMs) {
            stale = true;
          } else {
            const raw = JSON.parse(fs.readFileSync(this.lockPath, "utf8")) as {
              pid?: number;
              acquiredAtMs?: number;
            };
            if (typeof raw.acquiredAtMs === "number" && Date.now() - raw.acquiredAtMs > staleMs) {
              stale = true;
            } else if (typeof raw.pid === "number" && !isProcessAlive(raw.pid)) {
              stale = true;
            }
          }
        } catch {
          // Unreadable partial lock file: check age only.
          const stat = fs.statSync(this.lockPath, { throwIfNoEntry: false });
          if (stat && Date.now() - stat.mtimeMs > Math.min(2_000, staleMs)) {
            stale = true;
          }
        }
        if (stale) {
          fs.rmSync(this.lockPath, { force: true });
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out after ${timeoutMs}ms waiting for diffusion ledger lock at '${this.lockPath}'.`,
          );
        }
        sleepSync(15 + Math.floor(Math.random() * 20));
      }
    }
    try {
      return fn();
    } finally {
      try {
        const raw = JSON.parse(fs.readFileSync(this.lockPath, "utf8")) as { token?: string };
        if (raw.token === token) {
          fs.rmSync(this.lockPath, { force: true });
        }
      } catch {
        // Already removed or replaced after expiry.
      }
    }
  }

  read(): DiffusionJobLedgerData {
    if (!fs.statSync(this.filePath, { throwIfNoEntry: false })?.isFile()) {
      return { schemaVersion: 1, revision: 0, updatedAt: new Date(0).toISOString(), jobs: [] };
    }
    const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
    return DiffusionJobLedgerSchema.parse(raw);
  }

  private writeUnlocked(
    data: DiffusionJobLedgerData,
    options?: { expectedRevision?: number },
  ): DiffusionJobLedgerData {
    const existing = this.read();
    if (options?.expectedRevision !== undefined && existing.revision !== options.expectedRevision) {
      throw new Error(
        `Diffusion ledger revision conflict: expected ${options.expectedRevision}, actual ${existing.revision}.`,
      );
    }
    const validated = DiffusionJobLedgerSchema.parse({
      ...data,
      revision: Math.max(existing.revision, data.revision ?? 0) + 1,
      updatedAt: new Date().toISOString(),
      jobs: data.jobs.map(sanitizeRecord),
    });
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmpPath = path.join(path.dirname(this.filePath), `.${shortId("jobs")}.tmp`);
    try {
      fs.writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
      let lastErr: unknown;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          fs.renameSync(tmpPath, this.filePath);
          lastErr = undefined;
          break;
        } catch (err) {
          lastErr = err;
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
            sleepSync(15 * (attempt + 1));
            continue;
          }
          throw err;
        }
      }
      if (lastErr) throw lastErr;
    } finally {
      fs.rmSync(tmpPath, { force: true });
    }
    return validated;
  }

  write(data: DiffusionJobLedgerData, options?: { expectedRevision?: number }): void {
    this.withLock(() => {
      this.writeUnlocked(data, options);
    });
  }

  list(filter?: {
    shotId?: string;
    stage?: DiffusionJobStage;
    status?: DiffusionJobStatus;
    providerId?: string;
  }): DiffusionJobRecord[] {
    const jobs = this.read().jobs;
    if (!filter) return jobs;
    return jobs.filter(
      (job) =>
        (!filter.shotId || job.shotId === filter.shotId) &&
        (!filter.stage || job.stage === filter.stage) &&
        (!filter.status || job.status === filter.status) &&
        (!filter.providerId || job.providerId === filter.providerId),
    );
  }

  get(jobId: string): DiffusionJobRecord | undefined {
    return this.read().jobs.find((job) => job.jobId === jobId);
  }

  findByWorkRef(workRef: string): DiffusionJobRecord | undefined {
    return this.read().jobs.find((job) => job.workRef === workRef);
  }

  findByProviderJobId(providerJobId: string): DiffusionJobRecord | undefined {
    return this.read().jobs.find((job) => job.providerJobId === providerJobId);
  }

  findActiveJobForShot(
    shotId: string,
    stage: DiffusionJobStage,
    options?: { idempotencyKey?: string },
  ): DiffusionJobRecord | undefined {
    return findActiveShotJob(this.read().jobs, shotId, stage, options?.idempotencyKey);
  }

  reserveShotJob(record: DiffusionJobRecord): {
    reserved: boolean;
    job: DiffusionJobRecord;
    conflictJob?: DiffusionJobRecord;
  } {
    return this.withLock(() => {
      const ledger = this.read();
      if (record.shotId !== undefined) {
        const conflictJob = findActiveShotJob(
          ledger.jobs.filter((job) => job.jobId !== record.jobId),
          record.shotId,
          record.stage,
          record.idempotencyKey,
        );
        if (conflictJob) return { reserved: false, job: conflictJob, conflictJob };
      }
      return { reserved: true, job: this.upsertUnlocked(ledger, record) };
    });
  }

  countActiveByProvider(): Record<string, number> {
    const counts = new Map<string, number>();
    for (const job of this.read().jobs) {
      if (isActiveJob(job)) counts.set(job.providerId, (counts.get(job.providerId) ?? 0) + 1);
    }
    return Object.fromEntries(counts);
  }

  findCachedCompleted(
    cacheKey: string,
    options?: { requireExistingFile?: boolean; allowIneligible?: boolean },
  ): DiffusionJobRecord | undefined {
    const requireFile = options?.requireExistingFile !== false;
    const matches = this.read()
      .jobs.filter((job) => job.cacheKey === cacheKey && job.status === "completed")
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    for (const job of matches) {
      if (options?.allowIneligible !== true && !isDiffusionJobCacheEligible(job)) continue;
      if (!requireFile) return job;
      if (job.outputPath) {
        const stat = fs.statSync(job.outputPath, { throwIfNoEntry: false });
        if (stat?.isFile() && stat.size > 0) return job;
      }
    }
    return undefined;
  }

  supersedeOlderActiveJobs(
    shotId: string,
    winningJobId: string,
    options?: { minAgeMs?: number; reason?: string },
  ): DiffusionJobRecord[] {
    return this.withLock(() => {
      const ledger = this.read();
      const now = new Date();
      const cutoff = now.getTime() - (options?.minAgeMs ?? 0);
      const error = options?.reason ?? `Superseded by completed job ${winningJobId}`;
      const superseded: DiffusionJobRecord[] = [];
      ledger.jobs = ledger.jobs.map((job) => {
        if (
          job.shotId !== shotId ||
          job.jobId === winningJobId ||
          !isActiveJob(job) ||
          !(Date.parse(job.updatedAt) <= cutoff)
        ) {
          return job;
        }
        const failed: DiffusionJobRecord = {
          ...job,
          status: "failed",
          needsReconcile: false,
          error,
          updatedAt: now.toISOString(),
        };
        superseded.push(failed);
        return failed;
      });
      if (superseded.length > 0) {
        this.writeUnlocked(ledger, { expectedRevision: ledger.revision });
      }
      return superseded;
    });
  }

  upsert(record: DiffusionJobRecord): DiffusionJobRecord {
    return this.withLock(() => this.upsertUnlocked(this.read(), record));
  }

  private upsertUnlocked(
    ledger: DiffusionJobLedgerData,
    record: DiffusionJobRecord,
  ): DiffusionJobRecord {
    const clean = sanitizeRecord(record);
    const idx = ledger.jobs.findIndex((item) => item.jobId === clean.jobId);
    if (idx >= 0) {
      ledger.jobs[idx] = clean;
    } else {
      ledger.jobs.push(clean);
    }
    this.writeUnlocked(ledger, { expectedRevision: ledger.revision });
    return clean;
  }

  private mutate(
    jobId: string,
    updater: (current: DiffusionJobRecord, now: string) => DiffusionJobRecord,
  ): DiffusionJobRecord {
    return this.withLock(() => {
      const ledger = this.read();
      const idx = ledger.jobs.findIndex((item) => item.jobId === jobId);
      if (idx < 0) throw new Error(`Diffusion job '${jobId}' not found in ledger.`);
      const updated = sanitizeRecord(updater(ledger.jobs[idx]!, new Date().toISOString()));
      ledger.jobs[idx] = updated;
      this.writeUnlocked(ledger, { expectedRevision: ledger.revision });
      return updated;
    });
  }

  updateDraftVerdict(
    jobId: string,
    verdict: DiffusionDraftVerdict,
    notes?: string,
    visualReviewRef?: DiffusionVisualReviewRef,
  ): DiffusionJobRecord {
    return this.mutate(jobId, (current, now) => {
      if (current.stage !== "draft") {
        throw new Error(`Job '${jobId}' is stage '${current.stage}', not a draft.`);
      }
      if (verdict === "approved") {
        if (current.status !== "completed") {
          throw new Error(
            `Cannot approve draft '${jobId}' with status '${current.status}'; expected 'completed'.`,
          );
        }
        if (!current.verifySummary?.passed) {
          throw new Error(
            `Cannot approve draft '${jobId}' before clip verification passes (run media_produce(action='verify_clip', jobId='${jobId}') first).`,
          );
        }
        const effectiveReviewRef = visualReviewRef ?? current.visualReviewRef;
        const hasReviewEvidence = Boolean(
          effectiveReviewRef?.reviewId?.trim() || effectiveReviewRef?.stripSha256,
        );
        if (!hasReviewEvidence) {
          throw new Error(
            `Cannot approve draft '${jobId}' without visualReviewRef (provide visualReviewId or stripSha256).`,
          );
        }
      }
      return {
        ...current,
        draftVerdict: verdict,
        ...(notes !== undefined ? { draftVerdictNotes: notes } : {}),
        ...(visualReviewRef !== undefined
          ? { visualReviewRef: DiffusionVisualReviewRefSchema.parse(visualReviewRef) }
          : {}),
        draftVerdictAt: now,
        updatedAt: now,
      };
    });
  }

  updateFinalApproval(
    jobId: string,
    input: {
      verdict: DiffusionDraftVerdict;
      notes?: string;
      waiverReason?: string;
      userApproved?: boolean;
      visualReviewRef?: DiffusionVisualReviewRef;
    },
  ): DiffusionJobRecord {
    return this.mutate(jobId, (current, now) => {
      if (current.stage !== "final") {
        throw new Error(`Job '${jobId}' is stage '${current.stage}', not 'final'.`);
      }
      if (input.verdict === "approved") {
        if (current.status !== "completed") {
          throw new Error(
            `Cannot approve final job '${jobId}' with status '${current.status}'; expected 'completed'.`,
          );
        }
        const effectiveReviewRef = input.visualReviewRef ?? current.visualReviewRef;
        const hasReviewEvidence = Boolean(
          effectiveReviewRef?.reviewId?.trim() || effectiveReviewRef?.stripSha256,
        );
        if (!hasReviewEvidence) {
          throw new Error(
            `Cannot approve final job '${jobId}' without visualReviewRef (provide visualReviewId or stripSha256).`,
          );
        }
        const hasBlockingFailure =
          current.verifySummary?.passed === false ||
          (current.consistencySummary !== undefined && !current.consistencySummary.consistent);
        if (hasBlockingFailure) {
          if (!input.waiverReason?.trim()) {
            throw new Error(
              `Final job '${jobId}' failed verification/consistency checks; approving requires an explicit 'waiverReason'.`,
            );
          }
          if (input.userApproved !== true) {
            throw new Error(
              `Final job '${jobId}' failed verification/consistency checks; waiving requires explicit userApproved=true.`,
            );
          }
        }
      }
      return {
        ...current,
        finalVerdict: input.verdict,
        ...(input.notes !== undefined ? { finalVerdictNotes: input.notes } : {}),
        ...(input.waiverReason !== undefined ? { finalWaiverReason: input.waiverReason } : {}),
        ...(input.visualReviewRef !== undefined
          ? { visualReviewRef: DiffusionVisualReviewRefSchema.parse(input.visualReviewRef) }
          : {}),
        finalVerdictAt: now,
        updatedAt: now,
      };
    });
  }

  updateFromPoll(
    jobId: string,
    patch: {
      status: DiffusionJobStatus;
      model?: string;
      workRef?: string;
      canUpscaleFinal?: boolean;
      creditsConsumed?: number;
      videoUrl?: string;
      urlWithoutWatermark?: string;
      previewUrl?: string;
      needsReconcile?: boolean;
      sampleInfo?: Record<string, unknown>;
      outputPath?: string;
      outputSha256?: string;
      error?: string;
      clearError?: boolean;
    },
  ): { job: DiffusionJobRecord; skippedBecauseCancelled: boolean } {
    return this.withLock(() => {
      const ledger = this.read();
      const idx = ledger.jobs.findIndex((item) => item.jobId === jobId);
      if (idx < 0) throw new Error(`Diffusion job '${jobId}' not found in ledger.`);
      const current = ledger.jobs[idx]!;
      if (current.status === "cancelled") {
        return { job: current, skippedBecauseCancelled: true };
      }
      const next: DiffusionJobRecord = {
        ...current,
        status: patch.status,
        ...(patch.model ? { model: patch.model } : {}),
        ...(patch.workRef ? { workRef: patch.workRef } : {}),
        ...(patch.canUpscaleFinal !== undefined ? { canUpscaleFinal: patch.canUpscaleFinal } : {}),
        ...(patch.creditsConsumed !== undefined ? { creditsConsumed: patch.creditsConsumed } : {}),
        ...(patch.videoUrl ? { videoUrl: patch.videoUrl } : {}),
        ...(patch.urlWithoutWatermark ? { urlWithoutWatermark: patch.urlWithoutWatermark } : {}),
        ...(patch.previewUrl ? { previewUrl: patch.previewUrl } : {}),
        ...(patch.needsReconcile !== undefined ? { needsReconcile: patch.needsReconcile } : {}),
        ...(patch.sampleInfo ? { sampleInfo: patch.sampleInfo } : {}),
        ...(patch.outputPath ? { outputPath: patch.outputPath } : {}),
        ...(patch.outputSha256 ? { outputSha256: patch.outputSha256 } : {}),
        ...(patch.error ? { error: patch.error } : {}),
        updatedAt: new Date().toISOString(),
      };
      if ((patch.clearError || patch.status === "completed") && !patch.error) {
        delete next.error;
      }
      const updated = sanitizeRecord(next);
      ledger.jobs[idx] = updated;
      this.writeUnlocked(ledger, { expectedRevision: ledger.revision });
      return { job: updated, skippedBecauseCancelled: false };
    });
  }

  commitCompletedRun(
    jobId: string,
    patch: {
      providerId?: string;
      providerJobId?: string;
      model?: string;
      workRef?: string;
      seed?: number;
      creditsConsumed?: number;
      canUpscaleFinal?: boolean;
      sampleInfo?: Record<string, unknown>;
      videoUrl?: string;
      urlWithoutWatermark?: string;
      previewUrl?: string;
      noWatermark?: boolean;
      taskTraceId?: string;
      outputPath: string;
      outputSha256: string;
      draftVerdict?: DiffusionDraftVerdict;
      consistencySummary?: z.infer<typeof DiffusionConsistencySummarySchema>;
      defaultsWriteback?: z.infer<typeof DiffusionDefaultsWritebackResultSchema>;
    },
  ): { job: DiffusionJobRecord; skippedBecauseCancelled: boolean } {
    return this.withLock(() => {
      const ledger = this.read();
      const idx = ledger.jobs.findIndex((item) => item.jobId === jobId);
      if (idx < 0) throw new Error(`Diffusion job '${jobId}' not found in ledger.`);
      const current = ledger.jobs[idx]!;
      if (current.status === "cancelled") {
        return { job: current, skippedBecauseCancelled: true };
      }
      const next: DiffusionJobRecord = {
        ...current,
        ...(patch.providerId ? { providerId: patch.providerId } : {}),
        ...(patch.providerJobId ? { providerJobId: patch.providerJobId } : {}),
        ...(patch.model ? { model: patch.model } : {}),
        ...(patch.workRef ? { workRef: patch.workRef } : {}),
        ...(patch.seed !== undefined ? { seed: patch.seed } : {}),
        ...(patch.creditsConsumed !== undefined ? { creditsConsumed: patch.creditsConsumed } : {}),
        ...(patch.canUpscaleFinal !== undefined ? { canUpscaleFinal: patch.canUpscaleFinal } : {}),
        ...(patch.sampleInfo ? { sampleInfo: patch.sampleInfo } : {}),
        ...(patch.videoUrl ? { videoUrl: patch.videoUrl } : {}),
        ...(patch.urlWithoutWatermark ? { urlWithoutWatermark: patch.urlWithoutWatermark } : {}),
        ...(patch.previewUrl ? { previewUrl: patch.previewUrl } : {}),
        ...(patch.noWatermark !== undefined ? { noWatermark: patch.noWatermark } : {}),
        ...(patch.taskTraceId ? { taskTraceId: patch.taskTraceId } : {}),
        outputPath: patch.outputPath,
        outputSha256: patch.outputSha256,
        status: "completed",
        ...(patch.draftVerdict !== undefined ? { draftVerdict: patch.draftVerdict } : {}),
        ...(patch.consistencySummary ? { consistencySummary: patch.consistencySummary } : {}),
        ...(patch.defaultsWriteback ? { defaultsWriteback: patch.defaultsWriteback } : {}),
        updatedAt: new Date().toISOString(),
      };
      delete next.error;
      const updated = sanitizeRecord(next);
      ledger.jobs[idx] = updated;
      this.writeUnlocked(ledger, { expectedRevision: ledger.revision });
      return { job: updated, skippedBecauseCancelled: false };
    });
  }

  attachDefaultsWriteback(
    jobId: string,
    result: z.infer<typeof DiffusionDefaultsWritebackResultSchema>,
  ): DiffusionJobRecord {
    return this.mutate(jobId, (current, now) => ({
      ...current,
      defaultsWriteback: DiffusionDefaultsWritebackResultSchema.parse(result),
      updatedAt: now,
    }));
  }

  reconcileStaleRunningJobs(options?: {
    maxAgeMs?: number;
    errorMessage?: string;
  }): DiffusionJobRecord[] {
    const maxAgeMs = options?.maxAgeMs ?? 30 * 60_000;
    const errorMessage =
      options?.errorMessage ?? "Marked failed by stale running/queued job reconciliation.";
    return this.withLock(() => {
      const ledger = this.read();
      const cutoff = Date.now() - maxAgeMs;
      const now = new Date().toISOString();
      const reconciled: DiffusionJobRecord[] = [];
      let changed = false;
      ledger.jobs = ledger.jobs.map((job) => {
        if (!isActiveJob(job)) return job;
        const updatedMs = Date.parse(job.updatedAt);
        if (Number.isFinite(updatedMs) && updatedMs > cutoff) return job;
        changed = true;
        const next = sanitizeRecord({
          ...job,
          status: "failed",
          error: job.error ? `${job.error} | ${errorMessage}` : errorMessage,
          updatedAt: now,
        });
        reconciled.push(next);
        return next;
      });
      if (changed) {
        this.writeUnlocked(ledger, { expectedRevision: ledger.revision });
      }
      return reconciled;
    });
  }

  attachVerifyReport(
    jobId: string,
    summary: z.infer<typeof DiffusionVerifySummarySchema>,
  ): DiffusionJobRecord {
    return this.mutate(jobId, (current, now) => ({
      ...current,
      verifySummary: DiffusionVerifySummarySchema.parse(summary),
      updatedAt: now,
    }));
  }

  attachConsistencyReport(
    jobId: string,
    summary: z.infer<typeof DiffusionConsistencySummarySchema>,
  ): DiffusionJobRecord {
    return this.mutate(jobId, (current, now) => ({
      ...current,
      consistencySummary: DiffusionConsistencySummarySchema.parse(summary),
      updatedAt: now,
    }));
  }

  markCancelled(jobId: string, note?: string): DiffusionJobRecord {
    return this.mutate(jobId, (current, now) => ({
      ...current,
      status: "cancelled",
      ...(note ? { error: note } : {}),
      updatedAt: now,
    }));
  }

  assertCanPromoteDraft(identifier: {
    draftJobId?: string;
    sourceWorkRef?: string;
  }): DiffusionJobRecord {
    const draft = identifier.draftJobId
      ? this.get(identifier.draftJobId)
      : identifier.sourceWorkRef
        ? this.findByWorkRef(identifier.sourceWorkRef)
        : undefined;
    if (!draft) {
      const refLabel = identifier.draftJobId ?? identifier.sourceWorkRef ?? "(unset)";
      throw new Error(
        `Draft promotion blocked: draft '${refLabel}' was not found in diffusion/jobs.json. Generate and verify a draft first.`,
      );
    }
    if (draft.stage !== "draft") {
      throw new Error(
        `Draft promotion blocked: job '${draft.jobId}' has stage '${draft.stage}', expected 'draft'.`,
      );
    }
    if (draft.status !== "completed") {
      throw new Error(
        `Draft promotion blocked: draft '${draft.jobId}' status is '${draft.status}', expected 'completed'.`,
      );
    }
    if (draft.canUpscaleFinal === false) {
      throw new Error(
        `Draft promotion blocked: provider marked draft '${draft.jobId}' as canUpscaleFinal=false.`,
      );
    }
    if (!draft.verifySummary?.passed) {
      throw new Error(
        `Draft promotion blocked: draft '${draft.jobId}' has not passed clip verification (run media_produce(action='verify_clip', jobId='${draft.jobId}') first).`,
      );
    }
    if (draft.draftVerdict !== "approved") {
      throw new Error(
        `Draft promotion blocked: draft '${draft.jobId}' verdict is '${draft.draftVerdict ?? "pending"}' (run media_produce(action='approve_draft', jobId='${draft.jobId}', verdict='approved') first).`,
      );
    }
    if (
      draft.outputSha256 &&
      draft.verifySummary.clipSha256 &&
      draft.outputSha256 !== draft.verifySummary.clipSha256
    ) {
      throw new Error(
        `Draft promotion blocked: verified clip SHA-256 does not match draft '${draft.jobId}' outputSha256.`,
      );
    }
    if (
      draft.outputSha256 &&
      draft.outputPath &&
      fs.statSync(draft.outputPath, { throwIfNoEntry: false })?.isFile() &&
      sha256FileStream(draft.outputPath).sha256 !== draft.outputSha256
    ) {
      throw new Error(
        `Draft promotion blocked: draft '${draft.jobId}' output file SHA-256 mismatch on disk.`,
      );
    }
    return draft;
  }
}
