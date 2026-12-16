import fs from "node:fs";
import {
  ASPECT_DIMENSIONS,
  COMPONENT_CATALOG,
  type ExecutorDefinition,
  ProjectIdSchema,
  type ProjectState,
  type Shot,
  StoryboardSchema,
  TEMPLATE_PRESETS,
  type VideoCategory,
  type VisualReviewIssue,
  VisualReviewReportSchema,
  validateComponentProps,
  type WorkerRole,
} from "../../contracts/index.js";
import { validateCustomShotSource } from "../../core/customShotSandbox.js";
import { normalizeApiBaseUrl } from "../../core/envLoader.js";
import { sha256Json } from "../../core/hash.js";
import { resolveContainedPath } from "../../core/paths.js";
import type { IRoleExecutor, RoleExecutionRequest, RoleExecutionResult } from "./types.js";

const reviewSchema = VisualReviewReportSchema.pick({
  verdict: true,
  summary: true,
  issues: true,
  affectedShotIds: true,
});
const outputInstructions: Record<WorkerRole, string> = {
  director:
    'Return {"summary":"...","storyboard":{...}} with the complete storyboard, using valid template props and preserving authored shots when revising.',
  template_filler:
    'Return {"summary":"...","shotPropsPatch":{...}} with schema-valid props for the assigned template shot.',
  shot_coder:
    'Return {"summary":"...","customShotCode":"..."} containing a complete TSX component exported as `export const CustomShot: React.FC<{ shot: any; theme: any; assetDataUris?: Record<string, string> }>`. Allowed imports: react, remotion, videocreator/primitives, @remotion/transitions, @remotion/captions, @remotion/shapes, @remotion/paths, @remotion/noise, @remotion/media-utils, lucide-react, three, @remotion/three, @react-three/fiber. Drive all motion deterministically by frame (no CSS transition/keyframes).',
  visual_reviewer:
    'Return {"review":{"verdict":"approve or revise","summary":"...","issues":[],"affectedShotIds":[]}}. Each issue has shotId, severity (blocking or suggestion), category (layout, legibility, timing, brand, content, or other), message and suggestedFix. Use only existing shot IDs. Failed machine QC requires revision.',
};

export function buildRolePrompt(req: RoleExecutionRequest, localFiles = false): string {
  const { role, projectId, shotId, round, brief, project, qcReport, previousIssues } = req;
  const { shots, ...storyboard } = project.storyboard;
  return [
    `Role ${role}, project ${projectId}, round ${round}${shotId ? `, shot ${shotId}` : ""}.`,
    ...(localFiles
      ? [
          "Read AGENTS.md and TASK_BRIEF.md in the worker directory.",
          ...req.bundle.skillPaths.map((filename) => `Read the assigned skill at ${filename}.`),
          ...(req.contactSheetPath ? [`Review the contact sheet at ${req.contactSheetPath}.`] : []),
          "Return proposed changes in your final response. The orchestrator applies them; use project tools only for inspection.",
        ]
      : []),
    `Respond with a single JSON object. ${outputInstructions[role]}`,
    `Brief: ${brief}`,
    `Storyboard: ${JSON.stringify({ ...storyboard, shots: shotId ? shots.filter(({ id }) => id === shotId) : shots })}`,
    ...(role === "director" || role === "template_filler"
      ? [`Component catalog: ${JSON.stringify(COMPONENT_CATALOG)}`]
      : []),
    ...(previousIssues?.length ? [`Issues to address: ${JSON.stringify(previousIssues)}`] : []),
    ...(qcReport
      ? [`Machine QC: ${JSON.stringify({ state: qcReport.state, checks: qcReport.checks })}`]
      : []),
  ].join("\n\n");
}

export function executionFailure(
  executorId: string,
  durationMs: number,
  error: string,
): RoleExecutionResult {
  return { ok: false, executorId, durationMs, summary: error, error };
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a JSON object");
  return value as Record<string, unknown>;
}

