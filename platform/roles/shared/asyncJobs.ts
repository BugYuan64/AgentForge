import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { removeActiveJobLease, writeActiveJobLease } from "../../core/activeJobs.js";
import { platformShortId } from "../../core/hash.js";
import { resolveContainedPlatformPath } from "../../core/paths.js";
import { isProcessAlive, terminateProcessTree } from "../../executors/processUtils.js";
import { WorkerAuditSummarySchema } from "../../executors/schema.js";
import { withFileUpdateLock } from "./singleInstanceLock.js";

export const WorkerJobStatusSchema = z.enum([
  "queued",
  "running",
  "succeeded",
  "failed",
  "timed_out",
  "cancelled",
  "needs_input",
]);
export type WorkerJobStatus = z.infer<typeof WorkerJobStatusSchema>;

export const DEFAULT_ROLE_JOB_WAIT_TIMEOUT_MS = 25_000;
export const MAX_ROLE_JOB_WAIT_MS = 1_800_000;

export function clampRoleJobWaitTimeout(
  requestedMs?: number,
  defaultMs = DEFAULT_ROLE_JOB_WAIT_TIMEOUT_MS,
  maxMs = MAX_ROLE_JOB_WAIT_MS,
): { effectiveTimeoutMs: number; timeoutClamped: boolean; maxTimeoutMs: number } {
  const raw =
    typeof requestedMs === "number" && Number.isFinite(requestedMs) ? requestedMs : defaultMs;
  const effectiveTimeoutMs = Math.max(0, Math.min(raw, maxMs));
  return {
    effectiveTimeoutMs,
    timeoutClamped: raw > maxMs,
    maxTimeoutMs: maxMs,
  };
}

const jobIdSchema = z.string().regex(/^[\w-][\w.-]*$/);
const jobPidSchema = z.number().int().positive().max(0x7fffffff);
const WORKER_JOB_LEASE_KIND = "worker_job";
const LEASE_HEARTBEAT_MS = 30_000;
export const WorkerJobRecordSchema = z.object({
  jobId: jobIdSchema,
  batchId: z.string().optional(),
  projectId: z.string().min(1),
  projectDir: z.string().optional(),
  domain: z.string().min(1),
  role: z.string().min(1),
  shotId: z.string().optional(),
  taskId: z.string().optional(),
  executorId: z.string().min(1),
  effectiveModel: z.string().optional(),
  effectiveEffort: z.string().optional(),
  profileName: z.string().optional(),
  isolatedWorkDir: z.string().optional(),
  outputFilePath: z.string().optional(),
  status: WorkerJobStatusSchema,
  pid: jobPidSchema.optional(),
  // The host owns the job even while pid identifies a short-lived child executor.
  ownerPid: jobPidSchema.optional(),
  startedAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  lastActivityAt: z.string().datetime().optional(),
  lastOutputAt: z.string().datetime().optional(),
  lastHeartbeatAt: z.string().datetime().optional(),
  finishedAt: z.string().datetime().optional(),
  durationMs: z.number().finite().nonnegative().optional(),
  stage: z.string().optional(),
  cancelRequestedAt: z.string().datetime().optional(),
  commitState: z.enum(["pending", "committing", "committed", "aborted"]).optional(),
  summary: z.string().optional(),
  error: z.string().optional(),
  outputMeta: z.record(z.unknown()).optional(),
  audit: WorkerAuditSummarySchema.optional(),
  logPath: z.string().optional(),
  applied: z.boolean().optional(),
});
export type WorkerJobRecord = z.infer<typeof WorkerJobRecordSchema>;

export function summarizeAsyncRoleJob(job: WorkerJobRecord) {
  const result = job.outputMeta?.result;
  const outputSummary: Partial<Record<"verdict" | "reviewId" | "bundleId" | "mode", string>> = {};
  if (result && typeof result === "object") {
    const fields = result as Record<string, unknown>;
    for (const key of ["verdict", "reviewId", "bundleId", "mode"] as const) {
      const value = fields[key];
      if (typeof value === "string") outputSummary[key] = value;
    }
  }
  return {
    jobId: job.jobId,
    projectId: job.projectId,
    domain: job.domain,
    role: job.role,
    executorId: job.executorId,
    status: job.status,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    lastActivityAt: job.lastActivityAt,
    lastOutputAt: job.lastOutputAt,
    lastHeartbeatAt: job.lastHeartbeatAt,
    finishedAt: job.finishedAt,
    durationMs: job.durationMs,
    stage: job.stage,
    error: job.error,
    hasOutput: Boolean(job.outputMeta),
    ...(Object.keys(outputSummary).length > 0 ? { outputSummary } : {}),
  };
}

