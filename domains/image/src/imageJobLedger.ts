import { createHash } from "node:crypto";
import fs from "node:fs";
import { z } from "zod";
import { EntityIdSchema, Sha256Schema } from "../../../platform/contracts/ids.js";
import { platformShortId, sha256FileStream } from "../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../platform/core/paths.js";
import { ImageAppliedReferenceSchema, ImageDroppedReferenceSchema } from "./imageWorkspace.js";

export const ImageJobStatusSchema = z.enum([
  "queued",
  "delegated_pending",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type ImageJobStatus = z.infer<typeof ImageJobStatusSchema>;

export const ImageJobRecordSchema = z.object({
  jobId: z.string().min(1).max(120),
  projectId: EntityIdSchema,
  status: ImageJobStatusSchema,
  providerId: z.string().min(1).max(80),
  fallbackTrail: z.array(z.string()).default([]),
  model: z.string().max(160).optional(),
  width: z.number().int().positive().max(16384),
  height: z.number().int().positive().max(16384),
  fitMode: z.enum(["preserve", "exact_resize", "exact_crop"]).optional(),
  seed: z.number().int().optional(),
  role: z.string().max(64).optional(),
  seriesPage: z.number().int().positive().max(64).optional(),
  promptHash: Sha256Schema,
  cacheKey: Sha256Schema,
  assetId: EntityIdSchema.optional(),
  outputPath: z.string().optional(),
  outputSha256: Sha256Schema.optional(),
  appliedReferences: z.array(ImageAppliedReferenceSchema).max(16).optional(),
  droppedReferences: z.array(ImageDroppedReferenceSchema).max(16).optional(),
  cacheHitFromJobId: z.string().optional(),
  error: z.string().max(1200).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().optional(),
});
export type ImageJobRecord = z.infer<typeof ImageJobRecordSchema>;

const ImageJobsLedgerFileSchema = z.object({
  schemaVersion: z.literal(1),
  projectId: EntityIdSchema,
  revision: z.number().int().nonnegative(),
  updatedAt: z.string(),
  jobs: z.array(ImageJobRecordSchema),
});
type ImageJobsLedgerFile = z.infer<typeof ImageJobsLedgerFileSchema>;

export const ImageDefaultsRecordSchema = z.object({
  schemaVersion: z.literal(1),
  providerId: z.string().min(1).max(80).optional(),
  model: z.string().max(160).optional(),
  width: z.number().int().positive().max(16384).optional(),
  height: z.number().int().positive().max(16384).optional(),
  fitMode: z.enum(["preserve", "exact_resize", "exact_crop"]).optional(),
  updatedAt: z.string(),
});
export type ImageDefaultsRecord = z.infer<typeof ImageDefaultsRecordSchema>;

export function computeImageCacheKey(input: {
  prompt: string;
  negativePrompt?: string;
  width: number;
  height: number;
  seed?: number;
  providerId?: string;
  model?: string;
  fitMode?: string;
  references?: ReadonlyArray<{
    role: string;
    sourcePath?: string;
    gridCell?: string;
    label?: string;
    notes?: string;
  }>;
}): string {
  const refFingerprint = (input.references ?? []).map((ref) => {
    let sha = "";
    if (ref.sourcePath && fs.lstatSync(ref.sourcePath, { throwIfNoEntry: false })?.isFile()) {
      try {
        sha = sha256FileStream(ref.sourcePath).sha256;
      } catch {
        sha = ref.sourcePath;
      }
    }
    return {
      role: ref.role,
      sha,
      gridCell: ref.gridCell ?? "",
      label: ref.label ?? "",
      notes: ref.notes ?? "",
    };
  });
  return createHash("sha256")
    .update(
      JSON.stringify({
        prompt: input.prompt.trim(),
        negativePrompt: input.negativePrompt?.trim() ?? "",
        width: input.width,
        height: input.height,
        seed: input.seed ?? null,
        providerId: input.providerId ?? "",
        model: input.model ?? "",
        fitMode: input.fitMode ?? "preserve",
        references: refFingerprint,
      }),
    )
    .digest("hex");
}

function ledgerPaths(projectDir: string) {
  const jobsDir = resolveContainedPlatformPath(projectDir, "jobs");
  return {
    jobsDir,
    ledgerFile: resolveContainedPlatformPath(jobsDir, "image-jobs.json"),
    lockFile: resolveContainedPlatformPath(jobsDir, ".image-jobs.lock"),
  };
}

function withLedgerLock<T>(projectDir: string, run: () => T): T {
  const { jobsDir, lockFile } = ledgerPaths(projectDir);
  fs.mkdirSync(jobsDir, { recursive: true });
  const deadline = Date.now() + 10_000;
  let fd: number | undefined;
  while (fd === undefined) {
    try {
      fd = fs.openSync(lockFile, "wx");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST" || Date.now() >= deadline) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return run();
  } finally {
    fs.closeSync(fd);
    fs.rmSync(lockFile, { force: true });
  }
}

function readLedgerUnlocked(projectDir: string, projectId: string): ImageJobsLedgerFile {
  const { ledgerFile } = ledgerPaths(projectDir);
  if (!fs.lstatSync(ledgerFile, { throwIfNoEntry: false })?.isFile()) {
    return {
      schemaVersion: 1,
      projectId,
      revision: 0,
      updatedAt: new Date().toISOString(),
      jobs: [],
    };
  }
  return ImageJobsLedgerFileSchema.parse(JSON.parse(fs.readFileSync(ledgerFile, "utf8")));
}

function writeLedgerUnlocked(projectDir: string, ledger: ImageJobsLedgerFile): ImageJobsLedgerFile {
  const { ledgerFile } = ledgerPaths(projectDir);
  const next: ImageJobsLedgerFile = {
    ...ledger,
    revision: ledger.revision + 1,
    updatedAt: new Date().toISOString(),
  };
  atomicWritePlatformFile(projectDir, ledgerFile, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export class ImageJobLedger {
  listJobs(
    projectDir: string,
    projectId: string,
    filter?: { status?: ImageJobStatus; limit?: number },
  ): ImageJobRecord[] {
    const ledger = readLedgerUnlocked(projectDir, projectId);
    const filtered = filter?.status
      ? ledger.jobs.filter((job) => job.status === filter.status)
      : ledger.jobs;
    const sorted = [...filtered].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return filter?.limit ? sorted.slice(0, filter.limit) : sorted;
  }

  getJob(projectDir: string, projectId: string, jobId: string): ImageJobRecord | undefined {
    const ledger = readLedgerUnlocked(projectDir, projectId);
    return ledger.jobs.find((job) => job.jobId === jobId);
  }

  findCompletedByCacheKey(
    projectDir: string,
    projectId: string,
    cacheKey: string,
  ): ImageJobRecord | undefined {
    const ledger = readLedgerUnlocked(projectDir, projectId);
    const candidates = ledger.jobs
      .filter((job) => job.status === "completed" && job.cacheKey === cacheKey && job.assetId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    for (const candidate of candidates) {
      if (!candidate.outputPath) continue;
      const stat = fs.lstatSync(candidate.outputPath, { throwIfNoEntry: false });
      if (!stat?.isFile()) continue;
      if (candidate.outputSha256) {
        try {
          if (sha256FileStream(candidate.outputPath).sha256 !== candidate.outputSha256) continue;
        } catch {
          continue;
        }
      }
      return candidate;
    }
    return undefined;
  }

  createJob(
    projectDir: string,
    input: Omit<ImageJobRecord, "jobId" | "createdAt" | "updatedAt"> & { jobId?: string },
  ): ImageJobRecord {
    const now = new Date().toISOString();
    const record = ImageJobRecordSchema.parse({
      ...input,
      jobId: input.jobId ?? platformShortId("imgjob"),
      createdAt: now,
      updatedAt: now,
    });
    withLedgerLock(projectDir, () => {
      const ledger = readLedgerUnlocked(projectDir, record.projectId);
      ledger.jobs.push(record);
      writeLedgerUnlocked(projectDir, ledger);
    });
    return record;
  }

  updateJob(
    projectDir: string,
    projectId: string,
    jobId: string,
    patch: Partial<Omit<ImageJobRecord, "jobId" | "projectId" | "createdAt">>,
  ): ImageJobRecord {
    return withLedgerLock(projectDir, () => {
      const ledger = readLedgerUnlocked(projectDir, projectId);
      const idx = ledger.jobs.findIndex((job) => job.jobId === jobId);
      if (idx === -1) throw new Error(`Unknown image job: ${jobId}`);
      const current = ledger.jobs[idx]!;
      // Protect cancelled terminal state from stale completion overwrites.
      if (current.status === "cancelled" && patch.status && patch.status !== "cancelled") {
        return current;
      }
      const now = new Date().toISOString();
      const updated = ImageJobRecordSchema.parse({
        ...current,
        ...patch,
        updatedAt: now,
        ...(patch.status === "completed" && !patch.completedAt ? { completedAt: now } : {}),
      });
      ledger.jobs[idx] = updated;
      writeLedgerUnlocked(projectDir, ledger);
      return updated;
    });
  }

  cancelJob(projectDir: string, projectId: string, jobId: string, reason?: string): ImageJobRecord {
    return withLedgerLock(projectDir, () => {
      const ledger = readLedgerUnlocked(projectDir, projectId);
      const idx = ledger.jobs.findIndex((job) => job.jobId === jobId);
      if (idx === -1) throw new Error(`Unknown image job: ${jobId}`);
      const current = ledger.jobs[idx]!;
      if (current.status === "completed" || current.status === "failed") {
        return current;
      }
      const updated = ImageJobRecordSchema.parse({
        ...current,
        status: "cancelled",
        error: reason ?? "Cancelled by caller",
        updatedAt: new Date().toISOString(),
      });
      ledger.jobs[idx] = updated;
      writeLedgerUnlocked(projectDir, ledger);
      return updated;
    });
  }

  reconcileDelegatedImport(
    projectDir: string,
    projectId: string,
    input: {
      promptHash?: string;
      jobId?: string;
      assetId: string;
      outputPath: string;
      sha256: string;
    },
  ): ImageJobRecord | undefined {
    if (!input.promptHash && !input.jobId) return undefined;
    return withLedgerLock(projectDir, () => {
      const ledger = readLedgerUnlocked(projectDir, projectId);
      const idx = ledger.jobs.findIndex((job) => {
        if (job.status !== "delegated_pending") return false;
        if (input.jobId) return job.jobId === input.jobId;
        return Boolean(input.promptHash && job.promptHash === input.promptHash);
      });
      if (idx === -1) return undefined;
      const now = new Date().toISOString();
      const updated = ImageJobRecordSchema.parse({
        ...ledger.jobs[idx]!,
        status: "completed",
        assetId: input.assetId,
        outputPath: input.outputPath,
        outputSha256: input.sha256,
        updatedAt: now,
        completedAt: now,
      });
      ledger.jobs[idx] = updated;
      writeLedgerUnlocked(projectDir, ledger);
      return updated;
    });
  }
}

export class ImageDefaultsStore {
  private readonly filePath: string;

  constructor(private readonly dataRoot: string) {
    this.filePath = resolveContainedPlatformPath(dataRoot, "image-defaults.json");
  }

  read(): ImageDefaultsRecord | undefined {
    if (!fs.lstatSync(this.filePath, { throwIfNoEntry: false })?.isFile()) return undefined;
    try {
      return ImageDefaultsRecordSchema.parse(JSON.parse(fs.readFileSync(this.filePath, "utf8")));
    } catch {
      return undefined;
    }
  }

  write(
    patch: Partial<Omit<ImageDefaultsRecord, "schemaVersion" | "updatedAt">>,
  ): ImageDefaultsRecord {
    const prev = this.read();
    const next = ImageDefaultsRecordSchema.parse({
      schemaVersion: 1,
      providerId: patch.providerId ?? prev?.providerId,
      model: patch.model ?? prev?.model,
      width: patch.width ?? prev?.width,
      height: patch.height ?? prev?.height,
      fitMode: patch.fitMode ?? prev?.fitMode,
      updatedAt: new Date().toISOString(),
    });
    fs.mkdirSync(this.dataRoot, { recursive: true });
    atomicWritePlatformFile(this.dataRoot, this.filePath, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  }
}
