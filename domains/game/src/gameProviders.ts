import type { ResourceProvider, ResourceSet } from "../../../platform/contracts/index.js";

export const GODOT4_RESOURCE_SET_IDS = {
  scaffold: "game.godot.scaffold",
  importAsset: "game.godot.import_asset",
  writeScript: "game.godot.write_script",
  headless: "game.godot.logic_check",
  visual: "game.godot.visual_capture",
  export: "game.godot.export",
} as const;
export const GAME_RESOURCE_SET_IDS = GODOT4_RESOURCE_SET_IDS;

function provider(
  resourceSetId: string,
  id: string,
  name: string,
  description: string,
  features: string[],
  requiredTools: string[],
  priority: number,
  estimatedCost: "low" | "medium" | "high",
  outputKinds: string[],
): ResourceProvider {
  return {
    id,
    resourceSetId,
    name,
    description,
    kind: "adapter",
    adapterId: "game-godot",
    features,
    outputKinds,
    requiredTools,
    optionalTools: [],
    priority,
    estimatedCost,
    enabled: true,
    notes: "",
  };
}

export function gameResourceSets(): ResourceSet[] {
  return godot4ResourceSets();
}

export function godot4ResourceSets(): ResourceSet[] {
  return [
    {
      id: GODOT4_RESOURCE_SET_IDS.scaffold,
      name: "Godot project scaffold",
      description: "Create a Godot 4 project skeleton.",
      capability: "game.godot.scaffold",
      workspaceKind: "game",
      providers: [
        provider(
          GODOT4_RESOURCE_SET_IDS.scaffold,
          "godot4-scaffold",
          "Godot 4 scaffold",
          "Create a minimal Godot 4 project with main scene and GDScript.",
          ["godot4", "scaffold", "local"],
          [],
          100,
          "low",
          ["godot_scene_manifest"],
        ),
      ],
    },
    {
      id: GODOT4_RESOURCE_SET_IDS.importAsset,
      name: "Godot asset import",
      description: "Import an immutable GLB into a Godot project.",
      capability: "game.godot.import_asset",
      workspaceKind: "game",
      providers: [
        provider(
          GODOT4_RESOURCE_SET_IDS.importAsset,
          "godot4-import-glb",
          "Godot 4 GLB import",
          "Validate and register GLB geometry as a scene.",
          ["godot4", "glb", "asset_import"],
          [],
          100,
          "low",
          ["godot_scene_manifest", "godot_scene"],
        ),
      ],
    },
    {
      id: GODOT4_RESOURCE_SET_IDS.writeScript,
      name: "Godot script authoring",
      description: "Write or revise GDScript in the game workspace.",
      capability: "game.godot.write_script",
      workspaceKind: "game",
      providers: [
        provider(
          GODOT4_RESOURCE_SET_IDS.writeScript,
          "godot4-gdscript",
          "Godot 4 GDScript",
          "Author GDScript with static header checks.",
          ["godot4", "gdscript", "code"],
          [],
          100,
          "low",
          ["godot_script"],
        ),
      ],
    },
    {
      id: GODOT4_RESOURCE_SET_IDS.headless,
      name: "Godot headless checks",
      description: "Run project import, script parsing, and logic tests headlessly.",
      capability: "game.godot.headless_check",
      workspaceKind: "game",
      providers: [
        provider(
          GODOT4_RESOURCE_SET_IDS.headless,
          "godot4-headless",
          "Godot 4 headless",
          "Run Godot with the Dummy renderer.",
          ["godot4", "headless", "logic", "ci"],
          ["godot"],
          100,
          "medium",
          ["godot_check_report", "check_report"],
        ),
      ],
    },
    {
      id: GODOT4_RESOURCE_SET_IDS.visual,
      name: "Godot graphical capture",
      description: "Capture a rendered game scene in a real graphics session.",
      capability: "game.godot.visual_capture",
      workspaceKind: "game",
      providers: [
        provider(
          GODOT4_RESOURCE_SET_IDS.visual,
          "godot4-visual",
          "Godot 4 graphical capture",
          "Capture a scene PNG with a graphics session.",
          ["godot4", "visual", "capture"],
          ["godot", "godot-graphics-session"],
          100,
          "high",
          ["image"],
        ),
      ],
    },
    {
      id: GODOT4_RESOURCE_SET_IDS.export,
      name: "Godot export",
      description: "Export a Godot project with matching export templates.",
      capability: "game.godot.export",
      workspaceKind: "game",
      providers: [
        provider(
          GODOT4_RESOURCE_SET_IDS.export,
          "godot4-export",
          "Godot 4 export",
          "Run the Godot release export.",
          ["godot4", "export", "package"],
          ["godot", "godot-export-templates"],
          100,
          "high",
          ["godot_export"],
        ),
      ],
    },
  ];
}
