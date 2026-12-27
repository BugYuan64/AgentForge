import fs from "node:fs";
import { z } from "zod";
import { sha256Buffer } from "./hash.js";
import {
  atomicWritePlatformFile,
  PlatformPathError,
  resolveContainedPlatformPath,
} from "./paths.js";

const LEASE_DIRECTORY = "active-jobs";
const DEFAULT_TTL_MS = 10 * 60_000;
const MAX_PID = 2 ** 31 - 1;

export const ActiveJobLeaseSchema = z.object({
  schemaVersion: z.literal(1),
  domain: z.string().min(1),
  kind: z.string().min(1),
  jobId: z.string().min(1),
  pid: z.number().int().positive().max(MAX_PID),
  status: z.enum(["queued", "running"]),
  updatedAt: z.string().datetime({ offset: true }),
  expiresAtMs: z.number().int().nonnegative().safe(),
});

export type ActiveJobLease = z.infer<typeof ActiveJobLeaseSchema>;

type ActiveJobKey = Pick<ActiveJobLease, "domain" | "kind" | "jobId">;

function leaseFilename({ domain, kind, jobId }: ActiveJobKey): string {
  const label = [domain, kind, jobId]
    .join("__")
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 100);
  // Preserve distinct keys that differ only by case, delimiters, or sanitized characters.
  const keyHash = sha256Buffer(JSON.stringify([domain, kind, jobId])).slice(0, 32);
  return `${label}__${keyHash}.json`;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > MAX_PID) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function writeActiveJobLease(
  dataRoot: string,
  lease: ActiveJobKey & { status: ActiveJobLease["status"]; pid?: number; ttlMs?: number },
): string {
  const { domain, kind, jobId, status, pid = process.pid, ttlMs = DEFAULT_TTL_MS } = lease;
  const nowMs = Date.now();
  const record = ActiveJobLeaseSchema.parse({
    schemaVersion: 1,
    domain,
    kind,
    jobId,
    pid,
    status,
    updatedAt: new Date(nowMs).toISOString(),
    expiresAtMs: nowMs + ttlMs,
  });
  const leaseDirectory = resolveContainedPlatformPath(dataRoot, LEASE_DIRECTORY);
  const file = resolveContainedPlatformPath(leaseDirectory, leaseFilename(record));
  atomicWritePlatformFile(leaseDirectory, file, JSON.stringify(record));
  return file;
}

export function removeActiveJobLease(dataRoot: string, key: ActiveJobKey): void {
  const leaseDirectory = resolveContainedPlatformPath(dataRoot, LEASE_DIRECTORY);
  const file = resolveContainedPlatformPath(leaseDirectory, leaseFilename(key));
  fs.rmSync(file, { force: true });
}

export function listActiveJobLeases(
  dataRoot: string,
  {
    domain,
    includeExpired = false,
    nowMs = Date.now(),
  }: {
    domain?: string;
    includeExpired?: boolean;
    nowMs?: number;
  } = {},
): ActiveJobLease[] {
  const leaseDirectory = resolveContainedPlatformPath(dataRoot, LEASE_DIRECTORY);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(leaseDirectory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const leases: ActiveJobLease[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    let source: unknown;
    try {
      const file = resolveContainedPlatformPath(leaseDirectory, entry.name);
      source = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      if (
        error instanceof SyntaxError ||
        error instanceof PlatformPathError ||
        (error as NodeJS.ErrnoException).code === "ENOENT"
      ) {
        continue;
      }
      throw error;
    }

    const result = ActiveJobLeaseSchema.safeParse(source);
    if (!result.success) continue;
    const lease = result.data;
    if (domain !== undefined && lease.domain !== domain) continue;
    if (!includeExpired && lease.expiresAtMs <= nowMs) continue;
    if (isPidAlive(lease.pid)) leases.push(lease);
  }
  return leases;
}

export function hasActiveJobLeases(dataRoot: string, domain?: string, nowMs?: number): boolean {
  return listActiveJobLeases(dataRoot, { domain, nowMs }).length > 0;
}
