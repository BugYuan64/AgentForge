import path from "node:path";
import { z } from "zod";
import {
  PlatformGameScorecardSchema,
  type PlatformOpenFinding,
  type PlatformVisualReviewIssue,
  type PlatformVisualReviewReport,
  PlatformVisualReviewReportSchema,
} from "../../../platform/contracts/expertSlots.js";
import {
  type CreativeProposalBundle,
  CreativeProposalBundleSchema,
  CreativeProposalOptionSchema,
  type ProposalRichnessAudit,
} from "../../../platform/contracts/proposals.js";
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

const GAME_CORE_SCORECARD_AXES = [
  "figureGroundReadability",
  "hudSafeZones",
  "hitboxAlignment",
  "stateClarity",
  "visualCohesion",
] as const;
const GAME_OPTIONAL_SCORECARD_AXES = ["controlsAndFeel", "assetAndStyleFidelity"] as const;
const GAME_SCORECARD_AXES = [...GAME_CORE_SCORECARD_AXES, ...GAME_OPTIONAL_SCORECARD_AXES];
const GAME_SCORECARD_REPAIR_HINT =
  "Provide the 5 core numeric axes (0..10) inside gameScorecard. Include controlsAndFeel and assetAndStyleFidelity when seven-axis review is requested.";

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
  requireSevenAxis?: boolean;
}

