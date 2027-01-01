import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { sleepSyncMs, withPidFileLock } from "../../../../platform/core/fileLock.js";
import { sha256CanonicalJson, sha256FileStream } from "../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";

export const GameJobKindSchema = z.enum([
  "headless_check",
  "playtest_verify",
  "visual_capture",
  "capture_sheet",
  "export_release",
  "export_debug",
  "batch_check",
]);
export type GameJobKind = z.infer<typeof GameJobKindSchema>;

export const GameJobStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
  "unavailable",
]);
export type GameJobStatus = z.infer<typeof GameJobStatusSchema>;

export const GameSliceVerdictSchema = z.enum(["pending", "approved", "rejected"]);
export type GameSliceVerdict = z.infer<typeof GameSliceVerdictSchema>;

export const GameArtifactDigestSchema = z.object({
  relativePath: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  bytes: z.number().int().nonnegative(),
  kind: z.string().min(1),
});
export type GameArtifactDigest = z.infer<typeof GameArtifactDigestSchema>;

export const GameJobRecordSchema = z.object({
  jobId: z.string().min(1),
  kind: GameJobKindSchema,
  status: GameJobStatusSchema,
  cacheKey: z.string().regex(/^[a-f0-9]{64}$/i),
  workspaceRevision: z.number().int().positive(),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/i),
  engineId: z.string().min(1),
  engineVersion: z.string().optional(),
  scene: z.string().optional(),
  testScript: z.string().optional(),
  preset: z.string().optional(),
  targetPath: z.string().optional(),
  artifacts: z.array(GameArtifactDigestSchema).default([]),
  errorCode: z.string().optional(),
  error: z.string().optional(),
  summary: z.string().optional(),
  sliceVerdict: GameSliceVerdictSchema.optional(),
  sliceVerdictNotes: z.string().optional(),
  sliceVerdictAt: z.string().optional(),
  sliceVerdictBy: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type GameJobRecord = z.infer<typeof GameJobRecordSchema>;

export const GameJobLedgerDataSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  revision: z.number().int().nonnegative().default(0),
  updatedAt: z.string(),
  jobs: z.record(z.string(), GameJobRecordSchema).default({}),
});
export type GameJobLedgerData = z.infer<typeof GameJobLedgerDataSchema>;

export const VerifiedSliceReceiptSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  sliceKey: z.string().min(1),
  jobId: z.string().min(1),
  workspaceRevision: z.number().int().positive(),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/i),
  headlessPassed: z.boolean(),
  captureVerdict: z.enum(["passed", "failed", "unavailable"]),
  capturePaths: z.array(z.string()).default([]),
  captureSha256Map: z.record(z.string(), z.string()).default({}),
  contactSheetPath: z.string().optional(),
  contactSheetSha256: z.string().optional(),
  visualReviewId: z.string().optional(),
  visualReviewVerdict: z.enum(["approve", "revise", "needs_brain_visual_review"]).optional(),
  verdict: GameSliceVerdictSchema,
  notes: z.string().optional(),
  approvedAt: z.string().optional(),
  approvedBy: z.string().optional(),
  unverifiedItems: z.array(z.string()).default([]),
  updatedAt: z.string(),
});
export type VerifiedSliceReceipt = z.infer<typeof VerifiedSliceReceiptSchema>;

const CONTENT_HASH_EXCLUDED_DIRS = new Set([
  ".godot",
  ".vc-game",
  ".git",
  "node_modules",
  "exports",
  "dist",
  "reports",
]);

function writeFileWithRetry(rootDir: string, targetPath: string, content: string): void {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      atomicWritePlatformFile(rootDir, targetPath, content);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt < maxAttempts && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
        sleepSyncMs(20 * attempt);
        continue;
      }
      throw err;
    }
  }
}

export function resolveGameStateDir(projectRoot: string): string {
  return path.join(path.resolve(projectRoot), ".vc-game");
}

