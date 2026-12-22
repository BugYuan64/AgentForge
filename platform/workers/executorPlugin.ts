import type { UpstreamFailureClassification } from "./circuitBreaker.js";
import type { WorkerEffortLevel, WorkerMcpSpec } from "./isolation.js";
import type { WorkerAuditSummary } from "./schema.js";

export interface RoleExecutorRuntimeDef {
  id: string;
  kind: string;
  enabled?: boolean;
  binary?: string;
  model?: string;
  effort?: string;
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
  probeMode?: "fast" | "live";
  probeAgyCatalog?: boolean;
  timeoutMs?: number;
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

export function normalizeExecutorModel(model?: string): string | undefined {
  const trimmed = model?.trim();
  if (!trimmed || trimmed.toLowerCase() === "inherit") return undefined;
  return trimmed;
}

export function normalizeExecutorEffort(effort?: string): WorkerEffortLevel | undefined {
  const trimmed = effort?.trim().toLowerCase();
  if (!trimmed || trimmed === "inherit") return undefined;
  return VALID_EFFORTS.has(trimmed as WorkerEffortLevel)
    ? (trimmed as WorkerEffortLevel)
    : undefined;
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
