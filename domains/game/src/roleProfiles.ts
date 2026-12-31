import path from "node:path";
import { z } from "zod";
import {
  PlatformGameScorecardSchema,
  type PlatformOpenFinding,
  type PlatformVisualReviewIssue,
  type PlatformVisualReviewReport,
  PlatformVisualReviewReportSchema,
} from "../../../platform/contracts/expertSlots.js";
import { CreativeProposalOptionSchema } from "../../../platform/contracts/proposals.js";
import type {
  DomainDirectorProfile,
  DomainReviewProfile,
} from "../../../platform/contracts/roles.js";
import { platformShortId } from "../../../platform/core/hash.js";
import {
  defaultDirectorRolePort,
  defaultVisualReviewerRolePort,
  defaultWorkerPoolRolePort,
} from "../../../platform/roles/index.js";
import {
  adaptRefinedGameSpecToPromptInput,
  formatGamePromptSchemaError,
  normalizeGamePromptSpecFields,
} from "./shared/promptBridge.js";

const GAME_SKILL_SEARCH_ROOTS = [
  "domains/game/skills/domain",
  "domains/game/skills/styles",
  "host/skills",
] as const;

const GAME_SCORECARD_AXES = PlatformGameScorecardSchema.keyof().options;
const GAME_SCORECARD_REPAIR_HINT = "Provide all 5 numeric axes (0..10) inside gameScorecard.";

function requestsGameApproval(verdict: unknown): boolean {
  return typeof verdict === "string" && /^approved?$/i.test(verdict.trim());
}

export interface GameApprovalPolicyContext {
  graphicalSessionAvailable?: boolean;
  captureCount?: number;
  qcPassed?: boolean;
  headlessPassed?: boolean;
  openFindings?: PlatformOpenFinding[];
  hasHitboxOverlay?: boolean;
}

export function isGameReviewFindingClosed(
  finding: PlatformOpenFinding,
  report: PlatformVisualReviewReport,
): boolean {
  const scoreFloor = /^Scores below 6\/10 include ([a-z0-9_, ]+)\.?$/i.exec(finding.message.trim());
  if (scoreFloor && report.gameScorecard) {
    const scores: Record<string, number> = report.gameScorecard;
    const axes = scoreFloor[1]!
      .split(",")
      .map((axis) => axis.trim())
      .filter(Boolean);
    if (
      axes.length > 0 &&
      axes.every((axis) => Object.hasOwn(scores, axis) && scores[axis]! >= 6)
    ) {
      return true;
    }
  }
  const resolution = report.findingResolutions?.findLast(
    (entry) => entry.findingId === finding.findingId,
  );
  return Boolean(
    (resolution?.status === "resolved" && resolution.evidenceRef?.trim()) ||
      (resolution?.status === "waived" && resolution.note?.trim()),
  );
}

