import type { GameEngineModule } from "../../engineRegistry.js";
import { WebH5GameDomainAdapter } from "./webH5Adapter.js";
import { webH5ResourceSets } from "./webH5Providers.js";
import { WebH5WorkspaceDriver } from "./webH5Workspace.js";

export const webH5EngineModule: GameEngineModule = {
  engineId: "web_h5",
  toolId: "web-h5-runtime",
  name: "Web/H5 (Three.js & Canvas 2D)",
  adapterId: "game-web-h5",
  skillId: "game-web-h5",
  addonToolIds: ["chromium"],
  planTemplateIds: ["dag-web-h5-playable-game", "dag-cross-domain-3d-game-production"],
  notes:
    "Headless Chromium and FFmpeg provide visual playtest evidence. esbuild produces offline bundles.",
  createAdapter: ({ repoRoot, dataRoot }) => new WebH5GameDomainAdapter({ repoRoot, dataRoot }),
  createResourceSets: webH5ResourceSets,
  createWorkspaceDriver: (dataRoot) => new WebH5WorkspaceDriver(dataRoot),
};

export {
  runWebH5NodeTests,
  type WebH5NodeTestOptions,
  webH5ToolDriver,
} from "../../drivers/webH5Driver.js";
export { WebH5GameDomainAdapter } from "./webH5Adapter.js";
export {
  buildWebH5OfflineBundle,
  runWebH5Playtest,
  type WebH5OfflineBundleOptions,
  type WebH5PlaytestOptions,
  WebH5PlaytestParametersSchema,
} from "./webH5PlaytestDriver.js";
export { WEB_H5_RESOURCE_SET_IDS, webH5Capabilities, webH5ResourceSets } from "./webH5Providers.js";
export {
  auditWebH5OfflineBundle,
  auditWebH5PlatformCompat,
  validateWebH5PatchFiles,
  WEB_H5_PUBLISH_TARGETS,
  type WebH5CompatAuditOptions,
  type WebH5PublishTarget,
  type WebH5SourceFile,
  type WebH5SourceValidationOptions,
} from "./webH5Sandbox.js";
export {
  readWebH5Workspace,
  scaffoldWebH5Project,
  validateWebH5Workspace,
  WebH5AssetSchema,
  WebH5PatchSchema,
  type WebH5ProjectPatch,
  type WebH5ScaffoldOptions,
  type WebH5Workspace,
  WebH5WorkspaceDriver,
  WebH5WorkspaceSchema,
} from "./webH5Workspace.js";
