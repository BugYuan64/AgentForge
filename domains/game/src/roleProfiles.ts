import path from "node:path";
import {
  PlatformGameScorecardSchema,
  type PlatformOpenFinding,
  type PlatformVisualReviewIssue,
  type PlatformVisualReviewReport,
  PlatformVisualReviewReportSchema,
} from "../../../platform/contracts/expertSlots.js";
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

const GAME_SKILL_SEARCH_ROOTS = [
  "domains/game/skills/domain",
  "domains/game/skills/styles",
  "host/skills",
] as const;

const GAME_SCORECARD_AXES = PlatformGameScorecardSchema.keyof().options;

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
].join("\n");

export const gameDirectorProfile: DomainDirectorProfile = {
  domain: "game",
  supportedModes: ["ideation", "refine", "plan"],
  resolveRoleInstance: () => "game_designer",
  buildModeRules({ mode }) {
    if (mode === "ideation") return GAME_IDEATION_RULES;
    if (mode === "refine") return GAME_REFINE_RULES;
    return "";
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
    if (
      Object.hasOwn(rawBody, "gameScorecard") &&
      !PlatformGameScorecardSchema.safeParse(rawBody.gameScorecard).success
    ) {
      return {
        ok: false,
        blockingIssues: [
          `gameScorecard must include all 5 numeric axes (0..10): ${GAME_SCORECARD_AXES.join(", ")}`,
        ],
        repairPromptHint: "Provide all 5 numeric axes (0..10) inside gameScorecard.",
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
