import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { platformShortId, sha256FileStream } from "../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";
import { inspectGlbFile, validateSvgBlueprint } from "./glbInspect.js";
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

export const ModelingQcReportSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  qcId: z.string().min(1),
  projectId: z.string().min(1),
  contentHash: z.string().min(1),
  state: z.enum(["passed", "failed"]),
  checks: z.array(ModelingQcCheckSchema),
  glbPath: z.string().optional(),
  glbSha256: z.string().optional(),
  blueprintSvgPath: z.string().optional(),
  blueprintSvgSha256: z.string().optional(),
  contactSheetPath: z.string().optional(),
  contactSheetSha256: z.string().optional(),
  framePaths: z.array(z.string()).default([]),
  unverifiedItems: z.array(z.string()).default([]),
  createdAt: z.string(),
});
export type ModelingQcReport = z.infer<typeof ModelingQcReportSchema>;

export const MODELING_QC_LATEST_REL = "qc/latest.json" as const;

export function runModelingQc(options: {
  projectDir?: string;
  projectId: string;
  contentHash?: string;
  glbPath?: string;
  blueprintSvgPath?: string;
  framePaths?: string[];
  polycountBudget?: number;
  maxTextureDimensionBudget?: number;
  requireUv?: boolean;
  requireTextures?: boolean;
  requireBlueprintSvg?: boolean;
  composeContactSheet?: boolean;
}): ModelingQcReport {
  const checks: ModelingQcCheck[] = [];
  let glbSha256: string | undefined;
  let blueprintSvgSha256: string | undefined;
  let contactSheetPath: string | undefined;
  let contactSheetSha256: string | undefined;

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
      const spec = loadCompiledModelingSpec(options.projectDir)?.spec;
      const requiresBake =
        spec?.targetDelivery === "web_threejs" ||
        spec?.targetDelivery === "godot_game" ||
        spec?.targetDelivery === "interactive_html_showcase" ||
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
          warnings: strip.warnings,
        },
      });
    } else {
      const issues: string[] = [];
      for (const f of existingFrames) {
        const { metrics } = analyzeModelingFrame(f);
        if (metrics.isNearBlack) issues.push(`Near-black: ${path.basename(f)}`);
        if (metrics.isNearWhite) issues.push(`Near-white: ${path.basename(f)}`);
      }
      checks.push({
        id: "rendered_frames_qc",
        verdict: issues.length === 0 ? "passed" : "failed",
        blocking: true,
        summary:
          issues.length === 0
            ? `Verified ${existingFrames.length} rendered frame(s)`
            : issues.join("; "),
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

  const failedBlocking = checks.some((c) => c.blocking && c.verdict === "failed");
  const report = ModelingQcReportSchema.parse({
    schemaVersion: 1,
    qcId: platformShortId("mqc"),
    projectId: options.projectId,
    contentHash: options.contentHash ?? "direct",
    state: failedBlocking ? "failed" : "passed",
    checks,
    glbPath: options.glbPath ? path.resolve(options.glbPath) : undefined,
    glbSha256,
    blueprintSvgPath: options.blueprintSvgPath ? path.resolve(options.blueprintSvgPath) : undefined,
    blueprintSvgSha256,
    contactSheetPath,
    contactSheetSha256,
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
  }
  return {
    report,
    effectiveState: staleReason ? "stale" : report.state,
    staleReason,
  };
}
