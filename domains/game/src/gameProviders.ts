import type { ResourceProvider, ResourceSet } from "../../../platform/contracts/index.js";
import {
  buildResourceProviderFromMeta,
  buildResourceSetFromProviders,
} from "../../../platform/plugins/capabilityProvider.js";
import {
  WEB_H5_RESOURCE_SET_IDS,
  webH5Capabilities,
  webH5ResourceSets,
} from "./engines/webH5/webH5Providers.js";

export { WEB_H5_RESOURCE_SET_IDS, webH5Capabilities, webH5ResourceSets };

export const GODOT4_RESOURCE_SET_IDS = {
  scaffold: "game.godot.scaffold",
  importAsset: "game.godot.import_asset",
  writeScript: "game.godot.write_script",
  authorScene: "game.godot.author_scene",
  headless: "game.godot.logic_check",
  visual: "game.godot.visual_capture",
  captureSheet: "game.godot.capture_sheet",
  batchCheck: "game.godot.batch_check",
  visualReview: "game.godot.visual_review",
  export: "game.godot.export",
  report: "game.godot.report",
} as const;

export interface GameResourceSetProjectionOptions {
  isEnabled?: (toolId: string) => boolean;
}

function makeGodotProvider(
  resourceSetId: string,
  id: string,
  name: string,
  description: string,
  features: string[],
  requiredTools: string[],
  priority: number,
  estimatedCost: "low" | "medium" | "high",
  outputKinds: string[],
  options?: GameResourceSetProjectionOptions,
): ResourceProvider {
  const engineEnabled = options?.isEnabled ? options.isEnabled("godot") : true;
  const toolsEnabled = requiredTools.every((toolId) =>
    toolId === "godot-graphics-session" || !options?.isEnabled ? true : options.isEnabled(toolId),
  );
  return buildResourceProviderFromMeta(
    {
      id,
      domain: "game",
      pool: "gameTools",
      resourceSetId,
      adapterId: "game-godot",
      name,
      description,
      features,
      outputKinds,
      requiredTools,
      optionalTools: [],
      priority,
      estimatedCost,
      toolId: "godot",
    },
    engineEnabled && toolsEnabled,
  );
}

export function gameResourceSets(options?: GameResourceSetProjectionOptions): ResourceSet[] {
  return godot4ResourceSets(options);
}

export function allGameResourceSets(options?: GameResourceSetProjectionOptions): ResourceSet[] {
  return [...godot4ResourceSets(options), ...webH5ResourceSets(options)];
}

