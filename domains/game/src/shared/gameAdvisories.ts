import type { GamePromptSpec } from "../../../../platform/contracts/prompt.js";

export type GameAdvisoryCode =
  | "missing_core_loop"
  | "missing_input_actions"
  | "missing_main_scene"
  | "missing_win_fail_reset"
  | "missing_dual_track_verification"
  | "unwired_audio_cues"
  | "missing_figure_ground_spec"
  | "missing_gameplay_feel_contract"
  | "missing_playtest_scenarios"
  | "missing_symbolic_or_negative_guardrails"
  | "export_preset_missing"
  | "graphics_unavailable_unverified"
  | "stale_slice_receipt"
  | "unregistered_scene_assets"
  | "homogeneous_reviewer_warning"
  | "missing_hitbox_overlay_evidence"
  | "container_compat_unverified"
  | "slow_first_frame"
  | "dual_platform_copy_drift_risk";

export interface GameAdvisory {
  code: GameAdvisoryCode;
  severity: "warning" | "suggestion";
  message: string;
  suggestedFix: string;
  target?: string;
}

export function analyzeGameProjectDirection(input: {
  spec?: GamePromptSpec;
  engineId?: string;
  workspace?: {
    engine?: string;
    engineId?: string;
    mainScene?: string;
    scenes: string[];
    scripts: string[];
    assets: Array<{ relativePath: string; kind: string }>;
    inputActions: Record<string, string[]>;
    autoloads: Record<string, string>;
  };
  hasExportPresetsCfg?: boolean;
  hasGraphicalSession?: boolean;
  sliceReceiptContentHash?: string;
  liveContentHash?: string;
  reviewerSameFamily?: boolean;
  hasHitboxOverlay?: boolean;
  publishTargets?: readonly string[];
  hasContainerCompatCheck?: boolean;
  startupTimingByViewport?: Record<
    string,
    { loadMs?: number; firstAnimationFrameMs?: number; firstTelemetryMs?: number | null }
  >;
  maxFirstFrameMs?: number;
  hasSharedCoreLayout?: boolean;
  hasDualTargetCopies?: boolean;
}): GameAdvisory[] {
  const advisories: GameAdvisory[] = [];
  const { spec, workspace } = input;
  const isWebH5 =
    (input.engineId ?? workspace?.engine ?? workspace?.engineId ?? spec?.targetEngineId) ===
    "web_h5";

  if (spec) {
    if (!spec.coreLoop.trim()) {
      advisories.push({
        code: "missing_core_loop",
        severity: "warning",
        message: "Game spec has no coreLoop definition.",
        suggestedFix: "Define player action, immediate feedback, risk-reward, and pacing.",
        target: "spec.coreLoop",
      });
    }
    if (!spec.winConditions.some((c) => c.trim())) {
      advisories.push({
        code: "missing_win_fail_reset",
        severity: "warning",
        message: "Game spec defines no win, fail, or reset conditions.",
        suggestedFix: "Add observable win/loss states and a fast retry/reset trigger.",
        target: "spec.winConditions",
      });
    }
    if (!spec.figureGroundReadability?.trim()) {
      advisories.push({
        code: "missing_figure_ground_spec",
        severity: "suggestion",
        message: "Game spec omits figure-ground readability guidance.",
        suggestedFix: "Specify backdrop vs interactive entity contrast and HUD safe zones.",
        target: "spec.figureGroundReadability",
      });
    }
    if (!spec.gameplayFeelContract) {
      advisories.push({
        code: "missing_gameplay_feel_contract",
        severity: "suggestion",
        message: "Game spec has no gameplay feel contract.",
        suggestedFix: "Record SOCD, input timing, kinematic bounds, and any requested auto-assist.",
        target: "spec.gameplayFeelContract",
      });
    }
    if (!spec.gameplayFeelContract?.playtestScenarios?.some((s) => s.description.trim())) {
      advisories.push({
        code: "missing_playtest_scenarios",
        severity: "suggestion",
        message: "Game spec has no described playtest scenarios.",
        suggestedFix:
          "Specify gameplay inputs and observable assertions for movement, scoring, failure, and retry.",
        target: "spec.gameplayFeelContract.playtestScenarios",
      });
    }
    const hasGuardrails = [
      ...(spec.forbiddenLiteralCopy ?? []),
      ...(spec.antiDriftNegatives ?? []),
      ...spec.negatives,
    ].some((entry) => entry.trim());
    if (!spec.symbolicMotifs?.some((motif) => motif.trim()) || !hasGuardrails) {
      advisories.push({
        code: "missing_symbolic_or_negative_guardrails",
        severity: "suggestion",
        message: "Game spec is missing symbolic motifs or negative guardrails.",
        suggestedFix:
          "Describe symbolic motifs and record prohibited literal details or other anti-drift constraints.",
        target: "spec.symbolicMotifs",
      });
    }
    const criteria = spec.verificationCriteria.filter((c) => c.trim());
    const hasHeadless = criteria.some((c) =>
      /headless|logic|script|test|reset|boot|telemetry/i.test(c),
    );
    const hasVisual = criteria.some((c) =>
      /visual|screenshot|capture|render|hud|frame|contrast/i.test(c),
    );
    if (!hasHeadless || !hasVisual) {
      advisories.push({
        code: "missing_dual_track_verification",
        severity: "suggestion",
        message:
          "Verification criteria do not cover both headless logic checks and graphical capture.",
        suggestedFix: "Include at least one headless logic check and one graphical capture check.",
        target: "spec.verificationCriteria",
      });
    }
    if (
      spec.audioCues.some((c) => c.trim()) &&
      workspace &&
      !workspace.assets.some(
        (a) => a.kind === "audio" || /\.(?:wav|ogg|mp3)$/i.test(a.relativePath),
      )
    ) {
      advisories.push({
        code: "unwired_audio_cues",
        severity: "suggestion",
        message: "Game spec declares audio cues, but no audio assets are registered yet.",
        suggestedFix: isWebH5
          ? "Stage verified local audio assets and connect them to Web Audio cues."
          : "Import verified .wav/.ogg audio assets via godot_import_asset.",
        target: "assets/audio",
      });
    }
  }

  if (workspace && !isWebH5) {
    if (!workspace.mainScene?.trim()) {
      advisories.push({
        code: "missing_main_scene",
        severity: "warning",
        message: "Workspace does not declare a mainScene.",
        suggestedFix: "Set mainScene via godot_scaffold or godot_author.",
        target: "workspace.mainScene",
      });
    }
    if (Object.keys(workspace.inputActions).length === 0) {
      advisories.push({
        code: "missing_input_actions",
        severity: "suggestion",
        message: "No InputMap actions are configured in workspace.json/project.godot.",
        suggestedFix: "Register movement, action, pause, and restart actions via godot_author.",
        target: "workspace.inputActions",
      });
    }
    if (workspace.assets.length > 0 && workspace.scenes.length === 0) {
      advisories.push({
        code: "unregistered_scene_assets",
        severity: "suggestion",
        message: "Workspace registers assets without any registered scenes.",
        suggestedFix: "Register wrapper or gameplay .tscn scenes referencing imported assets.",
        target: "workspace.scenes",
      });
    }
  }

  if (!isWebH5 && input.hasExportPresetsCfg === false) {
    advisories.push({
      code: "export_preset_missing",
      severity: "suggestion",
      message: "No export_presets.cfg found in the Godot project root.",
      suggestedFix: "Upsert a preset via godot_export(action='export_preset_upsert').",
      target: "export_presets.cfg",
    });
  }

  if (input.hasGraphicalSession === false) {
    advisories.push({
      code: "graphics_unavailable_unverified",
      severity: "warning",
      message: "No graphical display session is available; visual checks remain unverified.",
      suggestedFix: isWebH5
        ? "Capture gameplay in Chromium and submit it for visual review."
        : "Run visual_capture and visual_review on a host with a real GPU/display.",
    });
  }

  if (
    input.sliceReceiptContentHash &&
    input.liveContentHash &&
    input.sliceReceiptContentHash !== input.liveContentHash
  ) {
    advisories.push({
      code: "stale_slice_receipt",
      severity: "warning",
      message: "Verified slice receipt does not match the current workspace contentHash.",
      suggestedFix: isWebH5
        ? "Re-run playtest verification and graphical review before exporting the bundle."
        : "Re-run headless_check, visual_capture, and approve_slice before exporting.",
    });
  }

  if (input.reviewerSameFamily === true) {
    advisories.push({
      code: "homogeneous_reviewer_warning",
      severity: "suggestion",
      message: "Visual reviewer uses the same model family as the author/director.",
      suggestedFix: "Prefer a heterogeneous multimodal reviewer model family when available.",
    });
  }

  if (isWebH5 && input.hasHitboxOverlay === false) {
    advisories.push({
      code: "missing_hitbox_overlay_evidence",
      severity: "suggestion",
      message: "Web/H5 playtest evidence lacks a hitbox overlay.",
      suggestedFix: "Capture the hitbox overlay during gameplay to verify collision alignment.",
    });
  }

  if (
    isWebH5 &&
    (input.publishTargets ?? []).some(
      (target) =>
        target === "douyin_mobile" || target === "douyin_pc" || target === "minitool_mobile",
    ) &&
    !input.hasContainerCompatCheck
  ) {
    advisories.push({
      code: "container_compat_unverified",
      severity: "warning",
      message: "Compatibility is unverified for the configured minigame containers.",
      suggestedFix: "Run the Web/H5 compatibility check for the configured publish targets.",
    });
  }

  const maxFirstFrameMs = input.maxFirstFrameMs ?? 1500;
  for (const [viewport, timing] of Object.entries(input.startupTimingByViewport ?? {})) {
    const firstFrameMs = timing?.firstAnimationFrameMs;
    if (typeof firstFrameMs === "number" && firstFrameMs > maxFirstFrameMs) {
      advisories.push({
        code: "slow_first_frame",
        severity: "warning",
        message: `The first animation frame for ${viewport} took ${firstFrameMs} ms, exceeding the ${maxFirstFrameMs} ms threshold.`,
        suggestedFix:
          "Defer nonessential asset loading and initialization until after the first frame.",
        target: viewport,
      });
    }
  }

  if (isWebH5 && input.hasDualTargetCopies === true && !input.hasSharedCoreLayout) {
    advisories.push({
      code: "dual_platform_copy_drift_risk",
      severity: "warning",
      message: "Separate mobile and PC copies without a shared core can drift over time.",
      suggestedFix:
        "Share gameplay logic and keep platform-specific input and layout in target adapters.",
    });
  }

  return advisories;
}
