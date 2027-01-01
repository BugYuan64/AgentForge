import fs from "node:fs";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { resolvePlatformDataRoot } from "../../../../platform/config/dataRoot.js";
import {
  loadDomainSliceRegistry,
  loadExplicitDomainConfig,
  loadRootPluginRegistry,
  resolveRootPluginConfigPath,
} from "../../../../platform/config/registryKernel.js";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import { resolveContainedPlatformPath } from "../../../../platform/core/paths.js";
import {
  ProjectRootRegistry,
  resolveDomainOutputRoot,
} from "../../../../platform/core/projectRoots.js";
import { PlatformStore } from "../../../../platform/core/store.js";
import {
  bindDomainToolsToMcpServer,
  type DomainToolSpec,
} from "../../../../platform/mcp/domainCliRunner.js";
import {
  buildResourceCardsFromConfig,
  type ResourceCardProbeSummary,
} from "../../../../platform/resources/resourceCard.js";
import { createFailedRunVerifier, defaultBrainGatePort } from "../../../../platform/roles/index.js";
import {
  PersistedWorkerJobManager,
  summarizeAsyncRoleJob,
} from "../../../../platform/roles/shared/asyncJobs.js";
import "../../../../resources/src/index.js";
import "../drivers/index.js";
import "../resourceSubscription.js";
import "../roleProfiles.js";
import { probeWetPixelsBinary, WET_PIXELS_TOOL_ID } from "../drivers/wetPixelsDriver.js";
import { WebH5GameDomainAdapter } from "../engines/webH5/webH5Adapter.js";
import { readWebH5Workspace } from "../engines/webH5/webH5Workspace.js";
import { registerGameDomainExtensions } from "../extensions.js";
import { GameDomainAdapter, type GodotProbeOptions } from "../gameAdapter.js";
import { readGameWorkspace, resolveGameWorkspace } from "../gameWorkspace.js";
import {
  assertGameEnabled,
  loadGameRoleProvenance,
  readGameDesignManifest,
  recordGameRoleProvenance,
} from "../shared/gameService.js";
import { createAuthoringHandlers } from "./handlers/authoringHandlers.js";
import type {
  GameEngineId,
  GameHandlerContext,
  GameHandlerFn,
  GameServerOptions,
  GameToolOutcome,
} from "./handlers/context.js";
import { createEnvAndSkillsHandlers } from "./handlers/envAndSkillsHandlers.js";
import { createIdeationAndPromptHandlers } from "./handlers/ideationAndPromptHandlers.js";
import { createProjectHandlers } from "./handlers/projectHandlers.js";
import { createVerifyAndExportHandlers } from "./handlers/verifyAndExportHandlers.js";
import { GAME_TOOL_DEFINITIONS, LEGACY_GAME_TOOL_ALIASES } from "./schemas.js";

export type { GameServerOptions, GameToolOutcome };
export { LEGACY_GAME_TOOL_ALIASES };

function roleResultNeedsInput(result: unknown): boolean {
  if (Array.isArray(result)) return result.some(roleResultNeedsInput);
  if (!result || typeof result !== "object") return false;
  const { status, needsInput, results } = result as Record<string, unknown>;
  return (
    status === "needs_input" ||
    Boolean(needsInput) ||
    (Array.isArray(results) && results.some(roleResultNeedsInput))
  );
}

