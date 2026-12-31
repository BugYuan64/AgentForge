import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { z } from "zod";
import {
  getActiveToolConfig,
  isToolDisabled,
  ResourceDisabledError,
} from "../../../platform/config/runtimeContext.js";
import { EntityIdSchema } from "../../../platform/contracts/ids.js";
import { platformShortId } from "../../../platform/core/hash.js";
import { resolveContainedPlatformPath } from "../../../platform/core/paths.js";
import {
  getChromiumLaunchFlags,
  resolveChromiumExecutable,
} from "../../../platform/drivers/chromiumDriver.js";
import { runFfmpeg, runFfmpegSync } from "../../../platform/drivers/ffmpegDriver.js";
import {
  computeImagePairAlignmentMetrics,
  probeImageDimensions,
} from "../../../platform/media-utils/imageMetrics.js";
import { defaultToolDriverRegistry } from "../../../platform/plugins/toolDriver.js";
import type { ImageWorkspace } from "./imageWorkspace.js";

const dimension = z.number().int().positive().max(16384);
const outputFormat = z.enum(["png", "jpeg", "jpg", "webp"]);
const imageAssetInput = z.object({
  sourceAssetId: EntityIdSchema,
  assetId: EntityIdSchema.optional(),
});

export const ImageCropResizeOptionsSchema = imageAssetInput.extend({
  cropRect: z
    .object({
      x: z.number().int().nonnegative(),
      y: z.number().int().nonnegative(),
      width: dimension,
      height: dimension,
    })
    .optional(),
  width: dimension.optional(),
  height: dimension.optional(),
  format: outputFormat.default("png"),
  engine: z.enum(["auto", "ffmpeg", "imagemagick"]).default("auto"),
});

export const ImageUpscaleOptionsSchema = imageAssetInput.extend({
  width: dimension,
  height: dimension,
  sharpen: z.boolean().optional(),
});

export const ImageFitAspectOptionsSchema = imageAssetInput.extend({
  width: dimension,
  height: dimension,
  mode: z.enum(["cover_crop", "contain_pad", "stretch"]).default("cover_crop"),
  padColor: z
    .string()
    .regex(/^#?[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/)
    .default("00000000"),
  format: outputFormat.default("png"),
  quality: z.number().int().min(1).max(100).optional(),
});

export const ImageTrimBorderOptionsSchema = imageAssetInput.extend({
  limit: z.number().min(0).max(128).default(24),
  round: z.number().int().min(1).max(16).default(2),
  format: outputFormat.default("png"),
});

export const ImageRemoveBackgroundOptionsSchema = imageAssetInput.extend({
  method: z.enum(["auto", "matte_cutout", "colorkey"]).default("auto"),
  keyColor: z
    .string()
    .regex(/^#?[0-9a-fA-F]{6}$/)
    .optional(),
  similarity: z.number().min(0.01).max(0.5).default(0.12),
  blend: z.number().min(0).max(0.5).default(0.05),
  featherPx: z.number().min(0).max(40).optional(),
});

export const ImageCompositeOptionsSchema = imageAssetInput.extend({
  overlayAssetId: EntityIdSchema,
  x: z.number().int().default(0),
  y: z.number().int().default(0),
  overlayWidth: dimension.optional(),
  overlayHeight: dimension.optional(),
  opacity: z.number().min(0).max(1).default(1),
  format: outputFormat.default("png"),
});

export const ImageParallaxOptionsSchema = imageAssetInput.omit({ assetId: true }).extend({
  featherPx: z.number().min(0).max(40).optional(),
  outputPrefix: EntityIdSchema.max(48).optional(),
});

export const ImageContactSheetOptionsSchema = z.object({
  assetIds: z.array(EntityIdSchema).min(1).max(64),
  columns: z.number().int().min(1).max(64).optional(),
  tileWidth: dimension.default(320),
  tileHeight: dimension.default(180),
  outputFilename: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,110}\.png$/i)
    .optional(),
});

export const ImageHtmlOptionsSchema = z
  .object({
    htmlContent: z.string().min(1).optional(),
    url: z.string().url().optional(),
    width: dimension.optional(),
    height: dimension.optional(),
    deviceScaleFactor: z.number().min(1).max(3).default(1),
    omitBackground: z.boolean().default(false),
    waitMs: z.number().int().min(0).max(60_000).default(0),
    assetId: EntityIdSchema.optional(),
    filename: z
      .string()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}\.png$/i)
      .optional(),
  })
  .refine(
    ({ htmlContent, url }) => Boolean(htmlContent) !== Boolean(url),
    "Provide either htmlContent or url",
  );