type JobCommitDecision = {
  allowed: boolean;
  job?: WorkerJobRecord;
  reason?: "cancelled" | "cancel_requested" | "missing" | "already_committed";
};

type CreateJobInput = Pick<WorkerJobRecord, "projectId" | "domain" | "role" | "executorId"> &
  Partial<WorkerJobRecord>;
type JobRunner = (
  signal: AbortSignal,
  updatePid: (pid: number | undefined) => void,
  touchActivity: () => void,
) => Promise<Partial<WorkerJobRecord>>;

function pending(status: WorkerJobStatus): boolean {
  return status === "queued" || status === "running";
}

// A second manager in this process can observe and cancel the same running job.
const active = new Map<string, { controller: AbortController; promise: Promise<void> }>();

export class PersistedWorkerJobManager {
  private readonly root: string;
  private readonly updateLockPath: string;
  private readonly storageErrors = new Map<string, unknown>();
  private readonly records = new Map<string, WorkerJobRecord>();

  constructor(private readonly dataRoot: string) {
    this.root = resolveContainedPlatformPath(dataRoot, "worker-jobs");
    fs.mkdirSync(this.root, { recursive: true });
    this.updateLockPath = resolveContainedPlatformPath(this.root, ".updates.sqlite");
  }

  private filename(jobId: string): string {
    return resolveContainedPlatformPath(this.root, `${jobIdSchema.parse(jobId)}.json`);
  }

