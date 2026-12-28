import fs from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { PlatformExpertRole } from "../../contracts/expertSlots.js";
import { isPidAlive } from "../../core/activeJobs.js";
import { platformShortId, sha256Buffer } from "../../core/hash.js";
import { atomicWritePlatformFile, resolveContainedPlatformPath } from "../../core/paths.js";

export interface ExpertSlotScopeOptions {
  domain?: string;
  projectDir?: string;
  dataRoot?: string;
  staleMs?: number;
}

const DEFAULT_STALE_MS = 120_000;
const scopedActive = new Map<string, symbol>();
const leaseSchema = z.object({
  pid: z.number().int().positive(),
  host: z.string(),
  createdAt: z.string().datetime(),
  heartbeatAt: z.string().datetime(),
  scopeKey: z.string(),
  ownerId: z.string().optional(),
});

/** Serializes short file updates across processes. Closing the database releases the OS lock. */
export function withFileUpdateLock<T>(filename: string, update: () => T): T {
  const db = new DatabaseSync(filename);
  try {
    db.exec("PRAGMA busy_timeout = 1000; BEGIN IMMEDIATE");
    const result = update();
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}

function realPathWithMissingSuffix(absolutePath: string): string {
  try {
    return fs.realpathSync.native(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = path.dirname(absolutePath);
    if (parent === absolutePath) return absolutePath;
    return path.join(realPathWithMissingSuffix(parent), path.basename(absolutePath));
  }
}

function scopeKey(projectId: string, role: PlatformExpertRole, scope: ExpertSlotScopeOptions) {
  const { domain, projectDir } = scope;
  if (domain === undefined && projectDir === undefined) return `${projectId}:${role}`;
  if (projectDir === undefined) return JSON.stringify([domain, "id", projectId, role]);
  const canonical = realPathWithMissingSuffix(path.resolve(projectDir));
  return JSON.stringify([
    domain,
    "path",
    process.platform === "win32" ? canonical.toLowerCase() : canonical,
    role,
  ]);
}

function readLease(filename: string) {
  try {
    return leaseSchema.safeParse(JSON.parse(fs.readFileSync(filename, "utf8"))).data;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

export class ExpertSlotConcurrencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExpertSlotConcurrencyError";
  }
}

function acquireFileLease(
  dataRoot: string,
  key: string,
  staleMs: number,
  contention: () => ExpertSlotConcurrencyError,
): () => void {
  if (!Number.isFinite(staleMs) || staleMs <= 0) throw new RangeError("staleMs must be positive");
  const directory = resolveContainedPlatformPath(dataRoot, "role-locks");
  fs.mkdirSync(directory, { recursive: true });
  const filename = resolveContainedPlatformPath(directory, `${sha256Buffer(key)}.lock`);
  const guard = resolveContainedPlatformPath(dataRoot, ".role-lock-updates.sqlite");
  const host = hostname();
  const ownerId = platformShortId("role");

  withFileUpdateLock(guard, () => {
    const stat = fs.statSync(filename, { throwIfNoEntry: false });
    if (stat) {
      const lease = readLease(filename);
      const heartbeatMs = lease ? Date.parse(lease.heartbeatAt) : stat.mtimeMs;
      const deadOwner = lease?.host === host && !isPidAlive(lease.pid);
      if (!deadOwner && Date.now() - heartbeatMs < staleMs) throw contention();
      fs.unlinkSync(filename);
    }
    const now = new Date().toISOString();
    fs.writeFileSync(
      filename,
      JSON.stringify({
        pid: process.pid,
        host,
        createdAt: now,
        heartbeatAt: now,
        scopeKey: key,
        ownerId,
      }),
      { flag: "wx", mode: 0o600 },
    );
  });

  const timer = setInterval(
    () => {
      try {
        withFileUpdateLock(guard, () => {
          const lease = readLease(filename);
          if (lease?.ownerId !== ownerId) {
            clearInterval(timer);
            return;
          }
          const heartbeatAt = new Date().toISOString();
          atomicWritePlatformFile(directory, filename, JSON.stringify({ ...lease, heartbeatAt }));
        });
      } catch {
        // Retry a failed heartbeat on the next interval. The lease still expires on schedule.
      }
    },
    Math.max(1, Math.min(30_000, Math.floor(staleMs / 3))),
  );
  timer.unref?.();

  return () => {
    clearInterval(timer);
    withFileUpdateLock(guard, () => {
      if (readLease(filename)?.ownerId === ownerId) fs.unlinkSync(filename);
    });
  };
}

/**
 * Enforces strict single-instance execution (`maxConcurrency = 1`) per `(projectId, role)`
 * for platform expert roles (`director` and `visual_reviewer`).
 */
export class SingleInstanceSlotLock {
  private readonly active = new Map<string, symbol>();
  private readonly queues = new Map<string, Promise<void>>();

  acquire(
    projectId: string,
    role: PlatformExpertRole,
    scope: ExpertSlotScopeOptions = {},
  ): () => void {
    const key = scopeKey(projectId, role, scope);
    const contention = () =>
      new ExpertSlotConcurrencyError(
        `Expert slot '${role}' is already locked for project '${projectId}'.`,
      );
    if (this.active.has(key) || scopedActive.has(key)) throw contention();
    const scoped =
      scope.domain !== undefined || scope.projectDir !== undefined || scope.dataRoot !== undefined;
    const owner = Symbol(key);
    this.active.set(key, owner);
    if (scoped) scopedActive.set(key, owner);
    const releaseMemory = () => {
      if (this.active.get(key) === owner) this.active.delete(key);
      if (scopedActive.get(key) === owner) scopedActive.delete(key);
    };
    let releaseFile: (() => void) | undefined;
    try {
      if (scope.dataRoot !== undefined) {
        releaseFile = acquireFileLease(
          scope.dataRoot,
          key,
          scope.staleMs ?? DEFAULT_STALE_MS,
          contention,
        );
      }
    } catch (error) {
      releaseMemory();
      throw error;
    }
    return () => {
      try {
        releaseFile?.();
        releaseFile = undefined;
      } finally {
        releaseMemory();
      }
    };
  }

  /**
   * Serializes async work on a single-instance expert slot (strict maxConcurrency=1)
   * while holding the same active slot key so overlapping direct calls still observe it locked.
   */
  async withExclusiveSlot<T>(
    projectId: string,
    role: PlatformExpertRole,
    fn: () => Promise<T>,
    scope: ExpertSlotScopeOptions = {},
  ): Promise<T> {
    const key = scopeKey(projectId, role, scope);
    const prev = this.queues.get(key) ?? Promise.resolve();
    let releaseQueue!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const tail = prev.then(() => current);
    this.queues.set(key, tail);
    await prev;
    try {
      const releaseActive = this.acquire(projectId, role, scope);
      try {
        return await fn();
      } finally {
        releaseActive();
      }
    } finally {
      releaseQueue();
      if (this.queues.get(key) === tail) {
        this.queues.delete(key);
      }
    }
  }

  isLocked(
    projectId: string,
    role: PlatformExpertRole,
    scope: ExpertSlotScopeOptions = {},
  ): boolean {
    const key = scopeKey(projectId, role, scope);
    return this.active.has(key) || scopedActive.has(key);
  }

  activeKeys(): string[] {
    return [...this.active.keys()];
  }
}

export const defaultExpertSlotLock = new SingleInstanceSlotLock();
