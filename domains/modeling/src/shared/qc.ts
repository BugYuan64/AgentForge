import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { ModelingPromptSpec } from "../../../../platform/contracts/index.js";
import {
  platformShortId,
  sha256Buffer,
  sha256CanonicalJson,
  sha256FileStream,
} from "../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";
import { runFfprobeSync } from "../../../../platform/drivers/ffmpegDriver.js";
import { inspectGlbFile, validateSvgBlueprint } from "./glbInspect.js";
import { readModelingParityManifest } from "./modelingParity.js";
import { analyzeModelingFrame, composeModelingPreviewStrip } from "./previewInspect.js";
import { loadCompiledModelingSpec } from "./promptBridge.js";

export const ModelingQcCheckSchema = z.object({
  id: z.string().min(1),
  verdict: z.enum(["passed", "failed", "warning"]),
  blocking: z.boolean(),
  summary: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type ModelingQcCheck = z.infer<typeof ModelingQcCheckSchema>;

const ModelingLightingProvenanceSchema = z.object({
  sourceType: z.enum([
    "photographic_hdri",
    "procedural_hdri",
    "procedural_sky",
    "studio_lights",
    "unknown",
  ]),
  assetId: z.string().optional(),
  sha256: z.string().optional(),
});

export const ModelingQcReportSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  qcId: z.string().min(1),
  projectId: z.string().min(1),
  contentHash: z.string().min(1),
  contentHashSource: z.enum(["caller", "computed"]).optional(),
  compiledSpecHash: z.string().optional(),
  parityManifestPath: z.string().optional(),
  parityManifestSha256: z.string().optional(),
  lightingProvenance: ModelingLightingProvenanceSchema.optional(),
  state: z.enum(["passed", "failed"]),
  checks: z.array(ModelingQcCheckSchema),
  glbPath: z.string().optional(),
  glbSha256: z.string().optional(),
  blueprintSvgPath: z.string().optional(),
  blueprintSvgSha256: z.string().optional(),
  contactSheetPath: z.string().optional(),
  contactSheetSha256: z.string().optional(),
  videoPath: z.string().optional(),
  videoSha256: z.string().optional(),
  framePaths: z.array(z.string()).default([]),
  unverifiedItems: z.array(z.string()).default([]),
  createdAt: z.string(),
});
export type ModelingQcReport = z.infer<typeof ModelingQcReportSchema>;

export const MODELING_QC_LATEST_REL = "qc/latest.json" as const;

interface VideoQcExpectations {
  expectedDurationSec?: number;
  expectedFps?: number;
  durationToleranceSec?: number;
}

