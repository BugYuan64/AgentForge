import fs from "node:fs";
import path from "node:path";
import type {
  PromptLintIssue,
  SeriesQuota,
  StaticVisualBlueprint,
  StyleBible,
} from "../shared/contracts/promptBlueprint.js";
import { resolveContainedPath } from "../shared/paths.js";
import { hasAntiLeakageClause } from "../shared/promptCompiler/linter.js";
import type { PromptCompilerContext, SubCompilerOutput } from "../shared/promptCompiler/types.js";

const MAX_PROMPT_CHARS = 8_000;
const MAX_NEGATIVE_PROMPT_CHARS = 2_500;
const ANTI_LEAKAGE_CLAUSE =
  "Anti-leakage: Do NOT copy sample text, brand names, watermarks, or unrelated sample subjects from style/layout reference sheets into the final artwork.";
const DEFAULT_POSE_DEDUPLICATION_RULE =
  "Camera swaps, lens changes, clothing changes, prop swaps, and colourway swaps do not count as new poses. A new pose requires a changed body attitude, gesture, or subject-to-environment action.";

export interface ImageTemplateSafeZoneBox {
  field: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ImageTemplateSafeZones {
  templateId: string;
  width: number;
  height: number;
  boxes: ImageTemplateSafeZoneBox[];
  safeZoneDirective: string;
}

interface AntiCollapseRule {
  id: string;
  name: string;
  positiveAnchors: string[];
  antiCollapseConstraints: string[];
  negatives: string[];
}

interface LayoutSkeleton {
  id: string;
  family: string;
  name: string;
  subjectPlacement: string;
  titleZone: string;
  supportingZone: string;
  bestFor: string;
  pitfallGuard: string;
}

interface SeriesPreset {
  id: string;
  name: string;
  count?: number;
  closeups?: number;
  mediums?: number;
  wides?: number;
  subjectHeightPctRange?: [number, number];
  maxSimilarPoses?: number;
  canaryPages?: number[];
  poseDeduplication?: string;
}

export interface StaticVisualCompileContext extends PromptCompilerContext {
  /** Explicitly opt in to loading optional example packs under `examples/style-packs/static-visual/`. Defaults to false. */
  includeExamplePacks?: boolean;
}

interface SeriesPackData {
  seriesPresets: SeriesPreset[];
  poseDeduplicationRule?: string;
}

interface StyleAnchorRecord {
  id: string;
  name?: string;
  category?: string;
  palette: string[];
  tokens: Array<[string, string]>;
  prompt?: string;
  negativePrompt?: string;
}

const antiCollapseCache = new Map<string, Map<string, AntiCollapseRule>>();
const layoutSkeletonCache = new Map<string, Map<string, LayoutSkeleton>>();
const seriesQuotaCache = new Map<string, SeriesPackData>();

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(asString).filter((entry): entry is string => entry !== undefined);
}

function readJsonIfExists(repoRoot: string, relativePath: string): unknown | undefined {
  const filename = resolveContainedPath(repoRoot, relativePath);
  if (!fs.existsSync(filename)) return undefined;
  return JSON.parse(fs.readFileSync(filename, "utf8").replace(/^\uFEFF/, "")) as unknown;
}

function parseAntiCollapseRules(raw: unknown): Map<string, AntiCollapseRule> {
  const rules = new Map<string, AntiCollapseRule>();
  const entries = asRecord(raw)?.styles;
  if (!Array.isArray(entries)) return rules;
  for (const entry of entries) {
    const item = asRecord(entry);
    const id = asString(item?.id);
    if (!item || !id) continue;
    rules.set(id, {
      id,
      name: asString(item.name) ?? id,
      positiveAnchors: asStringArray(item.positiveAnchors),
      antiCollapseConstraints: asStringArray(item.antiCollapseConstraints),
      negatives: asStringArray(item.negatives),
    });
  }
  return rules;
}

function parseLayoutSkeletons(raw: unknown): Map<string, LayoutSkeleton> {
  const skeletons = new Map<string, LayoutSkeleton>();
  const entries = asRecord(raw)?.skeletons;
  if (!Array.isArray(entries)) return skeletons;
  for (const entry of entries) {
    const item = asRecord(entry);
    const id = asString(item?.id);
    if (!item || !id) continue;
    skeletons.set(id, {
      id,
      family: asString(item.family) ?? "uncategorised",
      name: asString(item.name) ?? id,
      subjectPlacement: asString(item.subjectPlacement) ?? "",
      titleZone: asString(item.titleZone) ?? "",
      supportingZone: asString(item.supportingZone) ?? "",
      bestFor: asString(item.bestFor) ?? "",
      pitfallGuard: asString(item.pitfallGuard) ?? "",
    });
  }
  return skeletons;
}

