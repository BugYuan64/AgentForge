import fs from "node:fs";
import path from "node:path";
import { UPSTREAM_STREAM_ERROR_CODE } from "../../contracts/executorRuntime.js";
import {
  inferModelFamily,
  type PlatformExecutorKind,
  type PlatformExpertDomain,
  type PlatformVisualEvidenceBundle,
  PlatformVisualEvidenceBundleSchema,
  type PlatformVisualReviewReport,
  PlatformVisualReviewReportSchema,
} from "../../contracts/expertSlots.js";
import {
  type DomainReviewProfile,
  ROLE_NEEDS_INPUT_FILENAME,
  type RoleAttemptTraceEntry,
  type RoleBlockingQuestion,
  type RoleContextFileValue,
  type RoleNeedsInputPayload,
  type RoleTaskValidator,
  type RoleValidationOutcome,
  type RoleWorkspaceContext,
  type VisualReviewerRolePort,
} from "../../contracts/roles.js";
import { platformShortId } from "../../core/hash.js";
import { resolveContainedPlatformPath } from "../../core/paths.js";
import {
  defaultRoleExecutorRegistry,
  extractJsonObject,
  type RoleExecutorRegistry,
  runRoleExecutor,
  type WorkerAuditSummary,
} from "../../executors/index.js";
import type { SkillStyleMode } from "../../skills/resolver.js";
import { assembleWorkerBundle, type BundleAttachmentSpec } from "../shared/bundleAssembler.js";
import { executePlatformRoleTask, type RoleAttemptExecutionResult } from "../shared/roleKernel.js";
import {
  buildRoleStreamLogPath,
  emitRoleProgress,
  startRoleHeartbeat,
} from "../shared/roleProgress.js";
import {
  defaultExpertSlotLock,
  type SingleInstanceSlotLock,
} from "../shared/singleInstanceLock.js";
import {
  assertExpertSlotEnabled,
  executorSupportsMultimodal,
  loadPlatformExpertSlotConfig,
} from "../shared/slotConfig.js";
import {
  defaultVisualReviewProfileRegistry,
  type VisualReviewProfileRegistry,
} from "./profileRegistry.js";

export interface PlatformVisualReviewerExecRequest {
  workerDir: string;
  outputFilePath: string;
  prompt: string;
  evidence: PlatformVisualEvidenceBundle;
  imagePaths: string[];
  timeoutSec: number;
  model?: string;
  effort?: string;
  signal?: AbortSignal;
}

export interface PlatformVisualReviewerExecResult {
  ok: boolean;
  output?: unknown;
  rawText?: string;
  error?: string;
  errorCode?: string;
  audit?: WorkerAuditSummary;
  durationMs?: number;
}

export interface PlatformVisualReviewerExecutor {
  readonly id: string;
  readonly kind: PlatformExecutorKind;
  readonly supportsMultimodal?: boolean;
  execute(req: PlatformVisualReviewerExecRequest): Promise<PlatformVisualReviewerExecResult>;
}

export interface DispatchPlatformVisualReviewOptions {
  repoRoot: string;
  dataRoot: string;
  projectDir?: string;
  evidence: PlatformVisualEvidenceBundle;
  roleInstance?: string;
  taskMode?: string;
  brief?: string;
  userStyleNotes?: string;
  contextFiles?: Record<string, RoleContextFileValue>;
  prepareWorkspace?: (
    ctx: RoleWorkspaceContext<DispatchPlatformVisualReviewOptions>,
  ) => Promise<void> | void;
  maxRepairAttempts?: number;
  validator?: RoleTaskValidator<DispatchPlatformVisualReviewOptions, PlatformVisualReviewReport>;
  skills?: string[];
  styleSkills?: string[];
  autoMatchStyles?: boolean;
  skillSearchRoots?: string[];
  configPath?: string;
  candidateId?: string;
  executorId?: string;
  model?: string;
  authorModelFamily?: string;
  effort?: string;
  timeoutSec?: number;
  idleTimeoutSec?: number;
  failoverBudgetSec?: number;
  maxFallbackHops?: number;
  dryRun?: boolean;
  requireQcPass?: boolean;
  resumeFromWorkDir?: string;
  resolvedAnswers?: Record<string, unknown>;
  signal?: AbortSignal;
  onSpawn?: (pid: number | undefined) => void;
  onActivity?: () => void;
  onHeartbeat?: () => void;
  executorOverride?: PlatformVisualReviewerExecutor;
  executorRegistry?: RoleExecutorRegistry;
  profileRegistry?: VisualReviewProfileRegistry;
  slotLock?: SingleInstanceSlotLock;
}

export interface DispatchPlatformVisualReviewResult {
  mode: "dry_run" | "executed" | "needs_input";
  role: "visual_reviewer";
  roleInstance?: string;
  domain: PlatformExpertDomain;
  projectId: string;
  selectedCandidateId?: string;
  selectedExecutorId: string;
  fallbackFrom?: string;
  executorKind: PlatformExecutorKind;
  effectiveModel?: string;
  effectiveEffort?: string;
  modelFamily?: string;
  slotEnabled: boolean;
  availableExecutorIds: string[];
  multimodalSupported: boolean;
  maxConcurrency: 1;
  zeroMcp: true;
  isolatedWorkDir: string;
  resumeWorkDir?: string;
  stagedSkillPaths: string[];
  styleMode?: SkillStyleMode;
  matchedStyleSkillIds?: string[];
  availableStyleSkillIds?: string[];
  mcpConfigPath: string;
  evidenceImagePaths: string[];
  streamLogPaths?: string[];
  attemptTrace?: RoleAttemptTraceEntry[];
  attempts?: number;
  recoveredFromFailure?: boolean;
  recoveredErrorCode?: string;
  audit?: WorkerAuditSummary;
  needsInput?: RoleNeedsInputPayload;
  blockingQuestions?: RoleBlockingQuestion[];
  report?: PlatformVisualReviewReport;
}

const FALLBACK_REVIEWER_CHARTER = [
  "# Platform Role Charter: Visual Reviewer (Single-Instance Multimodal Critic, Zero-MCP)",
  "",
  "Inspect EVERY attached visual evidence image in attachments/ alongside context/evidence.manifest.json and all staged context files under context/.",
  "- Inspect every staged image attachment directly using read_file; NEVER execute shell, bash, or python commands to crop, resize, or measure attachments.",
  "Write valid PlatformVisualReviewReport JSON to output/review.json.",
  "Never return verdict='approve' if qcPassed===false, any blocking issue exists, or graphical evidence is missing.",
  "Do NOT edit project files, call MCP servers, or read MEMORY.md.",
].join("\n");

const VALID_ISSUE_CATEGORIES = new Set([
  "style_fidelity",
  "layout",
  "legibility",
  "lighting_material",
  "geometry_topology",
  "continuity",
  "timing",
  "readability_hud",
  "graphics_unavailable",
  "other",
]);

