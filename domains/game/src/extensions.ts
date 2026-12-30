import {
  type CreativeProposalBundle,
  type ProposalRichnessAudit,
  registerProposalRichnessAuditor,
} from "../../../platform/contracts/proposals.js";
import { registerDomainIdeationRules } from "../../../platform/orchestration/expertDispatch.js";
import { defaultWorkerRoleSlotRegistry } from "../../../platform/roles/worker/slotRegistry.js";

const GAME_CORE_LOOP_RE =
  /\b(?:loop|control|input|move|jump|attack|aim|interact|score|win|fail|loss|lose|reset|retry|restart|objective|goal|camera|viewport|2d|3d|godot|slice|playable|hud|physics|collision|shader|audio|sfx)\b|循环|操控|操作|控制|输入|移动|跳跃|攻击|交互|得分|胜利|失败|重置|重开|目标|镜头|相机|视口|可玩|切片|界面|物理|碰撞|着色器|音效/i;

const GAME_VERIFICATION_RE =
  /\b(?:headless|workspace_lint|visual_capture|visual_review|graphics|display|unavailable|export|template|slice_gate|test)\b|无头|截图|实机|图形|不可用|导出|模板|门禁|验证|测试/i;

export function buildGameIdeationRules(options: { mode: string; entryMode?: string }): string {
  const lines = [
    "# Game Domain Rules (Godot 4.x / GDScript)",
    "",
    "- Every game concept must be grounded in a **playable vertical slice** that lets the player understand the goal and act within the first 5 seconds.",
    "- Specify for each proposal:",
    "  1. `dimension` (`2d` or `3d`), `camera` / viewport framing, and figure-ground readability (HUD contrast, silhouette separation, lighting/color pairs).",
    "  2. Concrete `controls` / `InputMap` bindings (keyboard/mouse/joypad) and immediate tactile feedback (hitstop, particles, audio buses, camera kick).",
    "  3. Explicit `win`, `fail`, and `reset` conditions (no open-ended sandbox without a verifiable loop).",
    "  4. `flowStructure` describing boot -> core loop -> climax/scoring -> win/fail -> retry.",
    "  5. `toolingAndAssets` listing Godot 4 scenes/scripts/shaders plus any `agentforge.handoff.v1` assets (GLB/PNG/WAV/fonts) and whether `game_script_coder` / `game_scene_coder` worker slots run in parallel.",
    "  6. **Dual-track verification discipline**: separate headless (`workspace_lint`, `headless_check`) from graphical (`visual_capture`, `visual_review`) and export readiness (`export_presets.cfg` + version-matched `godot-export-templates`). Never count missing graphics sessions as `passed`.",
    "- Copy each active role's adapter/model from `context/role-roster.json` into `roleModelPlan` (or explain why deterministic local authoring is preferred).",
    "- Preserve every user constraint verbatim in `preservedUserConstraints`; never silently drop platform, engine, dimension, control, or prohibited-pattern requirements.",
  ];
  if (options.mode === "ideation") {
    lines.push(
      "- Produce 3 to 4 genuinely distinct game directions with different `styleDirection` and `flowStructure` values.",
    );
  }
  if (options.entryMode === "direct_refine") {
    lines.push(
      "- Entry mode is `direct_refine`: sharpen controls, physics layers, audio buses, and Godot verification steps without changing the user's core premise.",
    );
  }
  return lines.join("\n");
}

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
        `Proposal '${option.id}' does not explicitly mention dual-track verification (headless vs graphical capture / export templates).`,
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

let registered = false;

/**
 * Idempotently registers game-domain extensions against the platform microkernel:
 * open worker role slots (`game_world_architect`, `game_script_coder`, `game_scene_coder`), Director ideation rules,
 * and Phase-1 proposal richness auditing.
 */
export function registerGameDomainExtensions(options: { force?: boolean } = {}): void {
  if (registered && !options.force) return;

  defaultWorkerRoleSlotRegistry.register(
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
  defaultWorkerRoleSlotRegistry.register(
    {
      role: "game_script_coder",
      domain: "game",
      description: "Parallel Godot 4 GDScript gameplay, state-machine, and test script coder slot.",
      defaultSkills: ["game-gdscript-logic", "game-godot-4"],
      defaultMaxConcurrency: 4,
      defaultTimeoutSec: 1800,
    },
    { replace: true },
  );
  defaultWorkerRoleSlotRegistry.register(
    {
      role: "game_scene_coder",
      domain: "game",
      description:
        "Parallel Godot 4 .tscn scene, .tres resource, .gdshader, and UI layout coder slot.",
      defaultSkills: ["game-scene-shader", "game-godot-4"],
      defaultMaxConcurrency: 4,
      defaultTimeoutSec: 1800,
    },
    { replace: true },
  );

  registerProposalRichnessAuditor("game", auditGameProposalBundleRichness);
  registerDomainIdeationRules("game", ({ mode, entryMode }) =>
    buildGameIdeationRules({ mode, entryMode }),
  );
  registered = true;
}
