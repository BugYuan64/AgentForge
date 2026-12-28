import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isToolDisabled } from "../../../../platform/config/index.js";
import { sha256FileStream } from "../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";
import { resolveFfmpegBinary } from "../../../../platform/drivers/ffmpegDriver.js";
import {
  buildSafeSpawnInvocation,
  sanitizeWorkerEnv,
} from "../../../../platform/executors/processUtils.js";
import { defaultToolDriverRegistry } from "../../../../platform/plugins/toolDriver.js";

export const MODELING_PREVIEW_RECEIPT_REL = "renders/stills/latest-verified-preview.json" as const;

export interface PreviewVisualSignals {
  lumaP10: number;
  lumaP50: number;
  lumaP90: number;
  lumaDynamicRange: number;
  meanSaturation: number;
  nearNeutralPixelRatio: number;
  warmChromaticRatio: number;
  coolChromaticRatio: number;
  upperBandEdgeEnergy: number;
  midBandEdgeEnergy: number;
  advisoryHints: string[];
}

export interface ModelingFrameMetrics {
  path: string;
  decoded: boolean;
  fileSha256?: string;
  visualSignals?: PreviewVisualSignals;
  meanLuma: number;
  lumaStdDev: number;
  darkPixelRatio: number;
  brightPixelRatio: number;
  borderEdgeDensity: number;
  sharpnessScore?: number;
  isNearBlack: boolean;
  isNearWhite: boolean;
  warnings: string[];
}

export interface ModelingPreviewStripReport {
  ok: boolean;
  stripPath?: string;
  stripSha256?: string;
  frames: ModelingFrameMetrics[];
  frozenFrameAlert: boolean;
  warnings: string[];
  blockingIssues: string[];
  receiptPath?: string;
}

export const ModelingPreviewReceiptSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  createdAt: z.string(),
  contentHash: z.string().min(1),
  sourcePath: z.string().optional(),
  sourceSha256: z.string().optional(),
  stripPath: z.string().optional(),
  stripSha256: z.string().optional(),
  framePaths: z.array(z.string()),
  frameSha256s: z.record(z.string(), z.string()).default({}),
  passed: z.boolean(),
  warnings: z.array(z.string()).default([]),
  blockingIssues: z.array(z.string()).default([]),
});
export type ModelingPreviewReceipt = z.infer<typeof ModelingPreviewReceiptSchema>;