export function createGameHandlers(options: GameServerOptions) {
  registerGameDomainExtensions();
  const repoRoot = path.resolve(options.repoRoot);
  const dataRoot = resolvePlatformDataRoot({
    repoRoot,
    domain: "game",
    cliDataRoot: options.dataRoot,
  });
  const defaultFallbackConfigPath = path.resolve(repoRoot, "domains/game/game.plugins.json");
  const explicitCustomConfigPath =
    options.configPath && path.resolve(options.configPath) !== defaultFallbackConfigPath
      ? path.resolve(options.configPath)
      : undefined;
  const configPath = explicitCustomConfigPath ?? defaultFallbackConfigPath;
  const rootConfigPath = resolveRootPluginConfigPath(repoRoot);

  const loadGameRegistry = () => {
    if (explicitCustomConfigPath) {
      return loadExplicitDomainConfig({
        repoRoot,
        domain: "game",
        configPath: explicitCustomConfigPath,
        fallbackDomainConfigPath: defaultFallbackConfigPath,
      });
    }
    return loadDomainSliceRegistry({
      repoRoot,
      domain: "game",
      fallbackDomainConfigPath: defaultFallbackConfigPath,
    });
  };
  try {
    loadGameRegistry();
  } catch {
    // Allow isolated temp-dir tests without any registry file to start cleanly.
  }

  const skillsRoots = [
    path.join(repoRoot, "host/skills"),
    path.join(repoRoot, "domains/game/skills/domain"),
    path.join(repoRoot, "domains/game/skills/styles"),
  ];
  fs.mkdirSync(dataRoot, { recursive: true });
  const store = new PlatformStore(dataRoot);
  const roleJobManager = new PersistedWorkerJobManager(dataRoot);
  const projectRoots = new ProjectRootRegistry(dataRoot);

  const makeGameFailedRunVerifier = (projectId: string, gameDir?: string) =>
    createFailedRunVerifier({
      domain: "game",
      projectId,
      jobManager: roleJobManager,
      loadProvenance: () => (gameDir ? loadGameRoleProvenance(gameDir) : []),
    });

  const enqueueAsyncGameRoleJob: GameHandlerContext["enqueueAsyncGameRoleJob"] = (
    role,
    projectId,
    executorId,
    runner,
    workspaceRoot,
  ) => {
    const queued = roleJobManager.createJob({
      projectId,
      domain: "game",
      role,
      executorId: executorId ?? "auto",
    });
    const job = roleJobManager.startJob(queued, async (signal, updatePid, touchActivity) => {
      try {
        await yieldToEventLoop(undefined, { signal });
        const result = await runner({ jobId: queued.jobId, signal, updatePid, touchActivity });
        signal.throwIfAborted();
        return {
          status: roleResultNeedsInput(result) ? "needs_input" : "succeeded",
          outputMeta: { result },
        };
      } catch (err) {
        const gameDir = workspaceRoot ?? projectRoots.get(projectId);
        if (gameDir) {
          recordGameRoleProvenance(
            gameDir,
            defaultBrainGatePort.evaluateRoleDispatchGate({
              projectId,
              role:
                role === "game_designer" ||
                role === "game_concept_designer" ||
                role === "game_systems_architect"
                  ? "director"
                  : role === "game_playability_critic" || role === "game_asset_lookdev_critic"
                    ? "visual_reviewer"
                    : "worker",
              roleInstance: role,
              action: `game_async(${role})`,
              roleEnabled: true,
              readyExecutorIds: [],
              usedPlatformRole: true,
              outcome: signal.aborted ? "cancelled" : "failed",
              runId: queued.jobId,
            }).provenance,
          );
        }
        return { status: "failed", error: err instanceof Error ? err.message : String(err) };
      }
    });
    return {
      data: {
        async: true,
        job: summarizeAsyncRoleJob(job),
        pollAction: "game_verify(check='role_job_status')",
        waitAction: "game_verify(check='role_job_wait')",
      },
    };
  };

  const resolveGodotProjectRoot = (
    toolName: string,
    projectId: string,
    workspaceId: string,
    args: Record<string, unknown>,
    registerIfExplicit = false,
  ): string => {
    const resolved = resolveDomainOutputRoot({
      dataRoot,
      repoRoot,
      toolName,
      projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
      registeredProjectDir: projectRoots.get(projectId),
    });
    if (resolved.projectDir) {
      if (registerIfExplicit || !projectRoots.get(projectId)) {
        projectRoots.set(projectId, resolved.projectDir);
      }
      return workspaceId === "main"
        ? resolved.projectDir
        : resolveContainedPlatformPath(path.join(resolved.projectDir, "workspaces"), workspaceId);
    }
    return resolveGameWorkspace(dataRoot, projectId, workspaceId);
  };

  const effectiveProbeOptions = (): GodotProbeOptions => {
    if (options.probeOptions) return options.probeOptions;
    if (!explicitCustomConfigPath && !fs.existsSync(rootConfigPath) && !fs.existsSync(configPath)) {
      return {};
    }
    const { config } = loadGameRegistry();
    const godotSlot = config.pools.gameTools?.find((t) => t.id === "godot");
    const templatesSlot = config.pools.gameTools?.find((t) => t.id === "godot-export-templates");
    return {
      ...(godotSlot?.enabled && godotSlot.command ? { godotCommand: godotSlot.command } : {}),
      ...(templatesSlot?.enabled && templatesSlot.command
        ? { exportTemplatesDir: templatesSlot.command }
        : {}),
    };
  };

  const makeAdapter = () =>
    new GameDomainAdapter({
      repoRoot,
      dataRoot,
      probeOptions:
        explicitCustomConfigPath || fs.existsSync(rootConfigPath) || fs.existsSync(configPath)
          ? effectiveProbeOptions()
          : options.probeOptions,
    });

  const makeWebH5Adapter = () => new WebH5GameDomainAdapter({ repoRoot, dataRoot });

  function loadGameResourceCardContext(probe?: ReturnType<GameDomainAdapter["probe"]>) {
    if (!fs.existsSync(rootConfigPath)) return undefined;
    const { config } = loadRootPluginRegistry(repoRoot, { hydrateContext: false });
    const webH5Probe = makeWebH5Adapter().probe();
    const wetPixelsSlot = config.gameTools?.find((t) => t.id === WET_PIXELS_TOOL_ID);
    const wetPixelsProbe = probeWetPixelsBinary({
      configuredCommand: wetPixelsSlot?.command,
    });
    const probesByKey = new Map<string, ResourceCardProbeSummary>(
      [
        ...(probe ?? makeAdapter().probe()).tools,
        ...webH5Probe.tools,
        {
          toolId: WET_PIXELS_TOOL_ID,
          available: wetPixelsProbe.available,
          resolvedPath: wetPixelsProbe.resolvedPath,
          detail: wetPixelsProbe.detail,
        },
      ].map((tool) => [
        tool.toolId,
        {
          available: tool.available,
          status: tool.available ? "ready" : isToolDisabled(tool.toolId) ? "disabled" : "blocked",
          resolvedPath: tool.resolvedPath?.slice(0, 500),
          detail: tool.detail.slice(0, 400),
        },
      ]),
    );
    return { config, probesByKey };
  }

  function loadGameResourceCards(probe?: ReturnType<GameDomainAdapter["probe"]>) {
    const context = loadGameResourceCardContext(probe);
    if (!context) return [];
    return buildResourceCardsFromConfig(context.config, {
      domain: "game",
      includeExecutors: false,
      probesByKey: context.probesByKey,
    });
  }

  const bypassOpt = () => Boolean(options.probeOptions?.godotCommand);
  const ensureGameEnabled = () => {
    if (explicitCustomConfigPath) loadGameRegistry();
    assertGameEnabled(bypassOpt());
  };

  const ensureEngineEnabled = (engineId: GameEngineId) => {
    if (explicitCustomConfigPath) loadGameRegistry();
    if (engineId === "web_h5") {
      if (isToolDisabled("web-h5-runtime")) {
        throw new ResourceDisabledError("gameTools", "web-h5-runtime");
      }
      return;
    }
    assertGameEnabled(bypassOpt());
  };

  const detectWorkspaceEngine = (projectRoot: string, explicitEngineId?: unknown): GameEngineId => {
    if (explicitEngineId === "web_h5" || explicitEngineId === "godot4") {
      return explicitEngineId;
    }
    if (fs.existsSync(projectRoot)) {
      if (readWebH5Workspace(projectRoot)) return "web_h5";
      if (readGameWorkspace(projectRoot)) return "godot4";
      const manifest = readGameDesignManifest(projectRoot);
      if (manifest?.engineId === "web_h5" || manifest?.engineId === "godot4") {
        return manifest.engineId;
      }
    }
    if (!isToolDisabled("godot") || bypassOpt()) return "godot4";
    if (!isToolDisabled("web-h5-runtime")) return "web_h5";
    return "godot4";
  };

  const handlerContext: GameHandlerContext = {
    options,
    repoRoot,
    dataRoot,
    configPath,
    defaultFallbackConfigPath,
    explicitCustomConfigPath,
    rootConfigPath,
    skillsRoots,
    store,
    roleJobManager,
    projectRoots,
    loadGameRegistry,
    makeGameFailedRunVerifier,
    enqueueAsyncGameRoleJob,
    resolveGodotProjectRoot,
    effectiveProbeOptions,
    makeAdapter,
    makeWebH5Adapter,
    loadGameResourceCardContext,
    loadGameResourceCards,
    bypassOpt,
    ensureGameEnabled,
    ensureEngineEnabled,
    detectWorkspaceEngine,
  };

  const canonicalHandlers: Record<string, GameHandlerFn> = {
    ...createEnvAndSkillsHandlers(handlerContext),
    ...createProjectHandlers(handlerContext),
    ...createIdeationAndPromptHandlers(handlerContext),
    ...createAuthoringHandlers(handlerContext),
    ...createVerifyAndExportHandlers(handlerContext),
  };

  const handlers: Record<string, GameHandlerFn> = {
    ...canonicalHandlers,
    // Transparent legacy godot_* handler aliases for in-process callers.
    godot_scaffold: (args) => canonicalHandlers.game_scaffold!({ engineId: "godot4", ...args }),
    godot_author: (args) => canonicalHandlers.game_author!(args),
    godot_import_asset: (args) => canonicalHandlers.game_import_asset!(args),
    godot_verify: (args) => canonicalHandlers.game_verify!(args),
    godot_export: (args) => canonicalHandlers.game_export!(args),
  };

  return {
    repoRoot,
    dataRoot,
    configPath,
    store,
    handlers,
    loadGameResourceCards,
    close: () => store.close(),
  };
}

