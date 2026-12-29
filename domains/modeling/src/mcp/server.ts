import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { resolvePlatformDataRoot } from "../../../../platform/config/dataRoot.js";
import {
  loadDomainSliceRegistry,
  loadExplicitDomainConfig,
  resolveRootPluginConfigPath,
} from "../../../../platform/config/registryKernel.js";
import { ProjectRootRegistry } from "../../../../platform/core/projectRoots.js";
import { PlatformStore } from "../../../../platform/core/store.js";
import {
  bindDomainToolsToMcpServer,
  type DomainToolSpec,
} from "../../../../platform/mcp/domainCliRunner.js";
import { PersistedWorkerJobManager } from "../../../../platform/roles/shared/asyncJobs.js";
import "../../../../resources/src/index.js";
import "../resourceSubscription.js";
import "../roleProfiles.js";
import { ModelingDomainAdapter } from "../modelingAdapter.js";
import { bootstrapModelingDomain } from "../shared/modelingService.js";
import { createAssetAndMaterialHandlers } from "./handlers/assetAndMaterialHandlers.js";
import {
  createModelingHandlerContext,
  type ModelingServerOptions,
  type ModelingToolHandler,
  type ModelingToolOutcome,
} from "./handlers/context.js";
import { createEnvAndCatalogHandlers } from "./handlers/envAndCatalogHandlers.js";
import { createIdeationAndPromptHandlers } from "./handlers/ideationAndPromptHandlers.js";
import { createInspectAndReviewHandlers } from "./handlers/inspectAndReviewHandlers.js";
import { createProjectHandlers } from "./handlers/projectHandlers.js";
import { createRenderAndAuthorHandlers } from "./handlers/renderAndAuthorHandlers.js";
import {
  MODELING_TOOL_DEFINITIONS,
  MODELING_TOOL_HELP,
  type ModelingToolHelpEntry,
} from "./schemas.js";

export type { ModelingServerOptions, ModelingToolHelpEntry, ModelingToolOutcome };
export { MODELING_TOOL_HELP };

export function createModelingHandlers(options: ModelingServerOptions) {
  const repoRoot = path.resolve(options.repoRoot);
  const dataRoot = resolvePlatformDataRoot({
    repoRoot,
    domain: "modeling",
    cliDataRoot: options.dataRoot,
  });
  const defaultFallbackConfigPath = path.resolve(
    repoRoot,
    "domains/modeling/modeling.plugins.json",
  );
  const explicitCustomConfigPath =
    options.configPath && path.resolve(options.configPath) !== defaultFallbackConfigPath
      ? path.resolve(options.configPath)
      : undefined;
  const configPath = explicitCustomConfigPath ?? defaultFallbackConfigPath;
  const rootConfigPath = resolveRootPluginConfigPath(repoRoot);
  const workerConfigPath = (() => {
    if (explicitCustomConfigPath) return explicitCustomConfigPath;
    return fs.existsSync(rootConfigPath) ? rootConfigPath : defaultFallbackConfigPath;
  })();
  const loadModelingRegistry = () => {
    if (explicitCustomConfigPath) {
      return loadExplicitDomainConfig({
        repoRoot,
        domain: "modeling",
        configPath: explicitCustomConfigPath,
        fallbackDomainConfigPath: defaultFallbackConfigPath,
      });
    }
    return loadDomainSliceRegistry({
      repoRoot,
      domain: "modeling",
      fallbackDomainConfigPath: defaultFallbackConfigPath,
    });
  };
  // Plan A: hydrate PlatformConfigContext and register modeling drivers/ideation rules on boot.
  try {
    loadModelingRegistry();
  } catch {
    // Allow isolated temp-dir tests without any registry file to still start cleanly.
  }
  bootstrapModelingDomain();
  const skillsRoots = [
    path.join(repoRoot, "host/skills"),
    path.join(repoRoot, "domains/modeling/skills/domain"),
    path.join(repoRoot, "domains/modeling/skills/styles"),
  ];
  fs.mkdirSync(dataRoot, { recursive: true });
  const store = new PlatformStore(dataRoot);
  const asyncJobManager = new PersistedWorkerJobManager(dataRoot);
  const projectRoots = new ProjectRootRegistry(dataRoot);
  const adapter = new ModelingDomainAdapter({ repoRoot, dataRoot });

  const handlerCtx = createModelingHandlerContext({
    repoRoot,
    dataRoot,
    defaultFallbackConfigPath,
    explicitCustomConfigPath,
    configPath,
    rootConfigPath,
    workerConfigPath,
    skillsRoots,
    store,
    asyncJobManager,
    projectRoots,
    adapter,
    loadModelingRegistry,
  });

  const handlers: Record<string, ModelingToolHandler> = {
    ...createEnvAndCatalogHandlers(handlerCtx),
    ...createIdeationAndPromptHandlers(handlerCtx),
    ...createAssetAndMaterialHandlers(handlerCtx),
    ...createInspectAndReviewHandlers(handlerCtx),
    ...createRenderAndAuthorHandlers(handlerCtx),
    ...createProjectHandlers(handlerCtx),
  };

  return {
    repoRoot,
    dataRoot,
    configPath,
    store,
    adapter,
    asyncJobManager,
    handlers,
    loadModelingResourceCards: handlerCtx.loadModelingResourceCards,
    close: () => store.close(),
  };
}

export function createModelingToolSpecs(
  ctx: ReturnType<typeof createModelingHandlers>,
): DomainToolSpec[] {
  return MODELING_TOOL_DEFINITIONS.map((definition) => ({
    ...definition,
    handler: ctx.handlers[definition.name]!,
  }));
}

export function createModelingMcpServer(options: ModelingServerOptions) {
  const ctx = createModelingHandlers(options);
  const server = new McpServer(
    { name: "agentforge-modeling", version: "0.1.0" },
    {
      instructions:
        "Standalone 3D Modeling MCP (Blender Cycles/bpy, internalized Sculta MCP, PBR materials, GLB verify, 3D prompt enrichment, ideation, and handoff bundles). Style-neutral by default.",
    },
  );

  const toolSpecs = createModelingToolSpecs(ctx);
  bindDomainToolsToMcpServer(server, toolSpecs);

  server.registerResource(
    "modeling-resource-cards",
    "videocreator://resource-cards",
    { mimeType: "application/json" },
    (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(
            { schemaVersion: 1, domain: "modeling", cards: ctx.loadModelingResourceCards() },
            null,
            2,
          ),
        },
      ],
    }),
  );
  server.registerResource(
    "modeling-skills",
    "videocreator://skills",
    { mimeType: "application/json" },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(
            (await ctx.handlers.modeling_catalog!({ action: "list_skills" })).data,
            null,
            2,
          ),
        },
      ],
    }),
  );
  server.registerResource(
    "modeling-presets",
    "videocreator://modeling-presets",
    { mimeType: "application/json" },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(
            (await ctx.handlers.modeling_catalog!({ action: "search" })).data,
            null,
            2,
          ),
        },
      ],
    }),
  );

  const originalClose = server.close.bind(server);
  server.close = async () => {
    try {
      await originalClose();
    } finally {
      ctx.close();
    }
  };

  return { server, ctx, toolSpecs };
}