export function isGameReviewFindingClosed(
  finding: PlatformOpenFinding,
  report: PlatformVisualReviewReport,
): boolean {
  const scoreFloor = /^Scores below 6\/10 include ([a-z0-9_, ]+)\.?$/i.exec(finding.message.trim());
  if (scoreFloor && report.gameScorecard) {
    const scores: Record<string, number | undefined> = report.gameScorecard;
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
  if (report.verdict === "approve" && context.requireSevenAxis === true) {
    const missingAxes = GAME_OPTIONAL_SCORECARD_AXES.filter((axis) => {
      const score = gameScorecard?.[axis];
      return typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 10;
    });
    if (missingAxes.length) {
      addBlocking(
        "style_fidelity",
        `Seven-axis approval requires numeric scores (0..10) for ${missingAxes.join(", ")}.`,
        GAME_SCORECARD_REPAIR_HINT,
      );
    }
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
    ? GAME_SCORECARD_AXES.filter((axis) => {
        const score = gameScorecard[axis];
        return typeof score === "number" && score < 6;
      })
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
    if (
      rawVal === undefined &&
      GAME_OPTIONAL_SCORECARD_AXES.some((optionalAxis) => optionalAxis === axis)
    )
      continue;
    if (typeof rawVal !== "number" && !(typeof rawVal === "string" && rawVal.trim() !== "")) {
      return undefined;
    }
    const score = Number(rawVal);
    if (!Number.isFinite(score)) return undefined;
    normalized[axis] = Math.max(0, Math.min(10, score));
  }
  return normalized;
}

const GAME_CORE_LOOP_RE =
  /\b(?:loop|control|input|move|jump|attack|aim|interact|score|win|fail|loss|lose|reset|retry|restart|objective|goal|camera|viewport|2d|3d|godot|slice|playable|hud|physics|collision|shader|audio|sfx|web_h5|three\.js|threejs|canvas(?:2d)?|playtest|socd)\b|循环|操控|操作|控制|输入|移动|跳跃|攻击|交互|得分|胜利|失败|重置|重开|目标|镜头|相机|视口|可玩|切片|界面|物理|碰撞|着色器|音效/i;

const GAME_VERIFICATION_RE =
  /\b(?:headless|workspace_lint|visual_capture|visual_review|graphics|display|unavailable|export|template|slice_gate|test|playtest|playwright|chromium|telemetry|motion[_-]strip)\b|无头|截图|实机|图形|不可用|导出|模板|门禁|验证|测试/i;

export function auditGameProposalBundleRichness(
  bundle: CreativeProposalBundle,
): ProposalRichnessAudit {
  const missingByProposal: Record<string, string[]> = {};
  const warnings: string[] = [];
  const anchorConstraints = bundle.userIntentAnchor?.preservedConstraints ?? [];
  let totalPoints = 0;
  const maxPerOption = 5;

  for (const option of bundle.proposals) {
    const missing: string[] = [];
    let pts = 0;
    const textBlob = [
      option.title,
      option.styleDirection,
      option.tradeoffs,
      ...option.flowStructure,
      ...option.differentiators,
      ...option.toolingAndAssets,
    ].join(" ");

    const hasVisualWorld = Boolean(
      option.visualWorld?.medium ||
        option.visualWorld?.typographyVoice ||
        (option.visualWorld?.semanticColorPairs &&
          Object.keys(option.visualWorld.semanticColorPairs).length > 0),
    );
    if (hasVisualWorld) pts += 1;
    else missing.push("visualWorld");

    const hasLook = Boolean(
      option.lookAndCraft?.microSurface ||
        option.lookAndCraft?.lightingArchitecture ||
        option.lookAndCraft?.colorArc,
    );
    if (hasLook) pts += 1;
    else missing.push("lookAndCraft");

    const hasCoreLoop = option.flowStructure.length >= 2 && GAME_CORE_LOOP_RE.test(textBlob);
    if (hasCoreLoop) pts += 1;
    else missing.push("coreLoopAndControls");

    const hasTooling = option.toolingAndAssets.length >= 1;
    if (hasTooling) pts += 1;
    else missing.push("toolingAndAssets");

    const hasRoleModels = Boolean(
      (option.roleModelPlan?.length ?? 0) > 0 || (bundle.roleModelPlan?.length ?? 0) > 0,
    );
    if (hasRoleModels) pts += 1;
    else missing.push("roleModelPlan");

    if (!GAME_VERIFICATION_RE.test(textBlob)) {
      warnings.push(
        `Proposal '${option.id}' does not explicitly mention dual-track verification (headless logic / playtest and graphical capture / review).`,
      );
    }

    if (anchorConstraints.length > 0 && !(option.preservedUserConstraints?.length ?? 0)) {
      missing.push("preservedUserConstraints");
      warnings.push(
        `Proposal '${option.id}' omits preservedUserConstraints despite userIntentAnchor locking ${anchorConstraints.length} user constraint(s).`,
      );
    }

    if (missing.length > 0) missingByProposal[option.id] = missing;
    totalPoints += pts;
  }

  const denominator = Math.max(1, bundle.proposals.length * maxPerOption);
  const score = Math.round((totalPoints / denominator) * 100);
  const hasCoreMissing = Object.values(missingByProposal).some(
    (fields) =>
      fields.includes("coreLoopAndControls") ||
      fields.includes("toolingAndAssets") ||
      fields.includes("preservedUserConstraints"),
  );
  if (hasCoreMissing) {
    warnings.push(
      "One or more game proposals lack coreLoopAndControls, toolingAndAssets, or preservedUserConstraints.",
    );
  }
  return {
    passed: score >= 60 && !hasCoreMissing,
    score,
    missingByProposal,
    warnings,
  };
}

const GAME_IDEATION_RULES = [
  "## Game Phase-1 Proposal Discipline (Godot 4 / Web/H5)",
  "- Follow the user's mechanics and visual cues verbatim. When no style skill is staged, keep the direction style-neutral.",
  "- Ground each proposal in a playable vertical slice whose goal and first action are clear within five seconds.",
  "- Specify 2D or 3D, camera and viewport framing, figure-ground contrast, silhouette separation, and HUD hierarchy.",
  "- In flowStructure, cover boot, player action and immediate feedback, risk/reward, climax or scoring, win/fail, and reset/retry. List concrete keyboard, mouse, joypad, or touch bindings as appropriate.",
  "- In toolingAndAssets, justify choosing godot4 or web_h5 against the target platforms and delivery constraints. Name the Godot scenes/scripts/shaders or the Web/H5 Canvas/Three.js stack and offline bundle target.",
  "- Describe the gameplayFeelContract in flowStructure or differentiators. Specify SOCD policy, bounded kinematics and level curvature, and input feedback such as hitstop, particles, audio cues, or camera kick. Use zero rail auto-assist unless explicitly requested.",
  "- Describe non-literal symbolic expression in differentiators: identify symbolicMotifs to develop and forbiddenLiteralCopy to avoid. Preserve any user-specified prohibitions verbatim in preservedUserConstraints.",
  "- Summarize assetRequirements[] in toolingAndAssets. Break down modeling, image, and audio needs (such as GLB, PNG, WAV, and fonts), counts, usage, and agentforge.handoff.v1 dependencies. Identify parallel worker slots and shared ownership boundaries.",
  "- Specify dual-track verification and playtest assertions: separate headless logic (Godot workspace_lint/headless_check or Web/H5 browser automation) from graphical capture and visual review. Include playtest inputs, telemetry, motion strips, and observable pass criteria. Record missing graphics as unavailable.",
  "- Describe export readiness separately. For Godot, include export_presets.cfg and version-matched godot-export-templates. For Web/H5, include offline package and bundle-budget checks.",
  "- Copy each active role's adapter/model from context/role-roster.json into roleModelPlan or explain deterministic local authoring. Preserve every user constraint verbatim in preservedUserConstraints, including platform, engine, dimension, controls, and prohibited patterns.",
];

export function buildGameIdeationRules(options: { mode: string; entryMode?: string }): string {
  const lines = [...GAME_IDEATION_RULES];
  if (options.mode === "ideation") {
    lines.push(
      "- Produce 3 to 4 genuinely distinct directions with different styleDirection and flowStructure values.",
    );
  }
  if (options.entryMode === "direct_refine") {
    lines.push(
      "- Entry mode direct_refine: sharpen controls, physics, audio routing, and engine-specific verification while preserving the user's core premise.",
    );
  }
  return lines.join("\n");
}

const GAME_REFINE_RULES = [
  "## Game Phase-2 Craft Deepening (Godot 4 / Web/H5)",
  "- Preserve the selected proposal, user constraints, and stated art/gameplay direction. Record targetEngineId (godot4 or web_h5), targetPlatforms, and any bundleBudgetKb. Define the core loop, numeric economy, and win/fail/retry conditions.",
  "- Refine figure-ground contrast, hazards, HUD safe zones, camera behavior, and viewport framing across gameplay states.",
  "- Specify gameplayFeelContract with input semantics (including SOCD and any requested assist), kinematics/level-math bounds, and playtest scenarios with assertions. Describe buffering, coyote time, hitstop, shake, and audio feedback where appropriate.",
  "- Use Godot InputMap, collision layers, and audio buses for godot4. For web_h5, specify keyboard/touch bindings, local dependencies, renderer, and offline bundle budget.",
  "- Preserve symbolicMotifs, forbiddenLiteralCopy, and antiDriftNegatives. Declare assetRequirements and handoff dependencies by source, kind, count, and usage.",
  "- Return a spec with coreLoop and a non-empty winConditions array. Use architectureContract.modules for unique moduleId, ownedPaths, and dependsOn entries. Describe observable captureStates, separate headless and graphical checks, and plan playtest telemetry.",
].join("\n");

const GAME_PLAN_RULES = [
  "## Game DAG plan (Godot 4 / Web/H5)",
  "- Return a PlanDraft with domains including game, stable task IDs, workspaceKind game, and explicit dependsOn edges. Preserve the user's scope, engine, controls, and acceptance criteria.",
  "- Scaffold the selected engine first (game.godot.scaffold or game.web_h5.scaffold). Give the single game_world_architect ownership of project.godot, InputMap, autoloads, shared scenes/theme and audio buses for Godot, or index.html, shared runtime/input, and offline entry points for Web/H5.",
  "- After foundation, shard gameplay, level math, scenes/UI, audio feel, and playtest tasks by file ownership. Give each path one writer and import declared handoff assets before dependent tasks. Use game.godot.write_script and game.godot.author_scene for Godot, or game.web_h5.author for Web/H5.",
  "- Gate integration on Godot workspace lint and headless checks or Web/H5 static validation and game.web_h5.playtest_verify. Separately require graphical captures, motion evidence, and visual review. Record unavailable graphics as unavailable.",
  "- Gate Godot exports on game.godot.export_readiness with version-matched templates. Gate game.web_h5.export_bundle on verified playtests, offline readiness, and bundle-budget checks.",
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

  const assetIds = new Set<string>();
  for (const [index, requirement] of (spec.assetRequirements ?? []).entries()) {
    const id = requirement.id.trim();
    if (assetIds.has(id)) issues.push(`assetRequirements[${index}].id duplicates "${id}".`);
    assetIds.add(id);
  }
  for (const [index, scenario] of (spec.gameplayFeelContract?.playtestScenarios ?? []).entries()) {
    if (!scenario.description.trim()) {
      issues.push(
        `gameplayFeelContract.playtestScenarios[${index}].description must be non-empty.`,
      );
    }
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
  resolveRoleInstance: ({ mode }) =>
    mode === "ideation" ? "game_concept_designer" : "game_systems_architect",
  buildModeRules({ mode, entryMode }) {
    if (mode === "ideation") return buildGameIdeationRules({ mode, entryMode });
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
    if (mode === "ideation" && Array.isArray(rawObj.proposals)) {
      if (rawObj.proposals.length === 0) {
        return {
          ok: false,
          blockingIssues: ["Game proposal bundle must include at least one proposal."],
          repairPromptHint: "Provide 3 to 4 distinct game proposals.",
        };
      }
      const bundle = CreativeProposalBundleSchema.safeParse(parsedArtifact);
      const parsed = bundle.success ? bundle : CreativeProposalBundleSchema.safeParse(rawObj);
      const warnings = parsed.success
        ? auditGameProposalBundleRichness(parsed.data).warnings
        : ["Game proposal richness could not be assessed because the bundle is incomplete."];
      return { ok: true, artifact: parsedArtifact, blockingIssues: [], warnings };
    }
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
  resolveRoleInstance(evidence, ctx) {
    if (ctx?.roleInstance) return ctx.roleInstance;
    return ctx?.taskMode === "asset_lookdev" || evidence.reviewScope === "keyframe"
      ? "game_asset_lookdev_critic"
      : "game_playability_critic";
  },
  evidencePromptHints: [
    "Inspect live graphical captures across gameplay states alongside context/game-design-manifest.json and headless verification results.",
    "Verify figure-ground contrast, interactive and hazard readability, HUD safe zones, and hitbox/visual alignment.",
    "Use context/game-review-context.json to set domainAssessment.hitboxBasis to 'hitbox_overlay' when an overlay was captured or 'visual_only' otherwise. Cap a visual-only hitboxAlignment score at 7.",
    "Return findingResolutions for prior findings. A resolved finding needs a current evidenceRef, and a waived finding needs a note explaining the waiver.",
    "Use static captures, motion-strip.png, and telemetrySummary to score all seven gameScorecard axes from 0..10: figureGroundReadability, hudSafeZones, hitboxAlignment, stateClarity, visualCohesion, controlsAndFeel, and assetAndStyleFidelity. Approval requires at least 6 on every scored axis.",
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
        summary: "Graphical capture is unavailable for this game project.",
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
      headlessPassed: evidence.evidenceFlags?.headlessPassed,
      requireSevenAxis: evidence.evidenceFlags?.requireSevenAxis,
      hasHitboxOverlay:
        evidence.evidenceFlags?.hasHitboxOverlay ??
        (report.evidenceImagePaths.length > 0
          ? report.evidenceImagePaths.some((p) => /hitbox/i.test(path.basename(p)))
          : undefined),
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
          `gameScorecard must include the 5 core numeric axes (0..10): ${GAME_CORE_SCORECARD_AXES.join(", ")}. Any optional axis must also be numeric (0..10).`,
        ],
        repairPromptHint: GAME_SCORECARD_REPAIR_HINT,
      };
    }
    return { ok: true, artifact: report, blockingIssues: [] };
  },
  defaultRubricSkills: ["game-visual-review-rubric", "visual-qc-review"],
  defaultSkillSearchRoots: GAME_SKILL_SEARCH_ROOTS,
};