function parseSeriesPresets(raw: unknown): {
  presets: SeriesPreset[];
  poseDeduplicationRule?: string;
} {
  const root = asRecord(raw);
  const presets: SeriesPreset[] = [];
  if (Array.isArray(root?.presets)) {
    for (const entry of root.presets) {
      const item = asRecord(entry);
      const id = asString(item?.id);
      if (!item || !id) continue;
      const range = Array.isArray(item.subjectHeightPctRange)
        ? item.subjectHeightPctRange
        : undefined;
      const low = range ? asFiniteNumber(range[0]) : undefined;
      const high = range && range.length >= 2 ? asFiniteNumber(range[1]) : undefined;
      presets.push({
        id,
        name: asString(item.name) ?? id,
        count: asFiniteNumber(item.count),
        closeups: asFiniteNumber(item.closeups),
        mediums: asFiniteNumber(item.mediums),
        wides: asFiniteNumber(item.wides),
        subjectHeightPctRange: low !== undefined && high !== undefined ? [low, high] : undefined,
        maxSimilarPoses: asFiniteNumber(item.maxSimilarPoses),
        canaryPages: Array.isArray(item.canaryPages)
          ? item.canaryPages.filter(
              (value): value is number => typeof value === "number" && Number.isInteger(value),
            )
          : undefined,
        poseDeduplication: asString(item.poseDeduplication),
      });
    }
  }
  return {
    presets,
    poseDeduplicationRule: asString(root?.poseDeduplicationRule),
  };
}

