import fs from "node:fs";
import path from "node:path";
import { normalizeApiBaseUrl } from "../../../../../../platform/config/envLoader.js";
import {
  auditWorkerRun,
  type WorkerAuditSummary,
} from "../../../../../../platform/workers/index.js";
import {
  ASPECT_DIMENSIONS,
  COMPONENT_CATALOG,
  CreativeProposalBundleSchema,
  type ExecutorDefinition,
  PlanDraftSchema,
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
} from "../../../shared/contracts/index.js";
import { analyzeStoryboardDirection } from "../../../shared/directorAdvisories.js";
import { sha256Json } from "../../../shared/hash.js";
import { resolveContainedPath } from "../../../shared/paths.js";
import { validateCustomShotSource } from "../../customShotSandbox.js";
import type { IRoleExecutor, RoleExecutionRequest, RoleExecutionResult } from "./types.js";

const reviewSchema = VisualReviewReportSchema.pick({
  verdict: true,
  multimodalVerified: true,
  evidencePaths: true,
  summary: true,
  issues: true,
  affectedShotIds: true,
});
const outputInstructions: Record<WorkerRole, string> = {
  director:
    'Return {"summary":"...","storyboard":{...}} with the complete storyboard, using valid template props and preserving authored shots when revising. Vary shot scale and camera angle deliberately; keep every shot consistent with the styleBible.',
  template_filler:
    'Return {"summary":"...","shotPropsPatch":{...}} with schema-valid props for the assigned template shot.',
  shot_coder:
    'Return {"summary":"...","customShotCode":"..."} containing a complete TSX component exported as `export const CustomShot: React.FC<{ shot: any; theme: any; assetDataUris?: Record<string, string> }>`. Allowed imports: react, remotion, videocreator/primitives, @remotion/transitions, @remotion/captions, @remotion/shapes, @remotion/paths, @remotion/noise, @remotion/media-utils, lucide-react, three, @remotion/three, @react-three/fiber. Drive all motion deterministically by frame (no CSS transition/keyframes).',
  visual_reviewer:
    'Return {"review":{"verdict":"approve","multimodalVerified":true,"evidencePaths":[],"summary":"...","issues":[],"affectedShotIds":[]}}. Use "approve" or "revise" after inspecting the rendered frames. If you cannot inspect them, set multimodalVerified to false and use "needs_brain_visual_review". Failed machine QC requires "revise" even without visual evidence. List available evidence paths when known. Each issue has shotId, severity (blocking or suggestion), category (layout, legibility, timing, brand, content, or other), message and suggestedFix. Use only existing shot IDs. Judge frame and metric evidence against legibility, material and surface craft, shot variation, and reference and spec alignment.',
};

const ideationInstructions = [
  "Create a CreativeProposalBundleSchema-compliant bundle with schemaVersion 1, domain (video, image, modeling, or game), and briefSummary.",
  "Provide 3 to 6 proposals with unique IDs and genuinely distinct styleDirection and flowStructure. Each option has id, title, styleDirection, flowStructure (2 to 16 steps), differentiators (2 to 8 items), toolingAndAssets (1 to 12 items), tradeoffs, and optional estimatedEffort (low, medium, or high).",
  "Require thematicLens, visualWorld, and authoringMode in every proposal. Root one or two options in a relevant cultural tradition, historical setting, or physical object world to give the concepts concrete visual anchors.",
  "Specify visualWorld.medium, semanticColorPairs (hex colors or two-stop gradients), typographyVoice, and recurringSymbols. Choose preset_accelerated, hybrid_ai_plus_code, or bespoke_custom_world for authoringMode. Include at least one hybrid or bespoke option with a look independent of existing template skins.",
  "Concept-First, Library-Second (anti-template-gravity). Never force a cultural myth, historical scroll, or bespoke diorama into dark SaaS cards because presets lean that way. For video, carry the original world through themeOverrides and StyleBible, with custom TSX or hybrid AI art animated with Remotion parallax. Borrow transferable craft from the library.",
  "Set recommendedProposalId to the ID of one option and compare the options in comparisonSummary.",
  "Include 0 to 3 concise openQuestions for the user, each with id, question, and whyItMatters. A question may include defaultChoice and 2 to 6 options.",
].join(" ");