const GAME_WORKER_SLOTS = [
  {
    role: "game_world_architect",
    description: "Single-instance Godot 4 or Web/H5 foundation architect.",
    defaultSkills: ["game-gdscript-logic", "game-scene-shader", "game-godot-4"],
    defaultMaxConcurrency: 1,
  },
  {
    role: "game_gameplay_coder",
    description: "Parallel gameplay, controls, and state logic author.",
    defaultSkills: ["game-feel-and-level-math", "game-gdscript-logic"],
    defaultMaxConcurrency: 4,
  },
  {
    role: "game_level_math_coder",
    description: "Level geometry, kinematics, and tuning author.",
    defaultSkills: ["game-feel-and-level-math", "game-playtest-and-telemetry"],
    defaultMaxConcurrency: 2,
  },
  {
    role: "game_scene_ui_coder",
    description: "Parallel scene, HUD, and shader author.",
    defaultSkills: ["game-scene-shader", "game-audio-feel-and-juice"],
    defaultMaxConcurrency: 4,
  },
  {
    role: "game_audio_feel_coder",
    description: "Audio cues, sound integration, and game feel author.",
    defaultSkills: ["game-audio-feel-and-juice"],
    defaultMaxConcurrency: 2,
  },
  {
    role: "game_playtest_coder",
    description: "Playtest scenarios, capture, and telemetry author.",
    defaultSkills: ["game-playtest-and-telemetry", "game-headless-testing-and-capture"],
    defaultMaxConcurrency: 2,
  },
  {
    role: "game_script_coder",
    description: "Legacy Godot GDScript gameplay and logic worker.",
    defaultSkills: ["game-gdscript-logic", "game-godot-4"],
    defaultMaxConcurrency: 4,
  },
  {
    role: "game_scene_coder",
    description: "Legacy Godot scene, HUD, and shader worker.",
    defaultSkills: ["game-scene-shader", "game-godot-4"],
    defaultMaxConcurrency: 4,
  },
];

export function registerGameRoleProfiles(): void {
  defaultDirectorRolePort.registerProfile(gameDirectorProfile, { replace: true });
  defaultVisualReviewerRolePort.registerProfile(gameReviewProfile, { replace: true });
  for (const slot of GAME_WORKER_SLOTS) {
    defaultWorkerPoolRolePort.registerSlot(
      { ...slot, domain: "game", defaultTimeoutSec: 1800 },
      { replace: true },
    );
  }
}

registerGameRoleProfiles();
