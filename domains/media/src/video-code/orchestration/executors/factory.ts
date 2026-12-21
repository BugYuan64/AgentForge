import type {
  AgentsConfig,
  ExecutorDefinition,
  RoleBinding,
  WorkerRole,
} from "../../../shared/contracts/index.js";
import { AgentsConfigError, validateAgentsConfig } from "../discovery.js";
import { BuiltinApiExecutor, DeterministicLocalExecutor } from "./apiAdapter.js";
import {
  AgyCliAdapter,
  ClaudeCodeCliAdapter,
  CodexCliAdapter,
  GeminiCliAdapter,
} from "./cliAdapters.js";
import type { IRoleExecutor } from "./types.js";

function createExecutor(id: string, definition: ExecutorDefinition): IRoleExecutor {
  switch (definition.kind) {
    case "codex_cli":
      return new CodexCliAdapter(id, definition);
    case "claude_cli":
      return new ClaudeCodeCliAdapter(id, definition);
    case "gemini_cli":
      return new GeminiCliAdapter(id, definition);
    case "agy_cli":
      return new AgyCliAdapter(id, definition);
    case "builtin_api":
      return new BuiltinApiExecutor(id, definition);
    case "deterministic_local":
      return new DeterministicLocalExecutor(id);
  }
}

export class ExecutorFactory {
  private readonly config: AgentsConfig;
  private readonly executors = new Map<string, IRoleExecutor>();

  constructor(config: AgentsConfig, overrides: Record<string, IRoleExecutor> = {}) {
    this.config = validateAgentsConfig(config);
    for (const [id, definition] of Object.entries(this.config.executors)) {
      this.executors.set(
        id,
        Object.hasOwn(overrides, id) ? overrides[id]! : createExecutor(id, definition),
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
    const binding = this.config.workers[role];
    return {
      binding,
      primary: this.getExecutor(binding.primary),
      fallback: binding.fallback ? this.getExecutor(binding.fallback) : undefined,
    };
  }
}
