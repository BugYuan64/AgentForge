import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { EntityIdSchema } from "../../../platform/contracts/ids.js";
import { platformShortId, sha256FileStream } from "../../../platform/core/hash.js";
import { runFfprobeSync } from "../../../platform/drivers/ffmpegDriver.js";
import {
  extractPlatformImageVisualTokens,
  readImagePixels64x64,
} from "../../../platform/media-utils/imageMetrics.js";
import {
  type ImageAssetRecord,
  type ImageQcAssetCheck,
  type ImageQcReport,
  ImageQcReportSchema,
  type ImageWorkspace,
} from "./imageWorkspace.js";

export const ImageQcOptionsSchema = z.object({
  assetIds: z.array(EntityIdSchema).min(1).max(64).optional(),
  expectedAspectRatio: z
    .string()
    .regex(/^\d+:\d+$/)
    .optional(),
  aspectToleranceRatio: z.number().min(0).max(0.5).default(0.02),
  minWidth: z.number().int().positive().max(16384).default(256),
  minHeight: z.number().int().positive().max(16384).default(256),
  checkBlackBorders: z.boolean().default(true),
  requireAlpha: z.boolean().default(false),
  checkSeries: z.boolean().default(true),
  persist: z.boolean().default(true),
});
export type ImageQcOptions = z.infer<typeof ImageQcOptionsSchema>;

export function detectImageAlphaChannel(imagePath: string): boolean {
  try {
    const res = runFfprobeSync([
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=pix_fmt",
      "-of",
      "default=nw=1:nk=1",
      path.resolve(imagePath),
    ]);
    if (res.error || res.status !== 0) return false;
    const pixFmt = String(res.stdout ?? "")
      .trim()
      .toLowerCase();
    return /^(?:rgba|bgra|argb|abgr|ya8|ya16|yuva|gbrap|pal8)/.test(pixFmt);
  } catch {
    return false;
  }
}

export function detectCornerBlackBorders(imagePath: string): boolean {
  try {
    const { luma } = readImagePixels64x64(imagePath);
    const meanRect = (x0: number, y0: number, w: number, h: number): number => {
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y0 + h; y++) {
        for (let x = x0; x < x0 + w; x++) {
          sum += luma[y * 64 + x] ?? 0;
          count++;
        }
      }
      return count > 0 ? sum / count : 0;
    };
    const tl = meanRect(0, 0, 6, 6);
    const tr = meanRect(58, 0, 6, 6);
    const bl = meanRect(0, 58, 6, 6);
    const br = meanRect(58, 58, 6, 6);
    const center = meanRect(16, 16, 32, 32);
    return tl < 10 && tr < 10 && bl < 10 && br < 10 && center > 35;
  } catch {
    return false;
  }
}

function parseAspectRatio(ratio: string): { w: number; h: number; value: number } {
  const [wStr, hStr] = ratio.split(":");
  const w = Number.parseInt(wStr ?? "1", 10);
  const h = Number.parseInt(hStr ?? "1", 10);
  if (!(w > 0 && h > 0)) {
    throw new Error(`Invalid aspect ratio '${ratio}'`);
  }
  return { w, h, value: w / h };
}

