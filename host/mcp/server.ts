import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createDefaultPlatformRuntime } from "../../adapters/index.js";
import {
  type PlatformToolSet,
  PlatformToolSetSchema,
  registerPlatformControlTools,
  registerPlatformWorkerTools,
} from "../../platform/mcp/index.js";
import { AgentRoleSchema, ProjectIdSchema, ShotIdSchema } from "../../video/contracts/index.js";
import { computeDirectoryHash } from "../../video/core/hash.js";
import { loadOrCreatePluginRegistry } from "../../video/core/pluginRegistry.js";
import { QcVerifier } from "../../video/core/qc.js";
import { VideoRenderer } from "../../video/core/renderer.js";
import { ReportBuilder } from "../../video/core/report.js";
import { VideoWorkspace } from "../../video/core/workspace.js";
import {
  type McpScopeContext,
  type McpToolName,
  ScopeViolationError,
} from "../../video/mcp/policy.js";
import { registerAuthoringTools } from "./authoringTools.js";
import { registerCatalogTools } from "./catalogTools.js";
import {
  createHostMcpContext,
  VIDEO_CREATOR_MCP_INSTRUCTIONS,
  type VideoMcpServerOptions,
} from "./context.js";
import { registerProjectTools } from "./projectTools.js";
import { registerRenderAndReviewTools } from "./renderAndReviewTools.js";
import { registerHostResources } from "./resources.js";
import { registerResourceTools } from "./resourceTools.js";
import { registerWorkerDispatchTools } from "./workerDispatchTools.js";

export {
  summarizePluginRegistry,
  VIDEO_CREATOR_MCP_INSTRUCTIONS,
  type VideoMcpServerOptions,
  type WorkerRunInput,
  type WorkerRunTaskInput,
} from "./context.js";

export function createVideoMcpServer(options: VideoMcpServerOptions) {
  const ctx: McpScopeContext = {
    role: AgentRoleSchema.parse(options.role),
    boundProjectId: ProjectIdSchema.optional().parse(options.boundProjectId),
    boundShotId: ShotIdSchema.optional().parse(options.boundShotId),
  };
  const { role, boundProjectId, boundShotId } = ctx;
  const effectiveToolset: PlatformToolSet =
    role === "task_worker" ? "worker" : PlatformToolSetSchema.parse(options.toolset ?? "full");
  const { dataRoot, repoRoot, pluginsConfigPath, handlers } = options;
  const workspace = new VideoWorkspace(dataRoot);
  const renderer = new VideoRenderer(workspace, { repoRoot });
  const qcVerifier = new QcVerifier(workspace);
  const reportBuilder = new ReportBuilder(workspace);
  const platform = createDefaultPlatformRuntime({
    repoRoot,
    dataRoot,
    videoWorkspace: workspace,
    renderer,
    qcVerifier,
    getPluginRegistryConfig: () =>
      loadOrCreatePluginRegistry(repoRoot, pluginsConfigPath, { skipProbes: true }).config,
  });
  const serverVersion = "0.3.0";
  const startedAt = new Date().toISOString();
  const computeSourceFingerprint = () => {
    const roots = ["host", "video", "platform", "adapters"]
      .map((dir) => path.join(repoRoot, dir))
      .filter((dir) => fs.existsSync(dir));
    if (roots.length === 0) return "unavailable";
    return roots.map((dir) => `${path.basename(dir)}:${computeDirectoryHash(dir)}`).join("|");
  };
  const startSourceFingerprint = computeSourceFingerprint();
  const server = new McpServer(
    { name: "videocreator", version: serverVersion },
    { instructions: VIDEO_CREATOR_MCP_INSTRUCTIONS },
  );
  const originalServerClose = server.close.bind(server);
  server.close = async () => {
    try {
      await originalServerClose();
    } finally {
      await platform.close();
    }
  };
  const registeredTools: McpToolName[] = [];
  const runtime = {
    server,
    registeredTools,
    workspace,
    renderer,
    qcVerifier,
    reportBuilder,
    platform,
  };

  if (effectiveToolset === "worker" || role === "task_worker") {
    if (!options.taskScope) {
      void platform.close();
      throw new ScopeViolationError(
        "Task-scoped worker sessions require a verified taskScope (--plan, --task, --attempt, --staging-dir).",
      );
    }
    registerPlatformWorkerTools(server, platform, options.taskScope, {
      onToolRegistered: (name) => registeredTools.push(name),
    });
    return runtime;
  }

  const host = createHostMcpContext({
    ...runtime,
    role,
    effectiveToolset,
    ctx,
    boundProjectId,
    boundShotId,
    dataRoot,
    repoRoot,
    pluginsConfigPath,
    handlers,
    serverVersion,
    startedAt,
    startSourceFingerprint,
    computeSourceFingerprint,
  });
  registerCatalogTools(host);
  registerProjectTools(host);
  registerResourceTools(host);
  registerAuthoringTools(host);
  registerRenderAndReviewTools(host);
  registerWorkerDispatchTools(host);
  host.registerDirectTools();

  if (
    role === "external_brain" &&
    (effectiveToolset === "full" || effectiveToolset === "control")
  ) {
    registerPlatformControlTools(server, platform, {
      registerResources: true,
      onToolRegistered: (name) => registeredTools.push(name),
    });
  }

  registerHostResources(host);
  return runtime;
}
