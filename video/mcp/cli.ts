import { Console } from "node:console";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { EntityIdSchema } from "../../platform/contracts/index.js";
import { PlatformStore } from "../../platform/core/store.js";
import { PlatformToolSetSchema, type TaskScopeContext } from "../../platform/mcp/index.js";
import { AgentRoleSchema, ProjectIdSchema, ShotIdSchema } from "../contracts/index.js";
import { loadProjectEnv } from "../core/envLoader.js";
import { defaultDataRoot } from "../core/paths.js";
import { loadOrCreatePluginRegistry, toOptionalAgentsConfig } from "../core/pluginRegistry.js";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      role: { type: "string", default: "external_brain" },
      toolset: { type: "string", default: "full" },
      project: { type: "string" },
      shot: { type: "string" },
      plan: { type: "string" },
      task: { type: "string" },
      attempt: { type: "string" },
      "staging-dir": { type: "string" },
      "data-root": { type: "string" },
      "plugins-config": { type: "string" },
    },
  });
  const role = AgentRoleSchema.parse(values.role);
  const toolset = PlatformToolSetSchema.parse(role === "task_worker" ? "worker" : values.toolset);
  const boundProjectId = ProjectIdSchema.optional().parse(values.project);
  const boundShotId = ShotIdSchema.optional().parse(values.shot);
  const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
  loadProjectEnv(repoRoot);
  const dataRoot = path.resolve(values["data-root"] ?? defaultDataRoot(repoRoot));
  const pluginsConfigPath = values["plugins-config"];

  let taskScope: TaskScopeContext | undefined;
  if (role === "task_worker" || toolset === "worker") {
    const planId = EntityIdSchema.parse(values.plan);
    const taskId = EntityIdSchema.parse(values.task);
    const attemptId = EntityIdSchema.parse(values.attempt);
    const platformStore = new PlatformStore(dataRoot);
    try {
      const task = platformStore.getTask(planId, taskId);
      const attempt = platformStore.getAttempt(attemptId);
      if (!task || !attempt || attempt.planId !== planId || attempt.taskId !== taskId) {
        throw new Error(
          `Invalid task worker scope for plan '${planId}', task '${taskId}', attempt '${attemptId}'`,
        );
      }
      if (boundProjectId && boundProjectId !== task.projectId) {
        throw new Error(`Task '${taskId}' does not belong to project '${boundProjectId}'`);
      }
      const allowedInputArtifactIds = [
        ...new Set([
          ...Object.keys(attempt.inputHashes),
          ...task.inputArtifacts.map((ref) => ref.artifactId),
        ]),
      ];
      taskScope = {
        projectId: task.projectId,
        planId,
        taskId,
        attemptId,
        capabilities: [task.capability],
        allowedInputArtifactIds,
        stagingDir: path.resolve(values["staging-dir"] ?? attempt.stagingDir),
      };
    } finally {
      platformStore.close();
    }
  }

  // Keep console output from rendering dependencies off the JSON-RPC stream.
  globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });
  const { createVideoMcpServer } = await import("./server.js");
  const { detectLocalAgents } = await import("../orchestration/discovery.js");
  const { PipelineOrchestrator } = await import("../orchestration/orchestrator.js");
  const { ControlPlaneStore } = await import("../server/store.js");
  const { rerunTrackedShot, runTrackedPipeline } = await import("../orchestration/trackedRuns.js");

  const store = new ControlPlaneStore(dataRoot);

  const requireOptionalWorkers = () => {
    const snapshot = loadOrCreatePluginRegistry(repoRoot, pluginsConfigPath);
    const optionalAgents = toOptionalAgentsConfig(snapshot.config);
    if (!optionalAgents) {
      throw new Error(
        "Optional worker orchestration is disabled in videocreator.plugins.json (workers.enabled=false). Drive shots directly via MCP or enable workers in Plugins.",
      );
    }
    return new PipelineOrchestrator({
      workspace: created.workspace,
      renderer: created.renderer,
      qcVerifier: created.qcVerifier,
      reportBuilder: created.reportBuilder,
      repoRoot,
      config: optionalAgents,
      pluginRegistry: snapshot.config,
    });
  };

  const created = createVideoMcpServer({
    role,
    toolset,
    taskScope,
    dataRoot,
    repoRoot,
    pluginsConfigPath,
    boundProjectId,
    boundShotId,
    handlers: {
      detectAgents: () => {
        // agy starts its own configured MCP servers, including VideoCreator. Only an
        // explicit discovery request may launch it, never a server's registry load.
        const snapshot = loadOrCreatePluginRegistry(repoRoot, pluginsConfigPath, {
          probeAgy: true,
        });
        return {
          detected: detectLocalAgents(),
          configPath: snapshot.configPath,
          plugins: snapshot.config,
          probes: snapshot.probes,
          workerRuntimes: snapshot.workerRuntimes,
          modelRoutingAdvisory: snapshot.modelRoutingAdvisory,
        };
      },
      dispatchWorker: async (input) => {
        const orchestrator = requireOptionalWorkers();
        return orchestrator.dispatchWorker({
          ...input,
          triggeredBy: "external_brain",
        });
      },
      dispatchWorkers: async (input) => {
        const orchestrator = requireOptionalWorkers();
        return orchestrator.dispatchWorkers({
          ...input,
          triggeredBy: "external_brain",
        });
      },
      dispatchPipeline: async ({
        projectId,
        brief,
        triggeredBy,
        orchestration,
        skipDirector,
        skipRender,
        renderScale,
      }) => {
        const orchestrator = requireOptionalWorkers();
        return runTrackedPipeline(orchestrator, store, {
          projectId,
          brief,
          triggeredBy,
          orchestration,
          skipDirector,
          skipRender,
          renderScale,
        });
      },
      rerunShot: async ({ projectId, shotId, instruction, override, skipRender, renderScale }) => {
        const orchestrator = requireOptionalWorkers();
        return rerunTrackedShot(orchestrator, store, {
          projectId,
          shotId,
          instruction,
          override,
          skipRender,
          renderScale,
          triggeredBy: "external_brain",
        });
      },
      getRunStatus: (runId) => {
        const run = store.getRun(runId);
        if (!run) throw new Error(`Unknown run '${runId}'`);
        return run;
      },
    },
  });

  const cleanup = () => {
    void created.platform.close().catch(() => undefined);
    try {
      store.close();
    } catch {
      // ignore close errors on shutdown
    }
  };
  process.once("SIGINT", cleanup);
  process.once("SIGTERM", cleanup);

  await created.server.connect(new StdioServerTransport());
  console.error(
    `VideoCreator Headless Video MCP started as ${role} with ${created.registeredTools.length} tools. Data root is ${dataRoot}.`,
  );
}

main().catch((error: unknown) => {
  console.error(
    "VideoCreator Video MCP failed to start.",
    error instanceof Error ? error.message : String(error),
  );
  process.exitCode = 1;
});