export function evaluateGameApprovalPolicy(
  report: PlatformVisualReviewReport,
  context: GameApprovalPolicyContext,
): PlatformVisualReviewReport {
  const issues = [...report.issues];
  const affectedTargetIds = new Set(report.affectedTargetIds);
  const domainAssessment = { ...report.domainAssessment };
  const gameScorecard = report.gameScorecard ? { ...report.gameScorecard } : undefined;
  const addBlocking = (
    category: PlatformVisualReviewIssue["category"],
    message: string,
    suggestedFix: string,
  ) => {
    affectedTargetIds.add(report.projectId);
    const boundedMessage = message.slice(0, 320);
    if (
      issues.some(
        (issue) =>
          issue.severity === "blocking" &&
          issue.category === category &&
          issue.message === boundedMessage,
      )
    ) {
      return;
    }
    issues.push({
      targetId: report.projectId,
      severity: "blocking",
      category,
      message: boundedMessage,
      suggestedFix,
    });
  };

  const graphicsUnavailable =
    context.graphicalSessionAvailable === false || context.captureCount === 0;
  if (report.verdict === "approve" && !gameScorecard) {
    addBlocking(
      "style_fidelity",
      "Missing required 5-axis gameScorecard for approval.",
      GAME_SCORECARD_REPAIR_HINT,
    );
  }
  if (graphicsUnavailable) {
    addBlocking(
      "graphics_unavailable",
      "No real graphical display screenshots were captured.",
      "Capture screenshots in a real graphical session and submit them for review.",
    );
  }

  if (context.hasHitboxOverlay !== undefined) {
    domainAssessment.hitboxBasis = context.hasHitboxOverlay ? "hitbox_overlay" : "visual_only";
    if (!context.hasHitboxOverlay && gameScorecard && gameScorecard.hitboxAlignment > 7) {
      gameScorecard.hitboxAlignment = 7;
    }
  }

  if (context.qcPassed === false || context.headlessPassed === false) {
    addBlocking(
      "style_fidelity",
      "Cannot approve while game QC or headless verification is failed.",
      "Fix the verification failures and rerun the affected checks before visual approval.",
    );
  }

  const failingAxes = gameScorecard
    ? GAME_SCORECARD_AXES.filter((axis) => gameScorecard[axis] < 6)
    : [];
  if (failingAxes.length > 0) {
    addBlocking(
      "style_fidelity",
      `Scores below 6/10 include ${failingAxes.join(", ")}.`,
      "Revise the visuals on each listed axis and submit updated capture evidence.",
    );
  }

  const trackedFindings = (context.openFindings ?? []).filter(
    (finding) => finding.severity !== "suggestion",
  );
  if (trackedFindings.length > 0) {
    const unresolvedIds = trackedFindings
      .filter((finding) => !isGameReviewFindingClosed(finding, report))
      .map((finding) => finding.findingId);
    domainAssessment.openFindingClosure = {
      trackedCount: trackedFindings.length,
      unresolvedIds,
      passed: unresolvedIds.length === 0,
    };
    if (unresolvedIds.length > 0) {
      addBlocking(
        "continuity",
        `Unresolved prior-round open findings block approval: ${unresolvedIds.join(", ")}.`,
        "Return a findingResolution with current evidence for each resolved finding or a note for each waiver.",
      );
    }
  }

  let verdict = report.verdict;
  if (graphicsUnavailable) verdict = "needs_brain_visual_review";
  else if (verdict === "approve" && issues.some((issue) => issue.severity === "blocking"))
    verdict = "revise";
  return {
    ...report,
    verdict,
    issues,
    affectedTargetIds: [...affectedTargetIds],
    ...(graphicsUnavailable ? { multimodalVerified: false } : {}),
    ...(gameScorecard ? { gameScorecard } : {}),
    ...(Object.keys(domainAssessment).length > 0 ? { domainAssessment } : {}),
  };
}

function normalizeGameScorecard(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const card = raw as Record<string, unknown>;
  const normalized: Record<string, number> = {};
  for (const axis of GAME_SCORECARD_AXES) {
    const rawVal = card[axis];
    if (typeof rawVal !== "number" && !(typeof rawVal === "string" && rawVal.trim() !== "")) {
      return undefined;
    }
    const score = Number(rawVal);
    if (!Number.isFinite(score)) return undefined;
    normalized[axis] = Math.max(0, Math.min(10, score));
  }
  return normalized;
}

const GAME_IDEATION_RULES = [
  "## Game Phase-1 Proposal Discipline (Godot 4.x / GDScript · Style-Neutral Default)",
  "- **Default Style-Neutrality**: when no domain style skill is staged, impose zero preset art style (no forced pixel/arcade or low-poly look); follow the user's concrete prompt mechanics and visual cues verbatim.",
  "- Propose three distinct core-loop mechanics for a playable vertical slice. For each, specify the player action, feedback, and win, fail, or retry conditions.",
  "- Define figure-ground readability through silhouette separation, lighting and color contrast, and HUD hierarchy.",
  "- Preserve the user's constraints and ground each `roleModelPlan` in the enabled adapters in `context/role-roster.json`.",
].join("\n");

const GAME_REFINE_RULES = [
  "## Game Phase-2 Craft Deepening (Style-Neutral Default · Prompt-Driven)",
  "0. Follow the user's concrete prompt content and stated art/gameplay direction verbatim without injecting any unrequested preset style.",
  "1. Specify the core loop, numeric economy curves, and win, fail, and retry conditions.",
  "2. Refine figure-ground contrast, interactive and hazard readability, HUD hierarchy, and safe zones.",
  "3. Specify tactile Game Feel through input buffering, coyote time, hitstop, shake, and feedback where appropriate.",
  "4. Set camera behavior and viewport framing across gameplay states.",
  "5. Plan separate headless and graphical verification and record `antiDriftNegatives`.",
  "6. Return a spec with coreLoop and a non-empty winConditions array. Use architectureContract.modules for unique moduleId, ownedPaths, and dependsOn entries. Describe observable captureStates.",
].join("\n");