export function computeGameJobCacheKey(input: {
  kind: GameJobKind;
  workspaceRevision: number;
  contentHash: string;
  engineId: string;
  engineVersion?: string;
  scene?: string;
  testScriptHash?: string;
  preset?: string;
  headlessOnly?: boolean;
  exportDebug?: boolean;
  mode?: string;
}): string {
  return sha256CanonicalJson({
    kind: input.kind,
    workspaceRevision: input.workspaceRevision,
    contentHash: input.contentHash,
    engineId: input.engineId,
    engineVersion: input.engineVersion ?? null,
    scene: input.scene ?? null,
    testScriptHash: input.testScriptHash ?? null,
    preset: input.preset ?? null,
    headlessOnly: input.headlessOnly ?? false,
    exportDebug: input.exportDebug ?? false,
    mode: input.mode ?? null,
  });
}

export function computeGameWorkspaceContentHash(projectRoot: string): string {
  const resolvedRoot = fs.existsSync(projectRoot)
    ? fs.realpathSync(projectRoot)
    : path.resolve(projectRoot);
  const files: string[] = [];

  const walk = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`Symlink rejected while hashing game workspace: '${fullPath}'`);
      }
      if (stat.isDirectory()) {
        if (CONTENT_HASH_EXCLUDED_DIRS.has(entry.name)) continue;
        walk(fullPath);
        continue;
      }
      if (stat.isFile() && !entry.name.endsWith(".tmp")) {
        files.push(fullPath);
      }
    }
  };

  if (fs.existsSync(resolvedRoot)) {
    walk(resolvedRoot);
  }
  const hash = createHash("sha256");
  for (const fullPath of files) {
    const rel = path.relative(resolvedRoot, fullPath).split(path.sep).join("/");
    const digest = sha256FileStream(fullPath);
    hash.update(`${rel}\0${digest.size}\0${digest.sha256}\n`);
  }
  return hash.digest("hex");
}

export class GameJobLedger {
  readonly stateDir: string;
  readonly ledgerPath: string;
  readonly lockPath: string;
  readonly receiptPath: string;

  constructor(stateDir: string) {
    this.stateDir = path.resolve(stateDir);
    this.ledgerPath = path.join(this.stateDir, "jobs.json");
    this.lockPath = path.join(this.stateDir, ".jobs.lock");
    this.receiptPath = path.join(this.stateDir, "receipts", "latest-verified-slice.json");
  }

  private withLock<T>(fn: () => T): T {
    return withPidFileLock(this.lockPath, fn, {
      timeoutMs: 5_000,
      staleMs: 30_000,
      label: "game job ledger",
    });
  }

  private readUnlocked(): GameJobLedgerData {
    if (!fs.existsSync(this.ledgerPath)) {
      return {
        schemaVersion: 1,
        revision: 0,
        updatedAt: new Date().toISOString(),
        jobs: {},
      };
    }
    return GameJobLedgerDataSchema.parse(JSON.parse(fs.readFileSync(this.ledgerPath, "utf8")));
  }

