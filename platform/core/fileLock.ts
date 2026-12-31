import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { isProcessAlive } from "./processUtils.js";

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
const heldLocks = new Map<string, string>();

export function sleepSyncMs(ms: number): void {
  Atomics.wait(sleepBuffer, 0, 0, ms);
}

export type PidFileLockOptions = {
  timeoutMs?: number;
  staleMs?: number;
  label?: string;
  reentrant?: boolean;
};

interface LockRecord {
  pid?: unknown;
  token?: unknown;
  createdAt?: unknown;
}

function readLock(lockPath: string): { stat: fs.Stats; record?: LockRecord } | undefined {
  let fd: number;
  try {
    fd = fs.openSync(lockPath, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`Lock path is not a file: '${lockPath}'.`);
    const text = fs.readFileSync(fd, "utf8");
    try {
      const record: unknown = JSON.parse(text);
      return record && typeof record === "object" ? { stat, record } : { stat };
    } catch {
      // An interrupted writer can leave an empty or incomplete record.
      return { stat };
    }
  } finally {
    fs.closeSync(fd);
  }
}

function unlinkUnchanged(lockPath: string, observed: fs.Stats): boolean {
  const current = fs.lstatSync(lockPath, { throwIfNoEntry: false });
  if (!current) return true;
  if (
    current.dev !== observed.dev ||
    current.ino !== observed.ino ||
    current.birthtimeMs !== observed.birthtimeMs ||
    current.mtimeMs !== observed.mtimeMs ||
    current.size !== observed.size
  ) {
    return false;
  }
  try {
    fs.unlinkSync(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return true;
}

function isDeadPid(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    return !isProcessAlive(pid);
  } catch {
    // Probe errors other than ESRCH do not establish that the owner is dead.
    return false;
  }
}

function reclaimStaleLock(lockPath: string, staleMs: number): boolean {
  const lock = readLock(lockPath);
  if (!lock) return true;
  const now = Date.now();
  const createdAt = lock.record?.createdAt;
  if (
    isDeadPid(lock.record?.pid) ||
    (typeof createdAt === "number" && now - createdAt > staleMs) ||
    now - lock.stat.mtimeMs > staleMs
  ) {
    return unlinkUnchanged(lockPath, lock.stat);
  }
  return false;
}

function openExclusive(lockPath: string): number | undefined {
  try {
    return fs.openSync(lockPath, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return undefined;
  }
}

function tryAcquire(lockPath: string, staleMs: number): (() => void) | undefined {
  let fd = openExclusive(lockPath);
  if (fd === undefined && reclaimStaleLock(lockPath, staleMs)) fd = openExclusive(lockPath);
  if (fd === undefined) return undefined;

  const token = randomUUID();
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }));
  } catch (error) {
    unlinkUnchanged(lockPath, fs.fstatSync(fd));
    throw error;
  } finally {
    fs.closeSync(fd);
  }
  heldLocks.set(lockPath, token);
  return () => {
    if (heldLocks.get(lockPath) === token) heldLocks.delete(lockPath);
    const lock = readLock(lockPath);
    if (lock?.record?.token === token) unlinkUnchanged(lockPath, lock.stat);
  };
}

function prepareLock(lockPath: string, options: PidFileLockOptions) {
  const { timeoutMs = 10_000, staleMs = 30_000, label = "file", reentrant = false } = options;
  const resolved = path.resolve(lockPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const deadline = performance.now() + timeoutMs;
  return {
    alreadyHeld: reentrant && heldLocks.has(resolved),
    acquire: () => tryAcquire(resolved, staleMs),
    retryDelay: () => {
      if (performance.now() >= deadline) {
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for ${label} lock at '${resolved}'.`,
        );
      }
      return 15 + Math.floor(Math.random() * 20);
    },
  };
}

export function withPidFileLock<T>(
  lockPath: string,
  fn: () => T,
  options: PidFileLockOptions = {},
): T {
  const lock = prepareLock(lockPath, options);
  if (lock.alreadyHeld) return fn();
  let release = lock.acquire();
  while (!release) {
    sleepSyncMs(lock.retryDelay());
    release = lock.acquire();
  }
  try {
    return fn();
  } finally {
    release();
  }
}

export async function withPidFileLockAsync<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: PidFileLockOptions = {},
): Promise<T> {
  const lock = prepareLock(lockPath, options);
  if (lock.alreadyHeld) return fn();
  let release = lock.acquire();
  while (!release) {
    await setTimeout(lock.retryDelay());
    release = lock.acquire();
  }
  try {
    return await fn();
  } finally {
    release();
  }
}