function sanitizeSafeName(raw: string, fallback: string): string {
  const base = path.basename(raw).replace(/[^a-zA-Z0-9._-]/g, "_");
  return base && base !== "." && base !== ".." ? base : fallback;
}

function resolveLegacyContextSource(rawValue: string): string | undefined {
  if (!rawValue || rawValue.includes("\n") || rawValue.includes("\r") || rawValue.length > 512) {
    return undefined;
  }
  try {
    const resolved = path.resolve(rawValue);
    return fs.statSync(resolved, { throwIfNoEntry: false })?.isFile() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  const parsed: unknown = typeof raw === "string" ? extractJsonObject(raw) : raw;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Visual reviewer output must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function normalizeIssueCategory(raw: unknown): string {
  const s = String(raw ?? "other")
    .trim()
    .toLowerCase();
  if (VALID_ISSUE_CATEGORIES.has(s)) return s;
  if (/typo|text|font|title|caption|lyric|legib|readab/.test(s)) return "legibility";
  if (/hud|ui|safe/.test(s)) return "readability_hud";
  if (/layout|compos|fram|crop|align|margin/.test(s)) return "layout";
  if (/light|color|grade|vfx|shader|mater|bloom|haze|contrast/.test(s)) {
    return "lighting_material";
  }
  if (/geom|mesh|topol|3d/.test(s)) return "geometry_topology";
  if (/contin|ident|consist|drift|varia|anchor/.test(s)) return "continuity";
  if (/time|timin|beat|sync|freez|jitter|motion|pac|cut|flash/.test(s)) return "timing";
  if (/style|craft|art|aesth/.test(s)) return "style_fidelity";
  if (/graphic|session|display/.test(s)) return "graphics_unavailable";
  return "other";
}

function normalizeIssue(rawItem: unknown, fallbackTargetId: string) {
  if (!rawItem || typeof rawItem !== "object") return undefined;
  const item = rawItem as Record<string, unknown>;
  const targetId = String(item.targetId ?? item.shotId ?? item.target ?? fallbackTargetId)
    .trim()
    .slice(0, 80);
  const rawSev = String(item.severity ?? "suggestion")
    .trim()
    .toLowerCase();
  const severity =
    rawSev === "blocking" || rawSev === "error" || rawSev === "critical"
      ? "blocking"
      : "suggestion";
  const message = String(
    item.message ?? item.description ?? item.detail ?? item.issue ?? "Visual review finding",
  )
    .trim()
    .slice(0, 2000);
  const suggestedFix = String(
    item.suggestedFix ?? item.fix ?? item.recommendation ?? (message || "Refine the visuals"),
  )
    .trim()
    .slice(0, 2000);
  return {
    targetId: targetId || fallbackTargetId,
    severity,
    category: normalizeIssueCategory(item.category),
    message: message || "Visual review finding",
    suggestedFix: suggestedFix || "Refine the visuals",
  };
}

function checkApprovalInvariants(
  report: PlatformVisualReviewReport,
  evidence: PlatformVisualEvidenceBundle,
): string | undefined {
  if (report.verdict !== "approve") return undefined;
  const hasBlocking = report.issues.some((issue) => issue.severity === "blocking");
  if (evidence.qcPassed === false || hasBlocking) {
    return "Visual approval conflicts with failed machine QC or blocking review issues";
  }
  return undefined;
}

const VISUAL_REVIEW_STRUCTURED_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["approve", "revise", "needs_brain_visual_review"] },
    summary: { type: "string" },
    issues: { type: "array", items: { type: "object", additionalProperties: true } },
    styleFidelityFindings: { type: "array", items: { type: "string" } },
    affectedTargetIds: { type: "array", items: { type: "string" } },
  },
  required: ["verdict", "summary"],
  additionalProperties: true,
};

async function runMultimodalReviewerViaPlugin(options: {
  registry: RoleExecutorRegistry;
  executorId: string;
  kind: PlatformExecutorKind;
  binary?: string;
  extraArgs?: string[];
  passEnv?: string[];
  apiBaseUrl?: string;
  apiKeyEnv?: string;
  workerDir: string;
  prompt: string;
  imagePaths: string[];
  timeoutSec: number;
  idleTimeoutSec?: number;
  streamLogPath?: string;
  model?: string;
  effort?: string;
  signal?: AbortSignal;
  onSpawn?: (pid: number | undefined) => void;
  onActivity?: () => void;
  onHeartbeat?: () => void;
}): Promise<
  RoleAttemptExecutionResult & {
    timedOut?: boolean;
    idleTimedOut?: boolean;
    streamLogPath?: string;
  }
> {
  const run = await runRoleExecutor({
    registry: options.registry,
    request: {
      executorId: options.executorId,
      def: {
        id: options.executorId,
        kind: options.kind,
        binary: options.binary,
        model: options.model,
        effort: options.effort,
        extraArgs: options.extraArgs,
        passEnv: options.passEnv,
        apiBaseUrl: options.apiBaseUrl,
        apiKeyEnv: options.apiKeyEnv,
      },
      workDir: options.workerDir,
      prompt: options.prompt,
      sandbox: "workspace-write",
      model: options.model,
      effort: options.effort,
      attachments: options.imagePaths,
      allowedTools: ["Read", "Write"],
      disallowedTools: ["Bash", "Glob", "Grep", "WebFetch", "WebSearch", "NotebookEdit"],
      allowedMcps: [],
      ...(options.kind === "agy_cli" ? { jsonSchema: VISUAL_REVIEW_STRUCTURED_SCHEMA } : {}),
    },
    timeoutSec: options.timeoutSec,
    idleTimeoutSec: options.idleTimeoutSec,
    streamLogPath: options.streamLogPath,
    signal: options.signal,
    onSpawn: options.onSpawn,
    onActivity: options.onActivity,
    onHeartbeat: options.onHeartbeat,
    allowedWritePrefixes: ["output"],
    useCircuitBreaker: true,
  });
  return {
    ok: run.ok,
    parsedJson: run.parsed.json,
    rawText: run.parsed.text ?? run.stdout,
    error: run.error,
    errorCode: run.errorCode,
    audit: run.audit,
    durationMs: run.durationMs,
    timedOut: run.timedOut,
    idleTimedOut: run.idleTimedOut,
    streamLogPath: run.streamLogPath,
  };
}

