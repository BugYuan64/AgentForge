import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { platformShortId } from "../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";

export const MODELING_JOBS_REL = "modeling/jobs.json" as const;
const MODELING_LOCK_REL = "modeling/.jobs.lock" as const;

export const ModelingJobStageSchema = z.enum(["draft", "smoke", "final"]);
export type ModelingJobStage = z.infer<typeof ModelingJobStageSchema>;

export const ModelingJobTrackSchema = z.enum([
  "cad_precision",
  "hero_prop_asset",
  "3d_scene_env",
  "model_gen",
]);
export type ModelingJobTrack = z.infer<typeof ModelingJobTrackSchema>;

export const ModelingJobStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type ModelingJobStatus = z.infer<typeof ModelingJobStatusSchema>;

export const ModelingDraftVerdictSchema = z.enum(["pending", "approved", "rejected"]);
export type ModelingDraftVerdict = z.infer<typeof ModelingDraftVerdictSchema>;

export const ModelingVerifySummarySchema = z.object({
  passed: z.boolean(),
  blockingIssues: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
  stripPath: z.string().optional(),
  receiptPath: z.string().optional(),
  checkedAt: z.string(),
});
export type ModelingVerifySummary = z.infer<typeof ModelingVerifySummarySchema>;

export const ModelingConsistencySummarySchema = z.object({
  consistent: z.boolean(),
  blockingIssues: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
  checkedAt: z.string(),
});
export type ModelingConsistencySummary = z.infer<typeof ModelingConsistencySummarySchema>;

export const ModelingJobRecordSchema = z.object({
  jobId: z.string().min(1),
  sceneId: z.string().optional(),
  track: ModelingJobTrackSchema,
  providerId: z.string().min(1),
  stage: ModelingJobStageSchema,
  status: ModelingJobStatusSchema,
  cacheKey: z.string().min(1),
  inputHashes: z.record(z.string(), z.string()).default({}),
  outputPaths: z.array(z.string()).default([]),
  derivedFromAssetId: z.string().optional(),
  sourceDraftJobId: z.string().optional(),
  draftVerdict: ModelingDraftVerdictSchema.optional(),
  draftVerdictNotes: z.string().optional(),
  draftVerdictAt: z.string().optional(),
  verifySummary: ModelingVerifySummarySchema.optional(),
  consistencySummary: ModelingConsistencySummarySchema.optional(),
  error: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ModelingJobRecord = z.infer<typeof ModelingJobRecordSchema>;

export const ModelingJobLedgerSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  revision: z.number().int().min(0).default(0),
  updatedAt: z.string(),
  jobs: z.array(ModelingJobRecordSchema).default([]),
});
export type ModelingJobLedgerData = z.infer<typeof ModelingJobLedgerSchema>;

const SECRET_KEY_RE = /(api_?key|secret|token|password|credential|authorization)/i;
const SECRET_VALUE_RES = [/\bsk-[A-Za-z0-9_-]{12,}\b/g, /\bBearer\s+\S+/gi];

export function redactModelingSecrets(value: unknown): unknown {
  if (typeof value === "string") {
    let out = value;
    for (const re of SECRET_VALUE_RES) out = out.replace(re, "[REDACTED]");
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => redactModelingSecrets(item));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY_RE.test(k) ? "[REDACTED]" : redactModelingSecrets(v);
    }
    return out;
  }
  return value;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonicalize((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

export function computeModelingCacheKey(input: Record<string, unknown>): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(canonicalize(input)))
    .digest("hex");
}

