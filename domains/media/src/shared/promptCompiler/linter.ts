import type {
  PromptBlueprintInput,
  PromptLintIssue,
  ReferenceImageInput,
  ReferenceImageRole,
} from "../contracts/promptBlueprint.js";

const REFERENCE_IDENTITY_FIELDS = [
  "sourcePath",
  "assetId",
  "styleAnchorId",
  "referenceId",
] as const;

function referenceKey(entry: ReferenceImageInput): string | undefined {
  for (const field of REFERENCE_IDENTITY_FIELDS) {
    const value = entry[field]?.trim().replaceAll("\\", "/");
    if (value) return `${field}:${value.toLowerCase()}`;
  }
  return undefined;
}

export function hasAntiLeakageClause(prompt: string): boolean {
  return /(?:do\s+not|don't|never|avoid|without)\s+(?:copy|replicate|reuse|reproduce|sample|trace)|anti[- ]?leakage|no\s+(?:copying|replication|sampling|tracing)|(?:不要|不得|禁止|避免)(?:照搬|复制|抄|复用|描摹)|防(?:泄漏|泄露|照搬)/i.test(
    prompt,
  );
}

function hasGridCoordinateMention(prompt: string): boolean {
  return /(?:\brow\s*[1-9]\s*[,/_-]?\s*col(?:umn)?\s*[1-9]\b|\b(?:row|col(?:umn)?)[1-9]\b|\bgrid\s*(?:cell\s*)?[a-z]?[1-9]\b|\b[a-i][1-9]\b|(?:第?\s*[1-9]\s*行\s*[、,，/ -]?\s*第?\s*[1-9]\s*列)|(?:格(?:子)?\s*[1-9]\s*[,，/ -]?\s*[1-9]))/i.test(
    prompt,
  );
}

function hasBareIndexReference(prompt: string): boolean {
  // A coordinate-like "图3" / "图三" / "image 2" / "ref 3" alone is unsafe when no reference image
  // can ground it. Exclude compound Chinese nouns (构图2/地图3/插图1/截图2/草图1/版图1/视图2/试图1/意图2)
  // and descriptive uses such as "图3中的红色建筑".
  return /(?:(?<![中有为是将把与和及同的构地插截草版视试意])图\s*(?:[1-9]\d*|[一二三四五六七八九十]+)(?!\s*(?:像|中|里|内|所示|展示|呈现|的|描|显示|可见|位于|为|是|上|下)))|(?:场地图\s*(?:[1-9]\d*|[一二三四五六七八九十]+))|(?:\b(?:image|ref)\s*#?\s*[1-9]\d*\b)/i.test(
    prompt,
  );
}

function hasNoTextExclusion(negativePrompt: string): boolean {
  return /(?:\b(?:text|letters?|lettering|typography|watermark|logo|inscription|caption)\b|文字|字母|水印|标志|题字|字样|字体)/i.test(
    negativePrompt,
  );
}

/** Lint checks that apply equally to static-visual and cinematic-motion blueprints. */
export function runSharedPromptLint(
  input: PromptBlueprintInput,
  compiled: {
    prompt: string;
    negativePrompt: string;
    referenceImages: ReferenceImageInput[];
  },
): PromptLintIssue[] {
  const issues: PromptLintIssue[] = [];

  if (compiled.prompt.length > 7200 || compiled.negativePrompt.length > 2200) {
    issues.push({
      code: "PROMPT_LENGTH_NEAR_LIMIT",
      severity: "warning",
      field: "prompt",
      message: `Prompt length (${compiled.prompt.length}) or negative prompt length (${compiled.negativePrompt.length}) is near the provider limit.`,
      suggestedFix:
        "Shorten duplicated clauses and keep the subject truth, role annotations, and hard constraints.",
    });
  }

  const grouped = new Map<string, { roles: Set<ReferenceImageRole>; labels: string[] }>();
  let editTargetCount = 0;
  for (const entry of compiled.referenceImages) {
    if (entry.role === "edit_target") editTargetCount++;
    const key = referenceKey(entry);
    if (!key) continue;
    const group = grouped.get(key) ?? { roles: new Set<ReferenceImageRole>(), labels: [] };
    group.roles.add(entry.role);
    group.labels.push(entry.label ?? key.split(":").slice(1).join(":"));
    grouped.set(key, group);
  }
  for (const [key, group] of grouped) {
    const roles = [...group.roles];
    const compatiblePair =
      roles.length === 2 && roles.includes("edit_target") && roles.includes("style_reference");
    if (roles.length > 1 && !compatiblePair) {
      issues.push({
        code: "CONFLICTING_REFERENCE_ROLES",
        severity: "error",
        field: "referenceImages",
        message: `${group.labels[0] ?? key} is assigned contradictory roles (${roles.join(", ")}).`,
        suggestedFix:
          "Give each reference one primary role, or remove the conflicting duplicate before compiling.",
      });
    }
  }
  if (editTargetCount > 1) {
    issues.push({
      code: "CONFLICTING_REFERENCE_ROLES",
      severity: "error",
      field: "referenceImages",
      message: `Multiple edit_target references (${editTargetCount}) were supplied.`,
      suggestedFix: "Keep one edit_target and label other inputs as style or layout references.",
    });
  }

  if (
    !compiled.referenceImages.some((entry) => entry.gridCell) &&
    hasGridCoordinateMention(compiled.prompt)
  ) {
    issues.push({
      code: "GRID_CELL_WITHOUT_REFERENCE",
      severity: "warning",
      field: "referenceImages",
      message: "The prompt mentions grid coordinates but no reference image has a gridCell.",
      suggestedFix:
        "Add the contact-sheet reference and its gridCell, or remove coordinate-specific wording.",
    });
  }

  if (
    compiled.referenceImages.some(
      (entry) => entry.role === "style_reference" || entry.role === "layout_skeleton",
    ) &&
    !hasAntiLeakageClause(compiled.prompt)
  ) {
    issues.push({
      code: "MISSING_ANTI_LEAKAGE",
      severity: "warning",
      field: "prompt",
      message: "Style/layout references are present without an anti-leakage instruction.",
      suggestedFix:
        "Add 'Do not copy the reference composition or sample; borrow only the named style/layout traits.'",
    });
  }

  if (
    (input.targetModelMode === "first_last_frame" ||
      input.targetModelMode === "single_i2v" ||
      input.targetModelMode === "image_t2i") &&
    compiled.referenceImages.length === 0 &&
    hasBareIndexReference(compiled.prompt)
  ) {
    issues.push({
      code: "DEINDEX_REQUIRED_FOR_TARGET_MODEL",
      severity: "warning",
      field: "prompt",
      message:
        "Bare numbered image references are unresolved for a target model without reference images.",
      suggestedFix: "Replace 图N with the concrete subject, location, or style description.",
    });
  }

  if (
    input.track === "static_visual" &&
    input.imageTemplateId &&
    !hasNoTextExclusion(compiled.negativePrompt)
  ) {
    issues.push({
      code: "TEMPLATE_BACKDROP_MISSING_NO_TEXT",
      severity: "warning",
      field: "negativePrompt",
      message: "Image-template backdrops should explicitly exclude text, letters, and watermarks.",
      suggestedFix: "Add 'text, letters, typography, watermark, logo' to the negative prompt.",
    });
  }

  return issues;
}