  private save(record: WorkerJobRecord): WorkerJobRecord {
    const job = WorkerJobRecordSchema.parse(record);
    const filename = this.filename(job.jobId);
    const temp = `${filename}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(job, null, 2), { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, filename);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    this.records.set(job.jobId, job);
    return job;
  }

  private read(jobId: string): WorkerJobRecord | undefined {
    if (this.storageErrors.has(jobId)) {
      const error = this.storageErrors.get(jobId);
      this.storageErrors.delete(jobId);
      throw error;
    }
    const filename = this.filename(jobId);
    // Reload persisted state so a different host's cancellation or completion is visible.
    try {
      const job = WorkerJobRecordSchema.parse(JSON.parse(fs.readFileSync(filename, "utf8")));
      if (job.jobId !== jobId) throw new Error(`Mismatched worker job ID in ${filename}`);
      return job;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return this.records.get(jobId);
      throw error;
    }
  }

  private requireJob(jobId: string): WorkerJobRecord {
    const job = this.read(jobId);
    if (!job) throw new Error(`Unknown worker job ${jobId}`);
    return job;
  }

  private refreshLease(job: WorkerJobRecord): void {
    if (job.status !== "running" || job.ownerPid === undefined) return;
    writeActiveJobLease(this.dataRoot, {
      domain: job.domain,
      kind: WORKER_JOB_LEASE_KIND,
      jobId: job.jobId,
      status: "running",
      pid: job.ownerPid,
    });
  }

  private removeLease(job: WorkerJobRecord): void {
    removeActiveJobLease(this.dataRoot, {
      domain: job.domain,
      kind: WORKER_JOB_LEASE_KIND,
      jobId: job.jobId,
    });
  }

  createJob(input: CreateJobInput): WorkerJobRecord {
    const jobId = input.jobId ?? platformShortId("job");
    return withFileUpdateLock(this.updateLockPath, () => {
      if (this.read(jobId)) throw new Error(`Worker job already exists: ${jobId}`);
      const now = new Date().toISOString();
      const status = input.status ?? "queued";
      return this.save({
        ...input,
        jobId,
        status,
        ownerPid: input.ownerPid ?? (status === "queued" ? (input.pid ?? process.pid) : undefined),
        startedAt: input.startedAt ?? now,
        updatedAt: now,
      });
    });
  }

  updateJob(jobId: string, patch: Partial<WorkerJobRecord>): WorkerJobRecord {
    return withFileUpdateLock(this.updateLockPath, () => {
      const job = this.requireJob(jobId);
      if (job.status === "cancelled") return job;
      return this.updateRecord(job, patch);
    });
  }

  private updateRecord(job: WorkerJobRecord, patch: Partial<WorkerJobRecord>): WorkerJobRecord {
    const updatedAt = new Date().toISOString();
    const next = { ...job, ...patch, jobId: job.jobId, updatedAt };
    if (job.commitState === "committed") {
      next.commitState = "committed";
      if (next.status === "cancelled") return job;
    }
    if (pending(job.status) && !pending(next.status)) {
      next.pid = undefined;
      next.ownerPid = undefined;
      if (next.commitState === "committing") next.commitState = "aborted";
      next.finishedAt ??= updatedAt;
      next.durationMs ??= Math.max(0, Date.parse(next.finishedAt) - Date.parse(job.startedAt));
      const saved = this.save(next);
      this.removeLease(job);
      return saved;
    }
    this.refreshLease(next);
    try {
      return this.save(next);
    } catch (error) {
      if (job.status === "queued" && next.status === "running" && next.ownerPid !== undefined) {
        this.removeLease(next);
      }
      throw error;
    }
  }

  tryBeginJobCommit(jobId: string): JobCommitDecision {
    return withFileUpdateLock(this.updateLockPath, () => {
      const job = this.read(jobId);
      if (!job) return { allowed: false, reason: "missing" };
      if (job.status === "cancelled") return { allowed: false, job, reason: "cancelled" };
      if (job.cancelRequestedAt) return { allowed: false, job, reason: "cancel_requested" };
      if (
        job.commitState === "committed" ||
        job.commitState === "committing" ||
        job.status === "succeeded"
      ) {
        return { allowed: false, job, reason: "already_committed" };
      }
      if (!pending(job.status) || job.commitState === "aborted") return { allowed: false, job };
      return { allowed: true, job: this.updateRecord(job, { commitState: "committing" }) };
    });
  }

  markJobCommitted(jobId: string, patch: Partial<WorkerJobRecord> = {}): WorkerJobRecord {
    return withFileUpdateLock(this.updateLockPath, () => {
      const job = this.requireJob(jobId);
      if (job.commitState === "committed") return job;
      if (
        job.commitState !== "committing" ||
        !pending(job.status) ||
        job.cancelRequestedAt ||
        patch.cancelRequestedAt ||
        patch.status === "cancelled"
      ) {
        throw new Error(`Worker job ${jobId} cannot be marked committed`);
      }
      return this.updateRecord(job, { ...patch, commitState: "committed" });
    });
  }

  isJobCancelRequested(jobId: string): boolean {
    const job = this.read(jobId);
    return job?.status === "cancelled" || Boolean(job?.cancelRequestedAt);
  }

  private isJobOwnerAlive(job: WorkerJobRecord): boolean {
    const ownerPid = job.ownerPid ?? job.pid;
    return ownerPid !== undefined
      ? isProcessAlive(ownerPid)
      : (job.status === "queued" && this.records.get(job.jobId)?.status === "queued") ||
          active.has(this.filename(job.jobId));
  }

  getJob(jobId: string): WorkerJobRecord | undefined {
    const job = this.read(jobId);
    if (!job || !pending(job.status) || this.isJobOwnerAlive(job)) return job;
    return withFileUpdateLock(this.updateLockPath, () => {
      const current = this.requireJob(jobId);
      if (!pending(current.status) || this.isJobOwnerAlive(current)) return current;
      return this.updateRecord(current, {
        status: "failed",
        error: "Worker job interrupted before completion (host restarted)",
      });
    });
  }

  listJobs(
    filter: {
      domain?: string;
      projectId?: string;
      role?: string;
      batchId?: string;
      status?: WorkerJobStatus;
      limit?: number;
    } = {},
  ): WorkerJobRecord[] {
    const ids = new Set(this.records.keys());
    for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".json")) {
        const id = entry.name.slice(0, -5);
        if (jobIdSchema.safeParse(id).success) ids.add(id);
      }
    }
    const jobs: WorkerJobRecord[] = [];
    for (const id of ids) {
      const job = this.getJob(id);
      if (!job) continue;
      if (filter.domain !== undefined && job.domain !== filter.domain) continue;
      if (filter.projectId !== undefined && job.projectId !== filter.projectId) continue;
      if (filter.role !== undefined && job.role !== filter.role) continue;
      if (filter.batchId !== undefined && job.batchId !== filter.batchId) continue;
      if (filter.status !== undefined && job.status !== filter.status) continue;
      jobs.push(job);
    }
    // Reverse insertion order breaks ties for jobs created in the same millisecond.
    jobs.reverse().sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    return jobs.slice(0, filter.limit === undefined ? undefined : Math.max(0, filter.limit));
  }

  startJob(record: WorkerJobRecord, runner: JobRunner): WorkerJobRecord {
    const { jobId } = record;
    const key = this.filename(jobId);
    const running = withFileUpdateLock(this.updateLockPath, () => {
      const job = this.requireJob(jobId);
      if (active.has(key) || job.status !== "queued" || job.cancelRequestedAt) {
        throw new Error(`Worker job ${jobId} is not queued`);
      }
      const now = new Date().toISOString();
      return this.updateRecord(job, {
        status: "running",
        pid: process.pid,
        ownerPid: process.pid,
        lastActivityAt: now,
        lastHeartbeatAt: now,
      });
    });
    const controller = new AbortController();
    const { signal } = controller;
    const isRunning = (job: WorkerJobRecord) =>
      !signal.aborted && job.status === "running" && !job.cancelRequestedAt;
    const updateRunning = (patch: Partial<WorkerJobRecord>) => {
      if (signal.aborted) return false;
      return withFileUpdateLock(this.updateLockPath, () => {
        const job = this.requireJob(jobId);
        if (!isRunning(job)) return false;
        this.updateRecord(job, patch);
        return true;
      });
    };
    const updatePid = (pid: number | undefined) => {
      updateRunning({ pid: pid ?? process.pid });
    };
    let lastTouchMs = Date.now();
    const touchActivity = () => {
      const nowMs = Date.now();
      if (nowMs - lastTouchMs < 3_000) return;
      lastTouchMs = nowMs;
      const now = new Date(nowMs).toISOString();
      updateRunning({ lastActivityAt: now, lastOutputAt: now });
    };
    const heartbeat = setInterval(() => {
      try {
        if (!updateRunning({ lastHeartbeatAt: new Date().toISOString() })) {
          clearInterval(heartbeat);
          if (this.isJobCancelRequested(jobId)) controller.abort();
        }
      } catch (error) {
        this.storageErrors.set(jobId, error);
      }
    }, LEASE_HEARTBEAT_MS);
    heartbeat.unref();
    // Defer invocation until the controller is registered, even for synchronous runner failures.
    const promise = Promise.resolve().then(async () => {
      try {
        if (!isRunning(this.requireJob(jobId))) return;
        const result = await runner(signal, updatePid, touchActivity);
        const status = result.status ?? (result.error ? "failed" : "succeeded");
        if (pending(status)) throw new Error("Worker runner returned an unfinished status");
        updateRunning({ ...result, status });
      } catch (error) {
        updateRunning({
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        clearInterval(heartbeat);
        active.delete(key);
      }
    });
    // A storage failure can also prevent saving the failure record. Surface it on the
    // next read without letting a rejected background promise crash the host.
    void promise.catch((error) => {
      this.storageErrors.set(jobId, error);
    });
    active.set(key, { controller, promise });
    return running;
  }

  cancelJob(jobId: string): WorkerJobRecord & { alreadyCompleted?: boolean } {
    const outcome = withFileUpdateLock(this.updateLockPath, () => {
      const job = this.requireJob(jobId);
      if (!pending(job.status)) return { job: { ...job, alreadyCompleted: true } };
      if (job.commitState === "committing" || job.commitState === "committed") {
        throw new Error(
          `Worker job ${jobId} cannot be cancelled while commit state is '${job.commitState}'`,
        );
      }
      const cancelled = this.updateRecord(job, {
        status: "cancelled",
        cancelRequestedAt: job.cancelRequestedAt ?? new Date().toISOString(),
        commitState: "aborted",
      });
      return { job: cancelled, previous: job };
    });
    const { previous } = outcome;
    if (!previous) return outcome.job;
    const key = this.filename(jobId);
    active.get(key)?.controller.abort();
    active.delete(key);
    if (
      previous.pid !== undefined &&
      previous.pid !== previous.ownerPid &&
      isProcessAlive(previous.pid)
    ) {
      terminateProcessTree(previous.pid);
    }
    return outcome.job;
  }

  async waitForJobs(
    jobIds: string[],
    timeoutMs?: number,
  ): Promise<{ completed: boolean; jobs: WorkerJobRecord[] }> {
    const deadline = timeoutMs === undefined ? Infinity : Date.now() + Math.max(0, timeoutMs);
    while (true) {
      const jobs = jobIds.map((id) => {
        const job = this.getJob(id);
        if (!job) throw new Error(`Unknown worker job ${id}`);
        return job;
      });
      const completed = jobs.every((job) => !pending(job.status));
      const remaining = deadline - Date.now();
      if (completed || remaining <= 0) return { completed, jobs };
      await delay(Math.min(remaining, 50));
    }
  }
}

export function tryBeginJobCommit(dataRoot: string, jobId: string): JobCommitDecision {
  return new PersistedWorkerJobManager(dataRoot).tryBeginJobCommit(jobId);
}

export function markJobCommitted(
  dataRoot: string,
  jobId: string,
  patch?: Partial<WorkerJobRecord>,
): WorkerJobRecord {
  return new PersistedWorkerJobManager(dataRoot).markJobCommitted(jobId, patch);
}

export function isJobCancelRequested(dataRoot: string, jobId: string): boolean {
  return new PersistedWorkerJobManager(dataRoot).isJobCancelRequested(jobId);
}

export type AsyncRoleJobAction = "status" | "wait" | "cancel";

/**
 * Shared domain-agnostic handler for persisted async role jobs (e.g. visual review
 * status/wait/cancel across image, video, modeling, and game MCP servers).
 */
export async function handleAsyncRoleJobAction(
  jobManager: PersistedWorkerJobManager,
  input: {
    action: AsyncRoleJobAction;
    domain: string;
    role: string;
    projectId?: string;
    jobId?: string;
    jobIds?: readonly string[];
    timeoutMs?: number;
    label?: string;
  },
): Promise<{
  job?: WorkerJobRecord & { alreadyCompleted?: boolean };
  jobs?: WorkerJobRecord[];
  completed?: boolean;
}> {
  const label = input.label ?? input.role;
  const ids = input.jobId
    ? [input.jobId]
    : input.jobIds
      ? input.jobIds.map(String).filter(Boolean)
      : [];
  const matches = (job: WorkerJobRecord) =>
    job.domain === input.domain &&
    job.role === input.role &&
    (!input.projectId || job.projectId === input.projectId);
  if (input.action === "status" && ids.length === 0 && input.projectId) {
    return {
      jobs: jobManager.listJobs({
        projectId: input.projectId,
        domain: input.domain,
        role: input.role,
      }),
    };
  }
  if (ids.length === 0 || (input.action === "cancel" && !input.jobId)) {
    const required = input.action === "cancel" ? "jobId" : "jobId or jobIds";
    throw new Error(`${label}(${input.action}) requires ${required}`);
  }
  const jobs = ids.map((id) => {
    const job = jobManager.getJob(id);
    if (!job || !matches(job)) throw new Error(`Unknown ${label} job '${id}'`);
    return job;
  });
  if (input.action === "wait") {
    const timeoutMs = typeof input.timeoutMs === "number" ? input.timeoutMs : 30_000;
    return jobManager.waitForJobs(ids, timeoutMs);
  }
  if (input.action === "cancel" && input.jobId) {
    return { job: jobManager.cancelJob(input.jobId) };
  }
  return input.jobId ? { job: jobs[0] } : { jobs };
}
