import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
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
  /** Skip re-encoding JPEGs and preserved alpha PNGs under this byte budget (default 350 KB). */
  maxBytesWithoutReencode?: number;
  /** Keep PNG transparency when staging the attachment (default true). */
  preserveAlpha?: boolean;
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

const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function pngHasAlpha(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const { size } = fs.fstatSync(fd);
      const header = Buffer.alloc(33);
      if (
        fs.readSync(fd, header, 0, header.length, 0) !== header.length ||
        !header.subarray(0, pngSignature.length).equals(pngSignature) ||
        header.readUInt32BE(8) !== 13 ||
        header.toString("ascii", 12, 16) !== "IHDR"
      ) {
        return false;
      }

      const colorType = header[25];
      let hasAlpha = colorType === 4 || colorType === 6;
      let sawImageData = false;
      const chunk = Buffer.alloc(8);
      // Skip payloads so large PNGs only require reading their chunk headers.
      for (let offset = header.length; offset + 12 <= size; ) {
        if (fs.readSync(fd, chunk, 0, chunk.length, offset) !== chunk.length) return false;
        const length = chunk.readUInt32BE(0);
        offset += chunk.length + length + 4; // Include the CRC.
        if (offset > size) return false;

        const type = chunk.toString("ascii", 4);
        if (type === "IEND") return length === 0 && sawImageData && hasAlpha;
        if (type === "IDAT") sawImageData = true;
        if (type === "tRNS" && !sawImageData) hasAlpha = true;
      }
      return false;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function tryCompressWithMagick(
  magickBin: string,
  srcPath: string,
  dstPath: string,
  maxEdge: number,
  quality: number,
  alphaPng: boolean,
): boolean {
  const res = spawnSync(
    magickBin,
    [
      srcPath,
      "-auto-orient",
      "-strip",
      "-resize",
      `${maxEdge}x${maxEdge}>`,
      ...(alphaPng
        ? ["-alpha", "on", "-define", "png:color-type=6"]
        : ["-quality", String(quality)]),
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
  alphaPng: boolean,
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
      ...(alphaPng ? ["-pix_fmt", "rgba"] : ["-q:v", String(qv)]),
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
 * Prepares a lightweight copy of a local image for LLM vision / video-API upload. Oversized
 * images are staged as JPEG or as PNG when preserving transparency. Falls back to copying the
 * source if re-encoding is unavailable or does not reduce its size.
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
  const fallbackDest = path.join(options.stagingDir, `${baseStem}${ext}`);
  const fallbackIsSource = path.relative(resolved, fallbackDest) === "";
  const alphaPng = ext === ".png" && options.preserveAlpha !== false && pngHasAlpha(resolved);
  const copyThreshold =
    alphaPng || ext === ".jpg" || ext === ".jpeg"
      ? thresholdBytes
      : Math.min(thresholdBytes, 180 * 1024);

  if (stat.size > copyThreshold) {
    let destination = path.join(options.stagingDir, `${baseStem}.jpg`);
    if (alphaPng) {
      destination = fallbackIsSource
        ? path.join(options.stagingDir, `${baseStem}.optimized.png`)
        : fallbackDest;
    }
    // Keep an attempted PNG encode separate from the verbatim copy fallback.
    const target = alphaPng
      ? path.join(options.stagingDir, `.png-${randomUUID()}.png`)
      : destination;
    try {
      const magickBin = resolveCommandOnPath("magick");
      let engine: PreparedVisionAttachment["engine"];
      if (
        magickBin &&
        tryCompressWithMagick(magickBin, resolved, target, maxEdge, quality, alphaPng)
      ) {
        engine = "imagemagick";
      } else {
        const ffmpegBin = resolveCommandOnPath("ffmpeg");
        if (
          ffmpegBin &&
          tryCompressWithFfmpeg(ffmpegBin, resolved, target, maxEdge, quality, alphaPng)
        ) {
          engine = "ffmpeg";
        }
      }

      if (engine) {
        const outStat = fs.statSync(target, { throwIfNoEntry: false });
        if (
          outStat?.isFile() &&
          outStat.size > 0 &&
          outStat.size < stat.size &&
          (!alphaPng || pngHasAlpha(target))
        ) {
          if (alphaPng) fs.renameSync(target, destination);
          return {
            originalPath: resolved,
            preparedPath: destination,
            compressed: true,
            originalBytes: stat.size,
            preparedBytes: outStat.size,
            engine,
          };
        }
        if (!alphaPng) fs.rmSync(target, { force: true });
      }
    } finally {
      if (alphaPng) fs.rmSync(target, { force: true });
    }
  }

  if (!fallbackIsSource) {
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