const directorDeliverables = {
  refine: {
    filename: "refined-spec.json",
    field: "refinedSpec",
    instructions:
      "Refine the prompt spec with bible, spec, executionTokens, and antiDriftNegatives. Preserve the user's aesthetic and deepen physical micro-surface, lighting architecture, optical look, and motion texture. Route execution tokens to the intended engines.",
  },
  plan: {
    filename: "plan-draft.json",
    field: "planDraft",
    instructions:
      "Create a PlanDraftSchema-compliant DAG draft with title, goal, domains (media, modeling, or game), sharedFoundation, styleFidelityChecks, reviewGates, tasks, and up to 5 openQuestions. Give each task a unique id, title, capability, objective, and explicit dependsOn IDs.",
  },
} as const;

function neighborSummary(project: ProjectState, shotId?: string): string | undefined {
  if (!shotId) return undefined;
  const idx = project.storyboard.shots.findIndex((s) => s.id === shotId);
  if (idx < 0) return undefined;
  const fmt = (label: string, s: Shot) =>
    `${label}=${s.id}(scale=${s.shotScale ?? "?"},place=${s.place ?? "?"},view=${s.view ?? "?"},tr=${s.transition},props=[${(s.continuityProps ?? []).join(",")}])`;
  const parts: string[] = [];
  if (idx > 0) parts.push(fmt("prev", project.storyboard.shots[idx - 1]!));
  if (idx + 1 < project.storyboard.shots.length) {
    parts.push(fmt("next", project.storyboard.shots[idx + 1]!));
  }
  return parts.length ? `Neighbor continuity: ${parts.join("; ")}` : undefined;
}

function readStagedSkillSnippet(
  req: RoleExecutionRequest,
  maxBytes = 24 * 1024,
): string | undefined {
  if (!req.bundle.skillPaths.length) return undefined;
  const chunks: string[] = [];
  let used = 0;
  for (const rel of req.bundle.skillPaths) {
    if (used >= maxBytes) break;
    const candidate = path.isAbsolute(rel) ? rel : path.join(req.bundle.workerDir, rel);
    try {
      const content = fs.readFileSync(candidate, "utf8");
      const remaining = maxBytes - used;
      const slice =
        content.length > remaining ? `${content.slice(0, remaining)}\n...(truncated)` : content;
      chunks.push(`### Skill: ${rel}\n${slice}`);
      used += Buffer.byteLength(slice, "utf8");
    } catch {
      // Ignore unreadable staged skill files.
    }
  }
  return chunks.length ? chunks.join("\n\n") : undefined;
}