export async function dispatchPlatformVisualReview(
  options: DispatchPlatformVisualReviewOptions,
): Promise<DispatchPlatformVisualReviewResult> {
  const evidence = PlatformVisualEvidenceBundleSchema.parse(options.evidence);
  const profile = (options.profileRegistry ?? defaultVisualReviewProfileRegistry).get(
    evidence.domain,
  );
  if (options.requireQcPass && evidence.qcPassed === false) {
    throw new Error(
      `Visual review blocked: machine QC has not passed (qcPassed=false) for project '${evidence.projectId}'. Fix blocking QC issues before visual review.`,
    );
  }
  const lock = options.slotLock ?? defaultExpertSlotLock;
  const release = lock.acquire(evidence.projectId, "visual_reviewer", {
    domain: evidence.domain,
    dataRoot: options.dataRoot,
    ...(options.projectDir ? { projectDir: options.projectDir } : {}),
  });

  try {
    const roleInstance =
      options.roleInstance ??
      profile?.resolveRoleInstance?.(evidence, {
        brief: options.brief,
        roleInstance: options.roleInstance,
        taskMode: options.taskMode,
      });
    const roleTarget = roleInstance
      ? (`visual_reviewer:${roleInstance}` as const)
      : ("visual_reviewer" as const);

    const registry = options.executorRegistry ?? defaultRoleExecutorRegistry;
    const slot = loadPlatformExpertSlotConfig({
      repoRoot: options.repoRoot,
      role: "visual_reviewer",
      configPath: options.configPath,
      candidateIdOverride: options.candidateId,
      executorOverride: options.executorId,
      skillsOverride: options.skills,
      timeoutSecOverride: options.timeoutSec,
      registry,
    });
    if (!slot.enabled || !options.executorOverride) {
      assertExpertSlotEnabled(slot, options.executorId);
    }

    let selectedCandidateId = options.candidateId ?? slot.primaryCandidateId;
    let selectedExecutorId = options.executorOverride?.id ?? slot.primary;
    let executorKind: PlatformExecutorKind = options.executorOverride?.kind ?? slot.primaryKind;
    const effectiveModel = options.model ?? slot.effectiveModel;
    const effectiveEffort = options.effort ?? slot.effectiveEffort;
    let resolvedEffectiveModel = effectiveModel;
    let resolvedEffectiveEffort = effectiveEffort;
    let resolvedModelFamily = inferModelFamily(effectiveModel, executorKind);
    const authorFamily =
      slot.heterogeneousPolicy === "strict_heterogeneous" ||
      slot.heterogeneousPolicy === "prefer_heterogeneous"
        ? options.authorModelFamily?.trim().toLowerCase()
        : undefined;

    const primaryMultimodal =
      options.executorOverride?.supportsMultimodal ??
      executorSupportsMultimodal(executorKind, registry);
    const hasMultimodalFallback =
      !options.executorOverride &&
      !options.executorId &&
      !options.candidateId &&
      slot.candidates.some((c) => c.effectiveEnabled && c.multimodalSupported);
    let multimodalSupported = primaryMultimodal || hasMultimodalFallback;

    const runId = platformShortId("vreview");
    const workerDir = resolveContainedPlatformPath(
      options.dataRoot,
      `expert-runs/visual-reviewer/${runId}`,
    );

    const evidenceImagePaths: string[] = [];
    const attachmentSpecs: BundleAttachmentSpec[] = [];
    const seenSourcePaths = new Set<string>();
    const allEvidenceEntries = [
      ...(evidence.referenceImagePaths ?? []).map((refPath, idx) => ({
        path: refPath,
        kind: "reference_anchor" as const,
        label: `reference-${idx + 1}`,
      })),
      ...evidence.evidenceImages,
    ];
    let refIdx = 0;
    let candIdx = 0;
    for (const img of allEvidenceEntries) {
      const resolved = path.resolve(img.path);
      if (seenSourcePaths.has(resolved)) continue;
      if (!fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) continue;
      seenSourcePaths.add(resolved);
      const isRef = img.kind === "reference_anchor";
      const prefix = isRef
        ? `REF_${String(++refIdx).padStart(2, "0")}`
        : `CAND_${String(++candIdx).padStart(2, "0")}`;
      if (!isRef) {
        evidenceImagePaths.push(resolved);
      }
      attachmentSpecs.push({
        path: resolved,
        prefix,
        maxEdge: isRef ? 1600 : 1920,
        quality: 88,
        maxBytesWithoutReencode: 500 * 1024,
      });
    }

    const contextFiles: Record<string, RoleContextFileValue> = Object.create(null);
    for (const [alias, value] of Object.entries(options.contextFiles ?? {})) {
      if (typeof value !== "string") {
        contextFiles[alias] = value;
        continue;
      }
      const sourcePath = resolveLegacyContextSource(value);
      if (sourcePath) {
        contextFiles[sanitizeSafeName(alias, path.basename(sourcePath))] = {
          kind: "copy",
          sourcePath,
        };
      } else {
        contextFiles[alias] = { kind: "inline", content: value };
      }
    }

    const rubricSkills = profile?.defaultRubricSkills;
    const defaultReviewerSkills = rubricSkills?.length
      ? [...rubricSkills]
      : slot.skills.length > 0
        ? slot.skills
        : ["visual-qc-review"];
    const requiredReviewerSkills = [
      ...new Set(["role-visual-reviewer-core", ...(rubricSkills ?? [])]),
    ];
    const styleMatchText = [options.brief, ...evidence.styleFidelityChecks]
      .filter(Boolean)
      .join("\n");

    const bundle = assembleWorkerBundle({
      repoRoot: options.repoRoot,
      workerDir,
      agentsMdSourcePath: path.join(options.repoRoot, "host", "roles", "visual_reviewer.AGENTS.md"),
      agentsMd: FALLBACK_REVIEWER_CHARTER,
      domain: evidence.domain,
      role: roleTarget,
      taskMode: options.taskMode,
      taskBrief: styleMatchText,
      userStyleNotes: options.userStyleNotes,
      contextFiles,
      attachments: attachmentSpecs,
      prepareVisionAttachments: true,
      defaultVisionMaxEdge: 1920,
      defaultVisionQuality: 88,
      defaultVisionMaxBytesWithoutReencode: 500 * 1024,
      designatedSkills: options.skills,
      requiredSkills: requiredReviewerSkills,
      defaultSkills: defaultReviewerSkills,
      styleSkills: options.styleSkills,
      autoMatchStyles: options.autoMatchStyles ?? options.styleSkills === undefined,
      skillSearchRoots:
        options.skillSearchRoots ??
        (profile?.defaultSkillSearchRoots ? [...profile.defaultSkillSearchRoots] : ["host/skills"]),
      configPath: options.configPath,
      autoDiscoverByMetadata: true,
      resumeFromWorkDir: options.resumeFromWorkDir,
      resolvedAnswers: options.resolvedAnswers
        ? Object.fromEntries(
            Object.entries(options.resolvedAnswers).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          )
        : undefined,
      buildTaskBrief({ contextDir, stagedContextPaths, stagedAttachmentPaths, skillSection }) {
        const stagedReferencePaths = stagedAttachmentPaths.filter((p) =>
          path.basename(p).startsWith("REF_"),
        );
        const stagedCandidatePaths = stagedAttachmentPaths.filter(
          (p) => !path.basename(p).startsWith("REF_"),
        );

        const evidenceManifestPath = resolveContainedPlatformPath(
          contextDir,
          "evidence.manifest.json",
        );
        fs.writeFileSync(
          evidenceManifestPath,
          `${JSON.stringify(
            {
              ...evidence,
              ...(roleInstance ? { roleInstance } : {}),
              stagedReferenceAttachments: stagedReferencePaths.map((p) =>
                path.relative(workerDir, p).replaceAll("\\", "/"),
              ),
              stagedCandidateAttachments: stagedCandidatePaths.map((p) =>
                path.relative(workerDir, p).replaceAll("\\", "/"),
              ),
              stagedAttachments: stagedAttachmentPaths.map((p) =>
                path.relative(workerDir, p).replaceAll("\\", "/"),
              ),
            },
            null,
            2,
          )}\n`,
          "utf8",
        );

        const stagedContextNotes = [
          "- `context/evidence.manifest.json` (machine QC summary, style red lines, attachment mapping)",
          ...stagedContextPaths
            .map((ctxPath) => path.relative(contextDir, ctxPath).replaceAll("\\", "/"))
            .filter((rel) => rel !== "evidence.manifest.json")
            .map((rel) => `- \`context/${rel}\` (read-only staged domain context)`),
        ];

        return [
          `# Platform Visual Review (${evidence.domain} · project=${evidence.projectId} · round=${evidence.round}${roleInstance ? ` · instance=${roleInstance}` : ""})`,
          options.brief?.trim() ||
            "Audit all rendered visual evidence against machine QC and style-fidelity red lines.",
          "## Staged Context (Read-Only)",
          ...stagedContextNotes,
          ...(evidence.styleFidelityChecks.length > 0
            ? [
                "## Style-Fidelity Red Lines",
                ...evidence.styleFidelityChecks.map((check) => `- ${check}`),
              ]
            : []),
          ...(evidence.machineChecksSummary
            ? [`## Machine Checks Summary\n${evidence.machineChecksSummary}`]
            : []),
          ...(evidence.telemetrySummary
            ? [`## Runtime Telemetry Summary\n${evidence.telemetrySummary}`]
            : []),
          ...(evidence.openFindings && evidence.openFindings.length > 0
            ? [
                "## Open Findings From Prior Rounds (Explicit Resolution Required)",
                ...evidence.openFindings.map(
                  (f) =>
                    `- [${f.findingId}] (round=${f.round}, severity=${f.severity}, target=${f.targetId}): ${f.message}`,
                ),
                '- Include `findingResolutions` array with `{ "findingId", "status": "resolved"|"still_open"|"waived", "evidenceRef", "note" }` for EVERY listed `findingId`. Omitting a finding leaves it open.',
              ]
            : evidence.previousIssues.length > 0
              ? [
                  "## Previous Round Issues (Verify Each Resolution Explicitly)",
                  ...evidence.previousIssues.map((issue) => `- ${issue}`),
                ]
              : []),
          ...(stagedReferencePaths.length > 0
            ? [
                "## Reference Anchors vs Rendered Candidates",
                `- Reference anchor image(s): ${stagedReferencePaths.map((p) => `\`${path.relative(workerDir, p).replaceAll("\\", "/")}\``).join(", ")}`,
                `- Rendered candidate image(s): ${stagedCandidatePaths.map((p) => `\`${path.relative(workerDir, p).replaceAll("\\", "/")}\``).join(", ") || "(none)"}`,
              ]
            : []),
          "## Visual Evidence",
          "- Inspect every staged image attachment directly using read_file; NEVER execute shell, bash, or python commands to crop, resize, or measure attachments.",
          ...(profile?.evidencePromptHints?.length
            ? profile.evidencePromptHints
            : [
                "Inspect all attached evidence images and review sheets alongside machine QC metrics.",
              ]),
          "## Output Contract",
          "- Write a PlatformVisualReviewReport JSON object to `output/review.json` (or, if file writes are disabled in your sandbox, return ONLY that raw JSON object in your final response).",
          '- Required top-level keys: `verdict` (`"approve"` | `"revise"` | `"needs_brain_visual_review"`), `summary` (<= 750 chars), `issues` (each `{ "targetId", "severity": "blocking"|"suggestion", "category": "style_fidelity"|"layout"|"legibility"|"lighting_material"|"geometry_topology"|"continuity"|"timing"|"readability_hud"|"graphics_unavailable"|"other", "message", "suggestedFix" }`), `styleFidelityFindings` (string[]), `affectedTargetIds` (string[]). Include domain-specific scorecard fields when requested above.',
          '- NEVER return `verdict: "approve"` if `qcPassed === false` or any `blocking` issue exists.',
          `- Headless mode: for genuine blocking ambiguities, write output/${ROLE_NEEDS_INPUT_FILENAME} with {"status":"needs_input","summary":"...","blockingQuestions":[{"id":"...","question":"...","options":["..."],"defaultOption":"..."}]} and stop.`,
          skillSection,
        ]
          .filter(Boolean)
          .join("\n\n");
      },
    });
    const outputFilePath = resolveContainedPlatformPath(bundle.outputDir, "review.json");
    await options.prepareWorkspace?.({
      task: options,
      workerDir: bundle.workerDir,
      outputDir: bundle.outputDir,
      contextDir: bundle.contextDir,
      attachmentsDir: bundle.attachmentsDir,
    });

    if (options.dryRun === true) {
      return {
        mode: "dry_run",
        role: "visual_reviewer",
        ...(roleInstance ? { roleInstance } : {}),
        domain: evidence.domain,
        projectId: evidence.projectId,
        ...(selectedCandidateId ? { selectedCandidateId } : {}),
        selectedExecutorId,
        executorKind,
        ...(resolvedEffectiveModel ? { effectiveModel: resolvedEffectiveModel } : {}),
        ...(resolvedEffectiveEffort ? { effectiveEffort: resolvedEffectiveEffort } : {}),
        ...(resolvedModelFamily ? { modelFamily: resolvedModelFamily } : {}),
        slotEnabled: slot.enabled,
        availableExecutorIds: slot.availableExecutorIds,
        multimodalSupported,
        maxConcurrency: 1,
        zeroMcp: true,
        isolatedWorkDir: bundle.workerDir,
        stagedSkillPaths: bundle.stagedSkillPaths,
        styleMode: bundle.styleMode,
        matchedStyleSkillIds: bundle.matchedStyleSkillIds,
        availableStyleSkillIds: bundle.availableStyleSkillIds,
        mcpConfigPath: bundle.mcpConfigPath,
        evidenceImagePaths,
      };
    }

    const now = new Date().toISOString();

    let gateReport = profile?.preCheckGate?.(evidence, {
      selectedExecutorId,
      evidenceImagePaths,
      now,
    });
    if (!gateReport && evidence.graphicalSessionAvailable === false) {
      gateReport = PlatformVisualReviewReportSchema.parse({
        reviewId: platformShortId("review"),
        domain: evidence.domain,
        projectId: evidence.projectId,
        round: evidence.round,
        reviewerExecutor: selectedExecutorId,
        multimodalVerified: false,
        verdict: "needs_brain_visual_review",
        summary:
          "Graphical evidence is unavailable. Visual approval requires inspection of rendered evidence.",
        styleFidelityFindings: [],
        issues: [
          {
            targetId: evidence.projectId,
            severity: "blocking",
            category: "graphics_unavailable",
            message: "The review is missing evidence from a graphical session.",
            suggestedFix:
              "Capture evidence in a graphical session or have the External Brain inspect the rendered output directly.",
          },
        ],
        affectedTargetIds: [evidence.projectId],
        evidenceImagePaths,
        createdAt: now,
      });
    }
    if (gateReport) {
      return {
        mode: "executed",
        role: "visual_reviewer",
        ...(roleInstance ? { roleInstance } : {}),
        domain: evidence.domain,
        projectId: evidence.projectId,
        selectedExecutorId,
        executorKind,
        slotEnabled: slot.enabled,
        availableExecutorIds: slot.availableExecutorIds,
        multimodalSupported,
        maxConcurrency: 1,
        zeroMcp: true,
        isolatedWorkDir: bundle.workerDir,
        stagedSkillPaths: bundle.stagedSkillPaths,
        styleMode: bundle.styleMode,
        matchedStyleSkillIds: bundle.matchedStyleSkillIds,
        availableStyleSkillIds: bundle.availableStyleSkillIds,
        mcpConfigPath: bundle.mcpConfigPath,
        evidenceImagePaths,
        attempts: 0,
        report: gateReport,
      };
    }

    // Hard multimodal gate: non-multimodal executors (e.g. deterministic-local) NEVER blindly approve.
    if (!multimodalSupported) {
      const qcFailed = evidence.qcPassed === false;
      const report = PlatformVisualReviewReportSchema.parse({
        reviewId: platformShortId("review"),
        domain: evidence.domain,
        projectId: evidence.projectId,
        round: evidence.round,
        reviewerExecutor: selectedExecutorId,
        multimodalVerified: false,
        verdict: qcFailed ? "revise" : "needs_brain_visual_review",
        summary: qcFailed
          ? `Machine QC failed and executor '${selectedExecutorId}' (${executorKind}) is non-multimodal. Fix blocking machine checks before re-review.`
          : `Executor '${selectedExecutorId}' (${executorKind}) has supportsMultimodal=false and cannot inspect rendered pixels. External Brain must visually inspect the ${evidenceImagePaths.length} attached evidence image(s) directly.`,
        styleFidelityFindings: evidence.styleFidelityChecks.map(
          (check) => `Unverified by non-multimodal executor: ${check}`,
        ),
        issues: qcFailed
          ? [
              {
                targetId: evidence.projectId,
                severity: "blocking",
                category: "other",
                message: evidence.machineChecksSummary?.slice(0, 300) || "Machine QC failed.",
                suggestedFix: "Resolve blocking machine QC failures and re-render visual evidence.",
              },
            ]
          : [],
        affectedTargetIds: qcFailed ? [evidence.projectId] : [],
        evidenceImagePaths,
        createdAt: now,
      });
      return {
        mode: "executed",
        role: "visual_reviewer",
        ...(roleInstance ? { roleInstance } : {}),
        domain: evidence.domain,
        projectId: evidence.projectId,
        selectedExecutorId,
        executorKind,
        slotEnabled: slot.enabled,
        availableExecutorIds: slot.availableExecutorIds,
        multimodalSupported,
        maxConcurrency: 1,
        zeroMcp: true,
        isolatedWorkDir: bundle.workerDir,
        stagedSkillPaths: bundle.stagedSkillPaths,
        styleMode: bundle.styleMode,
        matchedStyleSkillIds: bundle.matchedStyleSkillIds,
        availableStyleSkillIds: bundle.availableStyleSkillIds,
        mcpConfigPath: bundle.mcpConfigPath,
        evidenceImagePaths,
        attempts: 0,
        report,
      };
    }

    type AttemptTarget = { candidateId?: string; executorId: string; isPrimary: boolean };
    const attemptTargets: AttemptTarget[] = [];
    if (!options.executorOverride) {
      const seenAttempt = new Set<string>();
      const pushAttempt = (t: AttemptTarget) => {
        const key = `${t.candidateId ?? ""}|${t.executorId}`;
        if (seenAttempt.has(key)) return;
        seenAttempt.add(key);
        attemptTargets.push(t);
      };
      if (options.candidateId || options.executorId) {
        pushAttempt({
          candidateId: selectedCandidateId,
          executorId: selectedExecutorId,
          isPrimary: true,
        });
      } else {
        pushAttempt({
          candidateId: slot.primaryCandidateId,
          executorId: slot.primary,
          isPrimary: true,
        });
        if (slot.fallback) {
          pushAttempt({
            candidateId: slot.fallbackCandidateId,
            executorId: slot.fallback,
            isPrimary: false,
          });
        }
        for (const cand of slot.candidates) {
          if (!cand.effectiveEnabled || !cand.multimodalSupported) continue;
          pushAttempt({
            candidateId: cand.candidateId,
            executorId: cand.executorId,
            isPrimary: false,
          });
        }
      }
    }
    const primaryExecutorId = attemptTargets[0]?.executorId;
    const resolveAttemptSlot = (target: AttemptTarget) =>
      target.isPrimary
        ? slot
        : loadPlatformExpertSlotConfig({
            repoRoot: options.repoRoot,
            role: "visual_reviewer",
            configPath: options.configPath,
            candidateIdOverride: target.candidateId,
            executorOverride: target.executorId,
            registry,
          });
    const sameFamilyTargets = new Set<AttemptTarget>();
    const eligibleTargets = authorFamily
      ? attemptTargets.filter((target) => {
          const candidateSlot = resolveAttemptSlot(target);
          if (!candidateSlot.primaryEnabled || !candidateSlot.multimodalSupported) return false;
          const modelFamily = target.isPrimary ? resolvedModelFamily : candidateSlot.modelFamily;
          if (modelFamily?.trim().toLowerCase() === authorFamily) sameFamilyTargets.add(target);
          return true;
        })
      : attemptTargets;
    let fallbackFrom: string | undefined;
    let stickyTarget: AttemptTarget | undefined;
    const attemptTrace: RoleAttemptTraceEntry[] = [];
    const streamLogPaths: string[] = [];
    const maxFallbackHops = Math.max(0, Math.floor(options.maxFallbackHops ?? 2));
    const effectiveTimeoutSec =
      options.timeoutSec === undefined && !options.executorOverride
        ? Math.max(slot.timeoutSec, 1800)
        : slot.timeoutSec;
    const failoverBudgetMs =
      Math.max(
        effectiveTimeoutSec,
        options.failoverBudgetSec ??
          Math.min(Math.round(effectiveTimeoutSec * (1 + Math.min(2, maxFallbackHops))), 7200),
      ) * 1_000;
    const dispatchStartedMs = performance.now();

    const kernelOutcome = await executePlatformRoleTask<
      DispatchPlatformVisualReviewOptions,
      PlatformVisualReviewReport
    >({
      task: options,
      workerDir: bundle.workerDir,
      outputDir: bundle.outputDir,
      basePrompt: bundle.fullBrief,
      initialAttachments: bundle.stagedAttachmentPaths,
      maxRepairAttempts: options.maxRepairAttempts ?? 1,
      recoverOnErrorCodes: [UPSTREAM_STREAM_ERROR_CODE],
      signal: options.signal,
      async executeAttempt({
        attempt,
        prompt,
        attachments,
        signal,
      }): Promise<RoleAttemptExecutionResult> {
        if (attempt > 1) {
          fs.rmSync(outputFilePath, { force: true });
        }
        if (options.executorOverride) {
          const overridden = await options.executorOverride.execute({
            workerDir: bundle.workerDir,
            outputFilePath,
            prompt,
            evidence,
            imagePaths: attachments,
            timeoutSec: slot.timeoutSec,
            model: effectiveModel,
            effort: effectiveEffort,
            signal,
          });
          attemptTrace.push({
            attempt,
            executorId: options.executorOverride.id,
            model: effectiveModel,
            effort: effectiveEffort,
            ok: overridden.ok,
            durationMs: overridden.durationMs ?? 0,
            error: overridden.error,
            ...(overridden.errorCode !== undefined ? { errorCode: overridden.errorCode } : {}),
          });
          return {
            ok: overridden.ok,
            parsedJson: overridden.output,
            rawText: overridden.rawText,
            error: overridden.error,
            ...(overridden.errorCode !== undefined ? { errorCode: overridden.errorCode } : {}),
            audit: overridden.audit,
            durationMs: overridden.durationMs,
          };
        }

        const orderedTargets = stickyTarget
          ? [stickyTarget, ...eligibleTargets.filter((t) => t !== stickyTarget)]
          : [...eligibleTargets];
        const targetsForAttempt = orderedTargets
          .sort((a, b) => Number(sameFamilyTargets.has(a)) - Number(sameFamilyTargets.has(b)))
          .slice(0, 1 + maxFallbackHops);
        let lastExec: RoleAttemptExecutionResult = {
          ok: false,
          error: "No multimodal visual reviewer executor available.",
        };
        const attemptErrors: string[] = [];
        for (let targetIndex = 0; targetIndex < targetsForAttempt.length; targetIndex++) {
          const target = targetsForAttempt[targetIndex]!;
          const remainingBudgetSec = Math.floor(
            (failoverBudgetMs - (performance.now() - dispatchStartedMs)) / 1_000,
          );
          if (targetIndex > 0 && remainingBudgetSec < 15) {
            attemptErrors.push(
              `skipped fallback '${target.executorId}' (failover budget exhausted: ${Math.round(failoverBudgetMs / 1000)}s)`,
            );
            break;
          }
          const candidateSlot = resolveAttemptSlot(target);
          if (
            !candidateSlot.primaryEnabled ||
            !executorSupportsMultimodal(candidateSlot.primaryKind, registry)
          ) {
            continue;
          }
          selectedCandidateId = candidateSlot.primaryCandidateId ?? target.candidateId;
          selectedExecutorId = target.executorId;
          executorKind = candidateSlot.primaryKind;
          multimodalSupported = true;
          const attemptModel = target.isPrimary
            ? (options.model ?? candidateSlot.effectiveModel)
            : candidateSlot.effectiveModel;
          const attemptEffort = target.isPrimary
            ? (options.effort ?? candidateSlot.effectiveEffort)
            : candidateSlot.effectiveEffort;
          resolvedEffectiveModel = attemptModel;
          resolvedEffectiveEffort = attemptEffort;
          resolvedModelFamily = inferModelFamily(attemptModel, executorKind);
          const attemptTimeoutSec =
            targetIndex === 0
              ? effectiveTimeoutSec
              : Math.min(effectiveTimeoutSec, remainingBudgetSec);
          const streamLogPath = buildRoleStreamLogPath(
            bundle.workerDir,
            attempt,
            `${target.executorId}${targetIndex > 0 ? `-fb${targetIndex}` : ""}`,
          );
          streamLogPaths.push(streamLogPath);
          emitRoleProgress("visual_reviewer", targetIndex === 0 ? "start" : "fallback", {
            domain: evidence.domain,
            round: evidence.round,
            attempt,
            executor: target.executorId,
            model: attemptModel,
            effort: attemptEffort,
            timeoutSec: attemptTimeoutSec,
            log: streamLogPath,
          });
          const stopHeartbeat = startRoleHeartbeat("visual_reviewer", {
            domain: evidence.domain,
            round: evidence.round,
            attempt,
            executor: target.executorId,
            log: streamLogPath,
          });
          let execRes: Awaited<ReturnType<typeof runMultimodalReviewerViaPlugin>>;
          try {
            execRes = await runMultimodalReviewerViaPlugin({
              registry,
              executorId: target.executorId,
              kind: candidateSlot.primaryKind,
              binary: candidateSlot.primaryBinary,
              extraArgs: candidateSlot.primaryExtraArgs,
              passEnv: candidateSlot.primaryPassEnv,
              apiBaseUrl: candidateSlot.primaryApiBaseUrl,
              apiKeyEnv: candidateSlot.primaryApiKeyEnv,
              workerDir: bundle.workerDir,
              prompt,
              imagePaths: attachments,
              timeoutSec: attemptTimeoutSec,
              idleTimeoutSec: options.idleTimeoutSec ?? candidateSlot.idleTimeoutSec,
              streamLogPath,
              model: attemptModel,
              effort: attemptEffort,
              signal,
              onSpawn: options.onSpawn,
              onActivity: options.onActivity,
              onHeartbeat: options.onHeartbeat,
            });
          } catch (error) {
            signal?.throwIfAborted();
            const message = error instanceof Error ? error.message : String(error);
            execRes = {
              ok: false,
              error: message,
              errorCode: /circuit-open/i.test(message) ? "CIRCUIT_OPEN" : "EXECUTOR_ERROR",
            };
          } finally {
            stopHeartbeat();
          }
          lastExec = execRes;
          attemptTrace.push({
            attempt,
            executorId: target.executorId,
            candidateId: selectedCandidateId,
            model: attemptModel,
            effort: attemptEffort,
            ok: execRes.ok,
            durationMs: execRes.durationMs ?? 0,
            timedOut: execRes.timedOut,
            idleTimedOut: execRes.idleTimedOut,
            streamLogPath: execRes.streamLogPath ?? streamLogPath,
            error: execRes.error,
            ...(execRes.errorCode !== undefined ? { errorCode: execRes.errorCode } : {}),
          });
          if (execRes.ok) {
            emitRoleProgress("visual_reviewer", "done", {
              domain: evidence.domain,
              round: evidence.round,
              attempt,
              executor: target.executorId,
              durationMs: execRes.durationMs,
              log: streamLogPath,
            });
            stickyTarget = target;
            fallbackFrom = selectedExecutorId !== primaryExecutorId ? primaryExecutorId : undefined;
            return execRes;
          }
          emitRoleProgress("visual_reviewer", "failed", {
            domain: evidence.domain,
            round: evidence.round,
            attempt,
            executor: target.executorId,
            durationMs: execRes.durationMs,
            error: execRes.error,
            log: streamLogPath,
          });
          attemptErrors.push(
            `${target.candidateId ?? target.executorId}: ${execRes.error ?? "failed"} (log: ${streamLogPath})`,
          );
          if (signal?.aborted) break;
        }
        if (attemptErrors.length > 0) {
          const streamError = attemptTrace.some(
            (entry) =>
              entry.attempt === attempt &&
              !entry.ok &&
              entry.errorCode === UPSTREAM_STREAM_ERROR_CODE,
          );
          return {
            ...lastExec,
            ...(lastExec.errorCode === undefined && streamError
              ? { errorCode: UPSTREAM_STREAM_ERROR_CODE }
              : {}),
            ok: false,
            error: `Visual reviewer attempts failed (${attemptErrors.join(" | ")})`,
          };
        }
        return lastExec;
      },
      validator: {
        async validate({
          attempt,
          workerDir: currentWorkerDir,
          outputDir: currentOutputDir,
          rawText,
          parsedJson,
          stagedAttachments,
        }): Promise<RoleValidationOutcome<PlatformVisualReviewReport>> {
          let rawOutput: unknown;
          try {
            if (fs.statSync(outputFilePath, { throwIfNoEntry: false })?.isFile()) {
              rawOutput = JSON.parse(fs.readFileSync(outputFilePath, "utf8"));
            } else if (parsedJson !== undefined) {
              rawOutput = parsedJson;
            } else if (rawText) {
              rawOutput = parseJsonObject(rawText);
            } else {
              return {
                ok: false,
                blockingIssues: [
                  "Visual reviewer did not write output/review.json or return JSON output",
                ],
                repairPromptHint:
                  "Write a valid PlatformVisualReviewReport JSON to output/review.json.",
              };
            }
          } catch (error) {
            return {
              ok: false,
              blockingIssues: [error instanceof Error ? error.message : String(error)],
              repairPromptHint: "Ensure output/review.json contains valid JSON object syntax.",
            };
          }

          let parsedObj: Record<string, unknown>;
          try {
            parsedObj = parseJsonObject(rawOutput);
          } catch (error) {
            return {
              ok: false,
              blockingIssues: [error instanceof Error ? error.message : String(error)],
              repairPromptHint: "Return a valid JSON object written to output/review.json.",
            };
          }

          const rawBody =
            parsedObj.review &&
            typeof parsedObj.review === "object" &&
            !Array.isArray(parsedObj.review)
              ? (parsedObj.review as Record<string, unknown>)
              : parsedObj;
          const body = profile?.normalizeRawOutput?.(rawBody, evidence) ?? rawBody;

          const normalizedIssues = Array.isArray(body.issues)
            ? body.issues
                .map((item) => normalizeIssue(item, evidence.projectId))
                .filter((x): x is NonNullable<typeof x> => Boolean(x))
            : [];
          const rawVerdict = String(body.verdict ?? "revise")
            .trim()
            .toLowerCase();
          const normalizedVerdict =
            rawVerdict === "approve" || rawVerdict === "approved"
              ? "approve"
              : rawVerdict === "needs_brain_visual_review"
                ? "needs_brain_visual_review"
                : "revise";
          const normalizedSummary = String(
            body.summary ??
              (normalizedVerdict === "approve"
                ? "Visual review approved."
                : "Visual review requested revisions."),
          )
            .trim()
            .slice(0, 2000);
          const normalizedFindings = Array.isArray(body.styleFidelityFindings)
            ? body.styleFidelityFindings
                .map((item) =>
                  typeof item === "string"
                    ? item.trim().slice(0, 280)
                    : JSON.stringify(item).slice(0, 280),
                )
                .filter(Boolean)
                .slice(0, 16)
            : [];
          const normalizedAffected = Array.isArray(body.affectedTargetIds)
            ? body.affectedTargetIds
                .map((id) => String(id).trim().slice(0, 120))
                .filter(Boolean)
                .slice(0, 64)
            : [...new Set(normalizedIssues.map((i) => i.targetId))];
          const normalizedFindingResolutions = Array.isArray(body.findingResolutions)
            ? body.findingResolutions
                .filter(
                  (item): item is Record<string, unknown> =>
                    Boolean(item) && typeof item === "object" && !Array.isArray(item),
                )
                .map((item) => {
                  const findingId = String(item.findingId ?? "")
                    .trim()
                    .slice(0, 80);
                  const rawStatus = String(item.status ?? "still_open")
                    .trim()
                    .toLowerCase();
                  const status =
                    rawStatus === "resolved" || rawStatus === "waived" ? rawStatus : "still_open";
                  const evidenceRef =
                    typeof item.evidenceRef === "string" && item.evidenceRef.trim()
                      ? item.evidenceRef.trim().slice(0, 240)
                      : undefined;
                  const note =
                    typeof item.note === "string" && item.note.trim()
                      ? item.note.trim().slice(0, 400)
                      : undefined;
                  return findingId
                    ? {
                        findingId,
                        status,
                        ...(evidenceRef ? { evidenceRef } : {}),
                        ...(note ? { note } : {}),
                      }
                    : null;
                })
                .filter((x): x is NonNullable<typeof x> => Boolean(x))
                .slice(0, 32)
            : undefined;
          const normalizedDomainAssessment =
            body.domainAssessment &&
            typeof body.domainAssessment === "object" &&
            !Array.isArray(body.domainAssessment)
              ? (body.domainAssessment as Record<string, unknown>)
              : undefined;

          const parsedReport = PlatformVisualReviewReportSchema.safeParse({
            ...body,
            reviewId: typeof body.reviewId === "string" ? body.reviewId : platformShortId("review"),
            domain: evidence.domain,
            projectId: evidence.projectId,
            round: evidence.round,
            reviewerExecutor: selectedExecutorId,
            ...(fallbackFrom ? { fallbackFrom } : {}),
            multimodalVerified: true,
            verdict: normalizedVerdict,
            summary: normalizedSummary,
            styleFidelityFindings: normalizedFindings,
            issues: normalizedIssues,
            ...(normalizedFindingResolutions
              ? { findingResolutions: normalizedFindingResolutions }
              : {}),
            ...(normalizedDomainAssessment ? { domainAssessment: normalizedDomainAssessment } : {}),
            affectedTargetIds: normalizedAffected,
            evidenceImagePaths,
            createdAt: typeof body.createdAt === "string" ? body.createdAt : now,
          });
          if (!parsedReport.success) {
            return {
              ok: false,
              blockingIssues: parsedReport.error.issues
                .slice(0, 8)
                .map((iss) => `${iss.path.join(".") || "(root)"}: ${iss.message}`),
              repairPromptHint:
                "Fix the PlatformVisualReviewReport schema fields in output/review.json.",
            };
          }

          const invariantErr = checkApprovalInvariants(parsedReport.data, evidence);
          if (invariantErr) {
            return {
              ok: false,
              blockingIssues: [invariantErr],
              repairPromptHint:
                'Change verdict to "revise" because qcPassed is false or blocking issues exist.',
            };
          }

          const evaluatedReport =
            profile?.evaluateDomainVerdict?.(parsedReport.data, evidence) ?? parsedReport.data;
          if (profile?.evaluateDomainVerdict) {
            const postErr = checkApprovalInvariants(evaluatedReport, evidence);
            if (postErr) {
              return {
                ok: false,
                blockingIssues: [postErr],
                repairPromptHint:
                  'Change verdict to "revise" to resolve blocking domain verdict issues.',
              };
            }
          }

          let finalReport = evaluatedReport;
          if (profile?.validateReport) {
            const domainCheck = await profile.validateReport({
              report: finalReport,
              rawBody: body,
              evidence,
              stagedAttachments,
              roleInstance,
            });
            if (!domainCheck.ok) {
              return domainCheck;
            }
            if (domainCheck.artifact) {
              finalReport = domainCheck.artifact;
            }
          }

          if (options.validator) {
            const callerCheck = await options.validator.validate({
              task: options,
              attempt,
              workerDir: currentWorkerDir,
              outputDir: currentOutputDir,
              rawText,
              parsedJson: finalReport,
              stagedAttachments,
            });
            if (!callerCheck.ok) {
              return callerCheck;
            }
            if (callerCheck.artifact) {
              finalReport = callerCheck.artifact;
            }
          }

          return { ok: true, artifact: finalReport, blockingIssues: [] };
        },
      },
    });

    const resultDetails = {
      role: "visual_reviewer",
      ...(roleInstance ? { roleInstance } : {}),
      domain: evidence.domain,
      projectId: evidence.projectId,
      ...(selectedCandidateId ? { selectedCandidateId } : {}),
      selectedExecutorId,
      ...(fallbackFrom ? { fallbackFrom } : {}),
      executorKind,
      ...(resolvedEffectiveModel ? { effectiveModel: resolvedEffectiveModel } : {}),
      ...(resolvedEffectiveEffort ? { effectiveEffort: resolvedEffectiveEffort } : {}),
      ...(resolvedModelFamily ? { modelFamily: resolvedModelFamily } : {}),
      slotEnabled: slot.enabled,
      availableExecutorIds: slot.availableExecutorIds,
      multimodalSupported,
      maxConcurrency: 1,
      zeroMcp: true,
      isolatedWorkDir: bundle.workerDir,
      stagedSkillPaths: bundle.stagedSkillPaths,
      styleMode: bundle.styleMode,
      matchedStyleSkillIds: bundle.matchedStyleSkillIds,
      availableStyleSkillIds: bundle.availableStyleSkillIds,
      mcpConfigPath: bundle.mcpConfigPath,
      evidenceImagePaths,
      ...(streamLogPaths.length > 0 ? { streamLogPaths } : {}),
      ...(attemptTrace.length > 0 ? { attemptTrace } : {}),
      attempts: kernelOutcome.attempts,
      audit: kernelOutcome.audit,
    } satisfies Omit<DispatchPlatformVisualReviewResult, "mode">;

    if (kernelOutcome.status === "needs_input" && kernelOutcome.needsInput) {
      return {
        ...resultDetails,
        mode: "needs_input",
        resumeWorkDir: bundle.workerDir,
        needsInput: kernelOutcome.needsInput,
        blockingQuestions: kernelOutcome.needsInput.blockingQuestions,
      };
    }

    if (!kernelOutcome.ok || !kernelOutcome.artifact) {
      throw new Error(kernelOutcome.error || `Visual reviewer '${selectedExecutorId}' failed`);
    }

    let report = kernelOutcome.artifact;
    if (
      authorFamily &&
      resolvedModelFamily?.trim().toLowerCase() === authorFamily &&
      report.verdict === "approve"
    ) {
      report = {
        ...report,
        verdict: "needs_brain_visual_review",
        multimodalVerified: false,
        affectedTargetIds: [...new Set([...report.affectedTargetIds, evidence.projectId])],
        issues: [
          ...report.issues,
          {
            targetId: evidence.projectId,
            severity: "blocking",
            category: "style_fidelity",
            message:
              "STRICT_HETEROGENEOUS_POLICY: reviewer model family matches author model family; cannot auto-approve.",
            suggestedFix:
              "Switch visual_reviewer to a different model family or complete External Brain review.",
          },
        ],
      };
    }

    return {
      ...resultDetails,
      mode: "executed",
      ...(kernelOutcome.recoveredFromFailure
        ? { recoveredFromFailure: true, recoveredErrorCode: kernelOutcome.recoveredErrorCode }
        : {}),
      report,
    };
  } finally {
    release();
  }
}

export class DefaultVisualReviewerRolePort
  implements
    VisualReviewerRolePort<DispatchPlatformVisualReviewOptions, DispatchPlatformVisualReviewResult>
{
  readonly role = "visual_reviewer";

  constructor(private readonly profileRegistry = defaultVisualReviewProfileRegistry) {}

  registerProfile(profile: DomainReviewProfile, options?: { replace?: boolean }): void {
    this.profileRegistry.register(profile, options);
  }

  getProfile(domain: PlatformExpertDomain): DomainReviewProfile | undefined {
    return this.profileRegistry.get(domain);
  }

  listProfiles(): DomainReviewProfile[] {
    return this.profileRegistry.list();
  }

  review(
    options: DispatchPlatformVisualReviewOptions,
  ): Promise<DispatchPlatformVisualReviewResult> {
    return dispatchPlatformVisualReview({
      ...options,
      profileRegistry: options.profileRegistry ?? this.profileRegistry,
    });
  }
}

export const defaultVisualReviewerRolePort = new DefaultVisualReviewerRolePort();
