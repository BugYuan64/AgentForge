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
import { isToolDisabled } from "../../../../platform/config/runtimeContext.js";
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
import { registerGameDomainExtensions } from "../extensions.js";
import { GameDomainAdapter, type GodotProbeOptions } from "../gameAdapter.js";
import { resolveGameWorkspace } from "../gameWorkspace.js";
import {
  assertGameEnabled,
  loadGameRoleProvenance,
  recordGameRoleProvenance,
} from "../shared/gameService.js";
import { createAuthoringHandlers } from "./handlers/authoringHandlers.js";
import type {
  GameHandlerContext,
  GameHandlerFn,
  GameServerOptions,
  GameToolOutcome,
} from "./handlers/context.js";
import { createEnvAndSkillsHandlers } from "./handlers/envAndSkillsHandlers.js";
import { createIdeationAndPromptHandlers } from "./handlers/ideationAndPromptHandlers.js";
import { createVerifyAndExportHandlers } from "./handlers/verifyAndExportHandlers.js";
import { GAME_TOOL_DEFINITIONS } from "./schemas.js";

export type { GameServerOptions, GameToolOutcome };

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
                role === "game_designer"
                  ? "director"
                  : role === "game_playability_critic"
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
        pollAction: "godot_verify(check='role_job_status')",
        waitAction: "godot_verify(check='role_job_wait')",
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

  function loadGameResourceCardContext(probe?: ReturnType<GameDomainAdapter["probe"]>) {
    if (!fs.existsSync(rootConfigPath)) return undefined;
    const { config } = loadRootPluginRegistry(repoRoot, { hydrateContext: false });
    const probesByKey = new Map<string, ResourceCardProbeSummary>(
      (probe ?? makeAdapter().probe()).tools.map((tool) => [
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
    loadGameResourceCardContext,
    loadGameResourceCards,
    bypassOpt,
    ensureGameEnabled,
  };

  const handlers: Record<string, GameHandlerFn> = {
    ...createEnvAndSkillsHandlers(handlerContext),
    ...createIdeationAndPromptHandlers(handlerContext),
    ...createAuthoringHandlers(handlerContext),
    ...createVerifyAndExportHandlers(handlerContext),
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
    { name: "agentforge-game", version: "0.2.0" },
    {
      instructions:
        "Standalone Godot 4.x Game MCP (10 tools): lifecycle from ideation/prompt manifest, non-destructive scaffold, multi-asset import, sandbox-checked authoring, dual-track verify/slice gate, export presets, delivery report, and safe cleanup.",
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
