import fs from "node:fs";
import path from "node:path";
import {
  type PlatformExecutorKind,
  type PlatformExpertDomain,
  type PlatformVisualEvidenceBundle,
  PlatformVisualEvidenceBundleSchema,
  type PlatformVisualReviewReport,
  PlatformVisualReviewReportSchema,
} from "../contracts/index.js";
import { platformShortId } from "../core/hash.js";
import { resolveContainedPlatformPath } from "../core/paths.js";
import { formatSkillDesignationSection, stageDesignatedSkills } from "../skills/staging.js";
import {
  assertExpertSlotEnabled,
  defaultExpertSlotLock,
  defaultRoleExecutorRegistry,
  executorSupportsMultimodal,
  extractJsonObject,
  loadPlatformExpertSlotConfig,
  prepareVisionAttachment,
  type RoleExecutorRegistry,
  runRoleExecutor,
  type SingleInstanceSlotLock,
  type WorkerAuditSummary,
} from "../workers/index.js";

export interface PlatformVisualReviewerExecRequest {
  workerDir: string;
  outputFilePath: string;
  prompt: string;
  evidence: PlatformVisualEvidenceBundle;
  imagePaths: string[];
  timeoutSec: number;
  model?: string;
  effort?: string;
}

export interface PlatformVisualReviewerExecResult {
  ok: boolean;
  output?: unknown;
  rawText?: string;
  error?: string;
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
  evidence: PlatformVisualEvidenceBundle;
  brief?: string;
  skills?: string[];
  skillSearchRoots?: string[];
  configPath?: string;
  candidateId?: string;
  executorId?: string;
  model?: string;
  effort?: string;
  timeoutSec?: number;
  dryRun?: boolean;
  requireQcPass?: boolean;
  executorOverride?: PlatformVisualReviewerExecutor;
  executorRegistry?: RoleExecutorRegistry;
  slotLock?: SingleInstanceSlotLock;
}

export interface DispatchPlatformVisualReviewResult {
  mode: "dry_run" | "executed";
  role: "visual_reviewer";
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
  stagedSkillPaths: string[];
  mcpConfigPath: string;
  evidenceImagePaths: string[];
  audit?: WorkerAuditSummary;
  report?: PlatformVisualReviewReport;
}

const FALLBACK_REVIEWER_CHARTER = [
  "# Platform Role Charter: Visual Reviewer (Single-Instance Multimodal Critic, Zero-MCP)",
  "",
  "Inspect EVERY attached visual evidence image in attachments/ alongside context/evidence.manifest.json.",
  "Write valid PlatformVisualReviewReport JSON to output/review.json.",
  "Never return verdict='approve' if qcPassed===false, any blocking issue exists, or graphical evidence is missing.",
  "Do NOT edit project files, call MCP servers, or read MEMORY.md.",
].join("\n");

function sanitizeImageName(raw: string, index: number): string {
  const base = path.basename(raw).replace(/[^a-zA-Z0-9._-]/g, "_");
  const clean = base && base !== "." && base !== ".." ? base : `evidence-${index + 1}.png`;
  return `${String(index + 1).padStart(2, "0")}-${clean}`;
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  const parsed: unknown = typeof raw === "string" ? extractJsonObject(raw) : raw;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Visual reviewer output must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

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
  model?: string;
  effort?: string;
}): Promise<PlatformVisualReviewerExecResult> {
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
      allowedMcps: [],
    },
    timeoutSec: options.timeoutSec,
    allowedWritePrefixes: ["output"],
    useCircuitBreaker: true,
  });
  return {
    ok: run.ok,
    output: run.parsed.json,
    rawText: run.parsed.text ?? run.stdout,
    error: run.error,
    audit: run.audit,
    durationMs: run.durationMs,
  };
}