function readMethodologyJsonIfExists(
  repoRoot: string,
  filename: string,
  overrideDir?: string,
): unknown {
  const candidates = [
    overrideDir ? path.join(overrideDir, filename) : undefined,
    `domains/media/presets/methodology-packs/static-visual/${filename}`,
    `examples/style-packs/static-visual/${filename}`,
  ].filter((item): item is string => Boolean(item));
  for (const relOrAbs of candidates) {
    if (path.isAbsolute(relOrAbs)) {
      if (fs.statSync(relOrAbs, { throwIfNoEntry: false })?.isFile()) {
        return JSON.parse(fs.readFileSync(relOrAbs, "utf8").replace(/^\uFEFF/, ""));
      }
      continue;
    }
    const parsed = readJsonIfExists(repoRoot, relOrAbs);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function loadAntiCollapsePack(repoRoot: string): Map<string, AntiCollapseRule> {
  const root = path.resolve(repoRoot);
  const cached = antiCollapseCache.get(root);
  if (cached) return cached;
  const raw = readMethodologyJsonIfExists(root, "anti-collapse.json");
  const parsed = parseAntiCollapseRules(raw);
  antiCollapseCache.set(root, parsed);
  return parsed;
}

function loadLayoutSkeletonPack(repoRoot: string): Map<string, LayoutSkeleton> {
  const root = path.resolve(repoRoot);
  const cached = layoutSkeletonCache.get(root);
  if (cached) return cached;
  const raw = readMethodologyJsonIfExists(root, "layout-skeletons.json");
  const parsed = parseLayoutSkeletons(raw);
  layoutSkeletonCache.set(root, parsed);
  return parsed;
}

function loadSeriesQuotaPack(repoRoot: string): SeriesPackData {
  const root = path.resolve(repoRoot);
  const cached = seriesQuotaCache.get(root);
  if (cached) return cached;
  const raw = readMethodologyJsonIfExists(root, "series-quotas.json");
  const series = parseSeriesPresets(raw);
  const loaded: SeriesPackData = {
    seriesPresets: series.presets,
    poseDeduplicationRule: series.poseDeduplicationRule,
  };
  seriesQuotaCache.set(root, loaded);
  return loaded;
}

function findCatalogAsset(catalog: unknown, id: string): Record<string, unknown> | undefined {
  const assets = asRecord(catalog)?.assets;
  if (!Array.isArray(assets)) return undefined;
  for (const entry of assets) {
    const item = asRecord(entry);
    if (asString(item?.id) === id) return item;
  }
  return undefined;
}

function readStyleAnchor(repoRoot: string, id: string): StyleAnchorRecord | undefined {
  const catalog = readJsonIfExists(repoRoot, "domains/media/presets/style-anchors/catalog.json");
  const item = findCatalogAsset(catalog, id);
  if (!item) return undefined;
  const tokensRecord = asRecord(item.tokens);
  const tokens: Array<[string, string]> = [];
  if (tokensRecord) {
    for (const key of Object.keys(tokensRecord).sort()) {
      const value = asString(tokensRecord[key]);
      if (value) tokens.push([key, value]);
    }
  }
  return {
    id,
    name: asString(item.name),
    category: asString(item.category),
    palette: asStringArray(item.palette),
    tokens,
    prompt: asString(item.prompt),
    negativePrompt: asString(item.negativePrompt),
  };
}

function getTagAttribute(tag: string, attributeName: string): string | undefined {
  const escaped = attributeName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = tag.match(
    new RegExp(`\\s${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i"),
  );
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

function getStylePixels(style: string, property: string): number | undefined {
  for (const declaration of style.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon < 0) continue;
    const key = declaration.slice(0, colon).trim().toLowerCase();
    if (key !== property) continue;
    const value = declaration.slice(colon + 1).trim();
    const match = value.match(/^(-?(?:\d+(?:\.\d+)?|\.\d+))px$/i);
    if (!match?.[1]) return undefined;
    const parsed = Number(match[1]);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function extractFitBoxes(html: string): ImageTemplateSafeZoneBox[] {
  const boxes: ImageTemplateSafeZoneBox[] = [];
  const withoutComments = html.replace(/<!--[\s\S]*?-->/g, "");
  const tags = withoutComments.match(/<[a-z][^>]*>/gi) ?? [];
  for (const tag of tags) {
    const field = getTagAttribute(tag, "data-fit")?.trim();
    if (!field) continue;
    const style = getTagAttribute(tag, "style") ?? "";
    const left = getStylePixels(style, "left");
    const top = getStylePixels(style, "top");
    const width = getStylePixels(style, "width");
    const height = getStylePixels(style, "height");
    if (
      left === undefined ||
      top === undefined ||
      width === undefined ||
      height === undefined ||
      width <= 0 ||
      height <= 0
    ) {
      continue;
    }
    boxes.push({ field, left, top, width, height });
  }
  return boxes;
}

function formatPercent(value: number): string {
  return `${Number((value * 100).toFixed(1))}%`;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

export function extractImageTemplateSafeZones(
  repoRoot: string,
  imageTemplateId: string,
): ImageTemplateSafeZones | undefined {
  const templateId = imageTemplateId.trim();
  if (!templateId) return undefined;
  const catalog = readJsonIfExists(repoRoot, "domains/media/presets/image-templates/catalog.json");
  const item = findCatalogAsset(catalog, templateId);
  if (!item) return undefined;
  const width = asFiniteNumber(item.width);
  const height = asFiniteNumber(item.height);
  const relativePath = asString(item.relativePath);
  if (
    width === undefined ||
    height === undefined ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    !relativePath
  ) {
    return undefined;
  }
  const normalizedRel = relativePath.replace(/\\/g, "/");
  const templateFile = resolveContainedPath(
    repoRoot,
    normalizedRel.startsWith("presets/")
      ? `domains/media/${normalizedRel}`
      : normalizedRel.startsWith("domains/")
        ? normalizedRel
        : `domains/media/presets/image-templates/${normalizedRel}`,
  );
  if (!fs.existsSync(templateFile)) return undefined;
  const boxes = extractFitBoxes(fs.readFileSync(templateFile, "utf8"));
  if (boxes.length === 0) return undefined;

  const minLeft = clamp(Math.min(...boxes.map((box) => box.left)), 0, width);
  const minTop = clamp(Math.min(...boxes.map((box) => box.top)), 0, height);
  const maxRight = clamp(Math.max(...boxes.map((box) => box.left + box.width)), 0, width);
  const maxBottom = clamp(Math.max(...boxes.map((box) => box.top + box.height)), 0, height);
  const paddingPixels = Math.max(12, Math.round(Math.min(width, height) * 0.02));
  const paddingPercent = formatPercent(paddingPixels / Math.min(width, height));
  const exactBoxes = boxes
    .map((box) => `${box.field}=(${box.left}, ${box.top}, ${box.width}×${box.height})`)
    .join("; ");
  const safeZoneDirective =
    `HTML typography safe-zone reservation on a ${width}×${height} canvas: keep the artwork calm, low-contrast, and free of key faces, focal objects, and high-frequency detail beneath and immediately around every [data-fit] field. ` +
    `Reserve these exact pixel rectangles (x, y, width, height): ${exactBoxes}. ` +
    `The occupied text band spans x ${formatPercent(minLeft / width)}–${formatPercent(maxRight / width)} and y ${formatPercent(minTop / height)}–${formatPercent(maxBottom / height)}, ` +
    `leaving canvas margins of left ${formatPercent(minLeft / width)}, right ${formatPercent((width - maxRight) / width)}, top ${formatPercent(minTop / height)}, and bottom ${formatPercent((height - maxBottom) / height)}. ` +
    `Add at least ${paddingPixels}px (${paddingPercent} of the short edge) of calm padding around every field so deterministic HTML typography remains legible when overlaid.`;

  return {
    templateId,
    width,
    height,
    boxes,
    safeZoneDirective,
  };
}

function section(title: string, body: string): string {
  return `## ${title}\n${body.trim()}`;
}

function formatStyleAnchor(
  anchor: StyleAnchorRecord,
  subjectTruth: string,
  hasLayoutSkeleton: boolean,
): string {
  const identity = [
    anchor.name,
    anchor.id,
    anchor.category ? `category: ${anchor.category}` : undefined,
  ]
    .filter((value): value is string => Boolean(value))
    .join(" | ");
  const lines = [`- Anchor: ${identity}`];
  if (anchor.palette.length > 0) {
    lines.push(`- Palette: ${anchor.palette.join(", ")}`);
  }
  if (anchor.tokens.length > 0) {
    lines.push(
      `- Colour tokens: ${anchor.tokens.map(([key, value]) => `${key}=${value}`).join(", ")}`,
    );
  }
  if (anchor.prompt) {
    const cue = anchor.prompt.replaceAll("{{subject}}", subjectTruth);
    lines.push(
      hasLayoutSkeleton
        ? `- Style prompt cue: ${cue} Apply this cue for material, lighting, surface, palette, and rendering language only. Where this cue mentions placement or framing, replace that placement with the Layout Skeleton section below.`
        : `- Style prompt cue: ${cue}`,
    );
  }
  lines.push(
    "- Use this anchor as a visual language reference only. Do not clone its example subject, sample composition, lettering, logos, or watermark.",
  );
  return lines.join("\n");
}

function formatLayoutSkeleton(skeleton: LayoutSkeleton): string {
  const lines = [`- Skeleton: ${skeleton.name} (${skeleton.id}); family: ${skeleton.family}`];
  if (skeleton.subjectPlacement) lines.push(`- Subject placement: ${skeleton.subjectPlacement}`);
  if (skeleton.titleZone) lines.push(`- Title/safe field: ${skeleton.titleZone}`);
  if (skeleton.supportingZone) {
    lines.push(`- Supporting field: ${skeleton.supportingZone}`);
  }
  if (skeleton.bestFor) lines.push(`- Best for: ${skeleton.bestFor}`);
  if (skeleton.pitfallGuard) lines.push(`- Collapse guard: ${skeleton.pitfallGuard}`);
  lines.push(
    "- This skeleton controls spatial composition before visual skin. Apply the selected style without moving or filling its protected zones.",
  );
  return lines.join("\n");
}

function formatAntiCollapseRule(rule: AntiCollapseRule): string {
  const lines = [`### ${rule.name} (${rule.id})`];
  if (rule.positiveAnchors.length > 0) {
    lines.push(`- Positive anchors: ${rule.positiveAnchors.join(" ")}`);
  }
  if (rule.antiCollapseConstraints.length > 0) {
    lines.push(`- Anti-collapse constraints: ${rule.antiCollapseConstraints.join(" ")}`);
  }
  if (rule.negatives.length > 0) {
    lines.push(`- Avoid: ${rule.negatives.join(", ")}.`);
  }
  return lines.join("\n");
}

function formatStyleBible(styleBible: StyleBible | undefined): string | undefined {
  if (!styleBible) return undefined;
  const lines: string[] = [];
  if (styleBible.worldMedium) lines.push(`- World medium: ${styleBible.worldMedium}`);
  if (styleBible.palette?.length) {
    lines.push(`- Palette lock: ${styleBible.palette.join(", ")}`);
  }
  const colorPairs = Object.entries(styleBible.semanticColorPairs ?? {});
  if (colorPairs.length > 0) {
    lines.push(
      `- Semantic colour pairs: ${colorPairs
        .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join("->") : value}`)
        .join(", ")}`,
    );
  }
  if (styleBible.typographyVoice) {
    lines.push(`- Typography voice: ${styleBible.typographyVoice}`);
  }
  if (styleBible.recurringSymbols?.length) {
    lines.push(`- Recurring symbols: ${styleBible.recurringSymbols.join(", ")}`);
  }
  if (styleBible.accentRule) lines.push(`- Accent rule: ${styleBible.accentRule}`);
  if (styleBible.lightingAndLens) {
    lines.push(`- Lighting and lens: ${styleBible.lightingAndLens}`);
  }
  for (const truth of styleBible.entityTruths ?? []) {
    const forbidden = truth.forbiddenEffects.length
      ? ` Never apply: ${truth.forbiddenEffects.join(", ")}.`
      : "";
    lines.push(`- Entity truth ${truth.id}: ${truth.description}.${forbidden}`);
  }
  if (styleBible.forbiddenPatterns?.length) {
    lines.push(`- Forbidden patterns: ${styleBible.forbiddenPatterns.join(", ")}`);
  }
  if (styleBible.notes) lines.push(`- Notes: ${styleBible.notes}`);
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function styleBibleNegatives(styleBible: StyleBible | undefined): string[] {
  if (!styleBible) return [];
  const negatives = [...(styleBible.forbiddenPatterns ?? [])];
  for (const truth of styleBible.entityTruths ?? []) {
    negatives.push(...truth.forbiddenEffects);
  }
  return negatives;
}

function formatReferenceSource(
  reference: NonNullable<StaticVisualBlueprint["referenceImages"]>[number],
) {
  const parts: string[] = [];
  if (reference.label) parts.push(`label="${reference.label}"`);
  if (reference.sourcePath) parts.push(`sourcePath="${reference.sourcePath}"`);
  if (reference.assetId) parts.push(`assetId="${reference.assetId}"`);
  if (reference.styleAnchorId) parts.push(`styleAnchorId="${reference.styleAnchorId}"`);
  if (reference.referenceId) parts.push(`referenceId="${reference.referenceId}"`);
  return parts.join(", ") || "locally attached reference";
}

function gridCellInstruction(rawCell: string): string {
  const cell = rawCell.trim();
  const rowColumn = cell.match(/^(?:row|r)[\s_-]*(\d+)[\s,_-]*(?:column|col|c)[\s_-]*(\d+)$/i);
  if (rowColumn?.[1] && rowColumn[2]) {
    return `Use ONLY gridCell "${cell}" = row ${rowColumn[1]}, column ${rowColumn[2]} (1-based from the top-left); exclude all neighbouring cells.`;
  }
  const numbered = cell.match(/^0*([1-9])$/);
  if (numbered?.[1]) {
    const index = Number(numbered[1]);
    const row = Math.floor((index - 1) / 3) + 1;
    const column = ((index - 1) % 3) + 1;
    return `Use ONLY gridCell "${cell}" = row ${row}, column ${column} on a 3×3 sheet (1-based from the top-left); exclude all neighbouring cells.`;
  }
  return `Use ONLY the isolated literal gridCell "${cell}". Keep its row and column boundaries explicit and exclude every neighbouring cell.`;
}

function referenceRoleInstruction(role: string): string {
  switch (role) {
    case "edit_target":
      return "EDIT TARGET: start from this image and preserve its subject geometry, composition, lighting, and identifying details except where Subject truth explicitly requests a change. Do not reinterpret it as a style-only reference.";
    case "style_reference":
      return "STYLE REFERENCE: transfer only palette, material response, lighting logic, texture, line quality, and rendering language. Do not copy its subject identity, composition, exact objects, sample text, branding, or watermark.";
    case "layout_skeleton":
      return "LAYOUT SKELETON: use only spatial zones, scale relationships, crop logic, alignment, and reading hierarchy. Do not transfer its subject, palette, typeface, icons, sample copy, brand marks, or visual treatment.";
    case "identity_truth":
      return "IDENTITY TRUTH: preserve only identity-defining face, body proportions, hair, markings, garments explicitly identified as identity, and unique accessories. Do not import its background, lighting, camera treatment, or unrelated styling.";
    case "prop_sheet":
      return "PROP SHEET: preserve only the recurring prop's silhouette, scale relative to hands/body, material wear, markings, and damage state. Do not copy sheet grid lines, backdrop, labels, or lighting.";
    case "texture_anchor":
      return "TEXTURE ANCHOR: transfer only physical surface grain, fiber tooth, patina, roughness, and brushstroke/print character. Do not copy its subject, composition, colours unless agreed, or sample markings.";
    case "pacing_video":
      return "PACING VIDEO REFERENCE: borrow only rhythm, cut cadence, motion energy, and camera tempo. Do not copy subjects, locations, overlays, or sample text.";
    case "first_frame":
      return "FIRST FRAME TRUTH: preserve only the starting pose, scene state, and continuity details required to begin from this frame. Do not borrow unrelated styling or sample overlays.";
    case "last_frame":
      return "LAST FRAME TRUTH: preserve only the required ending state and continuity details. Do not borrow unrelated styling or sample overlays.";
    case "tension_keyframe":
      return "TENSION KEYFRAME TRUTH: preserve only the action peak, spatial relationship, and continuity details at this beat. Do not borrow unrelated styling or sample overlays.";
    default:
      return `REFERENCE ROLE "${role}": use only cues justified by this role and isolate it from every other reference.`;
  }
}

function formatReferences(
  references: NonNullable<StaticVisualBlueprint["referenceImages"]>,
): string {
  const lines = [
    "Each reference image has one isolated role. Never blend permissions between references, and never inherit a cue that belongs to a different role.",
  ];
  references.forEach((reference, index) => {
    lines.push(
      `- Reference ${index + 1} — ${referenceRoleInstruction(reference.role)} Source: ${formatReferenceSource(reference)}.${reference.notes ? ` Optional note (must not override the role boundary): ${reference.notes}` : ""}${reference.gridCell ? ` ${gridCellInstruction(reference.gridCell)}` : ""}`,
    );
  });
  lines.push(ANTI_LEAKAGE_CLAUSE);
  return lines.join("\n");
}

function sameOptionalNumber(left: number | undefined, right: number | undefined): boolean {
  return left === undefined || right === undefined || left === right;
}

function findMatchingSeriesPreset(
  quota: SeriesQuota,
  presets: SeriesPreset[],
): SeriesPreset | undefined {
  return presets.find(
    (preset) =>
      sameOptionalNumber(preset.count, quota.count) &&
      sameOptionalNumber(preset.closeups, quota.closeups) &&
      sameOptionalNumber(preset.mediums, quota.mediums) &&
      sameOptionalNumber(preset.wides, quota.wides) &&
      sameOptionalNumber(preset.maxSimilarPoses, quota.maxSimilarPoses) &&
      (!quota.subjectHeightPctRange ||
        !preset.subjectHeightPctRange ||
        (preset.subjectHeightPctRange[0] === quota.subjectHeightPctRange[0] &&
          preset.subjectHeightPctRange[1] === quota.subjectHeightPctRange[1])) &&
      (!quota.canaryPages ||
        !preset.canaryPages ||
        preset.canaryPages.join(",") === quota.canaryPages.join(",")),
  );
}

function formatSeriesQuota(quota: SeriesQuota, data?: SeriesPackData): string {
  const preset = data ? findMatchingSeriesPreset(quota, data.seriesPresets) : undefined;
  const count = quota.count ?? preset?.count ?? 9;
  const closeups = quota.closeups ?? preset?.closeups;
  const mediums = quota.mediums ?? preset?.mediums;
  const wides = quota.wides ?? preset?.wides;
  const range = quota.subjectHeightPctRange ?? preset?.subjectHeightPctRange;
  const maxSimilarPoses = quota.maxSimilarPoses ?? preset?.maxSimilarPoses ?? 2;
  const canaryPages = quota.canaryPages ?? preset?.canaryPages ?? [];
  const scaleParts = [
    closeups !== undefined ? `close-ups ${closeups}` : undefined,
    mediums !== undefined ? `mediums ${mediums}` : undefined,
    wides !== undefined ? `wides ${wides}` : undefined,
  ].filter((value): value is string => value !== undefined);
  const lines = [
    `- Series plan: ${count} images${preset ? `; matched preset "${preset.name}" (${preset.id})` : ""}.`,
  ];
  if (scaleParts.length > 0) {
    lines.push(
      `- Shot-scale quota: ${scaleParts.join(", ")}. Vary scale deliberately across the set; do not let every page settle into the same framing.`,
    );
  }
  if (range) {
    lines.push(
      `- Subject height range: ${range[0]}–${range[1]}% of the final frame. Keep the main silhouette inside this range unless a specific page intentionally breaks the pattern.`,
    );
  }
  lines.push(
    `- Pose deduplication maximum: no more than ${maxSimilarPoses} pages may share the same pose. ${preset?.poseDeduplication ?? data?.poseDeduplicationRule ?? DEFAULT_POSE_DEDUPLICATION_RULE}`,
  );
  if (canaryPages.length > 0) {
    lines.push(
      `- Canary pages for explicit inspection: ${canaryPages.join(", ")}. Inspect these generated pages against template collapse, repeated crops, flattened scale, and copied reference-sheet layouts before approving the series.`,
    );
  } else {
    lines.push(
      "- No canary pages were specified: use the first, middle, and final page as collapse checks for repeated pose, scale, and template structure.",
    );
  }
  return lines.join("\n");
}

function splitNegativeEntries(values: readonly string[]): string[] {
  const result: string[] = [];
  for (const value of values) {
    for (const part of value.split(/[,;\n]+/)) {
      const cleaned = part
        .trim()
        .replace(/^\.+|\.+$/g, "")
        .trim();
      if (cleaned) result.push(cleaned);
    }
  }
  return result;
}

function compileNegativePrompt(groups: readonly (readonly string[])[]): string {
  const accepted: string[] = [];
  const seen = new Set<string>();
  let length = 0;
  for (const group of groups) {
    for (const value of splitNegativeEntries(group)) {
      const key = value.toLowerCase().replace(/\s+/g, " ");
      if (seen.has(key)) continue;
      const separatorLength = accepted.length > 0 ? 2 : 0;
      if (length + separatorLength + value.length > MAX_NEGATIVE_PROMPT_CHARS) continue;
      accepted.push(value);
      seen.add(key);
      length += separatorLength + value.length;
    }
  }
  return accepted.join(", ");
}

function trimSafely(value: string, maximum: number): string {
  const normalized = value.trim();
  if (normalized.length <= maximum) return normalized;
  const hardLimit = Math.max(0, maximum - 1);
  const paragraphBreak = normalized.lastIndexOf("\n\n", hardLimit);
  const lineBreak = normalized.lastIndexOf("\n", hardLimit);
  const whitespaceBreak = normalized.lastIndexOf(" ", hardLimit);
  const minimumUsefulCut = Math.floor(hardLimit * 0.6);
  let cut = hardLimit;
  if (paragraphBreak >= minimumUsefulCut) cut = paragraphBreak;
  else if (lineBreak >= minimumUsefulCut) cut = lineBreak;
  else if (whitespaceBreak >= minimumUsefulCut) cut = whitespaceBreak;
  return `${normalized.slice(0, cut).trimEnd()}…`;
}

export function compileStaticVisualBlueprint(
  blueprint: StaticVisualBlueprint,
  ctx: StaticVisualCompileContext,
): SubCompilerOutput {
  const includeExamplePacks =
    ctx.includeExamplePacks === true ||
    (blueprint as { includeExamplePacks?: boolean }).includeExamplePacks === true;
  const lintIssues: PromptLintIssue[] = [];
  const references = blueprint.referenceImages ?? [];
  const antiCollapseIds = [
    ...new Set((blueprint.antiCollapseStyleIds ?? []).map((id) => id.trim()).filter(Boolean)),
  ];
  const loadedPacks: string[] = [];
  let antiCollapseRules: Map<string, AntiCollapseRule> | undefined;
  if (includeExamplePacks || antiCollapseIds.length > 0) {
    loadedPacks.push("anti-collapse");
    antiCollapseRules = loadAntiCollapsePack(ctx.repoRoot);
  }
  const appliedRules: AntiCollapseRule[] = [];
  for (const id of antiCollapseIds) {
    const rule = antiCollapseRules?.get(id);
    if (rule) {
      appliedRules.push(rule);
    } else {
      lintIssues.push({
        code: "UNKNOWN_ANTI_COLLAPSE_STYLE",
        severity: "warning",
        field: "antiCollapseStyleIds",
        message: `No anti-collapse rule exists for style id '${id}'.`,
        suggestedFix:
          "Choose an id present in examples/style-packs/static-visual/anti-collapse.json.",
      });
    }
  }

  const anchor = blueprint.styleAnchorId
    ? readStyleAnchor(ctx.repoRoot, blueprint.styleAnchorId)
    : undefined;
  if (blueprint.styleAnchorId && !anchor) {
    lintIssues.push({
      code: "UNKNOWN_STYLE_ANCHOR",
      severity: "warning",
      field: "styleAnchorId",
      message: `Style anchor '${blueprint.styleAnchorId}' was not found in the style-anchor catalog.`,
      suggestedFix: "Use a valid style-anchor id or remove styleAnchorId.",
    });
  }

  const requestedSkeletonId = blueprint.layoutSkeletonId?.trim();
  let skeletons: Map<string, LayoutSkeleton> | undefined;
  if (includeExamplePacks || requestedSkeletonId) {
    loadedPacks.push("layout-skeletons");
    skeletons = loadLayoutSkeletonPack(ctx.repoRoot);
  }
  const skeleton = requestedSkeletonId ? skeletons?.get(requestedSkeletonId) : undefined;
  if (blueprint.layoutSkeletonId && !skeleton) {
    lintIssues.push({
      code: "UNKNOWN_LAYOUT_SKELETON",
      severity: "warning",
      field: "layoutSkeletonId",
      message: `Layout skeleton '${blueprint.layoutSkeletonId}' was not found.`,
      suggestedFix:
        "Choose an id present in examples/style-packs/static-visual/layout-skeletons.json.",
    });
  }

  let seriesPack: ReturnType<typeof loadSeriesQuotaPack> | undefined;
  if (includeExamplePacks && blueprint.seriesQuota) {
    loadedPacks.push("series-quotas");
    seriesPack = loadSeriesQuotaPack(ctx.repoRoot);
  }

  const safeZones = blueprint.imageTemplateId
    ? extractImageTemplateSafeZones(ctx.repoRoot, blueprint.imageTemplateId)
    : undefined;
  if (blueprint.imageTemplateId && !safeZones) {
    lintIssues.push({
      code: "IMAGE_TEMPLATE_SAFE_ZONES_MISSING",
      severity: "warning",
      field: "imageTemplateId",
      message: `No [data-fit] safe zones could be extracted for image template '${blueprint.imageTemplateId}'.`,
      suggestedFix: "Use a cataloged image template with valid pixel-positioned [data-fit] fields.",
    });
  }
  if (blueprint.imageTemplateId && blueprint.textPolicy === "allow_exact_copy") {
    lintIssues.push({
      code: "IMAGE_TEMPLATE_TEXT_CONFLICT",
      severity: "warning",
      field: "textPolicy",
      message:
        "textPolicy='allow_exact_copy' conflicts with imageTemplateId because the HTML template typesets text deterministically over the image.",
      suggestedFix:
        "Use textPolicy='no_text_in_image' and keep the exact wording in the image template's text fields.",
    });
  }

  const exactCopy = (blueprint.exactCopy ?? []).map((entry) => entry.trim()).filter(Boolean);
  const allowExactCopy =
    blueprint.textPolicy === "allow_exact_copy" &&
    !blueprint.imageTemplateId &&
    exactCopy.length > 0;
  const enforceNoText = !allowExactCopy || Boolean(blueprint.imageTemplateId);

  const prioritizedSections: Array<{ text: string; priority: "critical" | "normal" | "low" }> = [];
  const taskParts = [
    "Create one finished static visual image with a clear focal hierarchy and production-ready composition.",
  ];
  if (blueprint.aspectRatio) taskParts.push(`Canvas/aspect ratio: ${blueprint.aspectRatio}.`);
  if (blueprint.language) taskParts.push(`Preferred language context: ${blueprint.language}.`);
  taskParts.push(`Subject truth (authoritative): ${blueprint.subjectTruth}`);
  if (blueprint.styleSkin) {
    taskParts.push(`Visual skin requested by the brief: ${blueprint.styleSkin}`);
  }
  prioritizedSections.push({
    text: section("Static Visual Task", taskParts.join("\n")),
    priority: "critical",
  });

  if (skeleton) {
    prioritizedSections.push({
      text: section("Layout Skeleton — Spatial Authority", formatLayoutSkeleton(skeleton)),
      priority: "normal",
    });
  }

  if (anchor) {
    prioritizedSections.push({
      text: section(
        "Style Anchor — Visual Language Only",
        formatStyleAnchor(anchor, blueprint.subjectTruth, Boolean(skeleton)),
      ),
      priority: "low",
    });
  }

  if (appliedRules.length > 0) {
    prioritizedSections.push({
      text: section(
        "Anti-Collapse Discipline",
        appliedRules.map(formatAntiCollapseRule).join("\n\n"),
      ),
      priority: "low",
    });
  }

  const textLines: string[] = [];
  if (allowExactCopy) {
    textLines.push(
      `Text policy: allow_exact_copy. Render only these exact strings verbatim, with no added lettering: ${exactCopy.map((copy) => JSON.stringify(copy)).join(", ")}.`,
    );
  } else if (enforceNoText) {
    textLines.push(
      "Text policy: no_text_in_image. Do not render letters, numbers used as typography, captions, signs, labels, logos, watermarks, or interface chrome. All final wording is handled in a separate deterministic typesetting layer when applicable.",
    );
  }
  if (safeZones) {
    textLines.push(safeZones.safeZoneDirective);
  } else if (blueprint.imageTemplateId) {
    textLines.push(
      `Image template '${blueprint.imageTemplateId}' requested, but its exact safe zones could not be resolved. Keep the artwork text-free and reserve a conservative calm typography field until the template metadata is repaired.`,
    );
  }
  if (textLines.length > 0) {
    prioritizedSections.push({
      text: section("Text and HTML Safe Zones", textLines.join("\n")),
      priority: "critical",
    });
  }

  const styleBibleText = formatStyleBible(ctx.styleBible);
  if (styleBibleText) {
    prioritizedSections.push({
      text: section("Style Bible — Locked Constraints", styleBibleText),
      priority: "critical",
    });
  }

  if (references.length > 0) {
    prioritizedSections.push({
      text: section("Reference Image Role Isolation", formatReferences(references)),
      priority: "critical",
    });
  }

  if (blueprint.seriesQuota) {
    prioritizedSections.push({
      text: section(
        "Series Quota and Pose Diversity",
        formatSeriesQuota(blueprint.seriesQuota, seriesPack),
      ),
      priority: "normal",
    });
  }

  // Fit within MAX_PROMPT_CHARS by shedding low/normal verbosity before ever trimming critical
  // constraints (Subject Truth, Safe Zones, Style Bible, Reference Role Isolation & Anti-Leakage).
  const activeSections = prioritizedSections.map((item) => ({ ...item }));
  const joinSections = () => activeSections.map((item) => item.text).join("\n\n");
  for (const tier of ["low", "normal"] as const) {
    if (joinSections().length <= MAX_PROMPT_CHARS) break;
    const excess = joinSections().length - MAX_PROMPT_CHARS;
    let remainingToTrim = excess;
    for (let i = activeSections.length - 1; i >= 0 && remainingToTrim > 0; i--) {
      const entry = activeSections[i]!;
      if (entry.priority !== tier) continue;
      const targetLen = Math.max(200, entry.text.length - remainingToTrim);
      const trimmed = trimSafely(entry.text, targetLen);
      remainingToTrim -= entry.text.length - trimmed.length;
      entry.text = trimmed;
    }
  }
  const prompt = trimSafely(joinSections(), MAX_PROMPT_CHARS);
  const negativeGroups: string[][] = [];
  if (enforceNoText) {
    negativeGroups.push(["text", "letters", "typography", "watermark", "logo", "UI chrome"]);
  }
  for (const rule of appliedRules) negativeGroups.push(rule.negatives);
  if (anchor?.negativePrompt) negativeGroups.push([anchor.negativePrompt]);
  negativeGroups.push(styleBibleNegatives(ctx.styleBible));
  if (blueprint.customNegatives?.length) negativeGroups.push(blueprint.customNegatives);
  const negativePrompt = compileNegativePrompt(negativeGroups);

  const metadata: Record<string, unknown> = {
    neutralBaseline: loadedPacks.length === 0,
    loadedPacks,
    safeZones: safeZones ?? null,
    appliedAntiCollapseIds: appliedRules.map((rule) => rule.id),
    resolvedStyleAnchorId: anchor?.id ?? null,
    resolvedSkeletonId: skeleton?.id ?? null,
    hasAntiLeakageClause: hasAntiLeakageClause(prompt),
    imageTemplateId: blueprint.imageTemplateId ?? null,
    seriesPresetId:
      blueprint.seriesQuota && seriesPack
        ? (findMatchingSeriesPreset(blueprint.seriesQuota, seriesPack.seriesPresets)?.id ?? null)
        : null,
  };

  return { prompt, negativePrompt, lintIssues, metadata };
}
