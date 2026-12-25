import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveCommandOnPath } from "../../config/envCheck.js";

export interface PrepareVisionAttachmentOptions {
  /** Target directory where compressed copies are written (originals are never mutated). */
  stagingDir: string;
  /** Maximum longest edge in pixels (default 1280 for anchors; use 1600 for multi-tile sheets). */
  maxEdge?: number;
  /** JPEG quality 60..95 (default 85). */
  quality?: number;
  /** Skip compression when source file is already JPEG/WebP under this byte budget (default 350 KB). */
  maxBytesWithoutReencode?: number;
  /** Optional basename stem for the staged file. */
  outputStem?: string;
}

export interface PreparedVisionAttachment {
  originalPath: string;
  preparedPath: string;
  compressed: boolean;
  originalBytes: number;
  preparedBytes: number;
  engine?: "imagemagick" | "ffmpeg";
}

function sanitizeStem(raw: string): string {
  const clean = raw.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  return clean || "attachment";
}

function tryCompressWithMagick(
  magickBin: string,
  srcPath: string,
  dstPath: string,
  maxEdge: number,
  quality: number,
): boolean {
  const res = spawnSync(
    magickBin,
    [
      srcPath,
      "-auto-orient",
      "-strip",
      "-resize",
      `${maxEdge}x${maxEdge}>`,
      "-quality",
      String(quality),
      dstPath,
    ],
    { windowsHide: true, timeout: 25_000, stdio: "ignore" },
  );
  return (
    !res.error &&
    res.status === 0 &&
    Boolean(fs.statSync(dstPath, { throwIfNoEntry: false })?.isFile())
  );
}

function tryCompressWithFfmpeg(
  ffmpegBin: string,
  srcPath: string,
  dstPath: string,
  maxEdge: number,
  quality: number,
): boolean {
  // Map JPEG quality 60..95 onto ffmpeg mjpeg qscale 2..9 (lower is better).
  const qv = Math.max(2, Math.min(9, Math.round(((100 - quality) / 40) * 7 + 2)));
  const scaleFilter = `scale='min(${maxEdge},iw)':'min(${maxEdge},ih)':force_original_aspect_ratio=decrease`;
  const res = spawnSync(
    ffmpegBin,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      "-y",
      "-i",
      srcPath,
      "-frames:v",
      "1",
      "-vf",
      scaleFilter,
      "-q:v",
      String(qv),
      dstPath,
    ],
    { windowsHide: true, timeout: 25_000, stdio: "ignore" },
  );
  return (
    !res.error &&
    res.status === 0 &&
    Boolean(fs.statSync(dstPath, { throwIfNoEntry: false })?.isFile())
  );
}

/**
 * Prepares a lightweight JPEG copy of an oversized local image for LLM vision / video-API upload
 * without modifying the original lossless file on disk. Gracefully falls back to copying the
 * original when already small or when neither `magick` nor `ffmpeg` is available.
 */
export function prepareVisionAttachment(
  sourcePath: string,
  options: PrepareVisionAttachmentOptions,
): PreparedVisionAttachment {
  const resolved = path.resolve(sourcePath);
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    throw new Error(`Vision attachment image not found: ${resolved}`);
  }
  const maxEdge = Math.max(256, Math.min(3840, Math.round(options.maxEdge ?? 1280)));
  const quality = Math.max(60, Math.min(95, Math.round(options.quality ?? 85)));
  const thresholdBytes = Math.max(32 * 1024, options.maxBytesWithoutReencode ?? 350 * 1024);

  fs.mkdirSync(options.stagingDir, { recursive: true });
  const ext = path.extname(resolved).toLowerCase() || ".png";
  const baseStem = sanitizeStem(options.outputStem ?? path.basename(resolved, ext));
  const alreadyCompactJpeg = (ext === ".jpg" || ext === ".jpeg") && stat.size <= thresholdBytes;

  if (alreadyCompactJpeg || stat.size <= Math.min(thresholdBytes, 180 * 1024)) {
    const dest = path.join(options.stagingDir, `${baseStem}${ext}`);
    if (path.resolve(dest) !== resolved) {
      fs.copyFileSync(resolved, dest);
    }
    return {
      originalPath: resolved,
      preparedPath: dest,
      compressed: false,
      originalBytes: stat.size,
      preparedBytes: stat.size,
    };
  }

  const targetJpg = path.join(options.stagingDir, `${baseStem}.jpg`);
  const magickBin = resolveCommandOnPath("magick");
  let engine: "imagemagick" | "ffmpeg" | undefined;
  let ok = false;

  if (magickBin) {
    ok = tryCompressWithMagick(magickBin, resolved, targetJpg, maxEdge, quality);
    if (ok) engine = "imagemagick";
  }
  if (!ok) {
    const ffmpegBin = resolveCommandOnPath("ffmpeg");
    if (ffmpegBin) {
      ok = tryCompressWithFfmpeg(ffmpegBin, resolved, targetJpg, maxEdge, quality);
      if (ok) engine = "ffmpeg";
    }
  }

  if (ok) {
    const outStat = fs.statSync(targetJpg, { throwIfNoEntry: false });
    if (outStat?.isFile() && outStat.size > 0 && outStat.size < stat.size) {
      return {
        originalPath: resolved,
        preparedPath: targetJpg,
        compressed: true,
        originalBytes: stat.size,
        preparedBytes: outStat.size,
        engine,
      };
    }
    fs.rmSync(targetJpg, { force: true });
  }

  const fallbackDest = path.join(options.stagingDir, `${baseStem}${ext}`);
  if (path.resolve(fallbackDest) !== resolved) {
    fs.copyFileSync(resolved, fallbackDest);
  }
  return {
    originalPath: resolved,
    preparedPath: fallbackDest,
    compressed: false,
    originalBytes: stat.size,
    preparedBytes: stat.size,
  };
}

export function prepareVisionAttachments(
  sourcePaths: readonly string[],
  options: Omit<PrepareVisionAttachmentOptions, "outputStem">,
): PreparedVisionAttachment[] {
  const results: PreparedVisionAttachment[] = [];
  for (const [idx, raw] of sourcePaths.entries()) {
    const resolved = path.resolve(raw);
    if (!fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) continue;
    const ext = path.extname(resolved);
    const stem = `${String(idx + 1).padStart(2, "0")}-${sanitizeStem(path.basename(resolved, ext))}`;
    results.push(prepareVisionAttachment(resolved, { ...options, outputStem: stem }));
  }
  return results;
}