export function parseRoleOutput(
  raw: unknown,
  req: RoleExecutionRequest,
  executorId: string,
  durationMs: number,
): RoleExecutionResult {
  const parsed: unknown =
    typeof raw === "string"
      ? JSON.parse(raw.trim().replace(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i, "$1"))
      : raw;
  const output = record(parsed);
  const result: RoleExecutionResult = {
    ok: true,
    executorId,
    durationMs,
    summary:
      typeof output.summary === "string" && output.summary.trim()
        ? output.summary
        : `${req.role} completed`,
  };
  switch (req.role) {
    case "director":
      result.storyboard = StoryboardSchema.parse(output.storyboard ?? output);
      break;
    case "template_filler": {
      const shot = req.project.storyboard.shots.find(({ id }) => id === req.shotId);
      if (shot?.kind !== "template") throw new Error(`Unknown template shot '${req.shotId}'`);
      const patch = record(output.shotPropsPatch);
      const props = validateComponentProps(shot.componentId, { ...shot.props, ...patch });
      if (!props.ok) throw new Error(props.issues.join("; "));
      result.shotPropsPatch = patch;
      break;
    }
    case "shot_coder": {
      if (typeof output.customShotCode !== "string") throw new Error("Missing customShotCode");
      const diagnostics = validateCustomShotSource(output.customShotCode);
      if (diagnostics.length) throw new Error(diagnostics.join("; "));
      result.customShotCode = output.customShotCode;
      break;
    }
    case "visual_reviewer": {
      const review = reviewSchema.parse(output.review ?? output);
      const known = new Set(req.project.storyboard.shots.map(({ id }) => id));
      const affectedShotIds = [
        ...new Set([
          ...review.affectedShotIds,
          ...review.issues
            .filter(({ severity }) => severity === "blocking")
            .map(({ shotId }) => shotId),
        ]),
      ];
      if (
        [...affectedShotIds, ...review.issues.map(({ shotId }) => shotId)].some(
          (id) => !known.has(id),
        )
      ) {
        throw new Error("Visual review references an unknown shot");
      }
      if (
        review.verdict === "approve" &&
        ((req.qcReport && req.qcReport.state !== "passed") ||
          review.issues.some(({ severity }) => severity === "blocking"))
      ) {
        throw new Error("Visual approval conflicts with blocking QC or review issues");
      }
      result.review = {
        ...review,
        affectedShotIds,
        projectId: req.projectId,
        round: req.round,
        reviewerExecutor: executorId,
        contentHash: req.qcReport?.contentHash ?? req.project.contentHash,
      };
      result.summary = review.summary;
      break;
    }
  }
  return result;
}

export class BuiltinApiExecutor implements IRoleExecutor {
  readonly kind = "builtin_api";

  constructor(
    readonly id: string,
    private readonly def: ExecutorDefinition,
  ) {}

