import type {
  CapabilityDeclaration,
  ResourceSet,
} from "../../../../../platform/contracts/index.js";
import {
  buildResourceProviderFromMeta,
  buildResourceSetFromProviders,
} from "../../../../../platform/plugins/capabilityProvider.js";

export const WEB_H5_RESOURCE_SET_IDS = {
  scaffold: "game.web_h5.scaffold",
  author: "game.web_h5.author",
  importAsset: "game.web_h5.import_asset",
  playtestVerify: "game.web_h5.playtest_verify",
  visualCapture: "game.web_h5.visual_capture",
  captureSheet: "game.web_h5.capture_sheet",
  visualReview: "game.web_h5.visual_review",
  exportBundle: "game.web_h5.export_bundle",
  report: "game.web_h5.report",
} as const;

const runtime = "web-h5-runtime";
const adapterId = "game-web-h5";
const {
  scaffold,
  author,
  importAsset,
  playtestVerify,
  visualCapture,
  captureSheet,
  visualReview,
  exportBundle,
  report,
} = WEB_H5_RESOURCE_SET_IDS;
const definitions = [
  {
    id: scaffold,
    name: "Web/H5 scaffold",
    description: "Initialize an offline game workspace with input controls and Node tests.",
    outputs: ["web_h5_manifest"],
    writes: true,
  },
  {
    id: author,
    name: "Web/H5 authoring",
    description: "Apply checked source, test and scene revisions to the workspace.",
    outputs: ["web_h5_manifest"],
    writes: true,
  },
  {
    id: importAsset,
    name: "Web/H5 asset import",
    description: "Register immutable assets with SHA-256 and source lineage.",
    outputs: ["web_h5_manifest"],
    writes: true,
  },
  {
    id: playtestVerify,
    name: "Web/H5 playtest",
    description:
      "Run deterministic Node tests and browser input timelines across mobile and desktop.",
    outputs: ["web_h5_playtest_report", "web_h5_capture_manifest", "web_h5_capture"],
    captures: true,
  },
  {
    id: visualCapture,
    name: "Web/H5 visual capture",
    description: "Capture labeled game states and telemetry with headless Chromium.",
    outputs: ["web_h5_capture_manifest", "web_h5_capture", "web_h5_playtest_report"],
    captures: true,
  },
  {
    id: captureSheet,
    name: "Web/H5 capture sheet",
    description: "Build a contact sheet and motion strip from browser gameplay frames.",
    outputs: [
      "web_h5_capture_sheet",
      "web_h5_capture_manifest",
      "web_h5_capture",
      "web_h5_playtest_report",
    ],
    captures: true,
  },
  {
    id: visualReview,
    name: "Web/H5 visual review",
    description: "Review current browser evidence through the game visual-review role.",
    outputs: ["visual_review_report"],
  },
  {
    id: exportBundle,
    name: "Web/H5 offline export",
    description: "Bundle browser code and local assets with budget and SHA-256 verification.",
    outputs: ["web_h5_bundle", "web_h5_export_manifest", "web_h5_export_asset"],
  },
  {
    id: report,
    name: "Web/H5 report",
    description: "Summarize workspace revision, lint and recorded playtest evidence.",
    outputs: ["web_h5_report"],
  },
] satisfies Array<{
  id: string;
  name: string;
  description: string;
  outputs: string[];
  writes?: boolean;
  captures?: boolean;
}>;

function requiredTools(captures?: boolean): string[] {
  return captures ? [runtime, "chromium", "ffmpeg"] : [runtime];
}

export function webH5Capabilities(): CapabilityDeclaration[] {
  return definitions.map((definition) => ({
    capability: definition.id,
    adapterId,
    workspaceKind: "game",
    description: definition.description,
    outputKinds: [...definition.outputs],
    requiredTools: requiredTools(definition.captures),
    optionalTools: [],
    mutatesWorkspace: definition.writes === true,
    requiredWriteClaims: [],
    supportsWorkers: definition.id === scaffold || definition.id === author,
  }));
}

export function webH5ResourceSets(options?: {
  isEnabled?: (toolId: string) => boolean;
}): ResourceSet[] {
  return definitions.map((definition) => {
    const tools = requiredTools(definition.captures);
    return buildResourceSetFromProviders({
      id: definition.id,
      name: definition.name,
      description: definition.description,
      capability: definition.id,
      workspaceKind: "game",
      providers: [
        buildResourceProviderFromMeta(
          {
            id: definition.id.replaceAll(".", "-"),
            domain: "game",
            pool: "gameTools",
            resourceSetId: definition.id,
            adapterId,
            name: definition.name,
            description: definition.description,
            features: ["web_h5", "local"],
            outputKinds: definition.outputs,
            requiredTools: tools,
            optionalTools: [],
            priority: 100,
            estimatedCost: definition.captures ? "medium" : "low",
            toolId: runtime,
          },
          tools.every((tool) => options?.isEnabled?.(tool) ?? true),
        ),
      ],
    });
  });
}
