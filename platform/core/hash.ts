import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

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

export function computeDirectoryHash(
  rootDir: string,
  ignorePrefixes: string[] = [".cache", "renders", "qc", "reports", ".tmp"],
): string {
  if (!fs.existsSync(rootDir)) {
    return sha256Buffer("");
  }
  const files: string[] = [];
  const walk = (dir: string, relBase: string) => {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (ignorePrefixes.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`))) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Symlink not permitted inside project tree: ${rel}`);
      }
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        files.push(rel);
      }
    }
  };
  walk(rootDir, "");
  const hash = createHash("sha256");
  for (const rel of files) {
    const full = path.join(rootDir, rel);
    const buf = fs.readFileSync(full);
    hash.update(rel);
    hash.update("\0");
    hash.update(String(buf.byteLength));
    hash.update("\0");
    hash.update(buf);
    hash.update("\0");
  }
  return hash.digest("hex");
}