export function createGameToolSpecs(ctx: ReturnType<typeof createGameHandlers>): DomainToolSpec[] {
  return GAME_TOOL_DEFINITIONS.map((definition) => ({
    ...definition,
    handler: ctx.handlers[definition.name]!,
  }));
}

export function createGameMcpServer(options: GameServerOptions) {
  const ctx = createGameHandlers(options);
  const server = new McpServer(
    { name: "agentforge-game", version: "0.3.0" },
    {
      instructions:
        "Standalone multi-engine Game MCP (11 tools; Godot 4.x & Web/H5): ideation/prompt manifest, project status, non-destructive scaffold, multi-asset import, sandbox-checked authoring/workers, dual-track playtest/capture/7-axis review/slice gate, export bundles/presets, delivery report, and safe cleanup.",
    },
  );

  const toolSpecs = createGameToolSpecs(ctx);
  bindDomainToolsToMcpServer(server, toolSpecs);

  server.registerResource(
    "game-resource-cards",
    "videocreator://resource-cards",
    { mimeType: "application/json" },
    (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(
            { schemaVersion: 1, domain: "game", cards: ctx.loadGameResourceCards() },
            null,
            2,
          ),
        },
      ],
    }),
  );
  server.registerResource(
    "game-skills",
    "videocreator://skills",
    { mimeType: "application/json" },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify((await ctx.handlers.game_skills!({ action: "list" })).data, null, 2),
        },
      ],
    }),
  );
  server.registerResource(
    "game-capabilities",
    "videocreator://game-capabilities",
    { mimeType: "application/json" },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify((await ctx.handlers.game_env!({ action: "info" })).data, null, 2),
        },
      ],
    }),
  );
  server.registerResource(
    "game-presets",
    "videocreator://game-presets",
    { mimeType: "application/json" },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(
            (await ctx.handlers.game_skills!({ action: "list_presets" })).data,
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