function verifySingleAsset(
  workspace: ImageWorkspace,
  projectId: string,
  asset: ImageAssetRecord,
  options: ImageQcOptions,
  expectedRatio: { w: number; h: number; value: number; raw: string },
): ImageQcAssetCheck {
  const blockingIssues: string[] = [];
  const warnings: string[] = [];

  let absPath: string;
  try {
    absPath = workspace.resolveAssetPath(projectId, asset.assetId);
  } catch (error) {
    return {
      assetId: asset.assetId,
      passed: false,
      sha256Verified: false,
      blockingIssues: [error instanceof Error ? error.message : String(error)],
      warnings: [],
    };
  }

  if (!fs.lstatSync(absPath, { throwIfNoEntry: false })?.isFile()) {
    return {
      assetId: asset.assetId,
      passed: false,
      sha256Verified: false,
      blockingIssues: [`Asset file missing on disk: ${asset.relativePath}`],
      warnings: [],
    };
  }

  const currentHash = sha256FileStream(absPath);
  const sha256Verified = currentHash.sha256 === asset.sha256 && currentHash.size === asset.size;
  if (!sha256Verified) {
    blockingIssues.push(
      `SHA-256 or byte size mismatch for '${asset.assetId}' (file modified since import).`,
    );
  }

  let width: number | undefined;
  let height: number | undefined;
  let aspectRatio: string | undefined;
  let averageLuminance: number | undefined;
  let contrastSpread: number | undefined;
  try {
    const tokens = extractPlatformImageVisualTokens(absPath);
    width = tokens.width;
    height = tokens.height;
    aspectRatio = tokens.aspectRatio;
    averageLuminance = tokens.averageLuminance;
    contrastSpread = tokens.contrastSpread;

    if (width < options.minWidth || height < options.minHeight) {
      blockingIssues.push(
        `Resolution ${width}x${height} is below minimum ${options.minWidth}x${options.minHeight}.`,
      );
    }
    const actualRatio = width / height;
    const ratioOk =
      options.aspectToleranceRatio === 0
        ? width * expectedRatio.h === height * expectedRatio.w
        : Math.abs(actualRatio - expectedRatio.value) / expectedRatio.value <=
          options.aspectToleranceRatio;
    if (!ratioOk) {
      blockingIssues.push(
        `Aspect ratio mismatch: actual ${width}x${height} (${aspectRatio}), expected ${expectedRatio.raw} (tolerance ${(options.aspectToleranceRatio * 100).toFixed(1)}%).`,
      );
    }
    if (contrastSpread < 1.5 && (averageLuminance < 4 || averageLuminance > 251)) {
      blockingIssues.push(
        `Image appears blank, pure black, or pure white (avgLuma=${averageLuminance}, contrastSpread=${contrastSpread}).`,
      );
    }
  } catch (error) {
    blockingIssues.push(
      `Failed to inspect image pixels/dimensions: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const hasAlpha = detectImageAlphaChannel(absPath);
  if (options.requireAlpha && !hasAlpha) {
    blockingIssues.push("Image does not contain an alpha channel (transparent PNG required).");
  }

  const blackBorderDetected = options.checkBlackBorders ? detectCornerBlackBorders(absPath) : false;
  if (blackBorderDetected) {
    warnings.push(
      `Asset '${asset.assetId}': detected dark black corners/borders (possible fisheye vignette or letterbox).`,
    );
  }

  if (asset.resolutionMismatch) {
    warnings.push(
      `Asset '${asset.assetId}': provider delivered ${asset.resolutionMismatch.actualWidth}x${asset.resolutionMismatch.actualHeight} vs requested ${asset.resolutionMismatch.requestedWidth}x${asset.resolutionMismatch.requestedHeight}.`,
    );
  }

  return {
    assetId: asset.assetId,
    passed: blockingIssues.length === 0,
    width,
    height,
    aspectRatio,
    sha256Verified,
    hasAlpha,
    blackBorderDetected,
    averageLuminance,
    contrastSpread,
    blockingIssues,
    warnings,
  };
}

export function runImageMachineQc(
  workspace: ImageWorkspace,
  projectId: string,
  rawOptions: z.input<typeof ImageQcOptionsSchema> = {},
): ImageQcReport {
  const options = ImageQcOptionsSchema.parse(rawOptions);
  const project = workspace.loadProject(projectId);
  const expectedRaw = options.expectedAspectRatio ?? project.aspectRatio;
  const expectedParsed = parseAspectRatio(expectedRaw);
  const expectedRatio = { ...expectedParsed, raw: expectedRaw };

  let targetAssets: ImageAssetRecord[];
  if (options.assetIds?.length) {
    targetAssets = options.assetIds.map((id) => {
      const found = project.assets.find((a) => a.assetId === id);
      if (!found) throw new Error(`Unknown image asset for QC: ${id}`);
      return found;
    });
  } else {
    const nonRejected = project.assets.filter((a) => a.approvalStatus !== "rejected");
    targetAssets = nonRejected.length > 0 ? nonRejected : project.assets;
  }

  const blockingIssues: string[] = [];
  const warnings: string[] = [];

  if (targetAssets.length === 0) {
    blockingIssues.push("Project has no image assets to verify.");
  }

  const assetChecks = targetAssets.map((asset) =>
    verifySingleAsset(workspace, projectId, asset, options, expectedRatio),
  );
  for (const check of assetChecks) {
    for (const issue of check.blockingIssues) {
      blockingIssues.push(`[${check.assetId}] ${issue}`);
    }
    warnings.push(...check.warnings);
  }

  if (options.checkSeries && project.series) {
    const series = project.series;
    if (!series.overviewAssetId || !series.overviewConfirmed) {
      warnings.push(
        `Series '${series.seriesId}' overview grid is not yet bound and confirmed (overviewAssetId=${series.overviewAssetId ?? "unset"}, overviewConfirmed=${series.overviewConfirmed}).`,
      );
    }
    const boundPages = series.pages.filter((page) => Boolean(page.assetId));
    if (boundPages.length < series.targetCount) {
      warnings.push(
        `Series '${series.seriesId}' has ${boundPages.length}/${series.targetCount} pages bound to assets.`,
      );
    }
    for (const canaryIndex of series.canaryPages) {
      const page = series.pages.find((p) => p.pageIndex === canaryIndex);
      if (!page?.assetId || page.status === "rejected") {
        warnings.push(
          `Series '${series.seriesId}' canary page ${canaryIndex} does not have a non-rejected bound asset.`,
        );
      }
    }
  }

  const report = ImageQcReportSchema.parse({
    qcId: platformShortId("qc"),
    projectId: project.projectId,
    passed: blockingIssues.length === 0 && targetAssets.length > 0,
    blockingIssues,
    warnings,
    assetChecks,
    checkedAt: new Date().toISOString(),
  });

  if (options.persist) {
    workspace.saveQcReport(projectId, report);
  }
  return report;
}
