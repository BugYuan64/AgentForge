import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  DiffusionDefaultsStoreSchema,
  type DiffusionDefaultsWritebackResult,
  type DiffusionFieldMeta,
  DiffusionFieldMetaSchema,
  type DiffusionReusableParams,
  DiffusionReusableParamsSchema,
  type DiffusionStage,
  FORBIDDEN_DIFFUSION_DEFAULT_KEYS,
  VideoProviderLastUsedEntrySchema,
} from "../contracts/diffusionDefaults.js";
import { platformShortId } from "../core/hash.js";
import { assertNoPlaintextSecrets } from "./registryKernel.js";

export const DEFAULT_DIFFUSION_DEFAULTS_FILENAME = "diffusion-defaults.json";

// Keep provenance in the store without changing the shared defaults contract.
const diffusionDefaultsFieldMetaSchema = DiffusionFieldMetaSchema.extend({
  sourceProjectId: z.string().optional(),
  sourceJobId: z.string().optional(),
});
export type DiffusionDefaultsFieldMeta = z.infer<typeof diffusionDefaultsFieldMetaSchema>;

const videoProviderLastUsedEntrySchema = VideoProviderLastUsedEntrySchema.extend({
  fieldMeta: z.record(z.string(), diffusionDefaultsFieldMetaSchema).default({}),
});
type VideoProviderLastUsedEntry = z.infer<typeof videoProviderLastUsedEntrySchema>;

const diffusionDefaultsStoreSchema = DiffusionDefaultsStoreSchema.extend({
  activeVideoProviderMeta: diffusionDefaultsFieldMetaSchema.optional(),
  videoProviders: z.record(z.string(), videoProviderLastUsedEntrySchema).default({}),
});
type DiffusionDefaultsStoreData = z.infer<typeof diffusionDefaultsStoreSchema>;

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

export function resolveDiffusionDefaultsPath(dataRoot: string, explicitPath?: string): string {
  if (explicitPath?.trim()) return path.resolve(explicitPath.trim());
  return path.join(path.resolve(dataRoot), DEFAULT_DIFFUSION_DEFAULTS_FILENAME);
}

export function resolveProjectDiffusionDefaultsPath(projectDir: string): string {
  return path.resolve(projectDir, "diffusion", "defaults.json");
}

function emptyStore(): DiffusionDefaultsStoreData {
  return {
    schemaVersion: 1,
    revision: 0,
    videoProviders: {},
    imageProviders: {},
    updatedAt: new Date(0).toISOString(),
  };
}

function shouldReplaceField(
  existing: DiffusionFieldMeta | undefined,
  submittedAtMs: number,
  jobId: string,
): boolean {
  if (!existing) return true;
  if (submittedAtMs > existing.submittedAtMs) return true;
  if (submittedAtMs < existing.submittedAtMs) return false;
  return jobId >= existing.jobId;
}

function assertNoForbiddenKeys(raw: Record<string, unknown>, label: string): void {
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_DIFFUSION_DEFAULT_KEYS.has(key)) {
      throw new Error(
        `Refusing to persist forbidden field '${key}' into diffusion defaults (${label}).`,
      );
    }
  }
}

const RESOLUTION_RANK: Record<string, number> = {
  "360p": 360,
  "480p": 480,
  "540p": 540,
  "720p": 720,
  "1080p": 1080,
  "2k": 1440,
  "1440p": 1440,
  "4k": 2160,
  "2160p": 2160,
};

function resolutionRank(res: string | undefined): number {
  if (!res) return 0;
  return RESOLUTION_RANK[res.trim().toLowerCase()] ?? 0;
}

export interface RecordVideoDiffusionLastUsedOptions {
  filePath: string;
  jobId: string;
  sourceProjectId?: string;
  sourceJobId?: string;
  providerId: string;
  stage: DiffusionStage;
  submittedAtMs: number;
  patch: DiffusionReusableParams;
  isDraftToFinal?: boolean;
  persistSeed?: boolean;
  persistDurationDefault?: boolean;
  skipActiveProviderUpdate?: boolean;
  allowDowngradeDefault?: boolean;
  /** Minimum resolution floor for persisting `finalResolution` (typically the provider's highest supported resolution, e.g. "1080p" / "4k"). */
  minFinalResolution?: string;
  timeoutMs?: number;
  staleMs?: number;
}

/**
 * Concurrency-safe, gitignored runtime defaults store for diffusion providers.
 *
 * Uses cross-process exclusive lock creation (`wx`), PID liveness stale recovery,
 * token-checked unlock, and Windows rename retries. Provider history is stored separately from
 * `resources/registry/agentforge.resources.local.json` and its Option B approval rules.
 */