function assertFinalSourceDraft(
  ledger: ModelingJobLedgerData,
  { sourceDraftJobId, metadata }: Pick<ModelingJobRecord, "sourceDraftJobId" | "metadata">,
): void {
  if (!sourceDraftJobId && metadata?.draftBacked === true) {
    throw new Error(
      "Cannot complete a draft-backed final modeling job without a sourceDraftJobId.",
    );
  }
  if (sourceDraftJobId === undefined) return;

  const source = ledger.jobs.find((job) => job.jobId === sourceDraftJobId);
  if (!source) throw new Error(`Source draft job '${sourceDraftJobId}' not found.`);
  if (
    (source.stage !== "draft" && source.stage !== "smoke") ||
    source.status !== "completed" ||
    source.verifySummary?.passed !== true ||
    source.draftVerdict !== "approved"
  ) {
    throw new Error(
      `Source draft job '${sourceDraftJobId}' must be a completed draft or smoke job with verifySummary.passed === true and draftVerdict === "approved".`,
    );
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const liveControllers = new Map<string, AbortController>();

export class ModelingJobLedger {
  readonly projectDir: string;
  readonly ledgerPath: string;
  private readonly lockPath: string;

  constructor(projectDir: string) {
    this.projectDir = path.resolve(projectDir);
    this.ledgerPath = resolveContainedPlatformPath(this.projectDir, MODELING_JOBS_REL);
    this.lockPath = resolveContainedPlatformPath(this.projectDir, MODELING_LOCK_REL);
  }

  private withLock<T>(fn: () => T): T {
    fs.mkdirSync(path.dirname(this.lockPath), { recursive: true });
    let fd: number | undefined;
    const deadline = Date.now() + 5_000;
    while (fd === undefined) {
      try {
        fd = fs.openSync(this.lockPath, "wx");
        fs.writeSync(fd, `${process.pid}:${Date.now()}\n`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const stat = fs.statSync(this.lockPath, { throwIfNoEntry: false });
        if (stat && Date.now() - stat.mtimeMs > 30_000) {
          fs.rmSync(this.lockPath, { force: true });
          continue;
        }
        if (Date.now() > deadline) {
          throw new Error(`Timed out acquiring modeling job ledger lock at '${this.lockPath}'`);
        }
        sleepSync(20);
      }
    }
    try {
      return fn();
    } finally {
      try {
        fs.closeSync(fd);
      } finally {
        fs.rmSync(this.lockPath, { force: true });
      }
    }
  }

  load(): ModelingJobLedgerData {
    if (!fs.statSync(this.ledgerPath, { throwIfNoEntry: false })?.isFile()) {
      return {
        schemaVersion: 1,
        revision: 0,
        updatedAt: new Date().toISOString(),
        jobs: [],
      };
    }
    return ModelingJobLedgerSchema.parse(JSON.parse(fs.readFileSync(this.ledgerPath, "utf8")));
  }

  private saveUnlocked(data: ModelingJobLedgerData): ModelingJobLedgerData {
    const next = ModelingJobLedgerSchema.parse({
      ...data,
      revision: data.revision + 1,
      updatedAt: new Date().toISOString(),
    });
    atomicWritePlatformFile(this.projectDir, this.ledgerPath, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  }

  listJobs(filter?: {
    track?: ModelingJobTrack;
    stage?: ModelingJobStage;
    status?: ModelingJobStatus;
    sceneId?: string;
  }): ModelingJobRecord[] {
    const { jobs } = this.load();
    if (!filter) return jobs;
    return jobs.filter(
      (job) =>
        (!filter.track || job.track === filter.track) &&
        (!filter.stage || job.stage === filter.stage) &&
        (!filter.status || job.status === filter.status) &&
        (!filter.sceneId || job.sceneId === filter.sceneId),
    );
  }

  getJob(jobId: string): ModelingJobRecord | undefined {
    return this.load().jobs.find((job) => job.jobId === jobId);
  }

  findCompletedByCacheKey(cacheKey: string): ModelingJobRecord | undefined {
    return [...this.load().jobs]
      .reverse()
      .find((job) => job.cacheKey === cacheKey && job.status === "completed");
  }

  createJob(input: {
    jobId?: string;
    sceneId?: string;
    track: ModelingJobTrack;
    providerId: string;
    stage: ModelingJobStage;
    status?: ModelingJobStatus;
    cacheKey: string;
    inputHashes?: Record<string, string>;
    outputPaths?: string[];
    derivedFromAssetId?: string;
    sourceDraftJobId?: string;
    metadata?: Record<string, unknown>;
  }): ModelingJobRecord {
    return this.withLock(() => {
      const ledger = this.load();
      if (input.stage === "final" && input.status === "completed") {
        assertFinalSourceDraft(ledger, input);
      }
      const now = new Date().toISOString();
      const record = ModelingJobRecordSchema.parse({
        jobId: input.jobId ?? platformShortId("mjob"),
        sceneId: input.sceneId,
        track: input.track,
        providerId: input.providerId,
        stage: input.stage,
        status: input.status ?? "queued",
        cacheKey: input.cacheKey,
        inputHashes: input.inputHashes ?? {},
        outputPaths: input.outputPaths ?? [],
        derivedFromAssetId: input.derivedFromAssetId,
        sourceDraftJobId: input.sourceDraftJobId,
        draftVerdict: input.stage === "draft" || input.stage === "smoke" ? "pending" : undefined,
        metadata: input.metadata
          ? (redactModelingSecrets(input.metadata) as Record<string, unknown>)
          : undefined,
        createdAt: now,
        updatedAt: now,
      });
      ledger.jobs.push(record);
      this.saveUnlocked(ledger);
      return record;
    });
  }

  updateJob(
    jobId: string,
    patch: Partial<Omit<ModelingJobRecord, "jobId" | "createdAt">>,
    options: { force?: boolean } = {},
  ): ModelingJobRecord {
    return this.withLock(() => {
      const ledger = this.load();
      const idx = ledger.jobs.findIndex((j) => j.jobId === jobId);
      if (idx < 0) throw new Error(`Modeling job '${jobId}' not found.`);
      const current = ledger.jobs[idx]!;
      // Ignore late worker progress and results after cancellation.
      if (
        options.force !== true &&
        current.status === "cancelled" &&
        (patch.status === "running" || patch.status === "completed" || patch.status === "failed")
      ) {
        return current;
      }
      if (options.force !== true && patch.draftVerdict === "approved") {
        throw new Error(
          'Use approveDraft(jobId, { verdict: "approved" }) to approve a modeling draft.',
        );
      }
      const sanitizedPatch = redactModelingSecrets(patch) as typeof patch;
      const updated = ModelingJobRecordSchema.parse({
        ...current,
        ...sanitizedPatch,
        jobId: current.jobId,
        createdAt: current.createdAt,
        updatedAt: new Date().toISOString(),
      });
      if (patch.status === "completed" && updated.stage === "final") {
        updated.sourceDraftJobId ??= current.sourceDraftJobId;
        assertFinalSourceDraft(ledger, updated);
      }
      ledger.jobs[idx] = updated;
      this.saveUnlocked(ledger);
      return updated;
    });
  }

  registerAbortController(jobId: string, controller: AbortController): void {
    liveControllers.set(jobId, controller);
  }

  unregisterAbortController(jobId: string): void {
    liveControllers.delete(jobId);
  }

  cancelJob(jobId: string, reason = "Cancelled by caller"): ModelingJobRecord {
    const controller = liveControllers.get(jobId);
    if (controller && !controller.signal.aborted) {
      controller.abort(new Error(reason));
    }
    return this.updateJob(
      jobId,
      { status: "cancelled", error: String(redactModelingSecrets(reason)) },
      { force: true },
    );
  }

  approveDraft(
    jobId: string,
    options: { verdict: "approved" | "rejected"; notes?: string },
  ): ModelingJobRecord {
    return this.withLock(() => {
      const ledger = this.load();
      const idx = ledger.jobs.findIndex((j) => j.jobId === jobId);
      if (idx < 0) throw new Error(`Modeling job '${jobId}' not found.`);
      const job = ledger.jobs[idx]!;
      if (job.stage !== "draft" && job.stage !== "smoke") {
        throw new Error(`Cannot set a draft verdict for final job '${jobId}'.`);
      }
      if (
        options.verdict === "approved" &&
        (job.status !== "completed" || job.verifySummary?.passed !== true)
      ) {
        throw new Error(
          `Cannot approve draft job '${jobId}'. The job must be completed and verifySummary.passed must be true.`,
        );
      }
      const updated = ModelingJobRecordSchema.parse({
        ...job,
        draftVerdict: options.verdict,
        draftVerdictNotes: options.notes ? String(redactModelingSecrets(options.notes)) : undefined,
        draftVerdictAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      ledger.jobs[idx] = updated;
      this.saveUnlocked(ledger);
      return updated;
    });
  }

  reconcileStaleRunningJobs(maxAgeMs = 30 * 60_000): ModelingJobRecord[] {
    return this.withLock(() => {
      const ledger = this.load();
      const nowMs = Date.now();
      const changed: ModelingJobRecord[] = [];
      for (let i = 0; i < ledger.jobs.length; i++) {
        const job = ledger.jobs[i]!;
        if (job.status !== "running") continue;
        const ageMs = nowMs - Date.parse(job.updatedAt);
        if (!Number.isFinite(ageMs) || ageMs <= maxAgeMs) continue;
        const next = ModelingJobRecordSchema.parse({
          ...job,
          status: "failed",
          error: `Marked failed by stale job reconciliation (inactive for ${Math.round(ageMs / 1000)}s).`,
          updatedAt: new Date(nowMs).toISOString(),
        });
        ledger.jobs[i] = next;
        changed.push(next);
      }
      if (changed.length > 0) this.saveUnlocked(ledger);
      return changed;
    });
  }
}
