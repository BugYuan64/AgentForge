import type { PlatformExecutorModelCatalog } from "../contracts/expertSlots.js";
import type { UpstreamFailureClassification } from "./circuitBreaker.js";
import type { WorkerEffortLevel, WorkerMcpSpec } from "./isolation.js";
import type { WorkerAuditSummary } from "./schema.js";

export interface RoleExecutorRuntimeDef {
  id: string;
  kind: string;
  enabled?: boolean;
  binary?: string;
  currentModel?: string | null;
  currentEffort?: string | null;
  model?: string;
  effort?: string;
  modelFamily?: string;
  apiBaseUrl?: string;
  apiKeyEnv?: string;
  passEnv?: string[];
  extraArgs?: string[];
  tier?: string;
  maxConcurrency?: number;
}

export interface RoleExecutorLaunchRequest {
  executorId: string;
  def: RoleExecutorRuntimeDef;
  workDir: string;
  prompt: string;
  sandbox: "read-only" | "workspace-write";
  model?: string;
  effort?: string;
  attachments?: string[];
  outputLastMessagePath?: string;
  allowedMcps?: WorkerMcpSpec[];
  disallowedTools?: string[];
  allowedTools?: string[];
  mcpConfigPath?: string;
  claudeEmptyTools?: boolean;
  jsonSchema?: Record<string, unknown>;
  timeoutSec?: number;
  extraEnv?: Record<string, string>;
}

export interface PreparedCliLaunch {
  binary: string;
  args: string[];
  stdin?: string;
  env?: Record<string, string>;
  passEnv?: string[];
  profileName?: string;
  allowedMcpIds?: string[];
  cleanup?: () => void;
}

export interface DirectExecutorRequest {
  executorId: string;
  def: RoleExecutorRuntimeDef;
  workDir: string;
  prompt: string;
  model?: string;
  effort?: string;
  attachments?: string[];
  signal?: AbortSignal;
  metadata?: Record<string, unknown>;
}

export interface DirectExecutorResult {
  ok: boolean;
  stdout: string;
  stderr?: string;
  exitCode: number;
  json?: unknown;
  text?: string;
  tokenUsage?: {
    inputTokens?: number;
    cachedInputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
  };
  error?: string;
}

export interface ParsedExecutorOutput {
  text?: string;
  json?: unknown;
  rawStdout: string;
}

export interface ExecutorEventAudit {
  commandCount: number;
  failedCommandCount: number;
  mcpCallCount: number;
  suspiciousHits: string[];
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

export interface ExecutorPluginProbeContext {
  codexHome?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  probeMode?: "fast" | "live";
  probeAgyCatalog?: boolean;
  forceRefresh?: boolean;
  timeoutMs?: number;
}

export interface ExecutorModelValidationResult {
  ok: boolean;
  normalizedModel?: string;
  normalizedEffort?: string;
  supportedEfforts?: string[];
  modelFamily?: string;
  supportsMultimodal: boolean;
  detail: string;
  availableModels: string[];
}

export interface ExecutorPluginProbeResult {
  available: boolean;
  status: "ready" | "degraded" | "blocked" | "disabled";
  detail: string;
  resolvedPath?: string;
  effectiveModel?: string;
  effectiveModelSource?: string;
  effectiveEffort?: string;
  effectiveEffortSource?: string;
  availableModels?: string[];
  profileName?: string;
  disabledUserMcps?: number;
  fallbackHint?: string;
  liveHandshake?: {
    attempted: boolean;
    ok: boolean;
    detail: string;
    latencyMs: number;
  };
}

/**
 * Layer 1 plugin contract for any AI agent / runtime powering External Brain assistants,
 * Director, Coder Workers (Remotion / Blender / DAG), or Visual Reviewer.
 */
export interface RoleExecutorPlugin {
  readonly kind: string;
  readonly defaultBinary?: string;
  readonly supportsMultimodal: boolean;
  readonly supportsZeroMcp: boolean;
  readonly supportsStructuredJson: boolean;
  readonly supportsShell?: boolean;
  readonly strictCatalogValidation?: boolean;

