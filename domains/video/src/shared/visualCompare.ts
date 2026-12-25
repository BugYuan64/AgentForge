import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readImagePixels64x64 } from "../../../../platform/media-utils/imageMetrics.js";
import type { RenderArtifactRecord } from "./contracts/project.js";
import {
  type ReferenceArtifact,
  type ReferenceRole,
  type VisualAlignmentMetrics,
  type VisualComparisonReport,
  VisualComparisonReportSchema,
  type VisualTokenSummary,
} from "./contracts/reference.js";
import { shortId } from "./hash.js";
import type { IVideoWorkspace } from "./interfaces.js";
import { resolveContainedPath } from "./paths.js";
import { resolveRuntimeToolCommand } from "./pluginRegistry.js";
import { extractImageVisualTokens } from "./reference.js";

export interface CompareReferenceInput {
  shotId: string;
  referenceId?: string;
  frame?: number;
  scale?: number;
  forceRender?: boolean;
}

export interface StillRenderPort {
  renderShotStill: (
    projectId: string,
    shotId: string,
    options?: { frame?: number; scale?: number; force?: boolean },
  ) => Promise<{ artifact: RenderArtifactRecord; absolutePath: string }>;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

// Interpolate between neighboring bins so a one-step RGB change at a bin
// boundary cannot turn a shared background into a complete palette mismatch.
function histogram(rgb: Buffer) {
  const bins = new Float64Array(64);
  for (let i = 0; i < rgb.length; i += 3) {
    const r = rgb[i]! / 85;
    const g = rgb[i + 1]! / 85;
    const b = rgb[i + 2]! / 85;
    for (let x = Math.floor(r); x <= Math.ceil(r); x++) {
      for (let y = Math.floor(g); y <= Math.ceil(g); y++) {
        for (let z = Math.floor(b); z <= Math.ceil(b); z++) {
          bins[16 * x + 4 * y + z]! +=
            (1 - Math.abs(r - x)) * (1 - Math.abs(g - y)) * (1 - Math.abs(b - z));
        }
      }
    }
  }
  return bins;
}

// Box filtering into 16x9 blocks suppresses fine typography and UI detail.
function lowFrequency(luma: Float64Array) {
  const blocks = new Float64Array(16 * 9);
  const counts = new Uint8Array(blocks.length);
  for (let i = 0; i < luma.length; i++) {
    const x = Math.floor((i % 64) / 4);
    const y = Math.floor((Math.floor(i / 64) * 9) / 64);
    blocks[16 * y + x]! += luma[i]!;
    counts[16 * y + x]!++;
  }
  return blocks.map((sum, i) => sum / counts[i]!);
}

function correlation(a: Float64Array, b: Float64Array) {
  const meanA = a.reduce((sum, v) => sum + v, 0) / a.length;
  const meanB = b.reduce((sum, v) => sum + v, 0) / b.length;
  let cross = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]! - meanA;
    const y = b[i]! - meanB;
    cross += x * y;
    aa += x * x;
    bb += y * y;
  }
  // Flat fields have no Pearson coefficient. Compare their structure as flat
  // and let the separate brightness and color metrics measure any shift.
  if (aa < a.length || bb < b.length) return aa < a.length && bb < b.length ? 1 : 0;
  return Math.max(0, Math.min(1, cross / Math.sqrt(aa * bb)));
}

const FULL_FRAME_REFERENCE_ROLES = new Set<string>([
  "edit_target",
  "style_reference",
  "layout_skeleton",
  "identity_truth",
  "first_frame",
  "last_frame",
  "tension_keyframe",
  "style_anchor",
  "motion_anchor",
]);

