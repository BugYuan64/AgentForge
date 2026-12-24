import type { GamePromptSpec } from "../../../../platform/contracts/prompt.js";

export type GameAdvisoryCode =
  | "missing_core_loop"
  | "missing_input_actions"
  | "missing_main_scene"
  | "missing_win_fail_reset"
  | "missing_dual_track_verification"
  | "unwired_audio_cues"
  | "missing_figure_ground_spec"
  | "export_preset_missing"
  | "graphics_unavailable_unverified"
  | "stale_slice_receipt"
  | "unregistered_scene_assets"
  | "homogeneous_reviewer_warning";

export interface GameAdvisory {
  code: GameAdvisoryCode;
  severity: "warning" | "suggestion";
  message: string;
  suggestedFix: string;
  target?: string;
}

export function analyzeGameProjectDirection(input: {
  spec?: GamePromptSpec;
  workspace?: {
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
}): GameAdvisory[] {
  const advisories: GameAdvisory[] = [];
  const { spec, workspace } = input;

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
    const criteria = spec.verificationCriteria.filter((c) => c.trim());
    const hasHeadless = criteria.some((c) => /headless|logic|script|test|reset|boot/i.test(c));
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
        suggestedFix: "Import verified .wav/.ogg audio assets via godot_import_asset.",
        target: "assets/audio",
      });
    }
  }

  if (workspace) {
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

  if (input.hasExportPresetsCfg === false) {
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
      suggestedFix: "Run visual_capture and visual_review on a host with a real GPU/display.",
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
      suggestedFix: "Re-run headless_check, visual_capture, and approve_slice before exporting.",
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

  return advisories;
}