export function godot4ResourceSets(options?: GameResourceSetProjectionOptions): ResourceSet[] {
  return [
    buildResourceSetFromProviders({
      id: GODOT4_RESOURCE_SET_IDS.scaffold,
      name: "Godot project scaffold",
      description: "Create a Godot 4 project skeleton without overwriting existing files.",
      capability: "game.godot.scaffold",
      workspaceKind: "game",
      providers: [
        makeGodotProvider(
          GODOT4_RESOURCE_SET_IDS.scaffold,
          "godot4-scaffold",
          "Godot 4 scaffold",
          "Create a minimal Godot 4 project with main scene and GDScript.",
          ["godot4", "scaffold", "local"],
          [],
          100,
          "low",
          ["godot_scene_manifest"],
          options,
        ),
      ],
    }),
    buildResourceSetFromProviders({
      id: GODOT4_RESOURCE_SET_IDS.importAsset,
      name: "Godot asset import",
      description: "Import verified GLB/2D/audio/font/shader/resource assets with SHA-256 lineage.",
      capability: "game.godot.import_asset",
      workspaceKind: "game",
      providers: [
        makeGodotProvider(
          GODOT4_RESOURCE_SET_IDS.importAsset,
          "godot4-import-glb",
          "Godot 4 asset import",
          "Validate and register multi-type assets and GLB wrapper scenes.",
          ["godot4", "glb", "image", "audio", "font", "shader", "asset_import"],
          [],
          100,
          "low",
          ["godot_scene_manifest", "godot_scene"],
          options,
        ),
      ],
    }),
    buildResourceSetFromProviders({
      id: GODOT4_RESOURCE_SET_IDS.writeScript,
      name: "Godot script authoring",
      description: "Write or revise sandbox-checked GDScript in the game workspace.",
      capability: "game.godot.write_script",
      workspaceKind: "game",
      providers: [
        makeGodotProvider(
          GODOT4_RESOURCE_SET_IDS.writeScript,
          "godot4-gdscript",
          "Godot 4 GDScript",
          "Author GDScript with static safety & header checks.",
          ["godot4", "gdscript", "code"],
          [],
          100,
          "low",
          ["godot_script"],
          options,
        ),
      ],
    }),
    buildResourceSetFromProviders({
      id: GODOT4_RESOURCE_SET_IDS.authorScene,
      name: "Godot scene and project configuration authoring",
      description:
        "Author .tscn scenes, .tres resources, shaders, InputMap, autoloads, and export presets.",
      capability: "game.godot.author_scene",
      workspaceKind: "game",
      providers: [
        makeGodotProvider(
          GODOT4_RESOURCE_SET_IDS.authorScene,
          "godot4-scene-author",
          "Godot 4 Scene & Config",
          "Author validated Godot 4 scenes, resources, shaders, and settings.",
          ["godot4", "scene", "shader", "input_map", "export_presets"],
          [],
          100,
          "low",
          ["godot_scene", "godot_scene_manifest"],
          options,
        ),
      ],
    }),
    buildResourceSetFromProviders({
      id: GODOT4_RESOURCE_SET_IDS.headless,
      name: "Godot headless checks",
      description: "Run project import, script parsing, and logic tests headlessly.",
      capability: "game.godot.headless_check",
      workspaceKind: "game",
      providers: [
        makeGodotProvider(
          GODOT4_RESOURCE_SET_IDS.headless,
          "godot4-headless",
          "Godot 4 headless",
          "Run Godot asynchronously with the Dummy renderer.",
          ["godot4", "headless", "logic", "ci"],
          ["godot"],
          100,
          "medium",
          ["godot_check_report", "check_report"],
          options,
        ),
      ],
    }),
    buildResourceSetFromProviders({
      id: GODOT4_RESOURCE_SET_IDS.visual,
      name: "Godot graphical capture",
      description: "Capture persisted scene PNG evidence in a real graphics session.",
      capability: "game.godot.visual_capture",
      workspaceKind: "game",
      providers: [
        makeGodotProvider(
          GODOT4_RESOURCE_SET_IDS.visual,
          "godot4-visual",
          "Godot 4 graphical capture",
          "Capture a persisted scene PNG or multi-state sheet with a graphics session.",
          ["godot4", "visual", "capture"],
          ["godot", "godot-graphics-session"],
          100,
          "high",
          ["image"],
          options,
        ),
      ],
    }),
    buildResourceSetFromProviders({
      id: GODOT4_RESOURCE_SET_IDS.captureSheet,
      name: "Godot multi-state capture sheet",
      description: "Capture rendered game states and assemble a contact sheet when available.",
      capability: "game.godot.capture_sheet",
      workspaceKind: "game",
      providers: [
        makeGodotProvider(
          GODOT4_RESOURCE_SET_IDS.captureSheet,
          "godot4-capture-sheet",
          "Godot 4 capture sheet",
          "Persist capture manifests and PNG evidence from a graphical Godot session.",
          ["godot4", "visual", "capture", "contact_sheet"],
          ["godot", "godot-graphics-session"],
          100,
          "high",
          ["godot_capture_manifest", "image"],
          options,
        ),
      ],
    }),
    buildResourceSetFromProviders({
      id: GODOT4_RESOURCE_SET_IDS.batchCheck,
      name: "Godot batch headless checks",
      description: "Verify multiple scenes and test scripts with a single result report.",
      capability: "game.godot.batch_check",
      workspaceKind: "game",
      providers: [
        makeGodotProvider(
          GODOT4_RESOURCE_SET_IDS.batchCheck,
          "godot4-batch-check",
          "Godot 4 batch check",
          "Run headless checks and record individual target verdicts.",
          ["godot4", "headless", "logic", "batch"],
          ["godot"],
          100,
          "medium",
          ["godot_check_report"],
          options,
        ),
      ],
    }),
    buildResourceSetFromProviders({
      id: GODOT4_RESOURCE_SET_IDS.visualReview,
      name: "Godot visual review",
      description: "Run multimodal review over persisted captures with honest graphics gating.",
      capability: "game.godot.visual_review",
      workspaceKind: "game",
      providers: [
        makeGodotProvider(
          GODOT4_RESOURCE_SET_IDS.visualReview,
          "godot4-visual-review",
          "Godot 4 visual review",
          "Dispatch single-instance multimodal visual review with game-godot-4 criteria.",
          ["godot4", "visual_review", "qc"],
          [],
          100,
          "medium",
          ["visual_review_report"],
          options,
        ),
      ],
    }),
    buildResourceSetFromProviders({
      id: GODOT4_RESOURCE_SET_IDS.export,
      name: "Godot export",
      description: "Export a Godot package with version-matched templates and slice gate.",
      capability: "game.godot.export",
      workspaceKind: "game",
      providers: [
        makeGodotProvider(
          GODOT4_RESOURCE_SET_IDS.export,
          "godot4-export",
          "Godot 4 export",
          "Run version-matched release/debug export with preset & signature checks.",
          ["godot4", "export", "package"],
          ["godot", "godot-export-templates"],
          100,
          "high",
          ["godot_export"],
          options,
        ),
      ],
    }),
    buildResourceSetFromProviders({
      id: GODOT4_RESOURCE_SET_IDS.report,
      name: "Godot delivery report",
      description: "Aggregate game evidence and digests into tamper-checked report.json/report.md.",
      capability: "game.godot.report",
      workspaceKind: "game",
      providers: [
        makeGodotProvider(
          GODOT4_RESOURCE_SET_IDS.report,
          "godot4-report",
          "Godot 4 delivery report",
          "Build SHA-256 verified delivery report from workspace, ledger, and receipts.",
          ["godot4", "report", "audit"],
          [],
          100,
          "low",
          ["game_report"],
          options,
        ),
      ],
    }),
  ];
}
