import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import {
  ResourceDisabledError,
  ResourceFallbackExhaustedError,
} from "../../../../platform/config/runtimeContext.js";
import { PlatformStore } from "../../../../platform/core/store.js";
import { buildMcpErrorResult } from "../../../../platform/mcp/errorEnvelope.js";
import { PersistedWorkerJobManager } from "../../../../platform/workers/index.js";
import "../drivers/index.js";
import "../../../../resources/src/index.js";
import "../resourceSubscription.js";
import "../roleProfiles.js";
import { listAvailableTtsVoices } from "../shared/audio.js";
import { ResourceEnableApprovalError } from "../shared/contracts/index.js";
import { computeDirectoryHash } from "../shared/hash.js";
import { loadOrCreatePluginRegistry, toOptionalAgentsConfig } from "../shared/pluginRegistry.js";
import { presetInventory } from "../shared/presetCatalog.js";
import { readResourceLibraryCatalog } from "../shared/resourceLibrary.js";
import { VideoWorkspace } from "../shared/workspace.js";
import { QcVerifier } from "../video-code/qc.js";
import { VideoRenderer } from "../video-code/renderer.js";
import { ReportBuilder } from "../video-code/report.js";
import { VideoDomainAdapter } from "../video-code/videoAdapter.js";
import { VideoDiffusionDomainAdapter } from "../video-diffusion/videoDiffusionAdapter.js";
import { PipelineOrchestrator } from "../workers/orchestrator.js";
import {
  createPromptGateEvaluator,
  type MediaHandlerContext,
  type MediaServerOptions,
  type MediaToolOutcome,
  summarizeLegacyRegistry,
} from "./handlers/context.js";
import { createEnvAndCatalogHandlers } from "./handlers/envAndCatalogHandlers.js";
import { createMediaProduceHandler } from "./handlers/produceHandlers.js";
import { createProjectAndIdeationHandlers } from "./handlers/projectAndIdeationHandlers.js";
import { createPromptHandlers } from "./handlers/promptHandlers.js";
import { createRenderAndQcHandlers } from "./handlers/renderAndQcHandlers.js";
import { createTimelineHandlers } from "./handlers/timelineHandlers.js";
import { createVisualAndCaptureHandlers } from "./handlers/visualAndCaptureHandlers.js";
import { createWorkerAndHandoffHandlers } from "./handlers/workerAndHandoffHandlers.js";
import { registerMediaTools } from "./schemas.js";

export type { MediaServerOptions, MediaToolOutcome };

export function createMediaHandlers(options: MediaServerOptions) {
  const repoRoot = path.resolve(options.repoRoot);
  const dataRoot = path.resolve(options.dataRoot ?? path.join(repoRoot, "domains/video/.local"));
  const configPath = path.resolve(
    options.configPath ?? path.join(repoRoot, "domains/video/video.plugins.json"),
  );
  const skillsRoots = [
    path.join(repoRoot, "domains/video/skills/domain"),
    path.join(repoRoot, "domains/video/skills/styles"),
    path.join(repoRoot, "host/skills"),
  ];
  fs.mkdirSync(dataRoot, { recursive: true });

  const serverVersion = "0.4.0";
  const startedAt = new Date().toISOString();
  const computeSourceFingerprint = () => {
    const roots = ["platform", "domains/video/src", "gateway/src"]
      .map((dir) => path.join(repoRoot, dir))
      .filter((dir) => fs.existsSync(dir));
    if (roots.length === 0) return "unavailable";
    return roots.map((dir) => `${path.basename(dir)}:${computeDirectoryHash(dir)}`).join("|");
  };
  const startSourceFingerprint = computeSourceFingerprint();

  const store = new PlatformStore(dataRoot);
  const workspace = new VideoWorkspace(dataRoot, { repoRoot });
  // Kept alive across calls inside this domain MCP process so Remotion bundles stay warm!
  const renderer = new VideoRenderer(workspace, { repoRoot });
  const qcVerifier = new QcVerifier(workspace);
  const reportBuilder = new ReportBuilder(workspace);
  const readLegacySnapshot = (skipProbes = true) =>
    loadOrCreatePluginRegistry(repoRoot, options.legacyPluginsConfigPath, { skipProbes });
  const readLegacyConfig = () => readLegacySnapshot(true).config;
  // Plan A: hydrate PlatformConfigContext at boot so Option B enabled=false gates apply on the very first tool call.
  try {
    readLegacySnapshot(true);
  } catch {
    // Allow isolated temp-dir tests without a registry file to start cleanly.
  }

  const jobManager = new PersistedWorkerJobManager(dataRoot);
  let cachedOrchestrator: PipelineOrchestrator | undefined;
  const requireOrchestrator = (): PipelineOrchestrator => {
    const legacy = readLegacyConfig();
    const optionalAgents = toOptionalAgentsConfig(legacy);
    if (!optionalAgents) {
      throw new Error(
        "Optional worker orchestration is disabled (workers.enabled=false). Enable workers in plugins before dispatching worker jobs.",
      );
    }
    if (!cachedOrchestrator) {
      cachedOrchestrator = new PipelineOrchestrator({
        workspace,
        renderer,
        qcVerifier,
        reportBuilder,
        repoRoot,
        config: optionalAgents,
        pluginRegistry: legacy,
      });
    }
    return cachedOrchestrator;
  };

  const videoAdapter = new VideoDomainAdapter({
    repoRoot,
    dataRoot,
    videoWorkspace: workspace,
    renderer,
    qcVerifier,
    getPluginRegistryConfig: readLegacyConfig,
  });
  const diffusionAdapter = new VideoDiffusionDomainAdapter({
    repoRoot,
    dataRoot,
    getPluginRegistryConfig: readLegacyConfig,
  });
  const activeDiffusionControllers = new Map<string, AbortController>();

  const handlerCtx: MediaHandlerContext = {
    options,
    repoRoot,
    dataRoot,
    configPath,
    skillsRoots,
    serverVersion,
    startedAt,
    startSourceFingerprint,
    computeSourceFingerprint,
    store,
    workspace,
    renderer,
    qcVerifier,
    reportBuilder,
    jobManager,
    videoAdapter,
    diffusionAdapter,
    activeDiffusionControllers,
    readLegacySnapshot,
    readLegacyConfig,
    requireOrchestrator,
    getCachedOrchestrator: () => cachedOrchestrator,
    resetCachedOrchestrator: () => {
      cachedOrchestrator = undefined;
    },
    evaluateProjectPromptGate: createPromptGateEvaluator(workspace),
    summarizeLegacyRegistry,
  };

  const handlers: Record<string, (args: Record<string, unknown>) => Promise<MediaToolOutcome>> = {
    ...createEnvAndCatalogHandlers(handlerCtx),
    ...createProjectAndIdeationHandlers(handlerCtx),
    ...createPromptHandlers(handlerCtx),
    ...createTimelineHandlers(handlerCtx),
    ...createVisualAndCaptureHandlers(handlerCtx),
    media_produce: createMediaProduceHandler({
      repoRoot,
      dataRoot,
      workspace,
      store,
      videoAdapter,
      diffusionAdapter,
      readLegacyConfig,
      activeDiffusionControllers,
    }),
    ...createRenderAndQcHandlers(handlerCtx),
    ...createWorkerAndHandoffHandlers(handlerCtx),
  };

  return {
    repoRoot,
    dataRoot,
    configPath,
    store,
    workspace,
    renderer,
    qcVerifier,
    reportBuilder,
    readLegacySnapshot,
    readLegacyConfig,
    handlers,
    close: () => store.close(),
  };
}

