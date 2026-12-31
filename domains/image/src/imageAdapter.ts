import fs from "node:fs";
import path from "node:path";
import { loadDomainSliceRegistry } from "../../../platform/config/registryKernel.js";
import type {
  AdapterEnvironmentProbe,
  AdapterPatchContext,
  AdapterProbeOptions,
  AdapterTaskContext,
  AdapterTaskExecutionResult,
  CapabilityDeclaration,
  CheckResult,
  CheckScope,
  CreationProject,
  DomainAdapter,
  DomainPatchOperation,
  PlanTaskRecord,
  PluginRegistryConfig,
  StagedOutputFile,
} from "../../../platform/contracts/index.js";
import { allImageProviders, EntityIdSchema } from "../../../platform/contracts/index.js";
import { sha256FileStream } from "../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../platform/core/paths.js";
import { workspaceClaimKey } from "../../../platform/core/workspaceRegistry.js";
import { resolveChromiumExecutable } from "../../../platform/drivers/chromiumDriver.js";
import { runFfmpeg, runFfmpegSync } from "../../../platform/drivers/ffmpegDriver.js";
import {
  computeImagePairAlignmentMetrics,
  extractPlatformImageVisualTokens,
  probeImageDimensions,
} from "../../../platform/media-utils/imageMetrics.js";
import { defaultToolDriverRegistry } from "../../../platform/plugins/toolDriver.js";
import {
  fitAspectImage,
  ImageFitAspectOptionsSchema,
  ImageRemoveBackgroundOptionsSchema,
  removeBackgroundImage,
  renderHtmlToImage,
} from "./imageEdit.js";
import { detectCornerBlackBorders, detectImageAlphaChannel } from "./imageQc.js";
import { ImageRenderTemplateOptionsSchema, renderImageTemplateAsset } from "./imageTemplates.js";
import {
  type ImageAssetRecord,
  type ImageImportOptions,
  type ImageProjectState,
  ImageWorkspace,
} from "./imageWorkspace.js";
import {
  generateImageWithProvider,
  ImageFitModeSchema,
  ImageReferenceInputSchema,
  normalizeImageProviders,
  probeImageProviders,
} from "./providers/imageGen.js";

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function safeFilename(raw: unknown, fallback: string): string {
  const value = typeof raw === "string" && raw.trim() ? raw.trim() : fallback;
  if (/[<>:"/\\|?*]/.test(value) || value.includes("..")) {
    throw new Error(`Invalid output filename '${value}'`);
  }
  return value;
}

// Shared image operations write into staging so the control plane can commit the workspace patch.
class StagedImageWorkspace extends ImageWorkspace {
  constructor(
    dataRoot: string,
    repoRoot: string,
    private readonly projectId: string,
    private readonly stagingDir: string,
    private readonly filename: string,
    private readonly sourcePath?: string,
  ) {
    super(dataRoot, repoRoot);
  }

  override getProjectPaths(): ReturnType<ImageWorkspace["getProjectPaths"]> {
    const resolve = (relativePath: string) =>
      resolveContainedPlatformPath(this.stagingDir, relativePath);
    return {
      projectDir: this.stagingDir,
      projectFile: resolve("project.json"),
      assetsDir: resolve("assets"),
      derivedDir: resolve("assets/derived"),
      sheetsDir: resolve("sheets"),
      promptsDir: resolve("prompts"),
      proposalsDir: resolve("proposals"),
      jobsDir: resolve("jobs"),
      qcDir: resolve("qc"),
      reportsDir: resolve("reports"),
      handoffsDir: resolve("handoffs"),
    };
  }

  override loadProject(): ImageProjectState {
    const timestamp = new Date().toISOString();
    return {
      schemaVersion: 1,
      projectId: this.projectId,
      title: this.projectId,
      projectDir: this.stagingDir,
      width: 1080,
      height: 1080,
      aspectRatio: "1:1",
      revision: 1,
      assets: [],
      reviews: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  override resolveAssetPath(): string {
    if (!this.sourcePath) throw new Error("This image operation requires a staged source image");
    return this.sourcePath;
  }

  override importDerivedImageAsset(
    _projectId: string,
    input: ImageImportOptions,
  ): ImageAssetRecord {
    const dest = resolveContainedPlatformPath(this.stagingDir, this.filename);
    fs.copyFileSync(input.sourcePath, dest, fs.constants.COPYFILE_EXCL);
    return {
      assetId: input.assetId ?? "staged-output",
      relativePath: this.filename,
      ...sha256FileStream(dest),
      createdAt: new Date().toISOString(),
    };
  }
}

function evaluateArtifactQc(
  imagePath: string,
  params: Record<string, unknown>,
): {
  passed: boolean;
  blockingIssues: string[];
  warnings: string[];
  metrics: Record<string, unknown>;
} {
  const blockingIssues: string[] = [];
  const warnings: string[] = [];
  const minWidth = positiveInt(params.minWidth, 256);
  const minHeight = positiveInt(params.minHeight, 256);
  const requireAlpha = params.requireAlpha === true;
  const checkBlackBorders = params.checkBlackBorders !== false;
  const aspectToleranceRatio =
    typeof params.aspectToleranceRatio === "number" &&
    params.aspectToleranceRatio >= 0 &&
    params.aspectToleranceRatio <= 0.5
      ? params.aspectToleranceRatio
      : 0.02;

  const tokens = extractPlatformImageVisualTokens(imagePath);
  if (tokens.width < minWidth || tokens.height < minHeight) {
    blockingIssues.push(
      `Resolution ${tokens.width}x${tokens.height} is below minimum ${minWidth}x${minHeight}.`,
    );
  }
  if (
    typeof params.expectedAspectRatio === "string" &&
    /^\d+:\d+$/.test(params.expectedAspectRatio)
  ) {
    const [wStr, hStr] = params.expectedAspectRatio.split(":");
    const wNum = Number.parseInt(wStr!, 10);
    const hNum = Number.parseInt(hStr!, 10);
    const expected = wNum / hNum;
    const actual = tokens.width / tokens.height;
    const ok =
      aspectToleranceRatio === 0
        ? tokens.width * hNum === tokens.height * wNum
        : Math.abs(actual - expected) / expected <= aspectToleranceRatio;
    if (!ok) {
      blockingIssues.push(
        `Aspect ratio mismatch: actual ${tokens.width}x${tokens.height} (${tokens.aspectRatio}), expected ${params.expectedAspectRatio}.`,
      );
    }
  }
  if (
    tokens.contrastSpread < 1.5 &&
    (tokens.averageLuminance < 4 || tokens.averageLuminance > 251)
  ) {
    blockingIssues.push(
      `Image appears blank, pure black, or pure white (avgLuma=${tokens.averageLuminance}, contrastSpread=${tokens.contrastSpread}).`,
    );
  }
  const hasAlpha = detectImageAlphaChannel(imagePath);
  if (requireAlpha && !hasAlpha) {
    blockingIssues.push("Image does not contain an alpha channel (transparent PNG required).");
  }
  const blackBorderDetected = checkBlackBorders ? detectCornerBlackBorders(imagePath) : false;
  if (blackBorderDetected) {
    warnings.push("Detected dark black corners/borders (possible fisheye vignette or letterbox).");
  }
  return {
    passed: blockingIssues.length === 0,
    blockingIssues,
    warnings,
    metrics: {
      ...tokens,
      hasAlpha,
      blackBorderDetected,
    },
  };
}

export class ImageDomainAdapter implements DomainAdapter {
  readonly id = "image";
  readonly workspaceKind = "image" as const;

  constructor(
    private readonly deps: {
      repoRoot: string;
      dataRoot: string;
      getPluginRegistryConfig?: () => PluginRegistryConfig;
    },
  ) {}

  private workspaceId(project: CreationProject, task: PlanTaskRecord): string {
    return EntityIdSchema.parse(
      task.workspaceId ??
        task.parameters.workspaceId ??
        project.workspaceRefs.find((ref) => ref.kind === this.workspaceKind)?.workspaceId ??
        project.id,
    );
  }

  private workspaceBaseRevision(project: CreationProject, workspaceId: string): number {
    const ref = project.workspaceRefs.find(
      (entry) => entry.kind === this.workspaceKind && entry.workspaceId === workspaceId,
    );
    if (ref) return ref.revision;
    try {
      const file = resolveContainedPlatformPath(
        this.deps.dataRoot,
        `creation-projects/${EntityIdSchema.parse(project.id)}/workspaces/image/${workspaceId}/project.json`,
      );
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { revision?: unknown };
      if (
        typeof parsed.revision === "number" &&
        Number.isSafeInteger(parsed.revision) &&
        parsed.revision >= 1
      ) {
        return parsed.revision;
      }
    } catch {
      // Workspace may not exist yet.
    }
    return 1;
  }

  private imageProviders() {
    if (this.deps.getPluginRegistryConfig) {
      return allImageProviders(this.deps.getPluginRegistryConfig());
    }
    const loaded = loadDomainSliceRegistry({
      repoRoot: this.deps.repoRoot,
      domain: "image",
      fallbackDomainConfigPath: path.join(this.deps.repoRoot, "domains/image/image.plugins.json"),
      hydrateContext: false,
    });
    return normalizeImageProviders(loaded.config.pools.imageProviders ?? []);
  }

  capabilities(): CapabilityDeclaration[] {
    const base = {
      adapterId: this.id,
      workspaceKind: this.workspaceKind,
      requiredTools: [] as string[],
      optionalTools: [] as string[],
      supportsWorkers: false,
      mutatesWorkspace: false,
      requiredWriteClaims: [] as string[],
    };
    return [
      {
        ...base,
        capability: "image.generate",
        description:
          "Generate or import an image asset via configured imageProviders into the image workspace.",
        outputKinds: ["image", "image_png"],
        mutatesWorkspace: true,
      },
      {
        ...base,
        capability: "image.edit",
        description:
          "Crop, upscale, fit aspect, trim borders, remove background, composite overlays, build contact sheets, or compare images deterministically.",
        outputKinds: ["image", "image_png", "report"],
        requiredTools: ["ffmpeg"],
        optionalTools: ["imagemagick", "matte-cutout"],
        mutatesWorkspace: true,
      },
      {
        ...base,
        capability: "image.render_html",
        description: "Render deterministic HTML/CSS/SVG layouts to PNG via headless Chromium.",
        outputKinds: ["image", "image_png"],
        requiredTools: ["chromium"],
        mutatesWorkspace: true,
      },
      {
        ...base,
        capability: "image.render_template",
        description:
          "Render parameterized asset-pack HTML/SVG poster and card templates with [data-fit] auto-sizing via headless Chromium.",
        outputKinds: ["image", "image_png"],
        requiredTools: ["chromium"],
        mutatesWorkspace: true,
      },
      {
        ...base,
        capability: "image.inspect",
        description:
          "Extract deterministic image dimensions, palette swatches, and focal composition tokens.",
        outputKinds: ["report"],
        requiredTools: ["ffmpeg", "ffprobe"],
      },
      {
        ...base,
        capability: "image.verify_qc",
        description:
          "Run deterministic machine QC verifying dimensions, aspect ratio, blank-frame anomalies, black borders, and alpha channel.",
        outputKinds: ["report"],
        requiredTools: ["ffmpeg", "ffprobe"],
      },
    ];
  }

  probe(options?: AdapterProbeOptions): AdapterEnvironmentProbe {
    const requested = options?.requiredTools?.length ? new Set(options.requiredTools) : undefined;
    const tools: AdapterEnvironmentProbe["tools"] = [];
    for (const id of ["ffmpeg", "ffprobe", "chromium", "imagemagick", "matte-cutout"] as const) {
      if (requested && !requested.has(id)) continue;
      const driver = defaultToolDriverRegistry.get(id);
      if (driver) {
        tools.push({
          toolId: id,
          required: id === "ffmpeg" || id === "ffprobe",
          available: id === "chromium" ? Boolean(resolveChromiumExecutable()) : true,
          detail: `Registered Layer-2A tool driver '${id}'`,
        });
      }
    }
    const providers = probeImageProviders(this.imageProviders());
    for (const provider of providers) {
      if (requested && !requested.has(provider.providerId)) continue;
      tools.push({
        toolId: provider.providerId,
        required: false,
        available: provider.available,
        resolvedPath: provider.resolvedCommand,
        detail: provider.detail,
      });
    }
    return {
      adapterId: this.id,
      workspaceKind: this.workspaceKind,
      available: true,
      tools,
      capabilities: this.capabilities(),
      notes:
        "Standalone Image Studio domain adapter supporting generation, HTML/template capture, pro editing, inspection, and deterministic machine QC.",
    };
  }

  resolveRequiredWriteClaims(project: CreationProject, task: PlanTaskRecord): string[] {
    if (
      task.capability !== "image.generate" &&
      task.capability !== "image.edit" &&
      task.capability !== "image.render_html" &&
      task.capability !== "image.render_template"
    ) {
      return [];
    }
    return [workspaceClaimKey(project.id, this.workspaceKind, this.workspaceId(project, task))];
  }

  finalizeSubmissionPatches(input: AdapterPatchContext): DomainPatchOperation[] {
    const { project, task, artifacts } = input;
    if (
      task.capability !== "image.generate" &&
      task.capability !== "image.edit" &&
      task.capability !== "image.render_html" &&
      task.capability !== "image.render_template"
    ) {
      return [];
    }
    const imageArtifact = artifacts.find(
      (entry) => entry.kind === "image" || entry.kind === "image_png",
    );
    if (!imageArtifact) return [];
    const workspaceId = this.workspaceId(project, task);
    const params = task.parameters;
    return [
      {
        workspaceKind: this.workspaceKind,
        workspaceId,
        patchKind: "import_image_asset",
        baseRevision: this.workspaceBaseRevision(project, workspaceId),
        payload: {
          artifactId: imageArtifact.id,
          ...(typeof params.assetId === "string" ? { assetId: params.assetId } : {}),
          ...(typeof params.role === "string" ? { role: params.role } : {}),
          ...(typeof params.providerId === "string" ? { providerId: params.providerId } : {}),
          ...(typeof params.styleAnchorId === "string"
            ? { styleAnchorId: params.styleAnchorId }
            : {}),
          ...(typeof params.seed === "number" ? { seed: params.seed } : {}),
          ...(typeof imageArtifact.metadata?.promptHash === "string"
            ? { promptHash: imageArtifact.metadata.promptHash }
            : {}),
        },
        summary: `Bind ${imageArtifact.filename} into image workspace '${workspaceId}'`,
      },
    ];
  }

  getCheckScope(_checkerId: string): CheckScope {
    return "artifact";
  }

  async executeTask(context: AdapterTaskContext): Promise<AdapterTaskExecutionResult> {
    context.signal.throwIfAborted();
    const { capability, parameters } = context.task;
    const staging = path.resolve(context.stagingDir);
    fs.mkdirSync(staging, { recursive: true });
    const root = fs.realpathSync(staging);

    let filename: string;
    let mimeType = "image/png";
    let metadata: Record<string, unknown> = {};
    const stagedWorkspace = (outputFilename: string, sourcePath?: string) =>
      new StagedImageWorkspace(
        this.deps.dataRoot,
        this.deps.repoRoot,
        context.project.id,
        root,
        outputFilename,
        sourcePath,
      );

    switch (capability) {
      case "image.generate": {
        const sourcePath =
          typeof parameters.sourcePath === "string"
            ? path.resolve(parameters.sourcePath)
            : undefined;
        const stagedInput = Object.values(context.inputArtifacts).find((item) =>
          /\.(png|jpe?g|webp)$/i.test(item.filename),
        );
        if (sourcePath || (stagedInput && parameters.useStagedAsReference !== true)) {
          const src = sourcePath ?? stagedInput!.stagedInputPath;
          const ext = path.extname(src).toLowerCase() || ".png";
          filename = safeFilename(parameters.outputFilename, `generated${ext}`);
          fs.copyFileSync(
            src,
            resolveContainedPlatformPath(root, filename),
            fs.constants.COPYFILE_EXCL,
          );
          mimeType =
            ext === ".jpg" || ext === ".jpeg"
              ? "image/jpeg"
              : ext === ".webp"
                ? "image/webp"
                : "image/png";
          metadata = {
            importedFrom: sourcePath ? "sourcePath" : "stagedInput",
            tokens: extractPlatformImageVisualTokens(resolveContainedPlatformPath(root, filename)),
          };
          break;
        }
        const prompt = typeof parameters.prompt === "string" ? parameters.prompt.trim() : "";
        if (!prompt) throw new Error("image.generate requires prompt or sourcePath");
        filename = safeFilename(parameters.outputFilename, "generated.png");
        const outputPath = resolveContainedPlatformPath(root, filename);
        const references = Array.isArray(parameters.references)
          ? parameters.references.map((item) => ImageReferenceInputSchema.parse(item))
          : undefined;
        const referencePaths = Array.isArray(parameters.referencePaths)
          ? parameters.referencePaths.filter((p): p is string => typeof p === "string")
          : undefined;
        const fitMode =
          typeof parameters.fitMode === "string"
            ? ImageFitModeSchema.parse(parameters.fitMode)
            : "preserve";
        const result = await generateImageWithProvider(
          this.imageProviders(),
          {
            projectId: context.project.id,
            prompt,
            negativePrompt:
              typeof parameters.negativePrompt === "string" ? parameters.negativePrompt : undefined,
            providerId:
              typeof parameters.providerId === "string" ? parameters.providerId : undefined,
            width: positiveInt(parameters.width, 1024),
            height: positiveInt(parameters.height, 1024),
            model: typeof parameters.model === "string" ? parameters.model : undefined,
            seed: typeof parameters.seed === "number" ? parameters.seed : undefined,
            role: typeof parameters.role === "string" ? parameters.role : undefined,
            styleAnchorId:
              typeof parameters.styleAnchorId === "string" ? parameters.styleAnchorId : undefined,
            assetId: typeof parameters.assetId === "string" ? parameters.assetId : undefined,
            references,
            referencePaths,
            allowFallback: parameters.allowFallback === true,
            fitMode,
            outputPath,
          },
          {
            signal: context.signal,
            preferAutomatedOverDelegation: parameters.allowFallback === true,
          },
        );
        if (result.status === "delegate_to_brain") {
          throw new Error(
            `Provider '${result.providerId}' delegates image generation to the external Brain. Generate the image and supply sourcePath or enable an automated provider.`,
          );
        }
        filename = path.basename(result.outputPath);
        metadata = {
          providerId: result.providerId,
          promptHash: result.promptHash,
          model: result.model,
          seed: result.seed,
          revisedPrompt: result.revisedPrompt,
          appliedReferences: result.appliedReferences,
          droppedReferences: result.droppedReferences,
          fallbackTrail: result.fallbackTrail,
          ...(result.resolutionMismatch ? { resolutionMismatch: result.resolutionMismatch } : {}),
        };
        break;
      }

      case "image.edit": {
        const operation = typeof parameters.operation === "string" ? parameters.operation : "crop";
        const inputs = Object.values(context.inputArtifacts);
        const primaryInput =
          (typeof parameters.sourcePath === "string"
            ? path.resolve(parameters.sourcePath)
            : undefined) ?? inputs[0]?.stagedInputPath;

        if (operation === "compare") {
          const secondInput =
            (typeof parameters.sourcePathB === "string"
              ? path.resolve(parameters.sourcePathB)
              : undefined) ?? inputs[1]?.stagedInputPath;
          if (!primaryInput || !secondInput)
            throw new Error("image.edit(compare) requires two input images");
          const metrics = computeImagePairAlignmentMetrics(primaryInput, secondInput);
          filename = safeFilename(parameters.outputFilename, "image-compare.json");
          mimeType = "application/json";
          atomicWritePlatformFile(
            root,
            resolveContainedPlatformPath(root, filename),
            `${JSON.stringify(metrics, null, 2)}\n`,
          );
          metadata = { operation, metrics };
          break;
        }

        if (operation === "contact_sheet") {
          const explicitPaths = Array.isArray(parameters.sourcePaths)
            ? parameters.sourcePaths
                .filter((p): p is string => typeof p === "string")
                .map((p) => path.resolve(p))
            : [];
          const sheetInputs = explicitPaths.length
            ? explicitPaths
            : inputs.map((i) => i.stagedInputPath);
          if (sheetInputs.length === 0) {
            throw new Error("image.edit(contact_sheet) requires at least one image input");
          }
          const columns = positiveInt(parameters.columns, Math.ceil(Math.sqrt(sheetInputs.length)));
          const rows = Math.ceil(sheetInputs.length / columns);
          const tileWidth = positiveInt(parameters.tileWidth, 320);
          const tileHeight = positiveInt(parameters.tileHeight, 180);
          const sheetWidth = columns * (tileWidth + 8) + 8;
          const sheetHeight = rows * (tileHeight + 8) + 8;
          if (sheetWidth * sheetHeight > 64_000_000) {
            throw new Error(
              "Contact sheet would exceed the 64 MP safety cap. Reduce tile size or columns.",
            );
          }
          filename = safeFilename(parameters.outputFilename, "contact-sheet.png");
          const dest = resolveContainedPlatformPath(root, filename);
          const tileTemp = fs.mkdtempSync(path.join(root, ".tiles-"));
          try {
            const tileFilters = [
              `scale=${tileWidth}:${tileHeight}:force_original_aspect_ratio=decrease:flags=lanczos`,
              `pad=${tileWidth}:${tileHeight}:(ow-iw)/2:(oh-ih)/2:color=0x171717`,
              "setsar=1",
              "format=rgb24",
            ].join(",");
            for (const [idx, src] of sheetInputs.entries()) {
              await runFfmpeg(
                [
                  "-hide_banner",
                  "-v",
                  "error",
                  "-nostdin",
                  "-filter_threads",
                  "1",
                  "-i",
                  src,
                  "-vf",
                  tileFilters,
                  "-frames:v",
                  "1",
                  "-threads",
                  "1",
                  "-update",
                  "1",
                  path.join(tileTemp, `${idx}.png`),
                ],
                { signal: context.signal },
              );
            }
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
                path.join(tileTemp, "%d.png"),
                "-vf",
                `tile=${columns}x${rows}:nb_frames=${sheetInputs.length}:padding=8:margin=8:color=0x171717`,
                "-frames:v",
                "1",
                "-threads",
                "1",
                "-update",
                "1",
                dest,
              ],
              { signal: context.signal },
            );
          } finally {
            fs.rmSync(tileTemp, { recursive: true, force: true });
          }
          metadata = { operation, columns, rows, count: sheetInputs.length };
          break;
        }

        if (!primaryInput) throw new Error(`image.edit(${operation}) requires a source image`);
        if (operation === "fit_aspect") {
          const requestedFilename = safeFilename(parameters.outputFilename, "fit_aspect.png");
          const extension = path.extname(requestedFilename).slice(1).toLowerCase();
          const formatSchema = ImageFitAspectOptionsSchema.shape.format;
          const format =
            parameters.format === undefined
              ? (formatSchema.safeParse(extension).data ?? "png")
              : formatSchema.parse(parameters.format);
          const ext = format === "jpeg" ? "jpg" : format;
          const jpegExtensionMatches = ext === "jpg" && extension === "jpeg";
          filename =
            parameters.format === undefined || ext === extension || jpegExtensionMatches
              ? requestedFilename
              : `${path.parse(requestedFilename).name}.${ext}`;
          mimeType = ext === "jpg" ? "image/jpeg" : `image/${ext}`;
          const options = ImageFitAspectOptionsSchema.parse({
            ...parameters,
            sourceAssetId: "staged-input",
            width: positiveInt(parameters.width, 1024),
            height: positiveInt(parameters.height, 1024),
            format,
          });
          await fitAspectImage(
            stagedWorkspace(filename, primaryInput),
            context.project.id,
            options,
            context.signal,
          );
          metadata = {
            operation,
            tokens: extractPlatformImageVisualTokens(resolveContainedPlatformPath(root, filename)),
          };
          break;
        }
        filename = safeFilename(parameters.outputFilename, `${operation}.png`);
        const dest = resolveContainedPlatformPath(root, filename);
        if (operation === "remove_background") {
          const options = ImageRemoveBackgroundOptionsSchema.parse({
            ...parameters,
            sourceAssetId: "staged-input",
          });
          await removeBackgroundImage(
            stagedWorkspace(filename, primaryInput),
            context.project.id,
            options,
            context.signal,
          );
          metadata = { operation, tokens: extractPlatformImageVisualTokens(dest) };
          break;
        }

        if (operation === "composite") {
          const overlayInput =
            (typeof parameters.overlayPath === "string"
              ? path.resolve(parameters.overlayPath)
              : undefined) ?? inputs[1]?.stagedInputPath;
          if (!overlayInput) {
            throw new Error("image.edit(composite) requires overlayPath or a second staged image");
          }
          const x = typeof parameters.x === "number" ? Math.trunc(parameters.x) : 0;
          const y = typeof parameters.y === "number" ? Math.trunc(parameters.y) : 0;
          const opacity =
            typeof parameters.opacity === "number" &&
            parameters.opacity >= 0 &&
            parameters.opacity <= 1
              ? parameters.opacity
              : 1;
          const ovSteps = ["format=rgba"];
          if (
            typeof parameters.overlayWidth === "number" ||
            typeof parameters.overlayHeight === "number"
          ) {
            ovSteps.push(
              `scale=${typeof parameters.overlayWidth === "number" ? parameters.overlayWidth : -1}:${typeof parameters.overlayHeight === "number" ? parameters.overlayHeight : -1}:flags=lanczos`,
            );
          }
          if (opacity < 1) ovSteps.push(`colorchannelmixer=aa=${opacity}`);
          await runFfmpeg(
            [
              "-hide_banner",
              "-v",
              "error",
              "-nostdin",
              "-filter_threads",
              "1",
              "-i",
              primaryInput,
              "-i",
              overlayInput,
              "-filter_complex",
              `[1:v]${ovSteps.join(",")}[ov];[0:v]format=rgba[base];[base][ov]overlay=${x}:${y}:format=auto`,
              "-frames:v",
              "1",
              "-threads",
              "1",
              "-update",
              "1",
              dest,
            ],
            { signal: context.signal },
          );
          metadata = { operation, x, y, opacity, tokens: extractPlatformImageVisualTokens(dest) };
          break;
        }

        const filters: string[] = [];
        if (operation === "trim_border") {
          const limit = typeof parameters.limit === "number" ? parameters.limit : 24;
          const round = typeof parameters.round === "number" ? parameters.round : 2;
          const dims = probeImageDimensions(primaryInput);
          const probeRes = runFfmpegSync(
            [
              "-hide_banner",
              "-nostdin",
              "-i",
              primaryInput,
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
          const matches = [
            ...String(probeRes.stderr ?? "").matchAll(/\bcrop=(\d+):(\d+):(\d+):(\d+)\b/g),
          ];
          const last = matches.at(-1);
          if (last) {
            const cw = Number.parseInt(last[1]!, 10);
            const ch = Number.parseInt(last[2]!, 10);
            const cx = Number.parseInt(last[3]!, 10);
            const cy = Number.parseInt(last[4]!, 10);
            if (cw > 0 && ch > 0 && (cw < dims.width || ch < dims.height)) {
              filters.push(`crop=${cw}:${ch}:${cx}:${cy}:exact=1`);
            }
          }
        } else {
          const cropRect = parameters.cropRect as
            | { x?: number; y?: number; width?: number; height?: number }
            | undefined;
          if (
            cropRect &&
            typeof cropRect.width === "number" &&
            typeof cropRect.height === "number"
          ) {
            filters.push(
              `crop=${cropRect.width}:${cropRect.height}:${cropRect.x ?? 0}:${cropRect.y ?? 0}:exact=1`,
            );
          }
          const width = typeof parameters.width === "number" ? parameters.width : undefined;
          const height = typeof parameters.height === "number" ? parameters.height : undefined;
          if (width || height) {
            filters.push(`scale=${width ?? -1}:${height ?? -1}:flags=lanczos`);
          }
          if (operation === "upscale" && parameters.sharpen === true) {
            filters.push("unsharp=5:5:0.5:5:5:0");
          }
        }
        await runFfmpeg(
          [
            "-hide_banner",
            "-v",
            "error",
            "-nostdin",
            "-filter_threads",
            "1",
            "-i",
            primaryInput,
            ...(filters.length ? ["-vf", filters.join(",")] : []),
            "-frames:v",
            "1",
            "-threads",
            "1",
            "-update",
            "1",
            dest,
          ],
          { signal: context.signal },
        );
        metadata = { operation, tokens: extractPlatformImageVisualTokens(dest) };
        break;
      }

      case "image.render_html": {
        const htmlContent =
          typeof parameters.htmlContent === "string" ? parameters.htmlContent : undefined;
        const url = typeof parameters.url === "string" ? parameters.url : undefined;
        if (!htmlContent && !url) throw new Error("image.render_html requires htmlContent or url");
        filename = safeFilename(parameters.outputFilename, "html-capture.png");
        const deviceScaleFactor =
          typeof parameters.deviceScaleFactor === "number" &&
          parameters.deviceScaleFactor >= 1 &&
          parameters.deviceScaleFactor <= 3
            ? parameters.deviceScaleFactor
            : 1;
        const omitBackground = parameters.omitBackground === true;
        await renderHtmlToImage(
          stagedWorkspace(filename),
          context.project.id,
          {
            htmlContent: url ? undefined : htmlContent,
            url,
            width: positiveInt(parameters.width, 1080),
            height: positiveInt(parameters.height, 1080),
            deviceScaleFactor,
            omitBackground,
            waitMs:
              typeof parameters.waitMs === "number" && parameters.waitMs > 0
                ? Math.min(Math.trunc(parameters.waitMs), 60_000)
                : undefined,
          },
          context.signal,
        );
        metadata = {
          deviceScaleFactor,
          omitBackground,
          tokens: extractPlatformImageVisualTokens(resolveContainedPlatformPath(root, filename)),
        };
        break;
      }

      case "image.render_template": {
        const presetId = typeof parameters.presetId === "string" ? parameters.presetId.trim() : "";
        if (!presetId) throw new Error("image.render_template requires presetId");
        const stagedInput = Object.values(context.inputArtifacts).find((item) =>
          /\.(png|jpe?g|webp)$/i.test(item.filename),
        );
        const imagePath =
          (typeof parameters.imagePath === "string"
            ? path.resolve(parameters.imagePath)
            : undefined) ?? stagedInput?.stagedInputPath;
        const options = ImageRenderTemplateOptionsSchema.parse({
          presetId,
          props: parameters.props,
          imageAssetId: imagePath ? "staged-input" : undefined,
          fontId: parameters.fontId,
          width: positiveInt(parameters.width, 0) || undefined,
          height: positiveInt(parameters.height, 0) || undefined,
          deviceScaleFactor: parameters.deviceScaleFactor,
          omitBackground: parameters.omitBackground === true,
        });
        filename = safeFilename(parameters.outputFilename, `${presetId}.png`);
        const rendered = await renderImageTemplateAsset(
          stagedWorkspace(filename, imagePath),
          this.deps.repoRoot,
          context.project.id,
          options,
          context.signal,
        );
        metadata = {
          presetId: rendered.template.id,
          fontId: rendered.usedFontId,
          tokens: extractPlatformImageVisualTokens(resolveContainedPlatformPath(root, filename)),
        };
        break;
      }

      case "image.inspect": {
        const stagedInput = Object.values(context.inputArtifacts).find((item) =>
          /\.(png|jpe?g|webp|gif|bmp|tiff?|avif)$/i.test(item.filename),
        );
        const target =
          (typeof parameters.imagePath === "string"
            ? path.resolve(parameters.imagePath)
            : undefined) ?? stagedInput?.stagedInputPath;
        if (!target) throw new Error("image.inspect requires imagePath or a staged image artifact");
        const tokens = extractPlatformImageVisualTokens(target);
        filename = safeFilename(parameters.outputFilename, "image-tokens.json");
        mimeType = "application/json";
        atomicWritePlatformFile(
          root,
          resolveContainedPlatformPath(root, filename),
          `${JSON.stringify(tokens, null, 2)}\n`,
        );
        metadata = { tokens };
        break;
      }

      case "image.verify_qc": {
        const stagedInput = Object.values(context.inputArtifacts).find((item) =>
          /\.(png|jpe?g|webp|gif|bmp|tiff?|avif)$/i.test(item.filename),
        );
        const target =
          (typeof parameters.imagePath === "string"
            ? path.resolve(parameters.imagePath)
            : undefined) ?? stagedInput?.stagedInputPath;
        if (!target)
          throw new Error("image.verify_qc requires imagePath or a staged image artifact");
        const qc = evaluateArtifactQc(target, parameters);
        filename = safeFilename(parameters.outputFilename, "image-qc-report.json");
        mimeType = "application/json";
        atomicWritePlatformFile(
          root,
          resolveContainedPlatformPath(root, filename),
          `${JSON.stringify(qc, null, 2)}\n`,
        );
        metadata = qc;
        break;
      }

      default:
        throw new Error(`Unsupported image capability '${capability}'`);
    }

    const output: StagedOutputFile = {
      stagedRelativePath: filename,
      filename,
      kind: context.task.outputSpec.kind,
      mimeType,
      metadata,
    };
    return {
      submission: {
        taskId: context.task.id,
        attemptId: context.attempt.attemptId,
        summary: `${capability} wrote ${filename}`,
        outputs: [output],
        patches: [],
        selfChecks: [],
      },
    };
  }

  async runCheck(
    input: Parameters<NonNullable<DomainAdapter["runCheck"]>>[0],
  ): Promise<Omit<CheckResult, "id" | "createdAt">> {
    if (input.checkerId === "image.inspect_tokens") {
      try {
        const tokens = extractPlatformImageVisualTokens(input.artifactPath ?? "");
        return {
          projectId: input.project.id,
          planId: input.task.planId,
          taskId: input.task.id,
          attemptId: input.attempt.attemptId,
          checkerId: input.checkerId,
          kind: "automatic",
          verdict: tokens.width > 0 && tokens.height > 0 ? "passed" : "failed",
          blocking: true,
          summary: `Verified image ${tokens.width}x${tokens.height} (${tokens.aspectRatio}), focal=${tokens.focalRegion}`,
          metrics: { ...tokens },
          evidence: [],
        };
      } catch (error) {
        return {
          projectId: input.project.id,
          planId: input.task.planId,
          taskId: input.task.id,
          attemptId: input.attempt.attemptId,
          checkerId: input.checkerId,
          kind: "automatic",
          verdict: "failed",
          blocking: true,
          summary: error instanceof Error ? error.message : String(error),
          metrics: {},
          evidence: [],
        };
      }
    }
    if (input.checkerId === "image.verify_qc") {
      try {
        const qc = evaluateArtifactQc(input.artifactPath ?? "", input.task.parameters);
        return {
          projectId: input.project.id,
          planId: input.task.planId,
          taskId: input.task.id,
          attemptId: input.attempt.attemptId,
          checkerId: input.checkerId,
          kind: "automatic",
          verdict: qc.passed ? "passed" : "failed",
          blocking: true,
          summary: qc.passed
            ? `Image machine QC passed (${qc.warnings.length} warnings)`
            : `Image machine QC failed: ${qc.blockingIssues.join("; ")}`,
          metrics: { ...qc.metrics, warnings: qc.warnings, blockingIssues: qc.blockingIssues },
          evidence: [],
        };
      } catch (error) {
        return {
          projectId: input.project.id,
          planId: input.task.planId,
          taskId: input.task.id,
          attemptId: input.attempt.attemptId,
          checkerId: input.checkerId,
          kind: "automatic",
          verdict: "failed",
          blocking: true,
          summary: error instanceof Error ? error.message : String(error),
          metrics: {},
          evidence: [],
        };
      }
    }
    throw new Error(`Unknown image checker '${input.checkerId}'`);
  }
}
