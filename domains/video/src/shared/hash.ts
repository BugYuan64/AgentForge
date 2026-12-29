import {
  canonicalPlatformJson,
  computeDirectoryHash,
  platformShortId,
  sha256Buffer,
  sha256CanonicalJson,
  sha256FileStream,
} from "../../../../platform/core/hash.js";

export { computeDirectoryHash };

export function canonicalJson(value: unknown): string {
  return canonicalPlatformJson(value);
}

export function sha256String(input: string | Buffer): string {
  return sha256Buffer(input);
}

export function sha256Json(value: unknown): string {
  return sha256CanonicalJson(value);
}

export function sha256File(filePath: string): { sha256: string; bytes: number } {
  const { sha256, size } = sha256FileStream(filePath);
  return { sha256, bytes: size };
}

export function shortId(prefix: string): string {
  return platformShortId(prefix);
}