function toCallToolResult(outcome: MediaToolOutcome): CallToolResult {
  const content: CallToolResult["content"] = [
    { type: "text", text: JSON.stringify(outcome.data, null, 2) },
  ];
  for (const img of outcome.inlineImages ?? []) {
    if (fs.existsSync(img.path)) {
      content.push({
        type: "image",
        data: fs.readFileSync(img.path).toString("base64"),
        mimeType: img.mimeType ?? "image/png",
      });
    }
  }
  return { content };
}

export function createMediaMcpServer(options: MediaServerOptions) {
  const ctx = createMediaHandlers(options);
  const server = new McpServer(
    { name: "agentforge-media", version: "0.4.0" },
    {
      instructions:
        "Standalone Media Studio MCP (Image + Video-Code + Video-Diffusion, 15 consolidated low-token tools). Read skills via media_catalog(read_skill), pass user's absolute projectDir on media_project(create), verify final renders with qc_and_report(verify_qc), and reclaim caches via media_project(cleanup).",
    },
  );

  const mediaResources: Record<string, () => unknown> = {
    skills: () => {
      const snapshot = ctx.readLegacySnapshot(false);
      const probeById = new Map(
        snapshot.probes.filter((p) => p.category === "skills").map((p) => [p.id, p]),
      );
      return {
        schemaVersion: 1,
        skills: snapshot.config.skills.map((skill) => ({
          id: skill.id,
          name: skill.name,
          enabled: skill.enabled,
          available: probeById.get(skill.id)?.available ?? false,
          source: skill.source,
          tags: skill.tags,
          description: skill.description,
        })),
      };
    },
    "asset-packs": () => {
      const snapshot = ctx.readLegacySnapshot(false);
      const probeById = new Map(
        snapshot.probes.filter((p) => p.category === "assetPacks").map((p) => [p.id, p]),
      );
      return {
        schemaVersion: 1,
        assetPacks: snapshot.config.assetPacks.map((pack) => ({
          ...pack,
          probe: probeById.get(pack.id),
        })),
        inventory: presetInventory(ctx.repoRoot, { assetPacks: snapshot.config.assetPacks }),
      };
    },
    "resource-library": () =>
      readResourceLibraryCatalog(ctx.repoRoot, ctx.readLegacyConfig().assetPacks),
    "tts-voices": () => listAvailableTtsVoices(ctx.readLegacyConfig()),
  };
  for (const [name, loadData] of Object.entries(mediaResources)) {
    server.registerResource(
      name,
      `videocreator://${name}`,
      { mimeType: "application/json" },
      (requestedUri) => ({
        contents: [
          {
            uri: requestedUri.href,
            mimeType: "application/json",
            text: JSON.stringify(loadData(), null, 2),
          },
        ],
      }),
    );
  }

  const register = <S extends z.ZodRawShape>(
    name: string,
    description: string,
    schema: z.ZodObject<S>,
  ) => {
    server.registerTool(name, { description, inputSchema: schema }, async (args) => {
      try {
        const handler = ctx.handlers[name];
        if (!handler) throw new Error(`Unknown tool '${name}'`);
        return toCallToolResult(await handler(args as Record<string, unknown>));
      } catch (error) {
        if (
          error instanceof ResourceEnableApprovalError ||
          error instanceof ResourceDisabledError ||
          error instanceof ResourceFallbackExhaustedError
        ) {
          return buildMcpErrorResult(error, name);
        }
        return buildMcpErrorResult(error, name);
      }
    });
  };

  registerMediaTools(register);

  const originalClose = server.close.bind(server);
  server.close = async () => {
    try {
      await originalClose();
    } finally {
      ctx.close();
    }
  };

  return { server, ctx };
}