  resolveBinary?(def: Pick<RoleExecutorRuntimeDef, "binary">): string | undefined;
  prepareCliLaunch?(req: RoleExecutorLaunchRequest): Promise<PreparedCliLaunch> | PreparedCliLaunch;
  executeDirect?(req: DirectExecutorRequest): Promise<DirectExecutorResult>;
  parseOutput(raw: {
    stdout: string;
    stderr: string;
    exitCode: number | null;
    lastMessagePath?: string;
  }): ParsedExecutorOutput;
  auditEvents?(stdout: string, allowedMcpIds: ReadonlySet<string>): ExecutorEventAudit;
  classifyError(raw: {
    stdout: string;
    stderr: string;
    exitCode: number | null;
  }): UpstreamFailureClassification | null;
  probe?(
    def: RoleExecutorRuntimeDef,
    ctx?: ExecutorPluginProbeContext,
  ): Promise<ExecutorPluginProbeResult>;
  listModels?(
    def: RoleExecutorRuntimeDef,
    ctx?: ExecutorPluginProbeContext,
  ): Promise<PlatformExecutorModelCatalog> | PlatformExecutorModelCatalog;
  validateModel?(
    def: RoleExecutorRuntimeDef,
    modelId: string,
    ctx?: ExecutorPluginProbeContext,
  ): Promise<ExecutorModelValidationResult> | ExecutorModelValidationResult;
}

export interface UnifiedWorkerRunResult {
  ok: boolean;
  executorId: string;
  kind: string;
  exitCode: number | null;
  timedOut: boolean;
  idleTimedOut: boolean;
  aborted: boolean;
  stdout: string;
  stderr: string;
  parsed: ParsedExecutorOutput;
  audit: WorkerAuditSummary;
  durationMs: number;
  profileName?: string;
  streamLogPath?: string;
  failureClassification?: UpstreamFailureClassification | null;
  error?: string;
}

const VALID_EFFORTS = new Set<WorkerEffortLevel>([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

export function normalizeExecutorModel(model?: string | null): string | undefined {
  const trimmed = model?.trim();
  if (!trimmed || trimmed.toLowerCase() === "inherit") return undefined;
  return trimmed;
}

export function normalizeExecutorEffort(effort?: string | null): WorkerEffortLevel | undefined {
  const trimmed = effort?.trim().toLowerCase();
  if (!trimmed || trimmed === "inherit") return undefined;
  return VALID_EFFORTS.has(trimmed as WorkerEffortLevel)
    ? (trimmed as WorkerEffortLevel)
    : undefined;
}

/**
 * Resolves the effective model for an adapter invocation using strict precedence:
 * explicit per-call override > role candidate currentModel > executor currentModel > live probed defaultModel.
 */
export function resolveEffectiveAdapterModel(options: {
  callModel?: string | null;
  candidateCurrentModel?: string | null;
  executorCurrentModel?: string | null;
  probedDefaultModel?: string | null;
}): {
  model?: string;
  source:
    | "call_override"
    | "candidate_current_model"
    | "executor_current_model"
    | "adapter_default"
    | "unresolved";
} {
  const callModel = normalizeExecutorModel(options.callModel);
  if (callModel) return { model: callModel, source: "call_override" };
  const candidateModel = normalizeExecutorModel(options.candidateCurrentModel);
  if (candidateModel) return { model: candidateModel, source: "candidate_current_model" };
  const executorModel = normalizeExecutorModel(options.executorCurrentModel);
  if (executorModel) return { model: executorModel, source: "executor_current_model" };
  const defaultModel = normalizeExecutorModel(options.probedDefaultModel);
  if (defaultModel) return { model: defaultModel, source: "adapter_default" };
  return { model: undefined, source: "unresolved" };
}

export function resolveEffectiveAdapterEffort(options: {
  callEffort?: string | null;
  candidateCurrentEffort?: string | null;
  executorCurrentEffort?: string | null;
  probedDefaultEffort?: string | null;
}): {
  effort?: WorkerEffortLevel;
  source:
    | "call_override"
    | "candidate_current_effort"
    | "executor_current_effort"
    | "adapter_default"
    | "unresolved";
} {
  const callEffort = normalizeExecutorEffort(options.callEffort);
  if (callEffort) return { effort: callEffort, source: "call_override" };
  const candidateEffort = normalizeExecutorEffort(options.candidateCurrentEffort);
  if (candidateEffort) return { effort: candidateEffort, source: "candidate_current_effort" };
  const executorEffort = normalizeExecutorEffort(options.executorCurrentEffort);
  if (executorEffort) return { effort: executorEffort, source: "executor_current_effort" };
  const defaultEffort = normalizeExecutorEffort(options.probedDefaultEffort);
  if (defaultEffort) return { effort: defaultEffort, source: "adapter_default" };
  return { effort: undefined, source: "unresolved" };
}

export function stripMarkdownJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  return fenced?.[1]?.trim() ?? trimmed;
}

export function extractJsonObject(raw: string): unknown {
  const stripped = stripMarkdownJsonFence(raw);
  if (!stripped) return undefined;
  try {
    return JSON.parse(stripped);
  } catch {
    const start = stripped.indexOf("{");
    const end = stripped.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(stripped.slice(start, end + 1));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

export class RoleExecutorRegistry {
  private readonly plugins = new Map<string, RoleExecutorPlugin>();

  register(plugin: RoleExecutorPlugin, options: { override?: boolean } = {}): this {
    const kind = plugin.kind.trim();
    if (!kind) throw new Error("RoleExecutorPlugin.kind must be a non-empty string.");
    if (this.plugins.has(kind) && !options.override) {
      throw new Error(`RoleExecutorPlugin '${kind}' is already registered.`);
    }
    this.plugins.set(kind, plugin);
    return this;
  }

  unregister(kind: string): boolean {
    return this.plugins.delete(kind);
  }

  get(kind: string): RoleExecutorPlugin | undefined {
    return this.plugins.get(kind);
  }

  has(kind: string): boolean {
    return this.plugins.has(kind);
  }

  require(kind: string): RoleExecutorPlugin {
    const plugin = this.plugins.get(kind);
    if (!plugin) {
      throw new Error(
        `No RoleExecutorPlugin registered for executor kind '${kind}'. Registered kinds: [${this.listKinds().join(", ")}].`,
      );
    }
    return plugin;
  }

  async listModels(
    def: RoleExecutorRuntimeDef,
    ctx?: ExecutorPluginProbeContext,
  ): Promise<PlatformExecutorModelCatalog> {
    const plugin = this.get(def.kind);
    if (!plugin) {
      return {
        executorId: def.id,
        kind: def.kind,
        available: false,
        models: [],
        unavailableReason: `No RoleExecutorPlugin registered for executor kind '${def.kind}'.`,
      };
    }
    if (plugin.listModels) {
      const catalog = await plugin.listModels(def, ctx);
      return { ...catalog, executorId: catalog.executorId ?? def.id };
    }
    const probe = plugin.probe ? await plugin.probe(def, ctx) : undefined;
    const configured = normalizeExecutorModel(def.currentModel ?? def.model);
    const ids = [
      ...new Set([
        ...(probe?.availableModels ?? []),
        ...(probe?.effectiveModel ? [probe.effectiveModel] : []),
        ...(configured ? [configured] : []),
      ]),
    ];
    return {
      executorId: def.id,
      kind: def.kind,
      available: probe ? probe.available : true,
      defaultModel: probe?.effectiveModel ?? configured,
      defaultEffort:
        probe?.effectiveEffort ?? normalizeExecutorEffort(def.currentEffort ?? def.effort),
      models: ids.map((id) => ({ id, supportsMultimodal: plugin.supportsMultimodal })),
      unavailableReason: probe && !probe.available ? probe.detail : undefined,
    };
  }

  async validateModel(
    def: RoleExecutorRuntimeDef,
    modelId: string,
    ctx?: ExecutorPluginProbeContext,
  ): Promise<ExecutorModelValidationResult> {
    const normalized = normalizeExecutorModel(modelId);
    if (!normalized) {
      return {
        ok: false,
        supportsMultimodal: false,
        detail: "Target model ID must be a non-empty string (not 'inherit').",
        availableModels: [],
      };
    }
    const plugin = this.get(def.kind);
    if (!plugin) {
      return {
        ok: false,
        supportsMultimodal: false,
        detail: `No RoleExecutorPlugin registered for executor kind '${def.kind}'.`,
        availableModels: [],
      };
    }
    if (plugin.validateModel) {
      return await plugin.validateModel(def, normalized, ctx);
    }
    const catalog = await this.listModels(def, {
      ...ctx,
      probeAgyCatalog: true,
      forceRefresh: ctx?.forceRefresh,
    });
    const availableModels = catalog.models.map((m) => m.id);
    if (!catalog.available) {
      return {
        ok: false,
        supportsMultimodal: plugin.supportsMultimodal,
        detail:
          catalog.unavailableReason ??
          `Executor '${def.id}' (${def.kind}) is currently unavailable.`,
        availableModels,
      };
    }
    const matched = catalog.models.find((m) => m.id === normalized || m.displayName === normalized);
    if (availableModels.length > 0 && !matched && plugin.strictCatalogValidation) {
      return {
        ok: false,
        supportsMultimodal: plugin.supportsMultimodal,
        detail: `Model '${normalized}' is not in the live catalog for '${def.id}'.`,
        availableModels,
      };
    }
    return {
      ok: true,
      normalizedModel: matched?.id ?? normalized,
      modelFamily: matched?.modelFamily,
      supportsMultimodal: matched?.supportsMultimodal ?? plugin.supportsMultimodal,
      detail: `Model '${matched?.id ?? normalized}' verified via ${def.kind} adapter.`,
      availableModels,
    };
  }

  list(): RoleExecutorPlugin[] {
    return [...this.plugins.values()];
  }

  listKinds(): string[] {
    return [...this.plugins.keys()].sort();
  }

  supportsMultimodal(kind: string): boolean {
    const plugin = this.plugins.get(kind);
    if (plugin) return plugin.supportsMultimodal;
    return kind !== "deterministic_local";
  }
}
