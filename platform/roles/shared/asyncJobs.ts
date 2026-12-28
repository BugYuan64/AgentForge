import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { removeActiveJobLease, writeActiveJobLease } from "../../core/activeJobs.js";
import { platformShortId } from "../../core/hash.js";
import { resolveContainedPlatformPath } from "../../core/paths.js";
import { isProcessAlive, terminateProcessTree } from "../../executors/processUtils.js";
import { WorkerAuditSummarySchema } from "../../executors/schema.js";

export const WorkerJobStatusSchema = z.enum([
  "queued",
  "running",
  "succeeded",
  "failed",
  "timed_out",
  "cancelled",
]);
export type WorkerJobStatus = z.infer<typeof WorkerJobStatusSchema>;

const jobIdSchema = z.string().regex(/^[\w-][\w.-]*$/);
const jobPidSchema = z.number().int().positive().max(0x7fffffff);
const WORKER_JOB_LEASE_KIND = "worker_job";
const LEASE_HEARTBEAT_MS = 30_000;
export const WorkerJobRecordSchema = z.object({
  jobId: jobIdSchema,
  batchId: z.string().optional(),
  projectId: z.string().min(1),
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
  finishedAt: z.string().datetime().optional(),
  durationMs: z.number().finite().nonnegative().optional(),
  summary: z.string().optional(),
  error: z.string().optional(),
  outputMeta: z.record(z.unknown()).optional(),
  audit: WorkerAuditSummarySchema.optional(),
  logPath: z.string().optional(),
  applied: z.boolean().optional(),
});
export type WorkerJobRecord = z.infer<typeof WorkerJobRecordSchema>;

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
  private readonly storageErrors = new Map<string, unknown>();
  private readonly records = new Map<string, WorkerJobRecord>();

  constructor(private readonly dataRoot: string) {
    this.root = resolveContainedPlatformPath(dataRoot, "worker-jobs");
    fs.mkdirSync(this.root, { recursive: true });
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
    if (!fs.existsSync(filename)) return this.records.get(jobId);
    const job = WorkerJobRecordSchema.parse(JSON.parse(fs.readFileSync(filename, "utf8")));
    if (job.jobId !== jobId) throw new Error(`Mismatched worker job ID in ${filename}`);
    return job;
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
    const now = new Date().toISOString();
    const jobId = input.jobId ?? platformShortId("job");
    if (this.read(jobId)) throw new Error(`Worker job already exists: ${jobId}`);
    return this.save({
      ...input,
      jobId,
      status: input.status ?? "queued",
      startedAt: input.startedAt ?? now,
      updatedAt: now,
    });
  }

  updateJob(jobId: string, patch: Partial<WorkerJobRecord>): WorkerJobRecord {
    const job = this.requireJob(jobId);
    const updatedAt = new Date().toISOString();
    const next = { ...job, ...patch, jobId, updatedAt };
    if (pending(job.status) && !pending(next.status)) {
      next.pid = undefined;
      next.ownerPid = undefined;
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

  getJob(jobId: string): WorkerJobRecord | undefined {
    const job = this.read(jobId);
    if (!job || !pending(job.status)) return job;
    const locallyQueued = job.status === "queued" && this.records.get(jobId)?.status === "queued";
    const ownerPid = job.ownerPid ?? job.pid;
    const alive =
      ownerPid !== undefined
        ? isProcessAlive(ownerPid)
        : locallyQueued || active.has(this.filename(jobId));
    if (alive) return job;
    return this.updateJob(jobId, {
      status: "failed",
      error: "Worker job interrupted before completion (host restarted)",
    });
  }

  listJobs(
    filter: { projectId?: string; batchId?: string; status?: WorkerJobStatus; limit?: number } = {},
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
      if (filter.projectId !== undefined && job.projectId !== filter.projectId) continue;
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
    if (active.has(key) || this.requireJob(jobId).status !== "queued") {
      throw new Error(`Worker job ${jobId} is not queued`);
    }
    const startedNow = new Date().toISOString();
    const running = this.updateJob(jobId, {
      status: "running",
      pid: process.pid,
      ownerPid: process.pid,
      lastActivityAt: startedNow,
    });
    const controller = new AbortController();
    const { signal } = controller;
    const isRunning = () => !signal.aborted && this.requireJob(jobId).status === "running";
    const updatePid = (pid: number | undefined) => {
      if (isRunning()) this.updateJob(jobId, { pid: pid ?? process.pid });
    };
    let lastTouchMs = Date.now();
    const touchActivity = () => {
      const nowMs = Date.now();
      if (nowMs - lastTouchMs < 3_000) return;
      lastTouchMs = nowMs;
      if (isRunning()) this.updateJob(jobId, { lastActivityAt: new Date(nowMs).toISOString() });
    };
    const heartbeat = setInterval(() => {
      try {
        const job = this.requireJob(jobId);
        if (signal.aborted || job.status !== "running") {
          clearInterval(heartbeat);
          return;
        }
        this.refreshLease(job);
        // A different process can cancel the job while the lease is being refreshed.
        if (this.requireJob(jobId).status !== "running") {
          this.removeLease(job);
          clearInterval(heartbeat);
        }
      } catch (error) {
        this.storageErrors.set(jobId, error);
      }
    }, LEASE_HEARTBEAT_MS);
    heartbeat.unref();
    // Defer invocation until the controller is registered, even for synchronous runner failures.
    const promise = Promise.resolve().then(async () => {
      try {
        if (!isRunning()) return;
        const result = await runner(signal, updatePid, touchActivity);
        if (!isRunning()) return;
        const status = result.status ?? (result.error ? "failed" : "succeeded");
        if (pending(status)) throw new Error("Worker runner returned an unfinished status");
        this.updateJob(jobId, { ...result, status });
      } catch (error) {
        if (isRunning())
          this.updateJob(jobId, {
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

  cancelJob(jobId: string): WorkerJobRecord {
    const job = this.requireJob(jobId);
    if (!pending(job.status)) return job;
    const cancelled = this.updateJob(jobId, { status: "cancelled" });
    const key = this.filename(jobId);
    active.get(key)?.controller.abort();
    active.delete(key);
    if (job.pid !== undefined && job.pid !== job.ownerPid && isProcessAlive(job.pid)) {
      terminateProcessTree(job.pid);
    }
    return cancelled;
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
): Promise<{ job?: WorkerJobRecord; jobs?: WorkerJobRecord[]; completed?: boolean }> {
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
    return { jobs: jobManager.listJobs({ projectId: input.projectId }).filter(matches) };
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