export class DiffusionDefaultsStore {
  readonly filePath: string;
  private readonly lockPath: string;

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    const dir = path.dirname(this.filePath);
    const base = path.basename(this.filePath, path.extname(this.filePath));
    this.lockPath = path.join(dir, `.${base}.lock`);
  }

  private withLock<T>(fn: () => T, timeoutMs = 10_000, staleMs = 30_000): T {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const deadline = Date.now() + timeoutMs;
    const token = `${process.pid}-${platformShortId("dflk")}`;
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
          if (!stat) continue;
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
            `Timed out after ${timeoutMs}ms waiting for diffusion defaults lock at '${this.lockPath}'.`,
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
        // Lock already removed or reclaimed after expiry.
      }
    }
  }

  read(): DiffusionDefaultsStoreData {
    if (!fs.statSync(this.filePath, { throwIfNoEntry: false })?.isFile()) {
      return emptyStore();
    }
    const raw: unknown = JSON.parse(fs.readFileSync(this.filePath, "utf8").replace(/^\uFEFF/, ""));
    return diffusionDefaultsStoreSchema.parse(raw);
  }

  private writeAtomicUnlocked(data: DiffusionDefaultsStoreData): DiffusionDefaultsStoreData {
    assertNoPlaintextSecrets(data, "diffusionDefaults");
    const validated = diffusionDefaultsStoreSchema.parse({
      ...data,
      updatedAt: new Date().toISOString(),
    });
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmpPath = path.join(path.dirname(this.filePath), `.${platformShortId("df")}.tmp`);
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

  recordObservedServerIgnoredFirstFrame(providerId: string, ignored: boolean): void {
    const id = providerId.trim();
    if (!id) {
      throw new Error("providerId is required when recording a first-frame observation.");
    }
    this.withLock(() => {
      const current = this.read();
      const now = new Date().toISOString();
      const existingEntry = current.videoProviders[id] ?? { params: {}, fieldMeta: {} };
      this.writeAtomicUnlocked({
        ...current,
        revision: current.revision + 1,
        videoProviders: {
          ...current.videoProviders,
          [id]: {
            ...existingEntry,
            observedServerIgnoredFirstFrame: ignored,
            observedServerIgnoredFirstFrameAt: now,
            updatedAt: now,
          },
        },
      });
    });
  }

  recordVideoLastUsed(
    options: Omit<RecordVideoDiffusionLastUsedOptions, "filePath">,
  ): DiffusionDefaultsWritebackResult {
    const providerId = options.providerId.trim();
    if (!providerId) {
      throw new Error("providerId is required when recording video diffusion defaults.");
    }
    assertNoForbiddenKeys(
      options.patch as unknown as Record<string, unknown>,
      `videoProviders.${providerId}`,
    );
    const parsedPatch = DiffusionReusableParamsSchema.parse(options.patch);
    assertNoPlaintextSecrets(parsedPatch, `videoProviders.${providerId}`);

    const persistSeed = options.persistSeed !== false;
    const updatedFields: string[] = [];
    const skippedFields: string[] = [];
    const now = new Date().toISOString();
    const submittedAtMs = Math.max(0, Math.round(options.submittedAtMs));
    const meta: DiffusionDefaultsFieldMeta = {
      submittedAtMs,
      jobId: options.jobId,
      updatedAt: now,
      ...(options.sourceProjectId !== undefined
        ? { sourceProjectId: options.sourceProjectId }
        : {}),
      ...(options.sourceJobId !== undefined ? { sourceJobId: options.sourceJobId } : {}),
    };

    const persisted = this.withLock(
      () => {
        const current = this.read();
        const existingEntry: VideoProviderLastUsedEntry = current.videoProviders[providerId] ?? {
          params: {},
          fieldMeta: {},
          updatedAt: now,
        };
        const nextParams: Record<string, unknown> = { ...existingEntry.params };
        const nextFieldMeta: Record<string, DiffusionDefaultsFieldMeta> = {
          ...existingEntry.fieldMeta,
        };
        let nextDraftRes = existingEntry.draftResolution;
        let nextFinalRes = existingEntry.finalResolution;
        let nextLastStage = existingEntry.lastStage;
        let changed = false;

        const applyMetaField = (
          metaKey: string,
          apply: () => void,
          reportName: string = metaKey,
        ) => {
          if (shouldReplaceField(nextFieldMeta[metaKey], submittedAtMs, options.jobId)) {
            apply();
            nextFieldMeta[metaKey] = meta;
            updatedFields.push(reportName);
            changed = true;
          } else {
            skippedFields.push(`${reportName}:stale_order`);
          }
        };

        const persistDurationDefault = options.persistDurationDefault !== false;
        const directKeys = [
          "model",
          "mode",
          ...(persistDurationDefault ? ["durationSec"] : []),
          "aspectRatio",
          "enableAudio",
          "noWatermark",
          "hdr",
          "imageCount",
          "keepOriginalSound",
          "workflowId",
          ...(persistSeed ? ["seed"] : []),
        ] as const;

        for (const key of directKeys) {
          const val = parsedPatch[key as keyof typeof parsedPatch];
          if (val === undefined) continue;
          applyMetaField(key, () => {
            nextParams[key] = val;
          });
        }
        if (!persistDurationDefault && parsedPatch.durationSec !== undefined) {
          skippedFields.push("durationSec:persist_disabled");
        }
        if (!persistSeed && parsedPatch.seed !== undefined) {
          skippedFields.push("seed:persist_disabled");
        }

        const effectiveStage: DiffusionStage = options.isDraftToFinal ? "final" : options.stage;
        if (parsedPatch.resolution !== undefined) {
          if (effectiveStage === "draft" && !options.isDraftToFinal) {
            applyMetaField(
              "draftResolution",
              () => {
                nextDraftRes = parsedPatch.resolution;
              },
              "draftResolution",
            );
          } else {
            const incomingRank = resolutionRank(parsedPatch.resolution);
            const floorRank = Math.max(
              resolutionRank(nextFinalRes),
              resolutionRank(options.minFinalResolution),
            );
            if (
              floorRank > 0 &&
              options.allowDowngradeDefault !== true &&
              incomingRank > 0 &&
              incomingRank < floorRank
            ) {
              skippedFields.push("finalResolution:no_downgrade");
            } else {
              applyMetaField(
                "finalResolution",
                () => {
                  nextFinalRes = parsedPatch.resolution;
                },
                "finalResolution",
              );
            }
          }
        }
        // Never allow draft runs to pollute `lastStage` so subsequent final calls default to final.
        if (effectiveStage === "final") {
          applyMetaField(
            "lastStage",
            () => {
              nextLastStage = "final";
            },
            "lastStage",
          );
        } else {
          skippedFields.push("lastStage:no_draft_pollution");
        }

        let nextActiveProviderId = current.activeVideoProviderId;
        let nextActiveMeta = current.activeVideoProviderMeta;
        if (options.skipActiveProviderUpdate === true) {
          skippedFields.push("activeVideoProviderId:persist_disabled");
        } else if (shouldReplaceField(nextActiveMeta, submittedAtMs, options.jobId)) {
          nextActiveProviderId = providerId;
          nextActiveMeta = meta;
          updatedFields.push("activeVideoProviderId");
          changed = true;
        } else {
          skippedFields.push("activeVideoProviderId:stale_order");
        }

        if (!changed) {
          return current;
        }

        const nextEntry: VideoProviderLastUsedEntry = {
          ...existingEntry,
          params: nextParams as VideoProviderLastUsedEntry["params"],
          ...(nextDraftRes !== undefined ? { draftResolution: nextDraftRes } : {}),
          ...(nextFinalRes !== undefined ? { finalResolution: nextFinalRes } : {}),
          ...(nextLastStage !== undefined ? { lastStage: nextLastStage } : {}),
          fieldMeta: nextFieldMeta,
          updatedAt: now,
          lastJobId: options.jobId,
        };

        return this.writeAtomicUnlocked({
          ...current,
          revision: current.revision + 1,
          activeVideoProviderId: nextActiveProviderId,
          activeVideoProviderMeta: nextActiveMeta,
          videoProviders: {
            ...current.videoProviders,
            [providerId]: nextEntry,
          },
        });
      },
      options.timeoutMs,
      options.staleMs,
    );

    return {
      ok: true,
      persistedPath: this.filePath,
      providerId,
      updatedFields,
      skippedFields,
      ...(updatedFields.length === 0 ? { skippedReason: "no_newer_fields" } : {}),
      updatedAt: persisted.updatedAt,
    };
  }
}

