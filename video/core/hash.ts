import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function sha256String(input: string | Buffer): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export function sha256Json(value: unknown): string {
  return sha256String(canonicalJson(value));
}

export function sha256File(filePath: string): { sha256: string; bytes: number } {
  const buf = fs.readFileSync(filePath);
  return {
    sha256: sha256String(buf),
    bytes: buf.byteLength,
  };
}

export function computeDirectoryHash(
  rootDir: string,
  ignorePrefixes: string[] = [".cache", "renders", "qc", "reports", ".tmp"],
): string {
  if (!fs.existsSync(rootDir)) {
    return sha256String("");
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
  const hash = crypto.createHash("sha256");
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

export function shortId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}
