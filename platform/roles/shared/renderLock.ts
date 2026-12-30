import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isProcessAlive } from "../../executors/processUtils.js";

export interface RenderLockOptions {
  /** Logical lock pool name (e.g. "gpu_render" for heavy renders, "preview_render" for fast stills). */
  lockName?: string;
  /** Maximum concurrent holders across processes. Defaults to 1 for gpu_render. */
  maxConcurrency?: number;
  /** Explicit shared lock directory override (useful for tests or isolated workspaces). */
  lockDir?: string;
  /** Workspace repository root used to derive a consistent cross-process lock directory. */
  repoRoot?: string;
  /** Optional unique holder identifier. */
  ownerId?: string;
  /** Human-readable diagnostic label (e.g. projectId / render job / blender scene). */
  label?: string;
  /** Lease TTL in milliseconds (auto-renewed while held). Default 120_000. */
  ttlMs?: number;
  /** Maximum time to wait for a slot before failing. Default 1_800_000. */
  waitTimeoutMs?: number;
  /** Initial poll delay while waiting for a slot. Default 75. */
  pollIntervalMs?: number;
  /** Optional abort signal to cancel waiting cleanly. */
  signal?: AbortSignal;
}

export interface RenderLockLease {
  lockName: string;
  slot: number;
  lockFile: string;
  ownerId: string;
  waitedMs: number;
  release: () => void;
}

export interface ActiveRenderLockInfo {
  lockName: string;
  slot: number;
  pid: number;
  ownerId: string;
  label?: string;
  acquiredAt: string;
  expiresAt: string;
  alive: boolean;
  expired: boolean;
}

interface LockFileRecord {
  lockName: string;
  slot: number;
  ownerId: string;
  pid: number;
  label?: string;
  acquiredAt: string;
  expiresAt: string;
}

const DEFAULT_TTL_MS = 120_000;
const DEFAULT_WAIT_TIMEOUT_MS = 1_800_000;
const DEFAULT_POLL_MS = 75;

function sanitizeLockName(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
  if (!cleaned) throw new Error("Render lock name must be non-empty");
  return cleaned.slice(0, 48);
}

function parseEnvConcurrency(lockName: string): number | undefined {
  const envName =
    lockName === "gpu_render"
      ? "AGENTFORGE_GPU_RENDER_CONCURRENCY"
      : lockName === "preview_render"
        ? "AGENTFORGE_PREVIEW_RENDER_CONCURRENCY"
        : undefined;
  if (!envName) return undefined;
  const raw = process.env[envName]?.trim();
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return undefined;
  return Math.min(16, parsed);
}

export function resolveRenderLockDir(options?: { lockDir?: string; repoRoot?: string }): string {
  if (options?.lockDir?.trim()) {
    return path.resolve(options.lockDir.trim());
  }
  const envDir = process.env.AGENTFORGE_RENDER_LOCK_DIR?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  const scope = path.resolve(options?.repoRoot ?? process.cwd());
  const normalizedScope = process.platform === "win32" ? scope.toLowerCase() : scope;
  const key = createHash("sha256").update(normalizedScope).digest("hex").slice(0, 12);
  return path.join(os.tmpdir(), "agentforge-render-locks", key);
}