function alignment(
  referencePath: string,
  renderPath: string,
  reference: VisualTokenSummary,
  render: VisualTokenSummary,
  role: ReferenceRole = "style_reference",
): VisualAlignmentMetrics {
  const original = readImagePixels64x64(referencePath);
  const rendered = readImagePixels64x64(renderPath);
  const a = histogram(original.rgb);
  const b = histogram(rendered.rgb);
  const intersection = a.reduce((sum, value, i) => sum + Math.min(value, b[i]!), 0);
  const colorHarmonyScore = round1((100 * intersection) / original.luma.length);
  const lumaDelta = round1(render.meanLuma - reference.meanLuma);
  const contrastDelta = round1(render.contrastScore - reference.contrastScore);
  const structure = correlation(lowFrequency(original.luma), lowFrequency(rendered.luma));
  const gridError =
    reference.compositionGrid3x3.reduce(
      (sum, energy, i) => sum + Math.abs(energy - render.compositionGrid3x3[i]!),
      0,
    ) / 9;
  const layoutSimilarity = round1(70 * structure + 0.3 * (100 - gridError));
  const brightnessGap = (Math.abs(lumaDelta) * 100) / 255;
  const isBackdrop = !FULL_FRAME_REFERENCE_ROLES.has(role);
  const evaluationMode = isBackdrop ? "atmosphere_backdrop" : "full_frame";
  const score = isBackdrop
    ? 0.55 * colorHarmonyScore +
      0.3 * (100 - brightnessGap) +
      0.15 * (100 - Math.abs(contrastDelta))
    : 0.4 * colorHarmonyScore +
      0.35 * layoutSimilarity +
      0.15 * (100 - brightnessGap) +
      0.1 * (100 - Math.abs(contrastDelta));
  const baseDifferences = [
    {
      size: brightnessGap,
      note: `The render is ${Math.abs(lumaDelta)} luma levels ${lumaDelta > 0 ? "brighter" : "darker"}.`,
    },
    {
      size: Math.abs(contrastDelta),
      note: `Render contrast is ${Math.abs(contrastDelta)} points ${contrastDelta > 0 ? "higher" : "lower"}.`,
    },
    {
      size: 100 - colorHarmonyScore,
      note: `The palette differs most (${colorHarmonyScore}% color overlap).`,
    },
  ];
  const differences = isBackdrop
    ? baseDifferences
    : [
        ...baseDifferences,
        {
          size: 100 - layoutSimilarity,
          note: `Layout balance differs most (${layoutSimilarity}% similarity).`,
        },
      ];
  const largest = differences.reduce((prev, next) => (next.size > prev.size ? next : prev));
  const note =
    largest.size < 1
      ? isBackdrop
        ? "Color, brightness and contrast closely match."
        : "Color, brightness and layout closely match."
      : largest.note;
  const advisoryNote = isBackdrop
    ? `${note} Backdrop mode focuses on color harmony and tonal exposure; foreground layout is unconstrained. Diffusion comparison is advisory. Programmatic text and UI accuracy take priority.`
    : `${note} Diffusion comparison is advisory. Programmatic text and UI accuracy take priority.`;
  return {
    colorHarmonyScore,
    lumaDelta,
    contrastDelta,
    layoutSimilarity,
    evaluationMode,
    overallAlignmentHint: score >= 72 ? "strong" : score >= 48 ? "moderate" : "divergent",
    advisoryNote,
  };
}

export {
  alignment as computePairAlignmentMetrics,
  correlation as computeLumaCorrelation,
  histogram as computeRgbHistogram,
  lowFrequency as computeLowFrequencyLuma,
};

function sideBySide(
  referencePath: string,
  renderPath: string,
  output: string,
  tokens: VisualTokenSummary,
) {
  const scale = 640 / Math.max(tokens.width, tokens.height);
  const w = Math.max(2, 2 * Math.round((tokens.width * scale) / 2));
  const h = Math.max(2, 2 * Math.round((tokens.height * scale) / 2));
  const dark = "0x0b0d12";
  // Letterbox both panels and reserve two dark pixels on each side of the seam.
  const panel = (index: number, accent: string, label: string) =>
    `[${index}:v]scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos,` +
    `format=rgb24,setsar=1,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:${dark},` +
    `pad=iw+6:ih+8:${index === 0 ? 4 : 2}:4:${dark},` +
    `drawbox=x=${index === 0 ? 4 : 2}:y=0:w=${w}:h=3:color=${accent}:t=fill[${label}]`;
  const filters = [
    panel(0, "0xf2b451", "ref"),
    panel(1, "0x46dce8", "code"),
    "[ref][code]hstack=inputs=2[out]",
  ].join(";");
  execFileSync(
    resolveRuntimeToolCommand("ffmpeg", "ffmpeg"),
    [
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      "-n",
      "-i",
      referencePath,
      "-i",
      renderPath,
      "-filter_complex",
      filters,
      "-map",
      "[out]",
      "-frames:v",
      "1",
      "-threads",
      "1",
      "-update",
      "1",
      output,
    ],
    { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] },
  );
  if (!fs.statSync(output, { throwIfNoEntry: false })?.size)
    throw new Error("FFmpeg produced no comparison PNG");
}