export function buildRolePrompt(
  req: RoleExecutionRequest,
  localFiles = false,
  inlineStoryboard = !localFiles || !req.bundle.snapshotPath,
): string {
  const { role, directorMode, projectId, shotId, round, brief, project, qcReport, previousIssues } =
    req;
  const { shots, ...storyboard } = project.storyboard;
  const ideation = role === "director" && directorMode === "ideation";
  const directorDeliverable =
    role === "director" && (directorMode === "refine" || directorMode === "plan")
      ? directorDeliverables[directorMode]
      : undefined;
  const fileDelivery = localFiles && !inlineStoryboard;
  let output = outputInstructions[role];
  if (ideation) {
    output = `${ideationInstructions} ${
      fileDelivery
        ? 'Write the bundle to output/proposals.json and return {"summary":"...","outputFile":"output/proposals.json"}.'
        : 'Return {"summary":"...","proposals":{...}} with the complete bundle.'
    }`;
  } else if (directorDeliverable) {
    const { filename, field, instructions } = directorDeliverable;
    output = `${instructions} ${
      fileDelivery
        ? `Write the deliverable to output/${filename} and return {"summary":"...","outputFile":"output/${filename}"}.`
        : `Return {"summary":"...","${field}":{...}} with the complete deliverable.`
    }`;
  }
  const fileTarget =
    role === "shot_coder"
      ? "output/shot.tsx"
      : role === "director"
        ? "output/storyboard.json"
        : role === "template_filler"
          ? "output/props-patch.json"
          : "output/review.json";
  const advisories =
    role === "director" || role === "shot_coder"
      ? analyzeStoryboardDirection(project.storyboard, {
          projectReferences: project.references,
        }).slice(0, 12)
      : [];
  const neighbors = neighborSummary(project, shotId);
  let roleExecutionTokens: Record<string, unknown> | undefined;
  let antiDriftNegatives: string[] | undefined;
  const readJsonSafe = (filePath?: string): Record<string, unknown> | undefined => {
    if (!filePath) return undefined;
    try {
      if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) return undefined;
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  };
  const compiledSpecObj = readJsonSafe(req.bundle.compiledSpecPath);
  const snapshotObj = readJsonSafe(req.bundle.snapshotPath);
  const compiledCtx = snapshotObj?.compiledPromptContext as Record<string, unknown> | undefined;
  const targetShotCtx = compiledCtx?.targetShotPrompt as Record<string, unknown> | undefined;
  const rawTokens =
    (targetShotCtx?.executionTokens as Record<string, unknown> | undefined) ??
    (compiledCtx?.executionTokens as Record<string, unknown> | undefined) ??
    (compiledSpecObj?.executionTokens as Record<string, unknown> | undefined);
  if (rawTokens && typeof rawTokens === "object") {
    if (role === "shot_coder" || role === "template_filler") {
      roleExecutionTokens =
        (rawTokens.forRemotion as Record<string, unknown> | undefined) ?? rawTokens;
    } else if (role === "visual_reviewer") {
      roleExecutionTokens =
        (rawTokens.forVisualReviewer as Record<string, unknown> | undefined) ?? rawTokens;
    } else {
      roleExecutionTokens = rawTokens;
    }
  }
  const collectedNegs = [
    ...(Array.isArray(compiledCtx?.antiDriftNegatives)
      ? (compiledCtx.antiDriftNegatives as string[])
      : []),
    ...(Array.isArray(project.storyboard.antiDriftNegatives)
      ? project.storyboard.antiDriftNegatives
      : []),
    ...(Array.isArray(project.storyboard.styleBible?.antiDriftNegatives)
      ? project.storyboard.styleBible.antiDriftNegatives
      : []),
  ].filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  if (collectedNegs.length > 0) {
    antiDriftNegatives = [...new Set(collectedNegs)];
  }
  return [
    `Role ${role}, project ${projectId}, round ${round}${shotId ? `, shot ${shotId}` : ""}.`,
    ...(localFiles
      ? [
          "Read AGENTS.md and TASK_BRIEF.md in the worker directory.",
          ...(req.bundle.snapshotPath
            ? [
                "Read staged context in context/storyboard.snapshot.json and context/assets.manifest.json.",
              ]
            : []),
          ...(req.bundle.compiledSpecPath
            ? [
                "Read context/compiled-spec.json for compiled prompt craft directives, executionTokens, and anti-drift guardrails.",
              ]
            : []),
          ...(req.bundle.referencesManifestPath
            ? [
                "Read context/references.manifest.json for project and shot references, roles, and visual tokens.",
              ]
            : []),
          ...(req.bundle.stylePackPath
            ? [
                "Read context/style-pack.json and honor its material, camera, pacing, transition, and banned-pattern rules.",
              ]
            : []),
          ...(req.bundle.sharedModulePaths?.length
            ? [
                `Read staged shared helpers: ${req.bundle.sharedModulePaths.map((p) => path.relative(req.bundle.workerDir, p).replaceAll("\\", "/")).join(", ")}.`,
              ]
            : []),
          ...(req.bundle.previousShotPath
            ? ["Revise the existing custom shot staged at context/previous-shot.tsx."]
            : []),
          ...req.bundle.skillPaths.map((filename) => `Read the assigned skill at ${filename}.`),
          ...(req.contactSheetPath ? [`Review the contact sheet at ${req.contactSheetPath}.`] : []),
          ...(req.bundle.stagedAttachmentPaths?.length
            ? [
                `Inspect staged attachments: ${req.bundle.stagedAttachmentPaths.map((p) => path.relative(req.bundle.workerDir, p).replaceAll("\\", "/")).join(", ")}.`,
              ]
            : []),
          ...(ideation || directorDeliverable
            ? []
            : [
                inlineStoryboard
                  ? "Return proposed changes in your final JSON response. The orchestrator applies them centrally."
                  : `Write your deliverable to ${fileTarget} (for shot_coder verify with \`npx tsc --noEmit -p tsconfig.worker.json\`) and return concise JSON confirming completion.`,
              ]),
        ]
      : []),
    `Respond with a single JSON object. ${output}`,
    `Brief: ${brief}`,
    ...(project.storyboard.styleBible
      ? [`Style Bible: ${JSON.stringify(project.storyboard.styleBible)}`]
      : []),
    ...(roleExecutionTokens
      ? [`Execution Tokens (${role}): ${JSON.stringify(roleExecutionTokens)}`]
      : []),
    ...(antiDriftNegatives?.length
      ? [`Anti-Drift Negatives (Must Reject): ${JSON.stringify(antiDriftNegatives)}`]
      : []),
    ...(neighbors ? [neighbors] : []),
    ...(advisories.length
      ? [
          `Director advisories: ${JSON.stringify(advisories.map(({ code, severity, shotIds, message }) => ({ code, severity, shotIds, message })))}`,
        ]
      : []),
    ...(inlineStoryboard
      ? [
          `Storyboard: ${JSON.stringify({ ...storyboard, shots: shotId ? shots.filter(({ id }) => id === shotId) : shots })}`,
        ]
      : []),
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

function readDirectorDeliverable(
  req: RoleExecutionRequest,
  filename: string,
): { payload: Record<string, unknown>; outputFilePath: string } {
  const { workerDir, outputDir = path.join(workerDir, "output") } = req.bundle;
  const outputFilePath = resolveContainedPath(
    workerDir,
    path.relative(workerDir, path.join(outputDir, filename)),
  );
  if (!fs.lstatSync(outputFilePath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Missing director deliverable at output/${filename}`);
  }
  return {
    payload: record(JSON.parse(fs.readFileSync(outputFilePath, "utf8"))),
    outputFilePath,
  };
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
      if (req.directorMode === "ideation") {
        // A bare bundle has a proposals array, while the response envelope has a bundle object.
        result.proposals = CreativeProposalBundleSchema.parse(
          Array.isArray(output.proposals) ? output : (output.proposals ?? output),
        );
      } else if (req.directorMode === "refine" || req.directorMode === "plan") {
        const { filename, field } = directorDeliverables[req.directorMode];
        let payload = output;
        if (output[field] == null && output.outputFile === `output/${filename}`) {
          const deliverable = readDirectorDeliverable(req, filename);
          payload = deliverable.payload;
          result.outputFilePath = deliverable.outputFilePath;
        }
        if (req.directorMode === "refine") {
          result.refinedSpec = record(payload.refinedSpec ?? payload);
        } else {
          result.planDraft = PlanDraftSchema.parse(payload.planDraft ?? payload);
        }
      } else {
        result.storyboard = StoryboardSchema.parse(output.storyboard ?? output);
      }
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
      const skillSnippet = readStagedSkillSnippet(req);
      const basePrompt = buildRolePrompt(req, false, true);
      const prompt = skillSnippet ? `${basePrompt}\n\n${skillSnippet}` : basePrompt;
      const imageUris = collectImageDataUris(req);
      const timeout = AbortSignal.timeout(Math.max(1, Math.floor(req.timeoutSec * 1_000)));
      const configuredModel =
        this.def.model && this.def.model.toLowerCase() !== "inherit" ? this.def.model : undefined;
      const overrideModel =
        req.modelOverride && req.modelOverride.toLowerCase() !== "inherit"
          ? req.modelOverride
          : undefined;
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model:
            overrideModel ??
            configuredModel ??
            process.env.VIDEOCREATOR_API_MODEL ??
            process.env.AGENTFORGE_API_MODEL ??
            (anthropic ? "claude-sonnet-4-6" : "gpt-4o-mini"),
          response_format: { type: "json_object" },
          messages: [
            {
              role: "user",
              content:
                imageUris.length > 0
                  ? [
                      { type: "text", text: prompt },
                      ...imageUris.map((url) => ({ type: "image_url", image_url: { url } })),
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
        usage?: Record<string, unknown>;
      };
      const durationMs = performance.now() - started;
      const rawContent = body.choices?.[0]?.message?.content;
      const audit = buildApiAudit(durationMs, 0, rawContent, body.usage);
      return {
        ...parseRoleOutput(rawContent, req, this.id, durationMs),
        audit,
      };
    } catch (error) {
      const durationMs = performance.now() - started;
      return {
        ...executionFailure(
          this.id,
          durationMs,
          error instanceof Error ? error.message : String(error),
        ),
        audit: buildApiAudit(durationMs, 1),
      };
    }
  }
}

function buildApiAudit(
  durationMs: number,
  exitCode: number,
  content?: unknown,
  usage?: Record<string, unknown>,
): WorkerAuditSummary {
  const num = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0);
  const promptDetails =
    usage?.prompt_tokens_details && typeof usage.prompt_tokens_details === "object"
      ? (usage.prompt_tokens_details as Record<string, unknown>)
      : undefined;
  const completionDetails =
    usage?.completion_tokens_details && typeof usage.completion_tokens_details === "object"
      ? (usage.completion_tokens_details as Record<string, unknown>)
      : undefined;
  const base = auditWorkerRun({
    kind: "builtin_api",
    stdout: typeof content === "string" ? content : "",
    exitCode,
    durationMs,
  });
  return {
    ...base,
    inputTokens: num(usage?.prompt_tokens ?? usage?.input_tokens),
    cachedInputTokens: num(promptDetails?.cached_tokens ?? usage?.cache_read_input_tokens),
    outputTokens: num(usage?.completion_tokens ?? usage?.output_tokens),
    reasoningTokens: num(completionDetails?.reasoning_tokens ?? usage?.reasoning_tokens),
  };
}

function fileToImageDataUri(filename: string): string | undefined {
  if (!fs.statSync(filename, { throwIfNoEntry: false })?.isFile()) return undefined;
  const ext = path.extname(filename).toLowerCase();
  const mime =
    ext === ".jpg" || ext === ".jpeg"
      ? "image/jpeg"
      : ext === ".webp"
        ? "image/webp"
        : ext === ".png"
          ? "image/png"
          : undefined;
  if (!mime) return undefined;
  return `data:${mime};base64,${fs.readFileSync(filename).toString("base64")}`;
}

function collectImageDataUris(req: RoleExecutionRequest): string[] {
  const uris: string[] = [];
  if (req.role === "visual_reviewer") {
    const sheet = contactSheetDataUri(req);
    if (sheet) uris.push(sheet);
  }
  const extraPaths = [...(req.bundle.stagedAttachmentPaths ?? []), ...(req.attachments ?? [])];
  const seen = new Set<string>();
  for (const p of extraPaths) {
    const resolved = path.resolve(p);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const uri = fileToImageDataUri(resolved);
    if (uri) uris.push(uri);
  }
  return uris;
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
  readonly supportsMultimodal = false;

  constructor(readonly id = "deterministic-local") {}

  isAvailable(): boolean {
    return true;
  }

  async execute(req: RoleExecutionRequest): Promise<RoleExecutionResult> {
    const started = performance.now();
    const mkAudit = (exitCode: number) =>
      auditWorkerRun({
        kind: "deterministic_local",
        stdout: "",
        exitCode,
        durationMs: performance.now() - started,
      });
    const result = { ok: true, executorId: this.id, durationMs: 0 };
    try {
      switch (req.role) {
        case "director":
          if (req.directorMode === "ideation") {
            throw new Error("Director ideation requires a creative worker executor");
          }
          if (req.directorMode === "refine" || req.directorMode === "plan") {
            throw new Error(
              `Director mode '${req.directorMode}' requires a creative LLM worker executor`,
            );
          }
          return {
            ...result,
            summary: "Refined the storyboard locally",
            storyboard: refineStoryboard(req),
            audit: mkAudit(0),
          };
        case "template_filler":
          return {
            ...result,
            summary: "Validated and adjusted template props",
            shotPropsPatch: fillTemplate(req),
            audit: mkAudit(0),
          };
        case "shot_coder":
          return {
            ...result,
            summary: "Generated a frame-driven custom shot",
            customShotCode: customShot(req),
            audit: mkAudit(0),
          };
        case "visual_reviewer": {
          const qc = req.qcReport;
          const evidencePaths = [
            ...new Set(
              [req.contactSheetPath, ...(req.attachments ?? [])].filter(
                (filename): filename is string =>
                  typeof filename === "string" && filename.trim().length > 0,
              ),
            ),
          ].filter((filename) => fs.existsSync(filename));
          const issues = qcBlockingIssues(req.project, qc);
          const summary =
            qc?.state === "passed"
              ? "Machine QC passed, but deterministic-local is non-multimodal (supportsMultimodal=false) and cannot inspect rendered pixels. External Brain visual review required."
              : qc
                ? `Machine QC is ${qc.state}. Review the affected shots.`
                : "Machine QC skipped and deterministic-local is non-multimodal (supportsMultimodal=false). External Brain visual review required.";
          return {
            ...result,
            summary,
            review: {
              projectId: req.projectId,
              round: req.round,
              reviewerExecutor: this.id,
              contentHash: qc?.contentHash ?? req.project.contentHash,
              verdict: qc && qc.state !== "passed" ? "revise" : "needs_brain_visual_review",
              multimodalVerified: false,
              evidencePaths,
              summary,
              issues,
              affectedShotIds: [...new Set(issues.map(({ shotId }) => shotId))],
            },
            audit: mkAudit(0),
          };
        }
      }
    } catch (error) {
      return {
        ...executionFailure(this.id, 0, error instanceof Error ? error.message : String(error)),
        audit: mkAudit(1),
      };
    }
  }
}