const GAME_PLAN_RULES = [
  "## Godot 4.x / GDScript DAG plan",
  "- Return a PlanDraft with domains including game, stable task IDs, workspaceKind game, and explicit dependsOn edges. Preserve the user's scope, engine, controls, and acceptance criteria.",
  "- Stage game.godot.scaffold first. Assign one game_world_architect to project.godot, InputMap, autoloads, collision layers, shared scenes, theme, and audio buses. Give each owned path one writer.",
  "- After the foundation, parallelize game.godot.write_script with game_script_coder and game.godot.author_scene with game_scene_coder where ownership permits. Import declared handoff assets before dependent tasks. Integrate the playable loop with explicit win, fail, and retry states.",
  "- Gate integration on game.godot.workspace_lint and game.godot.headless_check. Separately require game.godot.visual_capture and game.godot.visual_review for graphical approval, including HUD and hitbox checks. Record unavailable graphical sessions as unavailable.",
  "- For an export, depend on the appropriate verification gates and game.godot.export_readiness with version-matched templates before game.godot.export.",
].join("\n");

const recordSchema = z.record(z.string(), z.unknown());

function validateGameRefinement(raw: Record<string, unknown>): string[] {
  let spec: ReturnType<typeof adaptRefinedGameSpecToPromptInput>["spec"];
  try {
    spec = adaptRefinedGameSpecToPromptInput(raw).spec;
  } catch (error) {
    return [error instanceof z.ZodError ? formatGamePromptSchemaError(error) : String(error)];
  }

  const issues: string[] = [];
  if (!spec.coreLoop.trim()) issues.push("coreLoop must describe a non-empty gameplay loop.");
  if (!spec.winConditions.some((condition) => condition.trim())) {
    issues.push("winConditions must include at least one non-empty condition.");
  }

  const modules = spec.architectureContract?.modules ?? [];
  const moduleIndices = new Map<string, number>();
  const ownedPaths = new Map<string, string>();
  const dependencies = new Map<string, Set<string>>();
  for (const [index, module] of modules.entries()) {
    const field = `architectureContract.modules[${index}]`;
    const moduleId = module.moduleId.trim();
    if (!moduleId) {
      issues.push(`${field}.moduleId must be a non-empty ID.`);
      continue;
    }
    const previousIndex = moduleIndices.get(moduleId);
    if (previousIndex === undefined) moduleIndices.set(moduleId, index);
    else issues.push(`${field}.moduleId duplicates "${moduleId}" at index ${previousIndex}.`);

    const edges = dependencies.get(moduleId) ?? new Set<string>();
    for (const dependency of module.dependsOn) edges.add(dependency.trim());
    dependencies.set(moduleId, edges);

    for (const [ownedIndex, ownedPath] of module.ownedPaths.entries()) {
      const location = `${field}.ownedPaths[${ownedIndex}]`;
      if (!ownedPath.trim()) {
        issues.push(`${location} must be a non-empty path.`);
        continue;
      }
      const normalized = path.posix.normalize(
        ownedPath
          .trim()
          .replaceAll("\\", "/")
          .replace(/^res:\/\//, ""),
      );
      const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
      const owner = ownedPaths.get(key);
      if (owner === undefined) ownedPaths.set(key, location);
      else issues.push(`${location} duplicates "${ownedPath}" at ${owner}.`);
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(moduleId: string) {
    if (visited.has(moduleId)) return;
    visiting.add(moduleId);
    for (const dependency of dependencies.get(moduleId) ?? []) {
      const field = `architectureContract.modules[${moduleIndices.get(moduleId)}].dependsOn`;
      if (!moduleIndices.has(dependency)) {
        issues.push(`${field} references unknown module "${dependency}".`);
      } else if (visiting.has(dependency)) {
        const chain = [...visiting];
        const cycle = [...chain.slice(chain.indexOf(dependency)), dependency];
        issues.push(`${field} creates a cycle: ${cycle.join(" -> ")}.`);
      } else {
        visit(dependency);
      }
    }
    visiting.delete(moduleId);
    visited.add(moduleId);
  }
  for (const moduleId of dependencies.keys()) visit(moduleId);
  return issues;
}

export const gameDirectorProfile: DomainDirectorProfile = {
  domain: "game",
  supportedModes: ["ideation", "refine", "plan"],
  resolveRoleInstance: () => "game_designer",
  buildModeRules({ mode }) {
    if (mode === "ideation") return GAME_IDEATION_RULES;
    if (mode === "refine") return GAME_REFINE_RULES;
    return GAME_PLAN_RULES;
  },
  defaultMaxRepairAttempts: (mode) => (mode === "refine" ? 2 : 1),
  normalizeOutput(mode, raw) {
    if (mode !== "refine") return raw;
    const payload = recordSchema.safeParse(raw.refinedSpec).data ?? raw;
    const fields = recordSchema.safeParse(payload.spec).data;
    if (!fields) return raw;
    // The shared Director validates the nested spec before running the game validator.
    const normalized = normalizeGamePromptSpecFields(fields);
    const refined = { ...payload, spec: { ...normalized, domain: normalized.domain ?? "game" } };
    return payload === raw ? refined : { ...raw, refinedSpec: refined };
  },
  normalizeProposalOption(raw, base) {
    const list = (value: unknown) =>
      typeof value === "string" && value.trim() ? [value.trim()] : value;
    const authoringMode = raw.authoringMode ?? raw.authoring_mode;
    const modeToken =
      typeof authoringMode === "string"
        ? authoringMode
            .trim()
            .toLowerCase()
            .replace(/[\s-]+/g, "_")
        : authoringMode;
    const aliasedStyle = raw.style_direction ?? raw.artDirection ?? raw.art_direction;
    return {
      ...base,
      styleDirection:
        base.styleDirection || (typeof aliasedStyle === "string" ? aliasedStyle.trim() : ""),
      flowStructure:
        raw.flowStructure === undefined && raw.flow_structure !== undefined
          ? list(raw.flow_structure)
          : base.flowStructure,
      toolingAndAssets:
        raw.toolingAndAssets === undefined && raw.tooling_and_assets !== undefined
          ? list(raw.tooling_and_assets)
          : base.toolingAndAssets,
      preservedUserConstraints:
        list(
          raw.preservedUserConstraints ??
            raw.preserved_user_constraints ??
            raw.userConstraints ??
            raw.constraints,
        ) ?? base.preservedUserConstraints,
      authoringMode:
        CreativeProposalOptionSchema.shape.authoringMode.safeParse(modeToken).data ??
        base.authoringMode,
    };
  },
  validateOutput({ mode, rawObj, parsedArtifact }) {
    const blockingIssues =
      mode === "refine"
        ? validateGameRefinement(recordSchema.safeParse(rawObj.refinedSpec).data ?? rawObj)
        : [];
    if (!blockingIssues.length) return { ok: true, artifact: parsedArtifact, blockingIssues };
    return {
      ok: false,
      blockingIssues,
      repairPromptHint: ["Fix these fields in output/refined-spec.json:", ...blockingIssues].join(
        "\n",
      ),
    };
  },
  defaultWorkflowSkills: () => ["game-director-workflow", "game-godot-4"],
  defaultToolingFallback: () => ["godot"],
  defaultSkillSearchRoots: () => [...GAME_SKILL_SEARCH_ROOTS],
};

export const gameReviewProfile: DomainReviewProfile = {
  domain: "game",
  resolveRoleInstance: () => "game_playability_critic",
  evidencePromptHints: [
    "Inspect live graphical captures across gameplay states alongside context/game-design-manifest.json and headless verification results.",
    "Verify figure-ground contrast, interactive and hazard readability, HUD safe zones, and hitbox/visual alignment.",
    "Use context/game-review-context.json to set domainAssessment.hitboxBasis to 'hitbox_overlay' when an overlay was captured or 'visual_only' otherwise. Cap a visual-only hitboxAlignment score at 7.",
    "Return findingResolutions for prior findings. A resolved finding needs a current evidenceRef, and a waived finding needs a note explaining the waiver.",
    "Score the five gameScorecard axes from 0..10: figureGroundReadability, hudSafeZones, hitboxAlignment, stateClarity, and visualCohesion. Never return verdict 'approve' if any axis is below 6.",
  ],
  normalizeRawOutput(body) {
    if (requestsGameApproval(body.verdict)) return body;
    const normalizedGameScorecard = normalizeGameScorecard(body.gameScorecard);
    return {
      ...body,
      ...(normalizedGameScorecard ? { gameScorecard: normalizedGameScorecard } : {}),
    };
  },
  preCheckGate(evidence, { selectedExecutorId, evidenceImagePaths, now }) {
    if (evidence.graphicalSessionAvailable !== false && evidenceImagePaths.length > 0) return null;

    return evaluateGameApprovalPolicy(
      PlatformVisualReviewReportSchema.parse({
        reviewId: platformShortId("review"),
        domain: "game",
        projectId: evidence.projectId,
        round: evidence.round,
        reviewerExecutor: selectedExecutorId,
        multimodalVerified: false,
        verdict: "needs_brain_visual_review",
        summary: "Graphical capture is unavailable for this Godot project.",
        evidenceImagePaths,
        createdAt: now,
      }),
      {
        graphicalSessionAvailable: evidence.graphicalSessionAvailable,
        captureCount: evidenceImagePaths.length,
        qcPassed: evidence.qcPassed,
        openFindings: evidence.openFindings,
      },
    );
  },
  evaluateDomainVerdict(report, evidence) {
    return evaluateGameApprovalPolicy(report, {
      graphicalSessionAvailable: evidence.graphicalSessionAvailable,
      captureCount: report.evidenceImagePaths.length,
      qcPassed: evidence.qcPassed,
      openFindings: evidence.openFindings,
      hasHitboxOverlay:
        report.evidenceImagePaths.length > 0
          ? report.evidenceImagePaths.some((p) => /hitbox/i.test(path.basename(p)))
          : undefined,
    });
  },
  validateReport({ report, rawBody }) {
    // The dispatcher applies the domain verdict policy before validating the report.
    const approvalRequested = report.verdict === "approve" || requestsGameApproval(rawBody.verdict);
    if (
      (approvalRequested || Object.hasOwn(rawBody, "gameScorecard")) &&
      (!Object.hasOwn(rawBody, "gameScorecard") ||
        !PlatformGameScorecardSchema.safeParse(rawBody.gameScorecard).success)
    ) {
      return {
        ok: false,
        blockingIssues: [
          `gameScorecard must include all 5 numeric axes (0..10): ${GAME_SCORECARD_AXES.join(", ")}`,
        ],
        repairPromptHint: GAME_SCORECARD_REPAIR_HINT,
      };
    }
    return { ok: true, artifact: report, blockingIssues: [] };
  },
  defaultRubricSkills: ["game-visual-review-rubric", "visual-qc-review"],
  defaultSkillSearchRoots: GAME_SKILL_SEARCH_ROOTS,
};

export function registerGameRoleProfiles(): void {
  defaultDirectorRolePort.registerProfile(gameDirectorProfile, { replace: true });
  defaultVisualReviewerRolePort.registerProfile(gameReviewProfile, { replace: true });
  defaultWorkerPoolRolePort.registerSlot(
    {
      role: "game_world_architect",
      domain: "game",
      description:
        "Single-instance Godot 4 foundation architect (project.godot InputMap/physics/audio buses, autoload EventBus/GameState, shared theme).",
      defaultSkills: ["game-gdscript-logic", "game-scene-shader", "game-godot-4"],
      defaultMaxConcurrency: 1,
      defaultTimeoutSec: 1800,
    },
    { replace: true },
  );
  defaultWorkerPoolRolePort.registerSlot(
    {
      role: "game_script_coder",
      domain: "game",
      description: "Parallel Godot 4.x GDScript gameplay & logic worker slot.",
      defaultSkills: ["game-gdscript-logic", "game-godot-4"],
      defaultMaxConcurrency: 4,
      defaultTimeoutSec: 1800,
    },
    { replace: true },
  );
  defaultWorkerPoolRolePort.registerSlot(
    {
      role: "game_scene_coder",
      domain: "game",
      description: "Parallel Godot 4.x TSCN scene, HUD & shader worker slot.",
      defaultSkills: ["game-scene-shader", "game-godot-4"],
      defaultMaxConcurrency: 4,
      defaultTimeoutSec: 1800,
    },
    { replace: true },
  );
}

registerGameRoleProfiles();