function readLockRecord(lockFile: string): LockFileRecord | undefined {
  try {
    const raw = fs.readFileSync(lockFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockFileRecord>;
    if (
      typeof parsed?.ownerId === "string" &&
      typeof parsed.pid === "number" &&
      typeof parsed.expiresAt === "string"
    ) {
      return {
        lockName: typeof parsed.lockName === "string" ? parsed.lockName : "gpu_render",
        slot: typeof parsed.slot === "number" ? parsed.slot : 0,
        ownerId: parsed.ownerId,
        pid: parsed.pid,
        label: typeof parsed.label === "string" ? parsed.label : undefined,
        acquiredAt: typeof parsed.acquiredAt === "string" ? parsed.acquiredAt : "",
        expiresAt: parsed.expiresAt,
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isLockStale(lockFile: string, nowMs: number): boolean {
  const stat = fs.statSync(lockFile, { throwIfNoEntry: false });
  if (!stat?.isFile()) return false;
  const record = readLockRecord(lockFile);
  if (!record) {
    // Allow a brief grace window if another process just opened the file and is mid-write.
    return nowMs - stat.mtimeMs > 1_500;
  }
  const expiresMs = Date.parse(record.expiresAt);
  if (Number.isFinite(expiresMs) && nowMs > expiresMs) {
    return true;
  }
  if (record.pid !== process.pid && !isProcessAlive(record.pid)) {
    return true;
  }
  return false;
}

function tryCreateSlotLock(lockFile: string, record: LockFileRecord): "acquired" | "busy" {
  try {
    const fd = fs.openSync(lockFile, "wx");
    try {
      fs.writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    return "acquired";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "EPERM") {
      return "busy";
    }
    throw error;
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error("Render lock wait aborted"),
    );
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error ? signal.reason : new Error("Render lock wait aborted"),
      );
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function acquireRenderLock(options: RenderLockOptions = {}): Promise<RenderLockLease> {
  const lockName = sanitizeLockName(options.lockName ?? "gpu_render");
  const maxConcurrency = Math.max(
    1,
    Math.min(16, options.maxConcurrency ?? parseEnvConcurrency(lockName) ?? 1),
  );
  const lockDir = resolveRenderLockDir(options);
  fs.mkdirSync(lockDir, { recursive: true });

  const ownerId = options.ownerId?.trim() || `${process.pid}-${randomUUID().slice(0, 8)}`;
  const ttlMs = Math.max(2_000, options.ttlMs ?? DEFAULT_TTL_MS);
  const waitTimeoutMs = Math.max(100, options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
  const basePollMs = Math.max(15, options.pollIntervalMs ?? DEFAULT_POLL_MS);
  const startedAt = Date.now();
  let attempt = 0;

  while (true) {
    options.signal?.throwIfAborted();
    const nowMs = Date.now();

    for (let slot = 0; slot < maxConcurrency; slot++) {
      const lockFile = path.join(lockDir, `${lockName}.slot-${slot}.lock`);
      if (isLockStale(lockFile, nowMs)) {
        try {
          fs.rmSync(lockFile, { force: true });
        } catch {
          // Ignore concurrent reap races.
        }
      }
      const record: LockFileRecord = {
        lockName,
        slot,
        ownerId,
        pid: process.pid,
        ...(options.label ? { label: options.label } : {}),
        acquiredAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + ttlMs).toISOString(),
      };
      if (tryCreateSlotLock(lockFile, record) === "acquired") {
        let released = false;
        const renewIntervalMs = Math.max(500, Math.floor(ttlMs / 3));
        const heartbeat = setInterval(() => {
          if (released) return;
          const current = readLockRecord(lockFile);
          if (!current || current.ownerId !== ownerId) return;
          const nextRecord: LockFileRecord = {
            ...current,
            expiresAt: new Date(Date.now() + ttlMs).toISOString(),
          };
          try {
            fs.writeFileSync(lockFile, `${JSON.stringify(nextRecord, null, 2)}\n`, "utf8");
          } catch {
            // Best-effort heartbeat; release cleans up.
          }
        }, renewIntervalMs);
        heartbeat.unref?.();

        const release = () => {
          if (released) return;
          released = true;
          clearInterval(heartbeat);
          try {
            const current = readLockRecord(lockFile);
            if (!current || current.ownerId === ownerId) {
              fs.rmSync(lockFile, { force: true });
            }
          } catch {
            // Ignore cleanup race if already removed.
          }
        };

        return {
          lockName,
          slot,
          lockFile,
          ownerId,
          waitedMs: Date.now() - startedAt,
          release,
        };
      }
    }

    const elapsed = Date.now() - startedAt;
    if (elapsed >= waitTimeoutMs) {
      const active = inspectActiveRenderLocks({ lockDir, lockName });
      const holders = active
        .map((entry) => `slot=${entry.slot} pid=${entry.pid} label=${entry.label ?? "unknown"}`)
        .join(", ");
      throw new Error(
        `Timed out after ${elapsed}ms waiting for cross-process render lock '${lockName}' (maxConcurrency=${maxConcurrency}${holders ? `; active: ${holders}` : ""}).`,
      );
    }
    attempt++;
    const delay = Math.min(250, basePollMs + attempt * 15);
    await sleepAbortable(Math.min(delay, waitTimeoutMs - elapsed), options.signal);
  }
}

export async function withRenderLock<T>(
  options: RenderLockOptions,
  fn: (lease: RenderLockLease) => Promise<T>,
): Promise<T> {
  const lease = await acquireRenderLock(options);
  try {
    return await fn(lease);
  } finally {
    lease.release();
  }
}

export function inspectActiveRenderLocks(options?: {
  lockDir?: string;
  repoRoot?: string;
  lockName?: string;
}): ActiveRenderLockInfo[] {
  const lockDir = resolveRenderLockDir(options);
  if (!fs.statSync(lockDir, { throwIfNoEntry: false })?.isDirectory()) return [];
  const filterName = options?.lockName ? sanitizeLockName(options.lockName) : undefined;
  const nowMs = Date.now();
  const entries: ActiveRenderLockInfo[] = [];

  for (const entry of fs.readdirSync(lockDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".lock")) continue;
    const record = readLockRecord(path.join(lockDir, entry.name));
    if (!record) continue;
    if (filterName && record.lockName !== filterName) continue;
    const expiresMs = Date.parse(record.expiresAt);
    entries.push({
      lockName: record.lockName,
      slot: record.slot,
      pid: record.pid,
      ownerId: record.ownerId,
      label: record.label,
      acquiredAt: record.acquiredAt,
      expiresAt: record.expiresAt,
      alive: record.pid === process.pid || isProcessAlive(record.pid),
      expired: Number.isFinite(expiresMs) && nowMs > expiresMs,
    });
  }
  return entries.sort((a, b) => a.lockName.localeCompare(b.lockName) || a.slot - b.slot);
}
