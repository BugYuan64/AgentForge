import fs from "node:fs";
import { resolveContainedPath } from "../../shared/paths.js";
import {
  type ActiveRenderJobEntry,
  isProcessAlive,
  type RenderJob,
  RenderJobSchema,
  readJson,
  writeAtomicJson,
} from "./types.js";

export class RenderJobStore {
  private readonly jobs = new Map<string, ActiveRenderJobEntry>();

  constructor(private readonly getDataRoot: () => string) {}

  private get jobsDir(): string {
    return resolveContainedPath(this.getDataRoot(), "render-jobs");
  }

  register(jobId: string, entry: ActiveRenderJobEntry): void {
    this.persistJob(entry.job);
    this.jobs.set(jobId, entry);
  }

  persistJob(job: RenderJob): void {
    const dir = this.jobsDir;
    fs.mkdirSync(dir, { recursive: true });
    writeAtomicJson(resolveContainedPath(dir, `${job.jobId}.json`), job);
  }

  readPersistedJob(jobId: string): RenderJob | undefined {
    if (!/^[\w-]+$/.test(jobId)) return undefined;
    const filename = resolveContainedPath(this.jobsDir, `${jobId}.json`);
    const parsed = RenderJobSchema.safeParse(readJson(filename));
    if (!parsed.success || parsed.data.jobId !== jobId) return undefined;
    const job = parsed.data;
    if (
      (job.status === "queued" || job.status === "running") &&
      (!job.pid || job.pid === process.pid || !isProcessAlive(job.pid))
    ) {
      const now = new Date().toISOString();
      job.status = "failed";
      job.phase = "failed";
      job.updatedAt = now;
      job.completedAt = now;
      job.etaSec = undefined;
      job.error =
        "Render process interrupted before completion; cached shot segments (if any) are preserved for resume";
      this.persistJob(job);
    }
    return job;
  }

  findActiveDuplicate(params: {
    projectId: string;
    kind: "final" | "shot_preview";
    shotId?: string;
    formatKey: string;
  }): RenderJob | undefined {
    for (const existing of this.jobs.values()) {
      if (
        existing.job.projectId === params.projectId &&
        existing.job.kind === params.kind &&
        existing.job.shotId === params.shotId &&
        existing.formatKey === params.formatKey &&
        (existing.job.status === "queued" || existing.job.status === "running")
      ) {
        return { ...existing.job };
      }
    }
    return undefined;
  }

  getRenderJob(jobId: string): RenderJob | undefined {
    const entry = this.jobs.get(jobId);
    return entry ? { ...entry.job } : this.readPersistedJob(jobId);
  }

  listRenderJobs(projectId?: string): RenderJob[] {
    const all = Array.from(this.jobs.values(), ({ job }) => ({ ...job }));
    const dir = this.jobsDir;
    if (fs.existsSync(dir)) {
      for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!file.isFile() || !file.name.endsWith(".json")) continue;
        const id = file.name.slice(0, -5);
        if (this.jobs.has(id)) continue;
        const job = this.readPersistedJob(id);
        if (job) all.push(job);
      }
    }
    const filtered = projectId ? all.filter((job) => job.projectId === projectId) : all;
    return filtered.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  }

  hasActiveRenderJobs(projectId?: string): boolean {
    for (const entry of this.jobs.values()) {
      if (projectId !== undefined && entry.job.projectId !== projectId) continue;
      if (entry.job.status === "queued" || entry.job.status === "running") return true;
    }
    return false;
  }

  cancelRenderJob(jobId: string): RenderJob {
    const entry = this.jobs.get(jobId);
    if (!entry) {
      const job = this.readPersistedJob(jobId);
      if (!job) throw new Error(`Unknown render job '${jobId}'`);
      // Only jobs owned by another live process remain active after reading the job file.
      if (job.status === "queued" || job.status === "running") {
        throw new Error(
          `Active render job '${jobId}' is owned by another live process (pid=${job.pid}) and cannot be signalled from this instance.`,
        );
      }
      return job;
    }
    if (entry.job.status === "queued" || entry.job.status === "running") {
      entry.cancelled = true;
      const now = new Date().toISOString();
      entry.job = RenderJobSchema.parse({
        ...entry.job,
        status: "cancelled",
        phase: "cancelled",
        updatedAt: now,
        completedAt: now,
        etaSec: undefined,
      });
      try {
        entry.cancel();
      } catch {
        // Ignore cancellation signal errors if already terminated.
      }
      this.persistJob(entry.job);
    }
    return { ...entry.job };
  }
}