function parseProbeNumber(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) {
    return undefined;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function checkRenderedVideo(
  absVideo: string,
  { expectedDurationSec, expectedFps, durationToleranceSec = 0.08 }: VideoQcExpectations,
): ModelingQcCheck {
  const probe = runFfprobeSync([
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=width,height,r_frame_rate,avg_frame_rate,nb_frames,duration,codec_name,pix_fmt",
    "-show_entries",
    "format=duration",
    "-of",
    "json",
    absVideo,
  ]);
  if (probe.error) throw probe.error;
  if (probe.status !== 0) {
    throw new Error(probe.stderr?.trim() || "ffprobe exited unsuccessfully.");
  }
  const metadata = JSON.parse(probe.stdout) as {
    streams?: Record<string, unknown>[];
    format?: { duration?: unknown };
  };
  const stream = metadata.streams?.[0];
  if (!stream) throw new Error("No video stream found.");

  const width = parseProbeNumber(stream.width);
  const height = parseProbeNumber(stream.height);
  const rate = typeof stream.r_frame_rate === "string" ? stream.r_frame_rate.split("/") : [];
  const numerator = parseProbeNumber(rate[0]);
  const denominator = parseProbeNumber(rate[1]);
  const fps =
    numerator !== undefined && numerator > 0 && denominator !== undefined && denominator > 0
      ? parseProbeNumber(numerator / denominator)
      : undefined;
  const duration = parseProbeNumber(stream.duration) ?? parseProbeNumber(metadata.format?.duration);
  const reportedFrames = parseProbeNumber(stream.nb_frames);
  const nbFrames =
    reportedFrames ??
    (duration !== undefined && fps !== undefined ? Math.round(duration * fps) : undefined);
  const warnings: string[] = [];
  if (reportedFrames === undefined) {
    warnings.push(
      nbFrames === undefined
        ? "ffprobe did not report nb_frames and the frame count could not be estimated."
        : "ffprobe did not report nb_frames. The frame count was estimated from duration and fps.",
    );
  }

  const expectedFrames =
    expectedDurationSec !== undefined && expectedFps !== undefined
      ? Math.round(expectedDurationSec * expectedFps)
      : undefined;
  const issues: string[] = [];
  if (width === undefined || width <= 0 || height === undefined || height <= 0) {
    issues.push("Video stream must have positive width and height.");
  }
  if (
    expectedFrames !== undefined &&
    reportedFrames !== undefined &&
    reportedFrames !== expectedFrames
  ) {
    issues.push(`Video has ${reportedFrames} frames. Expected ${expectedFrames}.`);
  }
  if (expectedDurationSec !== undefined) {
    if (duration === undefined) {
      issues.push("ffprobe did not report a video duration.");
    } else if (Math.abs(duration - expectedDurationSec) > durationToleranceSec) {
      issues.push("Video duration is outside the expected tolerance.");
    }
  }

  return {
    id: "rendered_video_qc",
    verdict: issues.length ? "failed" : "passed",
    blocking: true,
    summary: issues.length ? issues.join(" ") : "Verified rendered video metadata.",
    details: {
      width,
      height,
      fps,
      nbFrames,
      duration,
      codecName: stream.codec_name,
      pixFmt: stream.pix_fmt,
      expectedFrames,
      expectedDurationSec,
      warnings,
    },
  };
}

export interface RunModelingQcOptions extends VideoQcExpectations {
  projectDir?: string;
  projectId: string;
  contentHash?: string;
  compiledSpecPath?: string;
  compiledSpecHash?: string;
  purposeMode?: ModelingPromptSpec["purposeMode"];
  targetDelivery?: ModelingPromptSpec["targetDelivery"];
  requireRealTimeParity?: boolean;
  lightingProvenance?: z.infer<typeof ModelingLightingProvenanceSchema>;
  parityManifestPath?: string;
  hdriPath?: string;
  htmlHudAudit?: {
    expectedMode?: string;
    overlayAreaRatio?: number;
    overlapsHeroCenter?: boolean;
    telemetryTextMatches?: string[];
    cleanGalleryPassed?: boolean;
  };
  glbPath?: string;
  blueprintSvgPath?: string;
  framePaths?: string[];
  polycountBudget?: number;
  maxTextureDimensionBudget?: number;
  requireUv?: boolean;
  requireTextures?: boolean;
  requireBlueprintSvg?: boolean;
  composeContactSheet?: boolean;
  expectedGroundZ?: number;
  groundTolerance?: number;
  videoPath?: string;
}

export function runModelingQc(options: RunModelingQcOptions): ModelingQcReport {
  const checks: ModelingQcCheck[] = [];
  const compiled = loadCompiledModelingSpec(options.compiledSpecPath ?? options.projectDir);
  const spec = compiled?.spec;
  const compiledSpecHash =
    options.compiledSpecHash ?? (compiled ? sha256FileStream(compiled.path).sha256 : undefined);
  const purposeMode = options.purposeMode ?? spec?.purposeMode;
  const targetDelivery = options.targetDelivery ?? spec?.targetDelivery;
  const { lightingProvenance, htmlHudAudit } = options;
  let glbSha256: string | undefined;
  let blueprintSvgSha256: string | undefined;
  let contactSheetPath: string | undefined;
  let contactSheetSha256: string | undefined;
  const videoPath = options.videoPath === undefined ? undefined : path.resolve(options.videoPath);
  let videoSha256: string | undefined;

  if (options.glbPath) {
    const abs = path.resolve(options.glbPath);
    if (!fs.statSync(abs, { throwIfNoEntry: false })?.isFile()) {
      checks.push({
        id: "glb_file_exists",
        verdict: "failed",
        blocking: true,
        summary: `GLB file not found: ${abs}`,
      });
    } else {
      const requiresBake =
        targetDelivery === "web_threejs" ||
        targetDelivery === "godot_game" ||
        targetDelivery === "interactive_html_showcase" ||
        spec?.bakePolicy?.required === true;
      const effectiveRequireUv = options.requireUv ?? requiresBake;
      const effectiveRequireTextures =
        options.requireTextures ??
        (requiresBake && effectiveRequireUv && Boolean(spec?.materials.length));
      glbSha256 = sha256FileStream(abs).sha256;
      const report = inspectGlbFile(abs, {
        polycountBudget: options.polycountBudget,
        maxTextureDimensionBudget: options.maxTextureDimensionBudget,
        requireUv: effectiveRequireUv,
      });
      checks.push({
        id: "glb_structure_and_budget",
        verdict: report.valid ? "passed" : "failed",
        blocking: true,
        summary: report.valid
          ? `Valid GLB 2.0 (${report.meshCount} meshes, ${report.triangleCount ?? 0} tris)`
          : report.errors.join("; "),
        details: { ...report },
      });
      const scene = report.sceneDiagnostics;
      if (scene) {
        const missingBindings = scene.missingUvBindingsCount;
        const requiresParity =
          options.requireRealTimeParity === true ||
          targetDelivery === "web_threejs" ||
          targetDelivery === "interactive_html_showcase";
        checks.push({
          id: "glb_uv_channel_bindings",
          verdict: missingBindings === 0 ? "passed" : requiresParity ? "failed" : "warning",
          blocking: requiresParity,
          summary:
            missingBindings === 0
              ? "Active GLB primitives provide the UV sets referenced by their materials."
              : `Active GLB primitives have ${missingBindings} missing material UV binding(s).`,
          details: {
            missingUvBindingsCount: missingBindings,
            materialCoverage: scene.materialCoverage.filter(
              (material) => material.missingReferencedUvSets.length > 0,
            ),
          },
        });
        if (purposeMode === "3d_scene_env") {
          const { distinctUsedMaterialCount, distinctUsedImageCount } = scene;
          const sparseTextures = distinctUsedMaterialCount >= 4 && distinctUsedImageCount <= 1;
          checks.push({
            id: "glb_material_texture_diversity",
            verdict: sparseTextures ? "warning" : "passed",
            blocking: false,
            summary: sparseTextures
              ? "Four or more active materials reference at most one image. Review whether the GLB preserves the intended surface variation."
              : "Recorded texture image coverage for active scene materials.",
            details: { distinctUsedMaterialCount, distinctUsedImageCount },
          });
        }
      }
      const groundingBounds = report.worldBounds ?? report.bounds;
      if (groundingBounds && options.expectedGroundZ !== undefined) {
        const { expectedGroundZ } = options;
        const measuredMinY = groundingBounds.min[1];
        const delta = Math.abs(measuredMinY - expectedGroundZ);
        const tol = Math.max(0, options.groundTolerance ?? 0.02);
        const grounded = delta <= tol;
        checks.push({
          id: "glb_grounding_check",
          verdict: grounded ? "passed" : "failed",
          blocking: true,
          summary: grounded
            ? "GLB minimum Y is within the ground tolerance."
            : "GLB minimum Y is outside the ground tolerance.",
          details: { measuredMinY, expectedGroundZ, delta, groundTolerance: tol },
        });
      }
      if (effectiveRequireTextures && report.textureCount === 0) {
        checks.push({
          id: "glb_baked_textures_required",
          verdict: "failed",
          blocking: true,
          summary:
            "Real-time GLB delivery with materials requires baked PBR textures (textureCount > 0). Procedural shaders alone do not export to GLB.",
        });
      }
      if (report.warnings?.length) {
        checks.push({
          id: "glb_quality_warnings",
          verdict: "warning",
          blocking: false,
          summary: report.warnings.join("; "),
          details: { warnings: report.warnings },
        });
      }
    }
  }

  if (options.blueprintSvgPath || options.requireBlueprintSvg) {
    if (!options.blueprintSvgPath) {
      checks.push({
        id: "svg_blueprint_verify",
        verdict: "failed",
        blocking: true,
        summary: "Missing required SVG blueprint.",
      });
    } else {
      const abs = path.resolve(options.blueprintSvgPath);
      const svg = validateSvgBlueprint(abs, { isPath: true });
      if (fs.statSync(abs, { throwIfNoEntry: false })?.isFile()) {
        blueprintSvgSha256 = sha256FileStream(abs).sha256;
      }
      checks.push({
        id: "svg_blueprint_verify",
        verdict: svg.ok ? "passed" : "failed",
        blocking: true,
        summary: svg.ok
          ? `Valid SVG blueprint (${svg.primitiveCount} primitives${svg.viewBox ? `, viewBox='${svg.viewBox}'` : ""})`
          : svg.errors.join("; "),
        details: { ...svg },
      });
    }
  }

  const existingFrames = (options.framePaths ?? [])
    .map((p) => path.resolve(p))
    .filter((p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile());

  if (existingFrames.length > 0) {
    if (options.composeContactSheet && options.projectDir) {
      const stripOut = resolveContainedPlatformPath(options.projectDir, "qc/contact-sheet.png");
      const strip = composeModelingPreviewStrip({
        framePaths: existingFrames,
        outputStripPath: stripOut,
        projectDir: options.projectDir,
        sourcePath: options.glbPath,
        contentHash: options.contentHash,
      });
      contactSheetPath = strip.stripPath;
      contactSheetSha256 = strip.stripSha256;
      checks.push({
        id: "rendered_frames_qc",
        verdict: strip.ok ? "passed" : "failed",
        blocking: true,
        summary: strip.ok
          ? `Verified ${existingFrames.length} rendered frame(s)`
          : strip.blockingIssues.join("; "),
        details: {
          frozenFrameAlert: strip.frozenFrameAlert,
          warnings: [
            ...strip.warnings,
            ...strip.frames.flatMap((frame) => frame.visualSignals?.advisoryHints ?? []),
          ],
          frames: strip.frames,
        },
      });
    } else {
      const issues: string[] = [];
      const frames = existingFrames.map((frame) => analyzeModelingFrame(frame).metrics);
      for (const frame of frames) {
        if (!frame.decoded) issues.push(...frame.warnings);
        if (frame.isNearBlack) issues.push(`Near-black: ${path.basename(frame.path)}`);
        if (frame.isNearWhite) issues.push(`Near-white: ${path.basename(frame.path)}`);
      }
      checks.push({
        id: "rendered_frames_qc",
        verdict: issues.length === 0 ? "passed" : "failed",
        blocking: true,
        summary:
          issues.length === 0
            ? `Verified ${existingFrames.length} rendered frame(s)`
            : issues.join("; "),
        details: {
          frames,
          warnings: frames.flatMap((frame) => [
            ...frame.warnings,
            ...(frame.visualSignals?.advisoryHints ?? []),
          ]),
        },
      });
    }
  }

  if (videoPath !== undefined) {
    try {
      if (!fs.statSync(videoPath, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Rendered video file not found at ${videoPath}.`);
      }
      videoSha256 = sha256FileStream(videoPath).sha256;
      checks.push(checkRenderedVideo(videoPath, options));
    } catch (error) {
      const operation = videoSha256
        ? "ffprobe failed for rendered video"
        : "Cannot read rendered video";
      checks.push({
        id: "rendered_video_qc",
        verdict: "failed",
        blocking: true,
        summary: `${operation}: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  if (htmlHudAudit) {
    const failed =
      htmlHudAudit.expectedMode === "clean_gallery" && htmlHudAudit.cleanGalleryPassed === false;
    checks.push({
      id: "html_clean_gallery_hud",
      verdict: failed ? "failed" : "passed",
      blocking: failed,
      summary: failed
        ? "The clean-gallery HUD audit failed. Review telemetry overlays and hero occlusion."
        : "Recorded the supplied HTML HUD audit.",
      details: { ...htmlHudAudit },
    });
  }

  let parity: ReturnType<typeof readModelingParityManifest>;
  const expectedLightingSha256 = lightingProvenance?.sha256;
  if (
    options.parityManifestPath !== undefined ||
    options.hdriPath !== undefined ||
    expectedLightingSha256 !== undefined
  ) {
    const warnings: string[] = [];
    const explicitManifest = options.parityManifestPath !== undefined;
    try {
      parity = readModelingParityManifest(options.parityManifestPath ?? options.projectDir, {
        strict: explicitManifest,
      });
    } catch {
      // An invalid explicit manifest is reported below, alongside a missing one.
    }
    if (explicitManifest && !parity) {
      warnings.push(`Could not load parity manifest: ${options.parityManifestPath}.`);
    }

    const declaredHdriPath = options.hdriPath ?? parity?.manifest.world?.hdriPath;
    const expectedManifestSha256 = parity?.manifest.world?.hdriSha256;
    const hdriCandidates: string[] = [];
    if (declaredHdriPath?.trim()) {
      if (options.hdriPath !== undefined || path.isAbsolute(declaredHdriPath)) {
        hdriCandidates.push(path.resolve(declaredHdriPath));
      }
      if (parity) hdriCandidates.push(path.resolve(path.dirname(parity.path), declaredHdriPath));
      if (options.projectDir)
        hdriCandidates.push(path.resolve(options.projectDir, declaredHdriPath));
    }
    const hdriPath = hdriCandidates.find((candidate) =>
      fs.statSync(candidate, { throwIfNoEntry: false })?.isFile(),
    );
    const actualHdriSha256 = hdriPath ? sha256FileStream(hdriPath).sha256 : undefined;
    const mismatch = [expectedManifestSha256, expectedLightingSha256].some(
      (expected) =>
        expected !== undefined &&
        actualHdriSha256 !== undefined &&
        expected.trim().toLowerCase() !== actualHdriSha256,
    );
    if (options.hdriPath !== undefined && !hdriPath) {
      warnings.push(`HDRI file not found: ${options.hdriPath}.`);
    } else if (
      parity &&
      !hdriPath &&
      (expectedManifestSha256 !== undefined || expectedLightingSha256 !== undefined)
    ) {
      warnings.push("Could not locate the HDRI file to verify its declared SHA-256.");
    }

    if (mismatch) {
      checks.push({
        id: "parity_hdri_consistency",
        verdict: "failed",
        blocking: true,
        summary: [
          "HDRI SHA-256 mismatch with the parity manifest or lighting provenance.",
          ...warnings,
        ].join(" "),
        details: { expectedManifestSha256, expectedLightingSha256, actualHdriSha256, hdriPath },
      });
    } else if (warnings.length > 0) {
      checks.push({
        id: "parity_hdri_consistency",
        verdict: "warning",
        blocking: false,
        summary: warnings.join(" "),
      });
    } else if (parity || (actualHdriSha256 && expectedLightingSha256)) {
      let summary = "Recorded parity manifest check (no expected HDRI SHA-256 declared).";
      if (actualHdriSha256 && expectedManifestSha256) {
        summary = "Verified HDRI SHA-256 matches parity manifest.";
      } else if (actualHdriSha256 && expectedLightingSha256) {
        summary = "Verified HDRI SHA-256 matches lighting provenance.";
      }
      checks.push({
        id: "parity_hdri_consistency",
        verdict: "passed",
        blocking: false,
        summary,
      });
    }
  }

  if (checks.length === 0) {
    checks.push({
      id: "no_inputs_provided",
      verdict: "failed",
      blocking: true,
      summary: "No GLB, SVG blueprint, or rendered frames were supplied to modeling QC.",
    });
  }

  if (compiled?.compiledSpecStatus && compiled.compiledSpecStatus !== "valid") {
    checks.push({
      id: "compiled_spec_integrity",
      verdict: "warning",
      blocking: false,
      summary:
        compiled.warnings?.join("; ") ||
        `compiled-spec.json status: ${compiled.compiledSpecStatus}`,
      details: {
        compiledSpecStatus: compiled.compiledSpecStatus,
        warnings: compiled.warnings ?? [],
      },
    });
  }

  if (lightingProvenance) {
    const reviewLighting =
      purposeMode === "3d_scene_env" &&
      (lightingProvenance.sourceType === "procedural_sky" ||
        lightingProvenance.sourceType === "unknown");
    checks.push({
      id: "lighting_provenance_audit",
      verdict: reviewLighting ? "warning" : "passed",
      blocking: false,
      summary: reviewLighting
        ? "Review sky and reflection realism for the declared lighting source."
        : "Recorded the declared lighting provenance.",
      details: { ...lightingProvenance },
    });
  }

  const failedBlocking = checks.some((c) => c.blocking && c.verdict === "failed");
  const callerContentHash = options.contentHash?.trim();
  const report = ModelingQcReportSchema.parse({
    schemaVersion: 1,
    qcId: platformShortId("mqc"),
    projectId: options.projectId,
    contentHash:
      callerContentHash ||
      sha256CanonicalJson({
        schemaVersion: 1,
        glbSha256,
        compiledSpecHash,
        blueprintSvgSha256,
        contactSheetSha256,
        videoSha256,
        framePaths: existingFrames.map((p) => path.basename(p)),
      }),
    contentHashSource: callerContentHash ? "caller" : "computed",
    compiledSpecHash,
    parityManifestPath: parity?.path,
    parityManifestSha256: parity ? sha256Buffer(parity.bytes) : undefined,
    lightingProvenance,
    state: failedBlocking ? "failed" : "passed",
    checks,
    glbPath: options.glbPath ? path.resolve(options.glbPath) : undefined,
    glbSha256,
    blueprintSvgPath: options.blueprintSvgPath ? path.resolve(options.blueprintSvgPath) : undefined,
    blueprintSvgSha256,
    contactSheetPath,
    contactSheetSha256,
    videoPath,
    videoSha256,
    framePaths: existingFrames,
    unverifiedItems: [
      "Subjective silhouette elegance, art direction, and PBR visual appeal require multimodal visual_review or human acceptance.",
      "Exact CAD watertight manifold proof requires external geometric/topology solver if non-indexed or compressed.",
    ],
    createdAt: new Date().toISOString(),
  });

  if (options.projectDir) {
    const root = path.resolve(options.projectDir);
    const outLatest = resolveContainedPlatformPath(root, MODELING_QC_LATEST_REL);
    const outHist = resolveContainedPlatformPath(root, `qc/${report.qcId}.json`);
    const json = `${JSON.stringify(report, null, 2)}\n`;
    atomicWritePlatformFile(root, outHist, json);
    atomicWritePlatformFile(root, outLatest, json);
  }
  return report;
}

export function showModelingQc(
  projectDir: string,
  expectedContentHash?: string,
): {
  report: ModelingQcReport;
  effectiveState: "passed" | "failed" | "stale";
  staleReason?: string;
} {
  const latestPath = resolveContainedPlatformPath(projectDir, MODELING_QC_LATEST_REL);
  const report = ModelingQcReportSchema.parse(JSON.parse(fs.readFileSync(latestPath, "utf8")));
  let staleReason: string | undefined;
  if (expectedContentHash && report.contentHash !== expectedContentHash) {
    staleReason = "Project content hash changed since QC.";
  } else if (
    report.glbPath &&
    report.glbSha256 &&
    (!fs.statSync(report.glbPath, { throwIfNoEntry: false })?.isFile() ||
      sha256FileStream(report.glbPath).sha256 !== report.glbSha256)
  ) {
    staleReason = "GLB artifact changed or missing since QC.";
  } else if (
    report.blueprintSvgPath &&
    report.blueprintSvgSha256 &&
    (!fs.statSync(report.blueprintSvgPath, { throwIfNoEntry: false })?.isFile() ||
      sha256FileStream(report.blueprintSvgPath).sha256 !== report.blueprintSvgSha256)
  ) {
    staleReason = "SVG blueprint changed or missing since QC.";
  } else if (
    report.contactSheetPath &&
    report.contactSheetSha256 &&
    (!fs.statSync(report.contactSheetPath, { throwIfNoEntry: false })?.isFile() ||
      sha256FileStream(report.contactSheetPath).sha256 !== report.contactSheetSha256)
  ) {
    staleReason = "Contact sheet changed or missing since QC.";
  } else if (
    report.videoPath &&
    report.videoSha256 &&
    (!fs.statSync(report.videoPath, { throwIfNoEntry: false })?.isFile() ||
      sha256FileStream(report.videoPath).sha256 !== report.videoSha256)
  ) {
    staleReason = "Rendered video artifact changed or missing since QC.";
  }
  return {
    report,
    effectiveState: staleReason ? "stale" : report.state,
    staleReason,
  };
}