export async function dispatchPlatformVisualReview(
  options: DispatchPlatformVisualReviewOptions,
): Promise<DispatchPlatformVisualReviewResult> {
  const evidence = PlatformVisualEvidenceBundleSchema.parse(options.evidence);
  if (options.requireQcPass && evidence.qcPassed === false) {
    throw new Error(
      `Visual review blocked: machine QC has not passed (qcPassed=false) for project '${evidence.projectId}'. Fix blocking QC issues before visual review.`,
    );
  }
  const lock = options.slotLock ?? defaultExpertSlotLock;
  const release = lock.acquire(evidence.projectId, "visual_reviewer");

  try {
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
    let resolvedEffectiveModel = options.model ?? slot.effectiveModel;
    let resolvedEffectiveEffort = options.effort ?? slot.effectiveEffort;
    let resolvedModelFamily = slot.modelFamily;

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
    const contextDir = resolveContainedPlatformPath(workerDir, "context");
    const attachDir = resolveContainedPlatformPath(workerDir, "attachments");
    const outputDir = resolveContainedPlatformPath(workerDir, "output");
    fs.mkdirSync(contextDir, { recursive: true });
    fs.mkdirSync(attachDir, { recursive: true });
    fs.mkdirSync(outputDir, { recursive: true });

    const charterPath = path.join(options.repoRoot, "host", "roles", "visual_reviewer.AGENTS.md");
    const agentsMdPath = resolveContainedPlatformPath(workerDir, "AGENTS.md");
    if (fs.statSync(charterPath, { throwIfNoEntry: false })?.isFile()) {
      fs.copyFileSync(charterPath, agentsMdPath);
    } else {
      fs.writeFileSync(agentsMdPath, `${FALLBACK_REVIEWER_CHARTER}\n`, "utf8");
    }

    const mcpConfigPath = resolveContainedPlatformPath(workerDir, "mcp-config.json");
    fs.writeFileSync(mcpConfigPath, `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`, "utf8");

    const requestedSkills = slot.skills.length > 0 ? slot.skills : ["visual-qc-review"];
    const stagedSkills = stageDesignatedSkills({
      repoRoot: options.repoRoot,
      targetDir: workerDir,
      skills: requestedSkills,
      skillSearchRoots: options.skillSearchRoots ?? ["host/skills"],
    });
    const stagedSkillPaths = stagedSkills.map((s) => s.stagedSkillPath);

    const evidenceImagePaths: string[] = [];
    const stagedImagePaths: string[] = [];
    for (const [idx, img] of evidence.evidenceImages.entries()) {
      const resolved = path.resolve(img.path);
      if (!fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) continue;
      evidenceImagePaths.push(resolved);
      const rawName = sanitizeImageName(resolved, idx);
      const stem = rawName.replace(/\.[^.]+$/, "");
      const prepared = prepareVisionAttachment(resolved, {
        stagingDir: attachDir,
        maxEdge: 1600,
        quality: 85,
        maxBytesWithoutReencode: 400 * 1024,
        outputStem: stem,
      });
      stagedImagePaths.push(prepared.preparedPath);
    }

    const evidenceManifestPath = resolveContainedPlatformPath(contextDir, "evidence.manifest.json");
    fs.writeFileSync(
      evidenceManifestPath,
      `${JSON.stringify(
        {
          ...evidence,
          stagedAttachments: stagedImagePaths.map((p) =>
            path.relative(workerDir, p).replaceAll("\\", "/"),
          ),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const outputFilePath = resolveContainedPlatformPath(outputDir, "review.json");
    const prompt = [
      `# Platform Visual Review (${evidence.domain} · project=${evidence.projectId} · round=${evidence.round})`,
      options.brief?.trim() ||
        "Audit all rendered visual evidence against machine QC and style-fidelity red lines.",
      ...(evidence.styleFidelityChecks.length > 0
        ? [
            "## Style-Fidelity Red Lines",
            ...evidence.styleFidelityChecks.map((check) => `- ${check}`),
          ]
        : []),
      ...(evidence.machineChecksSummary
        ? [`## Machine Checks Summary\n${evidence.machineChecksSummary}`]
        : []),
      "## Visual Evidence",
      "- Inspect all attached evidence images and review sheets, including opening-strip-0-3s.png, continuity-sheet.png, drop-climax-strip.png, and contact-sheet.png when present.",
      "- For programmatic code videos (`code_motion`), verify genuine animation design (multi-phase motion, typography/geometry/shader/3D choreography, and pacing contrast)—flag `revise` if the video degenerates into a static-image Ken Burns slideshow.",
      "## Output Contract",
      "- Write a PlatformVisualReviewReport JSON object to `output/review.json` (or, if file writes are disabled in your sandbox, return ONLY that raw JSON object in your final response).",
      '- Required top-level keys: `verdict` (`"approve"` | `"revise"` | `"needs_brain_visual_review"`), `summary` (<= 750 chars), `aestheticScorecard` (`openingHook`, `compositionDepth`, `identityCohesion`, `motionBeatEnergy`, `typographyIntegration`, `lightingFinish` each 0..10), `issues` (each `{ "targetId", "severity": "blocking"|"suggestion", "category": "style_fidelity"|"layout"|"legibility"|"lighting_material"|"geometry_topology"|"continuity"|"timing"|"readability_hud"|"graphics_unavailable"|"other", "message", "suggestedFix" }`), `styleFidelityFindings` (string[]), `affectedTargetIds` (string[]).',
      '- NEVER return `verdict: "approve"` if `qcPassed === false`, any `blocking` issue exists, or any aesthetic score is below 6/10.',
      formatSkillDesignationSection(stagedSkills),
    ]
      .filter(Boolean)
      .join("\n\n");
    fs.writeFileSync(
      resolveContainedPlatformPath(workerDir, "TASK_BRIEF.md"),
      `${prompt}\n`,
      "utf8",
    );

    if (options.dryRun === true) {
      return {
        mode: "dry_run",
        role: "visual_reviewer",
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
        isolatedWorkDir: workerDir,
        stagedSkillPaths,
        mcpConfigPath,
        evidenceImagePaths,
      };
    }

    const now = new Date().toISOString();

    // Honest graphics gate for games: never allow headless-only runs to pass as visual approval.
    if (
      evidence.domain === "game" &&
      (evidence.graphicalSessionAvailable === false || evidenceImagePaths.length === 0)
    ) {
      const report = PlatformVisualReviewReportSchema.parse({
        reviewId: platformShortId("review"),
        domain: "game",
        projectId: evidence.projectId,
        round: evidence.round,
        reviewerExecutor: selectedExecutorId,
        multimodalVerified: false,
        verdict: "needs_brain_visual_review",
        summary:
          "Graphical capture is unavailable for this Godot project; headless checks never count as visual approval.",
        styleFidelityFindings: [],
        issues: [
          {
            targetId: evidence.projectId,
            severity: "blocking",
            category: "graphics_unavailable",
            message: "No real graphical display screenshots were captured.",
            suggestedFix:
              "Capture screenshots in a real graphical session or inspect live runtime frames directly as External Brain.",
          },
        ],
        affectedTargetIds: [evidence.projectId],
        evidenceImagePaths,
        createdAt: now,
      });
      return {
        mode: "executed",
        role: "visual_reviewer",
        domain: evidence.domain,
        projectId: evidence.projectId,
        selectedExecutorId,
        executorKind,
        slotEnabled: slot.enabled,
        availableExecutorIds: slot.availableExecutorIds,
        multimodalSupported,
        maxConcurrency: 1,
        zeroMcp: true,
        isolatedWorkDir: workerDir,
        stagedSkillPaths,
        mcpConfigPath,
        evidenceImagePaths,
        report,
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
        domain: evidence.domain,
        projectId: evidence.projectId,
        selectedExecutorId,
        executorKind,
        slotEnabled: slot.enabled,
        availableExecutorIds: slot.availableExecutorIds,
        multimodalSupported,
        maxConcurrency: 1,
        zeroMcp: true,
        isolatedWorkDir: workerDir,
        stagedSkillPaths,
        mcpConfigPath,
        evidenceImagePaths,
        report,
      };
    }

    const effectiveModel = options.model ?? slot.effectiveModel;
    const effectiveEffort = options.effort ?? slot.effectiveEffort;
    let execResult: PlatformVisualReviewerExecResult;
    let fallbackFrom: string | undefined;
    if (options.executorOverride) {
      execResult = await options.executorOverride.execute({
        workerDir,
        outputFilePath,
        prompt,
        evidence,
        imagePaths: stagedImagePaths,
        timeoutSec: slot.timeoutSec,
        model: effectiveModel,
        effort: effectiveEffort,
      });
    } else {
      type AttemptTarget = { candidateId?: string; executorId: string; isPrimary: boolean };
      const attemptTargets: AttemptTarget[] = [];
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
      const primaryExecutorId = attemptTargets[0]?.executorId;
      execResult = { ok: false, error: `No multimodal visual reviewer executor available.` };
      const attemptErrors: string[] = [];
      for (const target of attemptTargets) {
        const candidateSlot = target.isPrimary
          ? slot
          : loadPlatformExpertSlotConfig({
              repoRoot: options.repoRoot,
              role: "visual_reviewer",
              configPath: options.configPath,
              candidateIdOverride: target.candidateId,
              executorOverride: target.executorId,
              registry,
            });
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
        // Never leak caller primary model override to a different fallback executor
        const attemptModel = target.isPrimary
          ? (options.model ?? candidateSlot.effectiveModel)
          : candidateSlot.effectiveModel;
        const attemptEffort = target.isPrimary
          ? (options.effort ?? candidateSlot.effectiveEffort)
          : candidateSlot.effectiveEffort;
        resolvedEffectiveModel = attemptModel;
        resolvedEffectiveEffort = attemptEffort;
        resolvedModelFamily = candidateSlot.modelFamily;
        execResult = await runMultimodalReviewerViaPlugin({
          registry,
          executorId: target.executorId,
          kind: candidateSlot.primaryKind,
          binary: candidateSlot.primaryBinary,
          extraArgs: candidateSlot.primaryExtraArgs,
          passEnv: candidateSlot.primaryPassEnv,
          apiBaseUrl: candidateSlot.primaryApiBaseUrl,
          apiKeyEnv: candidateSlot.primaryApiKeyEnv,
          workerDir,
          prompt,
          imagePaths: stagedImagePaths,
          timeoutSec: slot.timeoutSec,
          model: attemptModel,
          effort: attemptEffort,
        });
        if (execResult.ok) {
          fallbackFrom = selectedExecutorId !== primaryExecutorId ? primaryExecutorId : undefined;
          break;
        }
        attemptErrors.push(
          `${target.candidateId ?? target.executorId}: ${execResult.error ?? "failed"}`,
        );
      }
      if (!execResult.ok && attemptErrors.length > 0) {
        execResult = {
          ...execResult,
          error: `Visual reviewer attempts failed (${attemptErrors.join(" | ")})`,
        };
      }
    }

    if (!execResult.ok) {
      throw new Error(execResult.error || `Visual reviewer '${selectedExecutorId}' failed`);
    }

    let rawOutput: unknown;
    if (fs.statSync(outputFilePath, { throwIfNoEntry: false })?.isFile()) {
      rawOutput = JSON.parse(fs.readFileSync(outputFilePath, "utf8"));
    } else if (execResult.output !== undefined) {
      rawOutput = execResult.output;
    } else if (execResult.rawText) {
      rawOutput = parseJsonObject(execResult.rawText);
    } else {
      throw new Error("Visual reviewer did not write output/review.json or return JSON output");
    }

    const parsedObj = parseJsonObject(rawOutput);
    const body =
      parsedObj.review && typeof parsedObj.review === "object" && !Array.isArray(parsedObj.review)
        ? (parsedObj.review as Record<string, unknown>)
        : parsedObj;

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
    const normalizeIssueCategory = (raw: unknown): string => {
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
      if (/graphic|headless|display/.test(s)) return "graphics_unavailable";
      return "other";
    };
    const normalizeIssue = (rawItem: unknown) => {
      if (!rawItem || typeof rawItem !== "object") return undefined;
      const item = rawItem as Record<string, unknown>;
      const targetId = String(item.targetId ?? item.shotId ?? item.target ?? evidence.projectId)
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
        .slice(0, 320);
      const suggestedFix = String(
        item.suggestedFix ?? item.fix ?? item.recommendation ?? (message || "Refine shot visuals"),
      )
        .trim()
        .slice(0, 320);
      return {
        targetId: targetId || evidence.projectId,
        severity,
        category: normalizeIssueCategory(item.category),
        message: message || "Visual review finding",
        suggestedFix: suggestedFix || "Refine shot visuals",
      };
    };
    const normalizedIssues = Array.isArray(body.issues)
      ? body.issues.map(normalizeIssue).filter((x): x is NonNullable<typeof x> => Boolean(x))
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
      .slice(0, 800);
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

    const report = PlatformVisualReviewReportSchema.parse({
      reviewId: typeof body.reviewId === "string" ? body.reviewId : platformShortId("review"),
      domain: evidence.domain,
      projectId: evidence.projectId,
      round: evidence.round,
      reviewerExecutor: selectedExecutorId,
      ...(fallbackFrom ? { fallbackFrom } : {}),
      multimodalVerified: true,
      verdict: normalizedVerdict,
      ...(body.aestheticScorecard !== undefined
        ? { aestheticScorecard: body.aestheticScorecard }
        : {}),
      summary: normalizedSummary,
      styleFidelityFindings: normalizedFindings,
      issues: normalizedIssues,
      affectedTargetIds: normalizedAffected,
      evidenceImagePaths,
      createdAt: typeof body.createdAt === "string" ? body.createdAt : now,
    });

    const hasBlocking = report.issues.some((issue) => issue.severity === "blocking");
    if (report.verdict === "approve" && (evidence.qcPassed === false || hasBlocking)) {
      throw new Error("Visual approval conflicts with failed machine QC or blocking review issues");
    }
    if (report.verdict === "approve" && report.aestheticScorecard) {
      const failingAxes = Object.entries(report.aestheticScorecard).filter(
        ([, score]) => score < 6,
      );
      if (failingAxes.length > 0) {
        const scores = failingAxes.map(([axis, score]) => `${axis} (${score})`).join(", ");
        report.verdict = "revise";
        report.issues.push({
          targetId: evidence.projectId,
          severity: "blocking",
          category: "style_fidelity",
          message: `Aesthetic scores below 6/10 include ${scores}.`,
          suggestedFix: "Revise the visuals on each listed axis and submit updated review sheets.",
        });
      }
    }

    return {
      mode: "executed",
      role: "visual_reviewer",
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
      isolatedWorkDir: workerDir,
      stagedSkillPaths,
      mcpConfigPath,
      evidenceImagePaths,
      audit: execResult.audit,
      report,
    };
  } finally {
    release();
  }
}
