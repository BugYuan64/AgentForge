import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { resolvePlatformDataRoot } from "../../../../platform/config/dataRoot.js";
import { loadDomainSliceRegistry } from "../../../../platform/config/registryKernel.js";
import { isSkillDisabled } from "../../../../platform/config/runtimeContext.js";
import { PlatformStore } from "../../../../platform/core/store.js";
import "../../../../platform/drivers/chromiumDriver.js";
import "../../../../resources/src/index.js";
import {
  bindDomainToolsToMcpServer,
  type DomainToolSpec,
} from "../../../../platform/mcp/domainCliRunner.js";
import { PersistedWorkerJobManager } from "../../../../platform/roles/shared/asyncJobs.js";
import { buildRoleExecutionRoster } from "../../../../platform/roles/shared/slotConfig.js";
import { discoverDomainSkills } from "../../../../platform/skills/loader.js";
import { ImageDefaultsStore, ImageJobLedger } from "../imageJobLedger.js";
import { ImageWorkspace } from "../imageWorkspace.js";
import "../resourceSubscription.js";
import "../roleProfiles.js";
import {
  assetOutcome,
  configuredImageProviders,
  describeImageResource,
  enqueueAsyncImageRoleJob,
  getImageProposal,
  type ImageHandler,
  type ImageHandlerContext,
  type ImageServerOptions,
  type ImageToolOutcome,
  imageSource,
  inspectImageResources,
  loadImageProject,
  makeImageFailedRunVerifier,
  resolveReadyImageRoleExecutors,
  withImages,
} from "./handlers/context.js";
import { createEnvAndCatalogHandlers } from "./handlers/envAndCatalogHandlers.js";
import { createGenerateHandlers } from "./handlers/generateHandlers.js";
import { createIdeationPromptProjectHandlers } from "./handlers/ideationPromptProjectHandlers.js";
import { createQcEditAndHandoffHandlers } from "./handlers/qcEditAndHandoffHandlers.js";
import { descriptions, schemas } from "./schemas.js";

export type { ImageServerOptions, ImageToolOutcome };

export function createImageHandlers(options: ImageServerOptions) {
  const repoRoot = path.resolve(options.repoRoot);
  const dataRoot = resolvePlatformDataRoot({
    repoRoot,
    domain: "image",
    cliDataRoot: options.dataRoot,
  });
  const configPath = path.resolve(
    options.configPath ?? path.join(repoRoot, "domains/image/image.plugins.json"),
  );
  const registryOptions = {
    repoRoot,
    domain: "image",
    fallbackDomainConfigPath: configPath,
  } as const;
  const loadRegistry = () => loadDomainSliceRegistry({ ...registryOptions, hydrateContext: true });
  loadRegistry();

  const skillSearchRoots = [
    "host/skills",
    "domains/image/skills/domain",
    "domains/image/skills/styles",
  ];
  const skillsRoots = [...skillSearchRoots].reverse().map((root) => path.join(repoRoot, root));
  fs.mkdirSync(dataRoot, { recursive: true });
  const store = new PlatformStore(dataRoot);
  const workspace = new ImageWorkspace(dataRoot, repoRoot);
  const jobLedger = new ImageJobLedger();
  const roleJobManager = new PersistedWorkerJobManager(dataRoot);
  const defaultsStore = new ImageDefaultsStore(dataRoot);
  const inspectResources = () => inspectImageResources({ repoRoot, loadRegistry });

  const handlerCtx: ImageHandlerContext = {
    repoRoot,
    dataRoot,
    configPath,
    registryOptions,
    skillSearchRoots,
    skillsRoots,
    store,
    workspace,
    jobLedger,
    roleJobManager,
    defaultsStore,
    loadRegistry,
    activeSkills: () =>
      discoverDomainSkills(skillsRoots).filter((skill) => !isSkillDisabled(skill.id)),
    roster: () => buildRoleExecutionRoster({ repoRoot }),
    configuredImageProviders: (registry = loadRegistry()) => configuredImageProviders(registry),
    inspectImageResources: inspectResources,
    describeImageResource: (resourceId) =>
      describeImageResource({ repoRoot, loadRegistry }, resourceId),
    resolveReadyImageRoleExecutors: (role) =>
      resolveReadyImageRoleExecutors({ repoRoot, configPath }, role),
    makeImageFailedRunVerifier: (projectId, projectDir) =>
      makeImageFailedRunVerifier(roleJobManager, projectId, projectDir),
    enqueueAsyncImageRoleJob: (role, projectId, executorId, runner) =>
      enqueueAsyncImageRoleJob({ roleJobManager, workspace }, role, projectId, executorId, runner),
    loadProject: (args) => loadImageProject(workspace, repoRoot, args),
    imageSource: (projectId, assetId, imagePath) =>
      imageSource(workspace, projectId, assetId, imagePath),
    assetOutcome: (projectId, returnImage, asset, extra) =>
      assetOutcome(workspace, projectId, returnImage, asset, extra),
    withImages,
    imageProposal: (id) => getImageProposal(store, id),
  };

  const handlers: Record<keyof typeof schemas, ImageHandler> = {
    ...createEnvAndCatalogHandlers(handlerCtx),
    ...createIdeationPromptProjectHandlers(handlerCtx),
    ...createQcEditAndHandoffHandlers(handlerCtx),
    ...createGenerateHandlers(handlerCtx),
  };

  return {
    repoRoot,
    dataRoot,
    configPath,
    store,
    workspace,
    jobLedger,
    defaultsStore,
    inspectImageResources: inspectResources,
    handlers,
    close: () => store.close(),
  };
}

export function createImageToolSpecs(
  ctx: ReturnType<typeof createImageHandlers>,
): DomainToolSpec[] {
  return (Object.keys(schemas) as Array<keyof typeof schemas>).map((name) => ({
    name,
    description: descriptions[name],
    inputSchema: schemas[name],
    handler: ctx.handlers[name],
  }));
}

export function createImageMcpServer(options: ImageServerOptions) {
  const ctx = createImageHandlers(options);
  const server = new McpServer({ name: "agentforge-image", version: "0.1.0" });
  const toolSpecs = createImageToolSpecs(ctx);
  bindDomainToolsToMcpServer(server, toolSpecs);
  function registerResource(name: string, uri: string, load: () => Promise<ImageToolOutcome>) {
    server.registerResource(name, uri, { mimeType: "application/json" }, async (resourceUri) => ({
      contents: [
        {
          uri: resourceUri.href,
          mimeType: "application/json",
          text: JSON.stringify((await load()).data, null, 2),
        },
      ],
    }));
  }
  registerResource("image-skills", "videocreator://skills", () =>
    ctx.handlers.image_catalog({ action: "list_skills" }),
  );
  registerResource("image-capabilities", "videocreator://image-capabilities", () =>
    ctx.handlers.image_env({ action: "info" }),
  );
  registerResource("image-resource-cards", "videocreator://resource-cards", async () => ({
    data: { domain: "image", cards: (await ctx.inspectImageResources()).resourceCards },
  }));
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
