import {
  PlatformGameScorecardSchema,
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

    return PlatformVisualReviewReportSchema.parse({
      reviewId: platformShortId("review"),
      domain: "game",
      projectId: evidence.projectId,
      round: evidence.round,
      reviewerExecutor: selectedExecutorId,
      multimodalVerified: false,
      verdict: "needs_brain_visual_review",
      summary:
        "Graphical capture is unavailable for this Godot project. Headless checks never count as visual approval.",
      issues: [
        {
          targetId: evidence.projectId,
          severity: "blocking",
          category: "graphics_unavailable",
          message: "No real graphical display screenshots were captured.",
          suggestedFix:
            "Capture screenshots in a real graphical session or have the External Brain inspect live runtime frames.",
        },
      ],
      affectedTargetIds: [evidence.projectId],
      evidenceImagePaths,
      createdAt: now,
    });
  },
  evaluateDomainVerdict(report, evidence) {
    if (report.verdict !== "approve") return report;
    const failingAxes = Object.entries(report.gameScorecard ?? {})
      .filter(([, score]) => score < 6)
      .map(([axis]) => axis);
    if (failingAxes.length === 0) return report;

    return PlatformVisualReviewReportSchema.parse({
      ...report,
      verdict: "revise",
      issues: [
        ...report.issues,
        {
          targetId: evidence.projectId,
          severity: "blocking",
          category: "readability_hud",
          message: `Game scorecard axes below 6/10: ${failingAxes.join(", ")}.`,
          suggestedFix:
            "Improve readability, HUD safe zones, hitbox clarity, state feedback, or visual cohesion on each listed axis and re-capture.",
        },
      ],
      affectedTargetIds: [...new Set([...report.affectedTargetIds, evidence.projectId])],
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