export function readDiffusionDefaults(
  dataRoot: string,
  explicitPath?: string,
): DiffusionDefaultsStoreData {
  const filePath = resolveDiffusionDefaultsPath(dataRoot, explicitPath);
  return new DiffusionDefaultsStore(filePath).read();
}

export function recordVideoDiffusionLastUsed(
  options: RecordVideoDiffusionLastUsedOptions,
): DiffusionDefaultsWritebackResult {
  return new DiffusionDefaultsStore(options.filePath).recordVideoLastUsed(options);
}

export function loadProjectDiffusionDefaults(projectDir: string): DiffusionDefaultsStoreData {
  return new DiffusionDefaultsStore(resolveProjectDiffusionDefaultsPath(projectDir)).read();
}

export function writebackProjectDiffusionDefaults(
  projectDir: string,
  options: Omit<RecordVideoDiffusionLastUsedOptions, "filePath">,
): DiffusionDefaultsWritebackResult {
  return recordVideoDiffusionLastUsed({
    ...options,
    filePath: resolveProjectDiffusionDefaultsPath(projectDir),
  });
}

export function recordObservedServerIgnoredFirstFrame(
  filePath: string,
  providerId: string,
  ignored: boolean,
): void {
  new DiffusionDefaultsStore(filePath).recordObservedServerIgnoredFirstFrame(providerId, ignored);
}