  private keyEnv(): string | undefined {
    const names = this.def.apiKeyEnv
      ? [this.def.apiKeyEnv]
      : ["VIDEOCREATOR_API_KEY", "AGENTFORGE_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
    return names.find((name) => process.env[name]?.trim());
  }

  isAvailable(): boolean {
    return this.keyEnv() !== undefined;
  }

  async execute(req: RoleExecutionRequest): Promise<RoleExecutionResult> {
    const started = performance.now();
    const keyEnv = this.keyEnv();
    const key = keyEnv && process.env[keyEnv]?.trim();
    if (!key)
      return executionFailure(
        this.id,
        0,
        `API key not configured. Set ${this.def.apiKeyEnv ?? "VIDEOCREATOR_API_KEY, OPENAI_API_KEY, or ANTHROPIC_API_KEY"}.`,
      );
    try {
      const anthropic = keyEnv === "ANTHROPIC_API_KEY";
      const baseUrl = normalizeApiBaseUrl(
        this.def.apiBaseUrl ??
          process.env.VIDEOCREATOR_API_BASE_URL ??
          process.env.AGENTFORGE_API_BASE_URL ??
          (anthropic
            ? "https://api.anthropic.com/v1"
            : (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1")),
      );
      const prompt = buildRolePrompt(req);
      const image = req.role === "visual_reviewer" ? contactSheetDataUri(req) : undefined;
      const timeout = AbortSignal.timeout(Math.max(1, Math.floor(req.timeoutSec * 1_000)));
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model:
            this.def.model ??
            process.env.VIDEOCREATOR_API_MODEL ??
            process.env.AGENTFORGE_API_MODEL ??
            (anthropic ? "claude-sonnet-4-6" : "gpt-4o-mini"),
          response_format: { type: "json_object" },
          messages: [
            {
              role: "user",
              content: image
                ? [
                    { type: "text", text: prompt },
                    { type: "image_url", image_url: { url: image } },
                  ]
                : prompt,
            },
          ],
        }),
        signal: req.signal ? AbortSignal.any([timeout, req.signal]) : timeout,
      });
      if (!response.ok) throw new Error(`Chat completion failed (HTTP ${response.status})`);
      const body = (await response.json()) as {
        choices?: Array<{ message?: { content?: unknown } }>;
      };
      return parseRoleOutput(
        body.choices?.[0]?.message?.content,
        req,
        this.id,
        performance.now() - started,
      );
    } catch (error) {
      return executionFailure(
        this.id,
        performance.now() - started,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}

function contactSheetDataUri(req: RoleExecutionRequest): string | undefined {
  let filename = req.contactSheetPath;
  if (!filename && req.qcReport) {
    const index = req.bundle.mcpArgs.indexOf("--data-root");
    const dataRoot = index >= 0 ? req.bundle.mcpArgs[index + 1] : undefined;
    if (dataRoot) {
      const project = resolveContainedPath(
        dataRoot,
        `projects/${ProjectIdSchema.parse(req.projectId)}`,
      );
      filename = resolveContainedPath(project, req.qcReport.contactSheetRelativePath);
    }
  }
  if (filename && fs.statSync(filename, { throwIfNoEntry: false })?.isFile()) {
    return `data:image/png;base64,${fs.readFileSync(filename).toString("base64")}`;
  }
  return undefined;
}

const presetKeywords: Array<[VideoCategory, RegExp]> = [
  ["motion_poster", /\bposter\b/gi],
  ["marketing_batch", /\b(?:marketing|batch|campaign)\b/gi],
  ["data_viz", /\b(?:data|chart|charts|visualization|analytics)\b/gi],
  ["tech_explainer", /\b(?:tech|arch|architecture|technical|code)\b/gi],
  ["ui_demo", /\b(?:ui|demo|interface|walkthrough)\b/gi],
];

function tidyText(input: string, limit: number): string {
  const clean = input.trim().replace(/\s+/g, " ");
  if (clean.length <= limit) return clean;
  const sliced = clean.slice(0, limit).trimEnd();
  const lastSpace = sliced.lastIndexOf(" ");
  if (lastSpace >= Math.floor(limit * 0.6)) {
    return `${sliced.slice(0, lastSpace).trimEnd()}…`;
  }
  return sliced;
}

function presetShots(preset: (typeof TEMPLATE_PRESETS)[number]): Shot[] {
  return preset.sampleShots.map((shot) => ({ ...shot, kind: "template", transition: "fade" }));
}

function refineStoryboard(req: RoleExecutionRequest) {
  let category: VideoCategory = "product_promo";
  let bestScore = 0;
  for (const [candidate, pattern] of presetKeywords) {
    const score = req.brief.match(pattern)?.length ?? 0;
    if (score > bestScore) {
      category = candidate;
      bestScore = score;
    }
  }
  const preset = TEMPLATE_PRESETS.find((item) => item.category === category)!;
  const current = req.project.storyboard;
  const title = tidyText(req.brief, 120) || current.title;
  const startingPreset = TEMPLATE_PRESETS.find(({ id }) => id === req.project.templateId);
  const untouched =
    startingPreset && sha256Json(current.shots) === sha256Json(presetShots(startingPreset));
  const usePreset =
    current.shots.length === 0 || (req.round === 1 && untouched && !req.previousIssues?.length);
  const shots = usePreset ? presetShots(preset) : current.shots.slice();
  const firstShot = shots[0];
  const introIndex = shots.findIndex(
    (shot) => shot.kind === "template" && shot.componentId === "title_card",
  );
  const intro = shots[introIndex];
  if (intro?.kind === "template") {
    shots[introIndex] = { ...intro, props: { ...intro.props, headline: title } };
  } else if (usePreset && firstShot?.kind === "template") {
    const props = introductoryProps(firstShot.componentId, title);
    shots[0] = { ...firstShot, props: { ...firstShot.props, ...props } };
  }
  return StoryboardSchema.parse({
    ...current,
    title,
    shots,
    ...(usePreset
      ? {
          category: preset.category,
          theme:
            startingPreset && current.theme !== startingPreset.theme ? current.theme : preset.theme,
          ...(startingPreset &&
          (current.width !== ASPECT_DIMENSIONS[startingPreset.aspect].width ||
            current.height !== ASPECT_DIMENSIONS[startingPreset.aspect].height)
            ? {}
            : ASPECT_DIMENSIONS[preset.aspect]),
        }
      : {}),
  });
}

function introductoryProps(
  component: (typeof COMPONENT_CATALOG)[number]["id"],
  text: string,
): Record<string, unknown> {
  switch (component) {
    case "title_card":
      return { headline: tidyText(text, 120) };
    case "marketing_card":
      return { headline: tidyText(text, 100) };
    case "motion_poster":
      return { bigLines: [tidyText(text, 32)], subline: tidyText(text, 180) };
    default:
      return { title: tidyText(text, 100) };
  }
}

function fillTemplate(req: RoleExecutionRequest) {
  const shot = req.project.storyboard.shots.find(({ id }) => id === req.shotId);
  if (shot?.kind !== "template") throw new Error(`Unknown template shot '${req.shotId}'`);
  const issue =
    req.previousIssues?.find(
      ({ shotId, severity }) => shotId === shot.id && severity === "blocking",
    ) ?? req.previousIssues?.find(({ shotId }) => shotId === shot.id);
  const text = tidyText(req.brief, 240) || shot.title;
  const correction = issue && /["“]([^"”]+)["”]/u.exec(issue.suggestedFix)?.[1];
  const compact = (value: unknown, limit: number) =>
    tidyText(typeof value === "string" ? value : text, limit) || shot.title.slice(0, limit);
  const defaults = COMPONENT_CATALOG.find(({ id }) => id === shot.componentId)!.defaultProps;
  const validated = validateComponentProps(shot.componentId, shot.props);
  const base = validated.ok ? validated.data : { ...defaults };
  let patch = introductoryProps(
    shot.componentId,
    correction ? tidyText(correction, 120) || text : text,
  );
  if (issue?.category === "layout" || issue?.category === "legibility") {
    switch (shot.componentId) {
      case "title_card":
        patch = {
          headline: compact(base.headline, 64),
          subtitle: compact(base.subtitle, 90),
          alignment: "center",
          highlights: [],
        };
        break;
      case "ui_demo":
        patch = {
          title: compact(base.title, 60),
          caption: compact(base.caption, 80),
          highlights: [],
        };
        break;
      case "tech_explainer":
        patch = { title: compact(base.title, 60), summary: compact(base.summary, 90), bullets: [] };
        break;
      case "data_viz":
        patch = {
          title: compact(base.title, 60),
          subtitle: compact(base.subtitle, 80),
          footerNote: "",
        };
        break;
      case "motion_poster":
        patch = { layout: "editorial", subline: compact(base.subline, 80), metaTags: [] };
        break;
      case "marketing_card":
        patch = {
          headline: compact(base.headline, 60),
          sellingPoints: (base.sellingPoints as string[]).slice(0, 2),
        };
        break;
    }
  } else if (issue?.category === "timing") {
    patch = introductoryProps(
      shot.componentId,
      compact(base.headline ?? base.title ?? base.subline, 48),
    );
  }
  const merged = validateComponentProps(shot.componentId, { ...base, ...patch });
  if (!merged.ok) throw new Error(merged.issues.join("; "));
  return validated.ok ? patch : merged.data;
}

function safeCodeString(text: string): string {
  // Encode user text so that it stays data and cannot match the sandbox's source-level API checks.
  return `"${text
    .split("")
    .map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .join("")}"`;
}

function customShot(req: RoleExecutionRequest): string {
  const issues = req.previousIssues?.filter(({ shotId }) => shotId === req.shotId) ?? [];
  const shot = req.project.storyboard.shots.find(({ id }) => id === req.shotId);
  const guidance = [req.brief, ...issues.map(({ suggestedFix }) => suggestedFix)].join(" ");
  const clearer =
    /\b(?:legible|contrast|spacing|overflow|simplify)\b/i.test(guidance) ||
    issues.some(({ category }) => category === "legibility" || category === "layout");
  const timing =
    /\b(?:faster|snappier)\b/i.test(guidance) ||
    issues.some(({ category }) => category === "timing");
  const neutralPalette = issues.some(({ category }) => category === "brand");
  const contentIssue = issues.find(({ category }) => category === "content");
  const correction = contentIssue && /["“]([^"”]+)["”]/u.exec(contentIssue.suggestedFix)?.[1];
  const title =
    tidyText(correction || req.brief, clearer ? 72 : 110) ||
    shot?.title ||
    req.project.storyboard.title;
  return `import React from "react";
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from "remotion";

export const CustomShot: React.FC<any> = () => {
  const frame = useCurrentFrame();
  const { width, height, durationInFrames } = useVideoConfig();
  const unit = Math.min(width, height) / 100;
  const entrance = interpolate(frame, [0, Math.min(${timing ? 8 : 18}, Math.max(1, durationInFrames - 1))], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  return (
    <AbsoluteFill style={{
      background: "${neutralPalette ? "#20252e" : "linear-gradient(145deg, #17345c, #13264a 68%, #1c4855)"}",
      color: "#f2f7ff",
      justifyContent: "center",
      padding: unit * ${clearer ? 11 : 8},
      fontFamily: "Arial, sans-serif",
    }}>
      <div style={{ opacity: 0.75 + entrance * 0.25, transform: \`translateY(\${(1 - entrance) * unit * 2}px)\` }}>
        <div style={{ width: unit * 9, height: unit * 0.6, background: "${neutralPalette ? "#dbe3ed" : "#9ce8dd"}", marginBottom: unit * 3 }} />
        <div style={{ fontSize: unit * ${clearer ? 6 : 7}, fontWeight: 700, lineHeight: 1.1, overflowWrap: "anywhere" }}>
          {${safeCodeString(title)}}
        </div>
      </div>
    </AbsoluteFill>
  );
};
`;
}

export function qcBlockingIssues(
  project: ProjectState,
  qc?: RoleExecutionRequest["qcReport"],
): VisualReviewIssue[] {
  if (!qc || qc.state === "passed") return [];
  const blocking = qc.checks.filter(({ passed, severity }) => !passed && severity === "blocking");
  const checks = blocking.length
    ? blocking
    : [
        {
          id: "qc_state",
          name: "Machine QC",
          message: `QC state is ${qc.state}.`,
          expected: "passed",
          actual: qc.state,
        },
      ];
  return checks.flatMap(({ id, name, message, expected, actual }) => {
    const shots = project.storyboard.shots;
    const tokens = new Set(message.match(/[a-z0-9_-]+/gi)?.map((token) => token.toLowerCase()));
    const named = shots.filter((shot) => tokens.has(shot.id));
    const narrated =
      id === "audio_present"
        ? shots.filter((shot) => shot.audioAssetId || shot.narrationText || shot.subtitle)
        : [];
    const targets = named.length ? named : narrated.length ? narrated : shots;
    const category =
      id === "duration_match" || id === "fps_match"
        ? "timing"
        : id === "black_frames"
          ? "legibility"
          : "other";
    return targets.map(
      (shot): VisualReviewIssue => ({
        shotId: shot.id,
        severity: "blocking",
        category,
        message: tidyText(`${name}: ${message} (actual: ${actual})`, 300),
        suggestedFix: tidyText(
          `Check this shot against ${name.toLowerCase()} requirements. Expected: ${expected}.`,
          300,
        ),
      }),
    );
  });
}

export class DeterministicLocalExecutor implements IRoleExecutor {
  readonly kind = "deterministic_local";

  constructor(readonly id = "deterministic-local") {}

  isAvailable(): boolean {
    return true;
  }

  async execute(req: RoleExecutionRequest): Promise<RoleExecutionResult> {
    const result = { ok: true, executorId: this.id, durationMs: 0 };
    try {
      switch (req.role) {
        case "director":
          return {
            ...result,
            summary: "Refined the storyboard locally",
            storyboard: refineStoryboard(req),
          };
        case "template_filler":
          return {
            ...result,
            summary: "Validated and adjusted template props",
            shotPropsPatch: fillTemplate(req),
          };
        case "shot_coder":
          return {
            ...result,
            summary: "Generated a frame-driven custom shot",
            customShotCode: customShot(req),
          };
        case "visual_reviewer": {
          const qc = req.qcReport;
          const issues = qcBlockingIssues(req.project, qc);
          const summary =
            qc?.state === "passed"
              ? "Machine QC passed."
              : qc
                ? `Machine QC is ${qc.state}. Review the affected shots.`
                : "Machine QC was skipped. Reviewed storyboard scope only.";
          return {
            ...result,
            summary,
            review: {
              projectId: req.projectId,
              round: req.round,
              reviewerExecutor: this.id,
              contentHash: qc?.contentHash ?? req.project.contentHash,
              verdict: qc && qc.state !== "passed" ? "revise" : "approve",
              summary,
              issues,
              affectedShotIds: [...new Set(issues.map(({ shotId }) => shotId))],
            },
          };
        }
      }
    } catch (error) {
      return executionFailure(this.id, 0, error instanceof Error ? error.message : String(error));
    }
  }
}