export async function compareShotWithReference(
  workspace: IVideoWorkspace,
  renderer: StillRenderPort,
  projectId: string,
  input: CompareReferenceInput,
): Promise<{
  comparison: VisualComparisonReport;
  comparisonAbsolutePath: string;
  renderedStillAbsolutePath: string;
}> {
  const { shotId, referenceId } = input;
  const newestFirst = (a: ReferenceArtifact, b: ReferenceArtifact) =>
    Date.parse(b.createdAt) - Date.parse(a.createdAt);
  const isProjectScoped = (item: ReferenceArtifact) => item.scope === "project" || !item.shotId;
  const allReferences = workspace.listReferences(projectId);
  const matching = allReferences.filter(
    (item) =>
      referenceId === undefined ||
      (item.id === referenceId && (item.shotId === shotId || isProjectScoped(item))),
  );
  const reference =
    matching.filter((item) => item.shotId === shotId).sort(newestFirst)[0] ??
    matching.filter(isProjectScoped).sort(newestFirst)[0];
  if (!reference)
    throw new Error(
      referenceId === undefined
        ? `No matching reference for shot '${shotId}'. Generate or import a reference first.`
        : `No matching reference '${referenceId}' for shot '${shotId}'. Generate or import a reference first.`,
    );
  const { projectDir } = workspace.getProjectPaths(projectId);
  const preview = resolveContainedPath(projectDir, reference.previewImageRelativePath);
  if (!fs.statSync(preview, { throwIfNoEntry: false })?.isFile())
    throw new Error(`Missing preview for reference '${reference.id}'`);
  const { artifact, absolutePath } = await renderer.renderShotStill(projectId, shotId, {
    frame: input.frame,
    scale: input.scale ?? 0.5,
    force: input.forceRender,
  });
  // A renderer may supply a temporary physical file for a logical project artifact.
  resolveContainedPath(projectDir, artifact.relativePath);
  const renderedStillAbsolutePath = path.resolve(absolutePath);
  const renderedTokens = extractImageVisualTokens(renderedStillAbsolutePath);
  const referenceTokens = reference.visualTokens;
  const metrics = alignment(
    preview,
    renderedStillAbsolutePath,
    referenceTokens,
    renderedTokens,
    reference.role,
  );
  const comparisonId = shortId("cmp");
  const comparisonImageRelativePath = `comparisons/${shotId}/${comparisonId}.png`;
  const comparisonAbsolutePath = resolveContainedPath(projectDir, comparisonImageRelativePath);
  const comparison = VisualComparisonReportSchema.parse({
    comparisonId,
    projectId,
    shotId,
    referenceId: reference.id,
    frame: artifact.frame ?? input.frame ?? 0,
    renderedStillRelativePath: artifact.relativePath,
    referenceImageRelativePath: reference.previewImageRelativePath,
    comparisonImageRelativePath,
    renderedTokens,
    referenceTokens,
    metrics,
    createdAt: new Date().toISOString(),
  });
  fs.mkdirSync(path.dirname(comparisonAbsolutePath), { recursive: true });
  sideBySide(preview, renderedStillAbsolutePath, comparisonAbsolutePath, renderedTokens);
  workspace.recordComparison(projectId, comparison);
  return { comparison, comparisonAbsolutePath, renderedStillAbsolutePath };
}