  private writeUnlocked(data: GameJobLedgerData, expectedRevision?: number): GameJobLedgerData {
    if (expectedRevision !== undefined && data.revision !== expectedRevision) {
      throw new Error(
        `Game job ledger revision conflict: expected ${expectedRevision}, actual ${data.revision}.`,
      );
    }
    const next: GameJobLedgerData = {
      schemaVersion: 1,
      revision: data.revision + 1,
      updatedAt: new Date().toISOString(),
      jobs: data.jobs,
    };
    writeFileWithRetry(this.stateDir, this.ledgerPath, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  }

  read(): GameJobLedgerData {
    return this.readUnlocked();
  }

  list(filter?: { kind?: GameJobKind; status?: GameJobStatus }): GameJobRecord[] {
    return Object.values(this.readUnlocked().jobs)
      .filter(
        (job) =>
          (!filter?.kind || job.kind === filter.kind) &&
          (!filter?.status || job.status === filter.status),
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(jobId: string): GameJobRecord | undefined {
    return this.readUnlocked().jobs[jobId];
  }

  findCachedCompleted(
    cacheKey: string,
    options: { requireArtifactsExist?: boolean; artifactBaseDir?: string } = {},
  ): GameJobRecord | undefined {
    const matches = this.list({ status: "completed" }).filter((job) => job.cacheKey === cacheKey);
    for (const job of matches) {
      if (options.requireArtifactsExist) {
        const base = options.artifactBaseDir ?? this.stateDir;
        const ok = job.artifacts.every((art) => {
          const abs = path.isAbsolute(art.relativePath)
            ? art.relativePath
            : path.resolve(base, art.relativePath);
          if (!fs.statSync(abs, { throwIfNoEntry: false })?.isFile()) return false;
          return sha256FileStream(abs).sha256.toLowerCase() === art.sha256.toLowerCase();
        });
        if (!ok) continue;
      }
      return job;
    }
    return undefined;
  }

  upsert(record: GameJobRecord, expectedRevision?: number): GameJobRecord {
    const parsed = GameJobRecordSchema.parse(record);
    return this.withLock(() => {
      const data = this.readUnlocked();
      const baseRevision = data.revision;
      if (expectedRevision !== undefined && baseRevision !== expectedRevision) {
        throw new Error(
          `Game job ledger revision conflict: expected ${expectedRevision}, actual ${baseRevision}.`,
        );
      }
      data.jobs[parsed.jobId] = parsed;
      this.writeUnlocked(data, baseRevision);
      return parsed;
    });
  }

  updateStatus(
    jobId: string,
    patch: Partial<Omit<GameJobRecord, "jobId" | "createdAt">>,
  ): { job: GameJobRecord; skippedBecauseCancelled: boolean } {
    return this.withLock(() => {
      const data = this.readUnlocked();
      const existing = data.jobs[jobId];
      if (!existing) throw new Error(`Game job '${jobId}' not found.`);
      if (existing.status === "cancelled") {
        return { job: existing, skippedBecauseCancelled: true };
      }
      const next = GameJobRecordSchema.parse({
        ...existing,
        ...patch,
        jobId: existing.jobId,
        createdAt: existing.createdAt,
        updatedAt: new Date().toISOString(),
      });
      data.jobs[jobId] = next;
      this.writeUnlocked(data, data.revision);
      return { job: next, skippedBecauseCancelled: false };
    });
  }

  markCancelled(jobId: string, note?: string): GameJobRecord {
    return this.withLock(() => {
      const data = this.readUnlocked();
      const existing = data.jobs[jobId];
      if (!existing) throw new Error(`Game job '${jobId}' not found.`);
      const next = GameJobRecordSchema.parse({
        ...existing,
        status: "cancelled",
        errorCode: "CANCELLED",
        error: note ?? existing.error ?? "Cancelled by caller.",
        updatedAt: new Date().toISOString(),
      });
      data.jobs[jobId] = next;
      this.writeUnlocked(data, data.revision);
      return next;
    });
  }

  reconcileStaleRunningJobs(options: { staleAfterMs?: number } = {}): GameJobRecord[] {
    const staleAfterMs = options.staleAfterMs ?? 15 * 60_000;
    return this.withLock(() => {
      const data = this.readUnlocked();
      const updated: GameJobRecord[] = [];
      const now = Date.now();
      for (const job of Object.values(data.jobs)) {
        if (job.status !== "running") continue;
        const ageMs = now - Date.parse(job.updatedAt);
        if (!Number.isFinite(ageMs) || ageMs < staleAfterMs) continue;
        const next = GameJobRecordSchema.parse({
          ...job,
          status: "failed",
          errorCode: "STALE_INTERRUPTED",
          error: `Reconciled stale running job after ${Math.round(ageMs / 1000)}s.`,
          updatedAt: new Date().toISOString(),
        });
        data.jobs[job.jobId] = next;
        updated.push(next);
      }
      if (updated.length > 0) {
        this.writeUnlocked(data, data.revision);
      }
      return updated;
    });
  }

  approveSlice(input: {
    jobId: string;
    verdict: "approved" | "rejected";
    expectedContentHash: string;
    expectedSha256Map?: Record<string, string>;
    artifactBaseDir?: string;
    notes?: string;
    approvedBy?: string;
    headlessPassed?: boolean;
    allowVisualUnverified?: boolean;
    visualReviewId?: string;
    visualReviewVerdict?: "approve" | "revise" | "needs_brain_visual_review";
    verifyReviewExists?: (reviewId: string) => { exists: boolean; verdict?: string };
    qcEffectiveState?: "passed" | "failed" | "stale";
    latestHeadlessPassed?: boolean;
  }): { job: GameJobRecord; receipt: VerifiedSliceReceipt } {
    if (input.verdict !== "approved" && input.verdict !== "rejected") {
      throw new Error(
        "approveSlice requires an explicit verdict of 'approved' or 'rejected' (never omitted).",
      );
    }
    return this.withLock(() => {
      const data = this.readUnlocked();
      const existing = data.jobs[input.jobId];
      if (!existing) throw new Error(`Game job '${input.jobId}' not found.`);
      if (existing.contentHash.toLowerCase() !== input.expectedContentHash.toLowerCase()) {
        throw new Error(
          `Slice approval contentHash mismatch for job '${input.jobId}' (expected ${input.expectedContentHash.slice(0, 12)}, recorded ${existing.contentHash.slice(0, 12)}).`,
        );
      }

      const baseDir = input.artifactBaseDir ?? this.stateDir;
      const capturePaths: string[] = [];
      const captureSha256Map: Record<string, string> = {};
      for (const art of existing.artifacts) {
        const abs = path.isAbsolute(art.relativePath)
          ? art.relativePath
          : resolveContainedPlatformPath(baseDir, art.relativePath);
        if (!fs.statSync(abs, { throwIfNoEntry: false })?.isFile()) {
          throw new Error(`Recorded artifact '${art.relativePath}' is missing for slice approval.`);
        }
        const liveSha = sha256FileStream(abs).sha256;
        if (liveSha.toLowerCase() !== art.sha256.toLowerCase()) {
          throw new Error(
            `Artifact SHA-256 tamper detected for '${art.relativePath}' (expected ${art.sha256.slice(0, 12)}, live ${liveSha.slice(0, 12)}).`,
          );
        }
        const expectedFromCaller =
          input.expectedSha256Map?.[art.relativePath] ??
          input.expectedSha256Map?.[path.basename(art.relativePath)];
        if (expectedFromCaller && expectedFromCaller.toLowerCase() !== liveSha.toLowerCase()) {
          throw new Error(`Artifact SHA-256 mismatch vs caller digest for '${art.relativePath}'.`);
        }
        if (art.kind === "image" || /\.png$/i.test(art.relativePath)) {
          capturePaths.push(abs);
          captureSha256Map[path.basename(art.relativePath)] = liveSha;
        }
      }
      if (input.expectedSha256Map) {
        for (const [key, expected] of Object.entries(input.expectedSha256Map)) {
          const matched =
            captureSha256Map[key] ??
            existing.artifacts.find(
              (a) => a.relativePath === key || path.basename(a.relativePath) === key,
            )?.sha256;
          if (!matched || matched.toLowerCase() !== expected.toLowerCase()) {
            throw new Error(
              `Expected artifact digest key '${key}' not verified on job '${input.jobId}'.`,
            );
          }
        }
      }

      let reviewVerdict = input.visualReviewVerdict;
      if (input.verdict === "approved") {
        if (input.qcEffectiveState === "failed") {
          throw new Error("Cannot approve slice while game_qc is failed.");
        }
        if (input.latestHeadlessPassed === false) {
          throw new Error(
            "Cannot approve slice while current headless_check/playtest_verify is failed.",
          );
        }
        if (existing.kind === "headless_check" && input.allowVisualUnverified !== true) {
          throw new Error(
            "Headless-only slice approval requires allowVisualUnverified: true. A visual_capture or playtest_verify job can provide visual evidence.",
          );
        }
        if (input.visualReviewId && input.verifyReviewExists) {
          const review = input.verifyReviewExists(input.visualReviewId);
          if (!review.exists)
            throw new Error(`Recorded visual review '${input.visualReviewId}' was not found.`);
          if (review.verdict === "revise")
            throw new Error(
              "Cannot approve slice while the recorded visual review verdict is 'revise'.",
            );
          if (review.verdict === "approve" || review.verdict === "needs_brain_visual_review")
            reviewVerdict = review.verdict;
        }
        const visualOk = existing.status === "completed";
        const allowedUnverified =
          existing.status === "unavailable" && input.allowVisualUnverified === true;
        if (!visualOk && !allowedUnverified) {
          throw new Error(
            `Cannot approve slice from job '${input.jobId}' with status '${existing.status}' (pass allowVisualUnverified=true only for explicit headless-only approval).`,
          );
        }
      }

      const now = new Date().toISOString();
      const updatedJob = GameJobRecordSchema.parse({
        ...existing,
        sliceVerdict: input.verdict,
        sliceVerdictNotes: input.notes,
        sliceVerdictAt: now,
        sliceVerdictBy: input.approvedBy,
        updatedAt: now,
      });
      data.jobs[input.jobId] = updatedJob;
      this.writeUnlocked(data, data.revision);

      const captureVerdict: VerifiedSliceReceipt["captureVerdict"] =
        existing.status === "completed" && capturePaths.length > 0
          ? "passed"
          : existing.status === "unavailable"
            ? "unavailable"
            : existing.kind === "headless_check" && capturePaths.length === 0
              ? "unavailable"
              : "failed";
      const unverifiedItems: string[] = [];
      if (captureVerdict !== "passed") {
        unverifiedItems.push("Graphical visual verification unavailable");
      }
      if (!input.visualReviewId) {
        unverifiedItems.push("Multimodal visual review not recorded");
      }

      const contactSheetEntry = capturePaths.find((p) =>
        path.basename(p).includes("contact-sheet"),
      );
      const receipt = VerifiedSliceReceiptSchema.parse({
        schemaVersion: 1,
        sliceKey: `${existing.workspaceRevision}:${existing.contentHash.slice(0, 12)}`,
        jobId: existing.jobId,
        workspaceRevision: existing.workspaceRevision,
        contentHash: existing.contentHash,
        headlessPassed:
          input.headlessPassed ??
          input.latestHeadlessPassed ??
          ((existing.kind === "headless_check" || existing.kind === "playtest_verify") &&
            existing.status === "completed"),
        captureVerdict,
        capturePaths,
        captureSha256Map,
        ...(contactSheetEntry
          ? {
              contactSheetPath: contactSheetEntry,
              contactSheetSha256: captureSha256Map[path.basename(contactSheetEntry)],
            }
          : {}),
        ...(input.visualReviewId ? { visualReviewId: input.visualReviewId } : {}),
        ...(reviewVerdict ? { visualReviewVerdict: reviewVerdict } : {}),
        verdict: input.verdict,
        ...(input.notes ? { notes: input.notes } : {}),
        ...(input.verdict === "approved" ? { approvedAt: now, approvedBy: input.approvedBy } : {}),
        unverifiedItems,
        updatedAt: now,
      });
      writeFileWithRetry(this.stateDir, this.receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
      return { job: updatedJob, receipt };
    });
  }

  readSliceReceipt(): VerifiedSliceReceipt | undefined {
    if (!fs.existsSync(this.receiptPath)) return undefined;
    return VerifiedSliceReceiptSchema.parse(JSON.parse(fs.readFileSync(this.receiptPath, "utf8")));
  }

  writeSliceReceipt(receipt: VerifiedSliceReceipt): string {
    const parsed = VerifiedSliceReceiptSchema.parse(receipt);
    writeFileWithRetry(this.stateDir, this.receiptPath, `${JSON.stringify(parsed, null, 2)}\n`);
    return this.receiptPath;
  }

  assertCanExport(input: {
    expectedContentHash: string;
    requireVisualVerified?: boolean;
    allowUnverifiedSlice?: boolean;
  }): VerifiedSliceReceipt | undefined {
    if (input.allowUnverifiedSlice === true) {
      return this.readSliceReceipt();
    }
    const receipt = this.readSliceReceipt();
    if (!receipt) {
      throw new Error(
        "Export blocked: no verified slice receipt found. Run headless_check/visual_capture and approve_slice first, or pass allowUnverifiedSlice=true explicitly.",
      );
    }
    if (receipt.verdict !== "approved") {
      throw new Error(
        `Export blocked: slice receipt verdict is '${receipt.verdict}' (must be 'approved').`,
      );
    }
    if (receipt.contentHash.toLowerCase() !== input.expectedContentHash.toLowerCase()) {
      throw new Error(
        `Export blocked: slice receipt contentHash (${receipt.contentHash.slice(0, 12)}) is stale vs live workspace (${input.expectedContentHash.slice(0, 12)}).`,
      );
    }
    if (input.requireVisualVerified && receipt.captureVerdict !== "passed") {
      throw new Error(
        `Export blocked: visual verification is '${receipt.captureVerdict}' (required 'passed').`,
      );
    }
    return receipt;
  }
}
