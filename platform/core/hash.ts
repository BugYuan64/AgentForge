import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";

export function platformShortId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

export function sha256Buffer(buffer: Buffer | string): string {
  return createHash("sha256").update(buffer).digest("hex");
}

export function sha256FileStream(filename: string): { sha256: string; size: number } {
  const stat = fs.statSync(filename);
  const hash = createHash("sha256");
  const chunk = Buffer.alloc(1024 * 1024);
  const fd = fs.openSync(filename, "r");
  let size = 0;
  try {
    let bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null);
    while (bytesRead > 0) {
      hash.update(chunk.subarray(0, bytesRead));
      size += bytesRead;
      bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null);
    }
  } finally {
    fs.closeSync(fd);
  }
  return { sha256: hash.digest("hex"), size: size || stat.size };
}

export function canonicalPlatformJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalPlatformJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalPlatformJson(v)}`).join(",")}}`;
}

export function sha256CanonicalJson(value: unknown): string {
  return sha256Buffer(canonicalPlatformJson(value));
}
