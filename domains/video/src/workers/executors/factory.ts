import fs from "node:fs";
import path from "node:path";
import {
  defaultRoleExecutorRegistry,
  type RoleExecutorRegistry,
  runRoleExecutor,
} from "../../../../../platform/executors/index.js";
import type {
  AgentsConfig,
  ExecutorDefinition,
  RoleBinding,
  WorkerRole,
} from "../../shared/contracts/index.js";
import { AgentsConfigError, validateAgentsConfig } from "../discovery.js";
import {
  BuiltinApiExecutor,
  buildRolePrompt,
  DeterministicLocalExecutor,
  executionFailure,
  parseRoleOutput,
} from "./apiAdapter.js";
import {
  AgyCliAdapter,
  buildWorkerMcpSpecs,
  ClaudeCodeCliAdapter,
  CodexCliAdapter,
  collectWorkerAttachments,
  readRoleOutputFromDisk,
} from "./cliAdapters.js";
import type { IRoleExecutor, RoleExecutionRequest, RoleExecutionResult } from "./types.js";

class PluginBackedRoleExecutor implements IRoleExecutor {
  readonly id: string;
  readonly kind: ExecutorDefinition["kind"];
  readonly supportsMultimodal: boolean;

  constructor(
    id: string,
    private readonly definition: ExecutorDefinition,
    private readonly executorRegistry: RoleExecutorRegistry = defaultRoleExecutorRegistry,
  ) {
    this.id = id;
    this.kind = definition.kind;
    this.supportsMultimodal = this.executorRegistry.supportsMultimodal(definition.kind);
  }

  isAvailable(): boolean {
    const plugin = this.executorRegistry.get(this.kind);
    if (!plugin) return false;
    if (plugin.resolveBinary) {
      return Boolean(plugin.resolveBinary({ binary: this.definition.binary }));
    }
    return Boolean(plugin.executeDirect);
  }

  async execute(req: RoleExecutionRequest): Promise<RoleExecutionResult> {
    const prompt = buildRolePrompt(req, true);
    const logPath = path.join(req.bundle.workerDir, "worker.log");
    const run = await runRoleExecutor({
      registry: this.executorRegistry,
      request: {
        executorId: this.id,
        def: {
          id: this.id,
          kind: this.definition.kind,
          binary: this.definition.binary,
          model:
            (this.definition as { currentModel?: string | null }).currentModel ??
            this.definition.model,
          effort:
            (this.definition as { currentEffort?: string | null }).currentEffort ??
            this.definition.effort,
          extraArgs: this.definition.extraArgs,
          passEnv: this.definition.passEnv,
          apiBaseUrl: this.definition.apiBaseUrl,
          apiKeyEnv: this.definition.apiKeyEnv,
        },
        workDir: req.bundle.workerDir,
        prompt,
        sandbox: "workspace-write",
        model:
          req.modelOverride ??
          (this.definition as { currentModel?: string | null }).currentModel ??
          this.definition.model,
        effort:
          req.effortOverride ??
          (this.definition as { currentEffort?: string | null }).currentEffort ??
          this.definition.effort,
        attachments: collectWorkerAttachments(req),
        allowedMcps: buildWorkerMcpSpecs(req.bundle),
      },
      timeoutSec: req.timeoutSec,
      idleTimeoutSec: req.idleTimeoutSec,
      allowedWritePrefixes: ["output"],
      streamLogPath: logPath,
      signal: req.signal,
      onSpawn: req.onPid,
      onActivity: req.onActivity,
      useCircuitBreaker: false,
    });
    if (!run.ok) {
      return {
        ...executionFailure(this.id, run.durationMs, run.error ?? "Executor plugin run failed"),
        logPath: fs.existsSync(logPath) ? logPath : undefined,
        audit: run.audit,
        profileName: run.profileName,
      };
    }
    const payload = run.parsed.json ?? run.parsed.text ?? run.stdout;
    try {
      const fromDisk = readRoleOutputFromDisk(req, payload);
      if (fromDisk) {
        return {
          ...parseRoleOutput(fromDisk.payload, req, this.id, run.durationMs),
          logPath: fs.existsSync(logPath) ? logPath : undefined,
          audit: run.audit,
          profileName: run.profileName,
          outputFilePath: fromDisk.outputFilePath,
        };
      }
      return {
        ...parseRoleOutput(payload, req, this.id, run.durationMs),
        logPath: fs.existsSync(logPath) ? logPath : undefined,
        audit: run.audit,
        profileName: run.profileName,
      };
    } catch (error) {
      return {
        ...executionFailure(
          this.id,
          run.durationMs,
          error instanceof Error ? error.message : String(error),
        ),
        logPath: fs.existsSync(logPath) ? logPath : undefined,
        audit: run.audit,
        profileName: run.profileName,
      };
    }
  }
}

function createExecutor(
  id: string,
  definition: ExecutorDefinition,
  executorRegistry: RoleExecutorRegistry = defaultRoleExecutorRegistry,
): IRoleExecutor {
  // Honor explicit custom plugin overrides injected into a non-default RoleExecutorRegistry
  if (executorRegistry !== defaultRoleExecutorRegistry && executorRegistry.has(definition.kind)) {
    return new PluginBackedRoleExecutor(id, definition, executorRegistry);
  }
  switch (definition.kind) {
    case "codex_cli":
      return new CodexCliAdapter(id, definition);
    case "claude_cli":
      return new ClaudeCodeCliAdapter(id, definition);
    case "agy_cli":
      return new AgyCliAdapter(id, definition);
    case "builtin_api":
      return new BuiltinApiExecutor(id, definition);
    case "deterministic_local":
      return new DeterministicLocalExecutor(id);
    default:
      if (executorRegistry.has(definition.kind)) {
        return new PluginBackedRoleExecutor(id, definition, executorRegistry);
      }
      throw new AgentsConfigError(
        `Unsupported executor kind '${String(definition.kind)}' for '${id}'`,
      );
  }
}

export class ExecutorFactory {
  private readonly config: AgentsConfig;
  private readonly executors = new Map<string, IRoleExecutor>();

  constructor(
    config: AgentsConfig,
    overrides: Record<string, IRoleExecutor> = {},
    executorRegistry: RoleExecutorRegistry = defaultRoleExecutorRegistry,
  ) {
    this.config = validateAgentsConfig(config);
    for (const [id, definition] of Object.entries(this.config.executors)) {
      this.executors.set(
        id,
        Object.hasOwn(overrides, id)
          ? overrides[id]!
          : createExecutor(id, definition, executorRegistry),
      );
    }
  }

  getExecutor(id: string): IRoleExecutor {
    const executor = this.executors.get(id);
    if (!executor) throw new AgentsConfigError(`Unknown executor '${id}'`);
    return executor;
  }

  getDefinition(id: string): ExecutorDefinition {
    const def = this.config.executors[id];
    if (!def) throw new AgentsConfigError(`Unknown executor '${id}'`);
    return def;
  }

  resolveForRole(role: WorkerRole): {
    binding: RoleBinding;
    primary: IRoleExecutor;
    fallback?: IRoleExecutor;
  } {
    const binding = this.config.workers[role] ?? this.config.workers.director;
    return {
      binding,
      primary: this.getExecutor(binding.primary),
      fallback: binding.fallback ? this.getExecutor(binding.fallback) : undefined,
    };
  }
}