function runFfmpegRaw(args: string[], maxBuffer = 8 * 1024 * 1024) {
  const bin = resolveFfmpegBinary();
  const inv = buildSafeSpawnInvocation(bin, args);
  return spawnSync(inv.command, inv.args, {
    windowsHide: true,
    windowsVerbatimArguments: inv.windowsVerbatimArguments,
    env: sanitizeWorkerEnv(),
    maxBuffer,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

const SAMPLE_SIZE = 64;

function bandEdgeEnergy(luma: Float64Array, startRow: number, endRow: number): number {
  let sum = 0;
  let edges = 0;
  for (let row = startRow; row < endRow; row++) {
    for (let col = 0; col < SAMPLE_SIZE; col++) {
      const index = row * SAMPLE_SIZE + col;
      const y = luma[index]!;
      if (col + 1 < SAMPLE_SIZE) {
        sum += Math.abs(y - luma[index + 1]!);
        edges++;
      }
      if (row + 1 < endRow) {
        sum += Math.abs(y - luma[index + SAMPLE_SIZE]!);
        edges++;
      }
    }
  }
  return sum / (255 * edges);
}

function measureVisualSignals(rgb: Buffer, luma: Float64Array): PreviewVisualSignals {
  let saturationSum = 0;
  let nearNeutral = 0;
  let chromatic = 0;
  let warm = 0;
  let cool = 0;
  for (let i = 0; i < rgb.length; i += 3) {
    const r = rgb[i]!;
    const g = rgb[i + 1]!;
    const b = rgb[i + 2]!;
    const max = Math.max(r, g, b);
    const saturation = max === 0 ? 0 : (max - Math.min(r, g, b)) / max;
    saturationSum += saturation;
    if (saturation < 0.1) nearNeutral++;
    if (saturation >= 0.12) {
      chromatic++;
      if ((r - b) / 255 > 0.04) warm++;
      if ((b - r) / 255 > 0.04) cool++;
    }
  }

  const sortedLuma = luma.slice().sort();
  const percentile = (p: number) => sortedLuma[Math.round(p * (luma.length - 1))]! / 255;
  const lumaP10 = percentile(0.1);
  const lumaP50 = percentile(0.5);
  const lumaP90 = percentile(0.9);
  const lumaDynamicRange = lumaP90 - lumaP10;
  const nearNeutralPixelRatio = nearNeutral / luma.length;
  const upperBandEdgeEnergy = bandEdgeEnergy(luma, 0, Math.round(0.35 * SAMPLE_SIZE));
  const midBandEdgeEnergy = bandEdgeEnergy(
    luma,
    Math.round(0.3 * SAMPLE_SIZE),
    Math.round(0.7 * SAMPLE_SIZE),
  );
  const advisoryHints: string[] = [];
  if (nearNeutralPixelRatio > 0.88 && lumaDynamicRange < 0.45) {
    advisoryHints.push("low_chroma_flat_value_risk: verify tonal hierarchy against colorScript");
  }
  if (upperBandEdgeEnergy < 0.012 && midBandEdgeEnergy > 0.04) {
    advisoryHints.push(
      "low_upper_band_detail_risk: verify sky/horizon readability for proxy mounds or flat wash",
    );
  }
  return {
    lumaP10,
    lumaP50,
    lumaP90,
    lumaDynamicRange,
    meanSaturation: saturationSum / luma.length,
    nearNeutralPixelRatio,
    warmChromaticRatio: chromatic === 0 ? 0 : warm / chromatic,
    coolChromaticRatio: chromatic === 0 ? 0 : cool / chromatic,
    upperBandEdgeEnergy,
    midBandEdgeEnergy,
    advisoryHints,
  };
}

/** Samples a frame to 64x64 RGB24 via FFmpeg (works for 8-bit and 16-bit PNGs with zero cross-domain imports). */
export function analyzeModelingFrame(imagePath: string): {
  metrics: ModelingFrameMetrics;
  rgb?: Buffer;
} {
  const absPath = path.resolve(imagePath);
  if (!fs.statSync(absPath, { throwIfNoEntry: false })?.isFile()) {
    return {
      metrics: {
        path: absPath,
        decoded: false,
        meanLuma: 0,
        lumaStdDev: 0,
        darkPixelRatio: 0,
        brightPixelRatio: 0,
        borderEdgeDensity: 0,
        isNearBlack: false,
        isNearWhite: false,
        warnings: [`Frame image not found: ${absPath}`],
      },
    };
  }
  const fileSha256 = sha256FileStream(absPath).sha256;
  const res = runFfmpegRaw([
    "-hide_banner",
    "-nostdin",
    "-v",
    "error",
    "-xerror",
    "-i",
    absPath,
    "-frames:v",
    "1",
    "-vf",
    `scale=${SAMPLE_SIZE}:${SAMPLE_SIZE}:flags=area`,
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    "pipe:1",
  ]);
  const rgb = res.status === 0 && Buffer.isBuffer(res.stdout) ? res.stdout : undefined;
  const pixels = SAMPLE_SIZE * SAMPLE_SIZE;
  const expected = pixels * 3;
  if (!rgb || rgb.length !== expected) {
    return {
      metrics: {
        path: absPath,
        decoded: false,
        fileSha256,
        meanLuma: 0,
        lumaStdDev: 0,
        darkPixelRatio: 0,
        brightPixelRatio: 0,
        borderEdgeDensity: 0,
        isNearBlack: false,
        isNearWhite: false,
        warnings: [
          `FFmpeg failed to sample '${path.basename(absPath)}' (exit ${res.status ?? "err"})`,
        ],
      },
    };
  }
  const luma = new Float64Array(pixels);
  let sum = 0;
  let dark = 0;
  let bright = 0;
  for (let i = 0; i < pixels; i++) {
    const r = rgb[i * 3]!;
    const g = rgb[i * 3 + 1]!;
    const b = rgb[i * 3 + 2]!;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    luma[i] = y;
    sum += y;
    if (y < 12) dark++;
    if (y > 243) bright++;
  }
  const mean = sum / pixels;
  let sq = 0;
  let borderGrad = 0;
  let borderCount = 0;
  let centerLaplacian = 0;
  for (let i = 0; i < pixels; i++) {
    const y = luma[i]!;
    sq += (y - mean) ** 2;
    const x = i % SAMPLE_SIZE;
    const row = Math.floor(i / SAMPLE_SIZE);
    if (x >= 16 && x < 48 && row >= 16 && row < 48) {
      centerLaplacian += Math.abs(
        4 * y - luma[i - 1]! - luma[i + 1]! - luma[i - SAMPLE_SIZE]! - luma[i + SAMPLE_SIZE]!,
      );
    }
    if (x < 2 || x >= 62 || row < 2 || row >= 62) {
      const ix = Math.max(2, Math.min(61, x));
      const iy = Math.max(2, Math.min(61, row));
      borderGrad += Math.abs(y - luma[iy * SAMPLE_SIZE + ix]!);
      borderCount++;
    }
  }
  const std = Math.sqrt(sq / pixels);
  const sharpnessScore = centerLaplacian / (32 * 32);
  const darkRatio = dark / pixels;
  const brightRatio = bright / pixels;
  const borderEdgeDensity = borderCount > 0 ? borderGrad / borderCount : 0;
  const isNearBlack = mean < 6 && std < 5;
  const isNearWhite = mean > 249 && std < 5;
  const warnings: string[] = [];
  if (isNearBlack) warnings.push(`Near-black frame (meanLuma=${mean.toFixed(2)})`);
  if (isNearWhite) warnings.push(`Near-white/blown-out frame (meanLuma=${mean.toFixed(2)})`);
  if (std >= 8 && sharpnessScore < 2.5) {
    warnings.push("Low frame sharpness/detail (possible excessive DoF blur or flat shading)");
  }
  if (borderEdgeDensity > 38) {
    warnings.push(
      `High border edge density (${borderEdgeDensity.toFixed(1)}); subject may be cropped`,
    );
  }
  return {
    rgb,
    metrics: {
      path: absPath,
      decoded: true,
      fileSha256,
      visualSignals: measureVisualSignals(rgb, luma),
      meanLuma: Math.round(mean * 100) / 100,
      lumaStdDev: Math.round(std * 100) / 100,
      darkPixelRatio: Math.round(darkRatio * 10_000) / 10_000,
      brightPixelRatio: Math.round(brightRatio * 10_000) / 10_000,
      borderEdgeDensity: Math.round(borderEdgeDensity * 100) / 100,
      sharpnessScore: Math.round(sharpnessScore * 100) / 100,
      isNearBlack,
      isNearWhite,
      warnings,
    },
  };
}

export function composeModelingPreviewStrip(options: {
  framePaths: string[];
  outputStripPath: string;
  projectDir?: string;
  sourcePath?: string;
  contentHash?: string;
  tileWidth?: number;
  maxColumns?: number;
}): ModelingPreviewStripReport {
  const existing = options.framePaths
    .map((p) => path.resolve(p))
    .filter((p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile());
  if (existing.length === 0) {
    return {
      ok: false,
      frames: [],
      frozenFrameAlert: false,
      warnings: [],
      blockingIssues: ["No valid frame images supplied for preview strip composition."],
    };
  }
  const analyzed = existing.map((p) => analyzeModelingFrame(p));
  const frames = analyzed.map((a) => a.metrics);
  const blockingIssues: string[] = [];
  const warnings: string[] = [];
  for (const frame of frames) {
    warnings.push(...frame.warnings);
    if (!frame.decoded) {
      blockingIssues.push(...frame.warnings);
    }
    if (frame.isNearBlack) blockingIssues.push(`Near-black frame: ${path.basename(frame.path)}`);
    if (frame.isNearWhite) blockingIssues.push(`Near-white frame: ${path.basename(frame.path)}`);
  }

  let frozenFrameAlert = false;
  if (analyzed.length >= 2 && analyzed.every((a) => a.rgb)) {
    const first = analyzed[0]!.rgb!;
    let identicalPairs = 0;
    for (let i = 1; i < analyzed.length; i++) {
      const curr = analyzed[i]!.rgb!;
      let diffSum = 0;
      for (let j = 0; j < curr.length; j += 3) {
        diffSum += Math.abs(curr[j]! - first[j]!);
      }
      const meanDiff = diffSum / (curr.length / 3);
      if (meanDiff < 0.8) identicalPairs++;
    }
    if (identicalPairs === analyzed.length - 1) {
      frozenFrameAlert = true;
      warnings.push("All sampled turntable/multi-view frames appear visually identical.");
    }
  }

  const outPath = path.resolve(options.outputStripPath);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  let stripPath: string | undefined;
  let stripSha256: string | undefined;
  if (!isToolDisabled("ffmpeg")) {
    const cols = Math.max(1, Math.min(options.maxColumns ?? 4, existing.length));
    const rows = Math.ceil(existing.length / cols);
    const tw = options.tileWidth ?? 480;
    const args: string[] = ["-y", "-hide_banner", "-nostdin", "-v", "error"];
    for (const p of existing) args.push("-i", p);
    if (existing.length === 1) {
      args.push("-vf", `scale=${tw}:-2`, "-frames:v", "1", outPath);
    } else {
      const th = tw;
      const scaled = existing.map(
        (_, i) =>
          `[${i}:v]scale=${tw}:${th}:force_original_aspect_ratio=decrease,pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2:color=#101412,setsar=1[v${i}]`,
      );
      const inputs = existing.map((_, i) => `[v${i}]`).join("");
      const filter = `${scaled.join(";")};${inputs}concat=n=${existing.length}:v=1:a=0,tile=${cols}x${rows}:padding=6:margin=6[out]`;
      args.push("-filter_complex", filter, "-map", "[out]", "-frames:v", "1", outPath);
    }
    const res = runFfmpegRaw(args);
    const verified =
      res.status === 0
        ? defaultToolDriverRegistry.get("ffmpeg")?.verifyArtifact?.({ filePath: outPath })
        : undefined;
    const verifyOk = verified === undefined || "then" in verified ? true : verified.ok;
    if (res.status === 0 && verifyOk && fs.statSync(outPath, { throwIfNoEntry: false })?.isFile()) {
      stripPath = outPath;
      stripSha256 = sha256FileStream(outPath).sha256;
    } else {
      warnings.push("FFmpeg contact strip composition failed; individual frames remain available.");
    }
  }

  const ok = blockingIssues.length === 0;
  let receiptPath: string | undefined;
  if (options.projectDir) {
    const frameSha256s: Record<string, string> = {};
    for (const frame of frames) {
      if (frame.fileSha256) frameSha256s[frame.path] = frame.fileSha256;
    }
    const receipt = ModelingPreviewReceiptSchema.parse({
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      contentHash: options.contentHash ?? "unknown",
      sourcePath: options.sourcePath ? path.resolve(options.sourcePath) : undefined,
      sourceSha256:
        options.sourcePath && fs.statSync(options.sourcePath, { throwIfNoEntry: false })?.isFile()
          ? sha256FileStream(options.sourcePath).sha256
          : undefined,
      stripPath,
      stripSha256,
      framePaths: existing,
      frameSha256s,
      passed: ok,
      warnings,
      blockingIssues,
    });
    const absReceipt = resolveContainedPlatformPath(
      options.projectDir,
      MODELING_PREVIEW_RECEIPT_REL,
    );
    atomicWritePlatformFile(
      options.projectDir,
      absReceipt,
      `${JSON.stringify(receipt, null, 2)}\n`,
    );
    receiptPath = absReceipt;
  }

  return {
    ok,
    stripPath,
    stripSha256,
    frames,
    frozenFrameAlert,
    warnings,
    blockingIssues,
    receiptPath,
  };
}

export function verifyModelingPreviewReceipt(
  projectDir: string,
  expectedContentHash?: string,
): { ok: boolean; stale: boolean; reason?: string; receipt?: ModelingPreviewReceipt } {
  const receiptPath = resolveContainedPlatformPath(projectDir, MODELING_PREVIEW_RECEIPT_REL);
  if (!fs.statSync(receiptPath, { throwIfNoEntry: false })?.isFile()) {
    return { ok: false, stale: true, reason: "Preview receipt not found." };
  }
  const receipt = ModelingPreviewReceiptSchema.parse(
    JSON.parse(fs.readFileSync(receiptPath, "utf8")),
  );
  if (expectedContentHash && receipt.contentHash !== expectedContentHash) {
    return { ok: false, stale: true, reason: "Scene content changed since preview.", receipt };
  }
  if (receipt.sourcePath && receipt.sourceSha256) {
    if (
      !fs.statSync(receipt.sourcePath, { throwIfNoEntry: false })?.isFile() ||
      sha256FileStream(receipt.sourcePath).sha256 !== receipt.sourceSha256
    ) {
      return { ok: false, stale: true, reason: "Source asset changed since preview.", receipt };
    }
  }
  if (receipt.stripPath && receipt.stripSha256) {
    if (
      !fs.statSync(receipt.stripPath, { throwIfNoEntry: false })?.isFile() ||
      sha256FileStream(receipt.stripPath).sha256 !== receipt.stripSha256
    ) {
      return { ok: false, stale: true, reason: "Preview strip modified or missing.", receipt };
    }
  }
  for (const [framePath, expectedSha256] of Object.entries(receipt.frameSha256s)) {
    if (
      !fs.statSync(framePath, { throwIfNoEntry: false })?.isFile() ||
      sha256FileStream(framePath).sha256 !== expectedSha256
    ) {
      return {
        ok: false,
        stale: true,
        reason: `Preview frame modified or missing: ${framePath}`,
        receipt,
      };
    }
  }
  return { ok: receipt.passed, stale: false, receipt };
}