async function withImageTemp<T>(
  workspace: ImageWorkspace,
  projectId: string,
  run: (temp: string) => Promise<T>,
): Promise<T> {
  const { derivedDir } = workspace.getProjectPaths(projectId);
  fs.mkdirSync(derivedDir, { recursive: true });
  const temp = fs.mkdtempSync(path.join(derivedDir, ".image-"));
  try {
    return await run(temp);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

async function invokeImageTool(
  workspace: ImageWorkspace,
  id: "imagemagick" | "matte-cutout",
  action: string,
  args: Record<string, unknown>,
  cwd: string,
  signal?: AbortSignal,
) {
  if (isToolDisabled(id)) throw new ResourceDisabledError("mediaTools", id);
  const result = await defaultToolDriverRegistry.invoke(id, getActiveToolConfig(id), {
    action,
    args,
    cwd,
    repoRoot: workspace.repoRoot,
    signal,
  });
  if (!result.ok) throw new Error(result.error ?? `${id} failed`);
  return result;
}

function qualityEncodeArgs(format: z.infer<typeof outputFormat>, quality?: number): string[] {
  if (quality === undefined) return [];
  if (format === "jpeg" || format === "jpg") {
    const qscale = Math.max(2, Math.min(31, Math.round(31 - (quality / 100) * 29)));
    return ["-q:v", String(qscale)];
  }
  if (format === "webp") {
    return ["-quality", String(quality)];
  }
  return [];
}

async function renderFfmpegImage(
  source: string,
  destination: string,
  filters: string[],
  signal?: AbortSignal,
  extraOutputArgs: string[] = [],
): Promise<void> {
  await runFfmpeg(
    [
      "-hide_banner",
      "-v",
      "error",
      "-nostdin",
      "-filter_threads",
      "1",
      "-i",
      source,
      ...(filters.length ? ["-vf", filters.join(",")] : []),
      ...extraOutputArgs,
      "-frames:v",
      "1",
      "-threads",
      "1",
      "-update",
      "1",
      destination,
    ],
    { signal },
  );
}

export async function cropOrResizeImage(
  workspace: ImageWorkspace,
  projectId: string,
  input: z.input<typeof ImageCropResizeOptionsSchema>,
  signal?: AbortSignal,
) {
  const { sourceAssetId, cropRect, width, height, format, engine, assetId } =
    ImageCropResizeOptionsSchema.parse(input);
  const inputPath = workspace.resolveAssetPath(projectId, sourceAssetId);
  return withImageTemp(workspace, projectId, async (temp) => {
    const outputPath = path.join(temp, `crop.${format}`);
    if (engine === "imagemagick") {
      const cropGeometry =
        cropRect && `${cropRect.width}x${cropRect.height}+${cropRect.x}+${cropRect.y}`;
      await invokeImageTool(
        workspace,
        "imagemagick",
        "crop_resize",
        { inputPath, outputPath, cropGeometry, width, height },
        temp,
        signal,
      );
    } else {
      const filters: string[] = [];
      if (cropRect)
        filters.push(
          "crop=" +
            [cropRect.width, cropRect.height, cropRect.x, cropRect.y].join(":") +
            ":exact=1",
        );
      if (width || height) filters.push(`scale=${width ?? -1}:${height ?? -1}:flags=lanczos`);
      await renderFfmpegImage(inputPath, outputPath, filters, signal);
    }
    signal?.throwIfAborted();
    return workspace.importDerivedImageAsset(projectId, {
      sourcePath: outputPath,
      assetId,
      derivedFromAssetId: sourceAssetId,
      editOperation: "crop",
      editParams: { cropRect, width, height, format, engine },
      notes: `Crop/resize of ${sourceAssetId}`,
    });
  });
}

export async function upscaleImage(
  workspace: ImageWorkspace,
  projectId: string,
  input: z.input<typeof ImageUpscaleOptionsSchema>,
  signal?: AbortSignal,
) {
  const { sourceAssetId, width, height, sharpen, assetId } = ImageUpscaleOptionsSchema.parse(input);
  const source = workspace.resolveAssetPath(projectId, sourceAssetId);
  return withImageTemp(workspace, projectId, async (temp) => {
    const output = path.join(temp, "upscale.png");
    const filters = [`scale=${width}:${height}:flags=lanczos`];
    if (sharpen) filters.push("unsharp=5:5:0.5:5:5:0");
    await renderFfmpegImage(source, output, filters, signal);
    signal?.throwIfAborted();
    return workspace.importDerivedImageAsset(projectId, {
      sourcePath: output,
      assetId,
      derivedFromAssetId: sourceAssetId,
      editOperation: "upscale",
      editParams: { width, height, sharpen: Boolean(sharpen) },
      notes: `Lanczos resize of ${sourceAssetId}`,
    });
  });
}

export async function fitAspectImage(
  workspace: ImageWorkspace,
  projectId: string,
  input: z.input<typeof ImageFitAspectOptionsSchema>,
  signal?: AbortSignal,
) {
  const { sourceAssetId, width, height, mode, padColor, format, quality, assetId } =
    ImageFitAspectOptionsSchema.parse(input);
  const source = workspace.resolveAssetPath(projectId, sourceAssetId);
  const cleanHex = padColor.replace(/^#/, "");
  return withImageTemp(workspace, projectId, async (temp) => {
    const ext = format === "jpeg" ? "jpg" : format;
    const output = path.join(temp, `fit.${ext}`);
    const filters: string[] = [];
    if (mode === "cover_crop") {
      filters.push(
        `scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos`,
        `crop=${width}:${height}:(iw-${width})/2:(ih-${height})/2:exact=1`,
        "setsar=1",
      );
    } else if (mode === "contain_pad") {
      const padPixelFmt = format === "png" || format === "webp" ? "format=rgba" : "format=rgb24";
      filters.push(
        `scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos`,
        padPixelFmt,
        `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=0x${cleanHex}`,
        "setsar=1",
      );
    } else {
      filters.push(`scale=${width}:${height}:flags=lanczos`, "setsar=1");
    }
    await renderFfmpegImage(source, output, filters, signal, qualityEncodeArgs(format, quality));
    signal?.throwIfAborted();
    return workspace.importDerivedImageAsset(projectId, {
      sourcePath: output,
      assetId,
      derivedFromAssetId: sourceAssetId,
      editOperation: "fit_aspect",
      editParams: { width, height, mode, padColor: cleanHex, format, quality },
      transparentAlpha:
        mode === "contain_pad" && cleanHex.length === 8 && cleanHex.endsWith("00")
          ? true
          : undefined,
      notes: `Fit aspect (${mode} -> ${width}x${height}) of ${sourceAssetId}`,
    });
  });
}

export async function trimBorderImage(
  workspace: ImageWorkspace,
  projectId: string,
  input: z.input<typeof ImageTrimBorderOptionsSchema>,
  signal?: AbortSignal,
) {
  const { sourceAssetId, limit, round, format, assetId } =
    ImageTrimBorderOptionsSchema.parse(input);
  const source = workspace.resolveAssetPath(projectId, sourceAssetId);
  const dims = probeImageDimensions(source);

  const probeRes = runFfmpegSync(
    [
      "-hide_banner",
      "-nostdin",
      "-i",
      source,
      "-vf",
      `cropdetect=limit=${limit}:round=${round}:reset=0:skip=0`,
      "-frames:v",
      "1",
      "-f",
      "null",
      "-",
    ],
    { encoding: "utf8" },
  );
  const stderrText = String(probeRes.stderr ?? "");
  const matches = [...stderrText.matchAll(/\bcrop=(\d+):(\d+):(\d+):(\d+)\b/g)];
  const last = matches.at(-1);
  let detectedCrop: { width: number; height: number; x: number; y: number } | undefined;
  if (last) {
    const cw = Number.parseInt(last[1]!, 10);
    const ch = Number.parseInt(last[2]!, 10);
    const cx = Number.parseInt(last[3]!, 10);
    const cy = Number.parseInt(last[4]!, 10);
    if (
      cw > 0 &&
      ch > 0 &&
      cx >= 0 &&
      cy >= 0 &&
      cx + cw <= dims.width &&
      cy + ch <= dims.height &&
      (cw < dims.width || ch < dims.height)
    ) {
      detectedCrop = { width: cw, height: ch, x: cx, y: cy };
    }
  }

  return withImageTemp(workspace, projectId, async (temp) => {
    const ext = format === "jpeg" ? "jpg" : format;
    const output = path.join(temp, `trimmed.${ext}`);
    if (detectedCrop) {
      await renderFfmpegImage(
        source,
        output,
        [
          `crop=${detectedCrop.width}:${detectedCrop.height}:${detectedCrop.x}:${detectedCrop.y}:exact=1`,
        ],
        signal,
      );
    } else {
      await renderFfmpegImage(source, output, [], signal);
    }
    signal?.throwIfAborted();
    const asset = workspace.importDerivedImageAsset(projectId, {
      sourcePath: output,
      assetId,
      derivedFromAssetId: sourceAssetId,
      editOperation: "trim_border",
      editParams: { limit, round, trimmed: Boolean(detectedCrop), detectedCrop },
      notes: detectedCrop
        ? `Trimmed border of ${sourceAssetId} to ${detectedCrop.width}x${detectedCrop.height}+${detectedCrop.x}+${detectedCrop.y}`
        : `Border trim check on ${sourceAssetId} (no border detected)`,
    });
    return { asset, trimmed: Boolean(detectedCrop), detectedCrop };
  });
}

export async function removeBackgroundImage(
  workspace: ImageWorkspace,
  projectId: string,
  input: z.input<typeof ImageRemoveBackgroundOptionsSchema>,
  signal?: AbortSignal,
) {
  const { sourceAssetId, method, keyColor, similarity, blend, featherPx, assetId } =
    ImageRemoveBackgroundOptionsSchema.parse(input);
  signal?.throwIfAborted();
  const source = workspace.resolveAssetPath(projectId, sourceAssetId);
  const matteDisabled = isToolDisabled("matte-cutout");

  if (method === "matte_cutout" && matteDisabled) {
    throw new ResourceDisabledError("mediaTools", "matte-cutout");
  }

  return withImageTemp(workspace, projectId, async (temp) => {
    let usedMethod: "matte_cutout" | "colorkey" = "colorkey";
    let outputPath = path.join(temp, "cutout.png");
    let warning: string | undefined;

    const tryMatteCutout = method === "matte_cutout" || (method === "auto" && !keyColor);

    if (tryMatteCutout && matteDisabled) {
      warning = "matte-cutout is disabled. Used colorkey instead.";
    } else if (tryMatteCutout) {
      try {
        const result = await invokeImageTool(
          workspace,
          "matte-cutout",
          "extract_layers",
          { inputPath: source, outputDir: temp, featherPx, outputPrefix: "cutout" },
          temp,
          signal,
        );
        const fgCandidate = result.data?.fgPath ?? result.outputPaths?.[0];
        if (typeof fgCandidate !== "string") {
          throw new Error("matte-cutout did not produce a foreground alpha layer");
        }
        const resolvedFg = resolveContainedPlatformPath(
          temp,
          path.relative(temp, path.resolve(temp, fgCandidate)),
        );
        if (!fs.statSync(resolvedFg, { throwIfNoEntry: false })?.isFile()) {
          throw new Error("matte-cutout foreground output is missing");
        }
        outputPath = resolvedFg;
        usedMethod = "matte_cutout";
      } catch (error) {
        const failure = error as (NodeJS.ErrnoException & { stderr?: string }) | undefined;
        if (method === "matte_cutout" || signal?.aborted || failure?.name === "AbortError") {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        const unavailable =
          error instanceof ResourceDisabledError ||
          failure?.code === "RESOURCE_DISABLED" ||
          failure?.code === "ENOENT" ||
          /\b(?:unavailable|disabled|not installed|ENOENT)\b|Python 3 executable not found|Local matte cutout script .* not found|No ToolDriverPlugin registered for 'matte-cutout'/i.test(
            detail,
          ) ||
          /^matte-cutout requires Pillow, NumPy, and SciPy:/m.test(failure?.stderr ?? "");
        if (!unavailable) throw error;
        warning = "matte-cutout is unavailable. Used colorkey instead.";
      }
    }

    const cleanHex = (keyColor ?? "FFFFFF").replace(/^#/, "").toUpperCase();
    if (usedMethod === "colorkey") {
      await renderFfmpegImage(
        source,
        outputPath,
        [`format=rgba`, `colorkey=0x${cleanHex}:${similarity}:${blend}`],
        signal,
      );
    }

    signal?.throwIfAborted();
    return workspace.importDerivedImageAsset(projectId, {
      sourcePath: outputPath,
      assetId,
      role: "cutout",
      transparentAlpha: true,
      derivedFromAssetId: sourceAssetId,
      editOperation: "remove_background",
      editParams: {
        method: usedMethod,
        ...(usedMethod === "colorkey" ? { keyColor: cleanHex, similarity, blend } : { featherPx }),
        ...(warning ? { warning } : {}),
      },
      notes: `Background removal (${usedMethod}) of ${sourceAssetId}`,
    });
  });
}

export async function compositeOverlayImage(
  workspace: ImageWorkspace,
  projectId: string,
  input: z.input<typeof ImageCompositeOptionsSchema>,
  signal?: AbortSignal,
) {
  const {
    sourceAssetId,
    overlayAssetId,
    x,
    y,
    overlayWidth,
    overlayHeight,
    opacity,
    format,
    assetId,
  } = ImageCompositeOptionsSchema.parse(input);
  const basePath = workspace.resolveAssetPath(projectId, sourceAssetId);
  const overlayPath = workspace.resolveAssetPath(projectId, overlayAssetId);
  return withImageTemp(workspace, projectId, async (temp) => {
    const ext = format === "jpeg" ? "jpg" : format;
    const output = path.join(temp, `composite.${ext}`);
    const overlaySteps = ["format=rgba"];
    if (overlayWidth || overlayHeight) {
      overlaySteps.push(`scale=${overlayWidth ?? -1}:${overlayHeight ?? -1}:flags=lanczos`);
    }
    if (opacity < 1) {
      overlaySteps.push(`colorchannelmixer=aa=${opacity}`);
    }
    const filterComplex = `[1:v]${overlaySteps.join(",")}[ov];[0:v]format=rgba[base];[base][ov]overlay=${x}:${y}:format=auto`;
    await runFfmpeg(
      [
        "-hide_banner",
        "-v",
        "error",
        "-nostdin",
        "-filter_threads",
        "1",
        "-i",
        basePath,
        "-i",
        overlayPath,
        "-filter_complex",
        filterComplex,
        "-frames:v",
        "1",
        "-threads",
        "1",
        "-update",
        "1",
        output,
      ],
      { signal },
    );
    signal?.throwIfAborted();
    return workspace.importDerivedImageAsset(projectId, {
      sourcePath: output,
      assetId,
      derivedFromAssetId: sourceAssetId,
      editOperation: "composite",
      editParams: { overlayAssetId, x, y, overlayWidth, overlayHeight, opacity, format },
      notes: `Composited ${overlayAssetId} over ${sourceAssetId}`,
    });
  });
}

export async function extractParallaxLayers(
  workspace: ImageWorkspace,
  projectId: string,
  input: z.input<typeof ImageParallaxOptionsSchema>,
  signal?: AbortSignal,
) {
  const {
    sourceAssetId,
    featherPx,
    outputPrefix = platformShortId("parallax"),
  } = ImageParallaxOptionsSchema.parse(input);
  const inputPath = workspace.resolveAssetPath(projectId, sourceAssetId);
  return withImageTemp(workspace, projectId, async (outputDir) => {
    const result = await invokeImageTool(
      workspace,
      "matte-cutout",
      "extract_layers",
      { inputPath, outputDir, featherPx, outputPrefix },
      outputDir,
      signal,
    );
    const candidates = [
      ["foreground", result.data?.fgPath ?? result.outputPaths?.[0]],
      ["midground", result.data?.mgPath ?? result.outputPaths?.[1]],
      ["background", result.data?.bgPath ?? result.outputPaths?.[2]],
    ] as const;
    const sources = candidates.map(([role, candidate]) => {
      if (typeof candidate !== "string") throw new Error(`Matte cutout did not produce ${role}`);
      const sourcePath = resolveContainedPlatformPath(
        outputDir,
        path.relative(outputDir, path.resolve(outputDir, candidate)),
      );
      if (!fs.statSync(sourcePath).isFile()) throw new Error(`Missing parallax layer: ${role}`);
      return {
        sourcePath,
        role,
        assetId: `${outputPrefix}-${role}`,
        derivedFromAssetId: sourceAssetId,
        editOperation: "extract_parallax_layers",
        editParams: { featherPx, outputPrefix, layer: role },
        transparentAlpha: role !== "background" ? true : undefined,
        notes: `Parallax layer of ${sourceAssetId}`,
      };
    });
    signal?.throwIfAborted();
    const layers = workspace.importDerivedImageAssets(projectId, sources);
    return { foreground: layers[0]!, midground: layers[1]!, background: layers[2]! };
  });
}

export async function composeContactSheet(
  workspace: ImageWorkspace,
  projectId: string,
  input: z.input<typeof ImageContactSheetOptionsSchema>,
  signal?: AbortSignal,
) {
  const {
    assetIds,
    columns = Math.ceil(Math.sqrt(input.assetIds.length)),
    tileWidth,
    tileHeight,
    outputFilename = `${platformShortId("contact-sheet")}.png`,
  } = ImageContactSheetOptionsSchema.parse(input);
  const sources = assetIds.map((id) => workspace.resolveAssetPath(projectId, id));
  const rows = Math.ceil(sources.length / columns);
  if (columns * (tileWidth + 8) * rows * (tileHeight + 8) > 64_000_000)
    throw new Error("Contact sheet exceeds 64 megapixels");
  const { projectDir } = workspace.getProjectPaths(projectId);
  const outputPath = resolveContainedPlatformPath(projectDir, `sheets/${outputFilename}`);
  return withImageTemp(workspace, projectId, async (temp) => {
    const filters = [
      "scale=" +
        tileWidth +
        ":" +
        tileHeight +
        ":force_original_aspect_ratio=decrease:flags=lanczos",
      `pad=${tileWidth}:${tileHeight}:(ow-iw)/2:(oh-ih)/2:color=0x171717`,
      "setsar=1",
      "format=rgb24",
    ];
    for (const [index, source] of sources.entries()) {
      await renderFfmpegImage(source, path.join(temp, `${index}.png`), filters, signal);
    }
    const sheet = path.join(temp, "sheet.png");
    await runFfmpeg(
      [
        "-hide_banner",
        "-v",
        "error",
        "-nostdin",
        "-filter_threads",
        "1",
        "-start_number",
        "0",
        "-i",
        path.join(temp.replace(/%/g, "%%"), "%d.png"),
        "-vf",
        "tile=" +
          columns +
          "x" +
          rows +
          ":nb_frames=" +
          sources.length +
          ":padding=8:margin=8:color=0x171717",
        "-frames:v",
        "1",
        "-threads",
        "1",
        "-update",
        "1",
        sheet,
      ],
      { signal },
    );
    signal?.throwIfAborted();
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.copyFileSync(sheet, outputPath, fs.constants.COPYFILE_EXCL);
    return { outputPath, assetIds, columns, rows };
  });
}

export function compareImages(
  workspace: ImageWorkspace,
  projectId: string,
  input: { assetIdA: string; assetIdB: string },
) {
  return computeImagePairAlignmentMetrics(
    workspace.resolveAssetPath(projectId, input.assetIdA),
    workspace.resolveAssetPath(projectId, input.assetIdB),
  );
}

export async function renderHtmlToImage(
  workspace: ImageWorkspace,
  projectId: string,
  input: z.input<typeof ImageHtmlOptionsSchema>,
  signal?: AbortSignal,
) {
  if (isToolDisabled("chromium")) {
    throw new ResourceDisabledError("browserCapture", "chromium");
  }
  const {
    htmlContent,
    url,
    width,
    height,
    deviceScaleFactor,
    omitBackground,
    waitMs,
    assetId,
    filename,
  } = ImageHtmlOptionsSchema.parse(input);
  const project = workspace.loadProject(projectId);
  const executablePath = resolveChromiumExecutable();
  if (!executablePath) throw new Error("Chromium executable is unavailable");
  return withImageTemp(workspace, projectId, async (temp) => {
    signal?.throwIfAborted();
    const browser = await chromium.launch({
      executablePath,
      args: getChromiumLaunchFlags(),
      headless: true,
    });
    const abort = () => {
      void browser.close().catch(() => {});
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      signal?.throwIfAborted();
      const targetWidth = width ?? project.width;
      const targetHeight = height ?? project.height;
      const page = await browser.newPage({
        viewport: { width: targetWidth, height: targetHeight },
        deviceScaleFactor,
      });
      if (url) await page.goto(url, { waitUntil: "load" });
      else await page.setContent(htmlContent!, { waitUntil: "load" });
      if (waitMs) await page.waitForTimeout(waitMs);
      const sourcePath = path.join(temp, filename ?? "capture.png");
      await page.screenshot({
        path: sourcePath,
        type: "png",
        omitBackground,
        animations: "disabled",
      });
      signal?.throwIfAborted();
      return workspace.importDerivedImageAsset(projectId, {
        sourcePath,
        assetId: assetId ?? (filename ? path.basename(filename, ".png") : undefined),
        role: "html_capture",
        editOperation: "render_html",
        editParams: {
          width: targetWidth,
          height: targetHeight,
          deviceScaleFactor,
          omitBackground,
          source: url ? "url" : "htmlContent",
        },
        transparentAlpha: omitBackground ? true : undefined,
      });
    } finally {
      signal?.removeEventListener("abort", abort);
      await browser.close();
    }
  });
}
