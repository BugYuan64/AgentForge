import { createHash } from "node:crypto";
import fs from "node:fs";
import { z } from "zod";
import { EntityIdSchema, Sha256Schema } from "../../../platform/contracts/ids.js";
import {
  type ImageGenerationStage,
  ImageGenerationStageSchema,
  type ImageQuality,
  type ImageResolutionTier,
} from "../../../platform/contracts/pluginRegistry.js";
import { platformShortId, sha256FileStream } from "../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../platform/core/paths.js";
import {
  ImageAppliedReferenceSchema,
  ImageDroppedReferenceSchema,
  withWriteLock,
  withWriteLockAsync,
} from "./imageWorkspace.js";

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
  draftWidth: z.number().int().positive().max(16384).optional(),
  draftHeight: z.number().int().positive().max(16384).optional(),
  finalWidth: z.number().int().positive().max(16384).optional(),
  finalHeight: z.number().int().positive().max(16384).optional(),
  lastStage: ImageGenerationStageSchema.optional(),
  fitMode: z.enum(["preserve", "exact_resize", "exact_crop"]).optional(),
  updatedAt: z.string(),
});
export type ImageDefaultsRecord = z.infer<typeof ImageDefaultsRecordSchema>;

const ImageDefaultsFileSchema = ImageDefaultsRecordSchema.partial({ updatedAt: true }).extend({
  projects: z.record(z.string(), ImageDefaultsRecordSchema).optional(),
});
type ImageDefaultsFile = z.infer<typeof ImageDefaultsFileSchema>;

function selectImageDefaults(
  file: ImageDefaultsFile | undefined,
  projectId?: string,
): ImageDefaultsRecord | undefined {
  if (!file) return undefined;
  if (projectId === undefined) return ImageDefaultsRecordSchema.safeParse(file).data;
  return file.projects && Object.hasOwn(file.projects, projectId)
    ? file.projects[projectId]
    : undefined;
}

export function computeImageCacheKey(input: {
  prompt: string;
  negativePrompt?: string;
  width: number;
  height: number;
  stage?: ImageGenerationStage;
  resolutionTier?: ImageResolutionTier;
  quality?: ImageQuality;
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
        stage: input.stage,
        resolutionTier: input.resolutionTier,
        quality: input.quality,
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
  return withLockFile(jobsDir, lockFile, run);
}

function withLockFile<T>(dir: string, lockFile: string, run: () => T): T {
  return withWriteLock(dir, lockFile, run);
}

export function withLockFileAsync<T>(
  dir: string,
  lockFile: string,
  run: () => Promise<T> | T,
): Promise<T> {
  return withWriteLockAsync(dir, lockFile, run);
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
      const matches = ledger.jobs.filter((job) => {
        if (job.status !== "delegated_pending") return false;
        if (input.jobId) return job.jobId === input.jobId;
        return job.promptHash === input.promptHash;
      });
      if (!input.jobId && matches.length > 1) {
        const jobIds = matches.map((job) => job.jobId).join(", ");
        throw new Error(
          `Ambiguous delegated image import matches jobs ${jobIds}. Pass jobId explicitly.`,
        );
      }
      const job = matches[0];
      if (!job) return undefined;
      const now = new Date().toISOString();
      const updated = ImageJobRecordSchema.parse({
        ...job,
        status: "completed",
        assetId: input.assetId,
        outputPath: input.outputPath,
        outputSha256: input.sha256,
        updatedAt: now,
        completedAt: now,
      });
      ledger.jobs[ledger.jobs.indexOf(job)] = updated;
      writeLedgerUnlocked(projectDir, ledger);
      return updated;
    });
  }
}

export class ImageDefaultsStore {
  private readonly filePath: string;
  private readonly lockPath: string;

  constructor(private readonly dataRoot: string) {
    this.filePath = resolveContainedPlatformPath(dataRoot, "image-defaults.json");
    this.lockPath = resolveContainedPlatformPath(dataRoot, ".image-defaults.lock");
  }

  private readFile(): ImageDefaultsFile | undefined {
    if (!fs.lstatSync(this.filePath, { throwIfNoEntry: false })?.isFile()) return undefined;
    try {
      return ImageDefaultsFileSchema.parse(JSON.parse(fs.readFileSync(this.filePath, "utf8")));
    } catch {
      return undefined;
    }
  }

  read(projectId?: string): ImageDefaultsRecord | undefined {
    return selectImageDefaults(this.readFile(), projectId);
  }

  write(
    patch: Partial<Omit<ImageDefaultsRecord, "schemaVersion" | "updatedAt">>,
    options?: { stage?: ImageGenerationStage; allowDowngradeDefault?: boolean; projectId?: string },
  ): ImageDefaultsRecord {
    return withLockFile(this.dataRoot, this.lockPath, () => {
      const file = this.readFile();
      const projectId = options?.projectId;
      const prev = selectImageDefaults(file, projectId);
      const stage = options?.stage ?? "final";
      const next = ImageDefaultsRecordSchema.parse({
        ...prev,
        schemaVersion: 1,
        providerId: patch.providerId ?? prev?.providerId,
        model: patch.model ?? prev?.model,
        fitMode: patch.fitMode ?? prev?.fitMode,
        lastStage: stage,
        updatedAt: new Date().toISOString(),
        ...(stage === "draft"
          ? {
              draftWidth: patch.draftWidth ?? patch.width ?? prev?.draftWidth,
              draftHeight: patch.draftHeight ?? patch.height ?? prev?.draftHeight,
            }
          : finalDefaultDimensions(prev, patch, options?.allowDowngradeDefault === true)),
      });
      const updatedFile: ImageDefaultsFile =
        projectId === undefined
          ? { ...next, projects: file?.projects }
          : { ...file, schemaVersion: 1, projects: { ...file?.projects, [projectId]: next } };
      atomicWritePlatformFile(
        this.dataRoot,
        this.filePath,
        `${JSON.stringify(updatedFile, null, 2)}\n`,
      );
      return next;
    });
  }
}

function finalDefaultDimensions(
  prev: ImageDefaultsRecord | undefined,
  patch: Partial<ImageDefaultsRecord>,
  allowDowngrade: boolean,
): Partial<ImageDefaultsRecord> {
  const previousWidth = prev?.finalWidth ?? prev?.width;
  const previousHeight = prev?.finalHeight ?? prev?.height;
  const width = patch.finalWidth ?? patch.width ?? previousWidth;
  const height = patch.finalHeight ?? patch.height ?? previousHeight;
  if (
    !allowDowngrade &&
    previousWidth !== undefined &&
    previousHeight !== undefined &&
    width !== undefined &&
    height !== undefined &&
    width * height < previousWidth * previousHeight
  ) {
    return {};
  }
  return { width, height, finalWidth: width, finalHeight: height };
}
