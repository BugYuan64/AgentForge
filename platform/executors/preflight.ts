import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildSafeSpawnInvocation,
  killProcessSignal,
  resolveWorkerCommand,
  sanitizeWorkerEnv,
  terminateProcessTree,
} from "../core/processUtils.js";
import { defaultRoleExecutorRegistry } from "./builtin/index.js";
import { classifyUpstreamWorkerFailure, defaultWorkerCircuitBreaker } from "./circuitBreaker.js";
import {
  buildAgyIsolationSettings,
  buildClaudeIsolationBundle,
  DEFAULT_CODEX_WORKER_PROFILE_BASE,
  readCodexUserConfigMeta,
  syncCodexWorkerProfile,
} from "./isolation.js";
import { normalizeExecutorEffort, type RoleExecutorRegistry } from "./plugin.js";
import { agyModelEffort, type ExecutorDefinition, resolveExecutorRuntime } from "./runtime.js";

const workerCommand = buildSafeSpawnInvocation;
const workerProcessEnv = sanitizeWorkerEnv;

export type PreflightTargetStatus = "ready" | "degraded" | "blocked" | "disabled";

export interface PreflightTargetSpec {
  target: string;
  model?: string;
  effort?: string;
  label?: string;
}

export interface PreflightTargetResult {
  target: string;
  label?: string;
  requestedModel?: string;
  requestedEffort?: string;
  kind: "executor" | "tool" | "mcp" | "diffusion" | "video_diffusion" | "unknown";
  status: PreflightTargetStatus;
  detail: string;
  resolvedPath?: string;
  effectiveModel?: string;
  effectiveEffort?: string;
  profileName?: string;
  disabledUserMcps?: number;
  fallbackHint?: string;
  circuitState?: { open: boolean; kind?: string; cooldownUntil?: string; reason?: string };
  liveHandshake?: { attempted: boolean; ok: boolean; detail: string; latencyMs: number };
  latencyMs: number;
}

export interface PreflightCheckReport<TTtsVoices = unknown> {
  ok: boolean;
  checkedAt: string;
  totalLatencyMs: number;
  probeMode: "fast" | "live";
  results: PreflightTargetResult[];
  ttsVoices?: TTtsVoices;
}

export const KNOWN_EXECUTOR_DEFAULTS: Record<string, ExecutorDefinition> = {
  "codex-cli": {
    enabled: true,
    kind: "codex_cli",
    binary: "codex",
    extraArgs: [],
    tier: "high",
    capabilities: [],
    recommendedRoles: [],
    notes: "",
  },
  "claude-cli": {
    enabled: true,
    kind: "claude_cli",
    binary: "claude",
    extraArgs: [],
    tier: "balanced",
    capabilities: [],
    recommendedRoles: [],
    notes: "",
  },
  "agy-cli": {
    enabled: true,
    kind: "agy_cli",
    binary: "agy",
    extraArgs: [],
    tier: "high",
    capabilities: [],
    recommendedRoles: [],
    notes: "",
  },
  "builtin-api": {
    enabled: true,
    kind: "builtin_api",
    extraArgs: [],
    tier: "balanced",
    capabilities: [],
    recommendedRoles: [],
    notes: "",
  },
  "deterministic-local": {
    enabled: true,
    kind: "deterministic_local",
    extraArgs: [],
    tier: "fast",
    capabilities: [],
    recommendedRoles: [],
    notes: "",
  },
};

export function runVersionProbe(
  command: string,
  args: string[],
  timeoutMs = 4_000,
  env = workerProcessEnv(),
): { ok: boolean; output: string; stderr: string } {
  try {
    const launch = workerCommand(command, args);
    const probe = spawnSync(launch.command, launch.args, {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    const stdout = (probe.stdout ?? "").trim();
    const stderr = (probe.stderr ?? "").trim();
    const firstLine = (stdout || stderr)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    return {
      ok: !probe.error && probe.status === 0,
      output: firstLine ?? "",
      stderr,
    };
  } catch (error) {
    return {
      ok: false,
      output: "",
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
}

export function circuitStatus(kind?: string): PreflightTargetStatus {
  return kind === "http_403_auth" ? "blocked" : "degraded";
}

export function circuitFallbackHint(kind?: string): string {
  return kind === "http_403_auth"
    ? "Verify the worker credentials and upstream client access, or route to another ready executor."
    : "Use another ready executor or retry after the cooldown expires.";
}

export async function probeExecutorTarget(
  target: string,
  def: ExecutorDefinition,
  runtime: ReturnType<typeof resolveExecutorRuntime>,
  codexHome?: string,
  executorRegistry: RoleExecutorRegistry = defaultRoleExecutorRegistry,
): Promise<PreflightTargetResult> {
  const started = performance.now();
  const env = workerProcessEnv(
    codexHome && def.kind === "codex_cli" ? { CODEX_HOME: codexHome } : undefined,
    {
      passEnv: def.passEnv,
    },
  );

  if (def.kind === "deterministic_local") {
    return {
      target,
      kind: "executor",
      status: "ready",
      detail: "Deterministic local fallback executor is always available.",
      effectiveModel: runtime.effectiveModel,
      effectiveEffort: runtime.effectiveEffort,
      latencyMs: Math.round(performance.now() - started),
    };
  }

  if (def.kind === "builtin_api") {
    return {
      target,
      kind: "executor",
      status: runtime.available ? "ready" : "blocked",
      detail: runtime.available
        ? `API key configured for builtin-api (${runtime.effectiveModel}).`
        : `API key missing (${def.apiKeyEnv ?? "VIDEOCREATOR_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY"}).`,
      effectiveModel: runtime.effectiveModel,
      effectiveEffort: runtime.effectiveEffort,
      fallbackHint: runtime.available
        ? undefined
        : "Set API key in .env or switch to an available CLI worker (e.g. codex-cli).",
      latencyMs: Math.round(performance.now() - started),
    };
  }

  if (def.kind !== "codex_cli" && def.kind !== "claude_cli" && def.kind !== "agy_cli") {
    const plugin = executorRegistry.get(def.kind);
    if (!plugin) {
      return {
        target,
        kind: "executor",
        status: "blocked",
        detail: `No RoleExecutorPlugin registered for executor kind '${def.kind}'.`,
        effectiveModel: runtime.effectiveModel,
        effectiveEffort: runtime.effectiveEffort,
        fallbackHint:
          "Register a RoleExecutorPlugin for this kind before enabling or dispatching it.",
        latencyMs: Math.round(performance.now() - started),
      };
    }
    const runtimeDef = {
      id: target,
      kind: def.kind,
      binary: def.binary,
      model: runtime.effectiveModelSource === "call_override" ? runtime.effectiveModel : def.model,
      effort:
        runtime.effectiveEffortSource === "call_override" ? runtime.effectiveEffort : def.effort,
      extraArgs: def.extraArgs,
      passEnv: def.passEnv,
      apiBaseUrl: def.apiBaseUrl,
      apiKeyEnv: def.apiKeyEnv,
    };
    if (plugin.probe) {
      const probeResult = await plugin.probe(runtimeDef, {
        codexHome,
        probeMode: "fast",
      });
      return {
        target,
        kind: "executor",
        status: probeResult.status,
        resolvedPath: probeResult.resolvedPath,
        effectiveModel: probeResult.effectiveModel ?? runtime.effectiveModel,
        effectiveEffort: probeResult.effectiveEffort ?? runtime.effectiveEffort,
        profileName: probeResult.profileName,
        disabledUserMcps: probeResult.disabledUserMcps,
        detail: probeResult.detail,
        fallbackHint: probeResult.fallbackHint,
        latencyMs: Math.round(performance.now() - started),
      };
    }
    const resolvedBinary = plugin.resolveBinary?.({ binary: def.binary });
    const available = Boolean(resolvedBinary || plugin.executeDirect);
    return {
      target,
      kind: "executor",
      status: available ? "ready" : "blocked",
      resolvedPath: resolvedBinary,
      effectiveModel: runtime.effectiveModel,
      effectiveEffort: runtime.effectiveEffort,
      detail: available
        ? `RoleExecutorPlugin '${plugin.kind}' ready.`
        : `RoleExecutorPlugin '${plugin.kind}' binary '${def.binary ?? plugin.defaultBinary ?? "(unset)"}' not found.`,
      fallbackHint: available
        ? undefined
        : "Verify the plugin runtime/binary or route tasks to another ready executor.",
      latencyMs: Math.round(performance.now() - started),
    };
  }

  const binaryName =
    def.binary?.trim() ||
    (def.kind === "codex_cli" ? "codex" : def.kind === "claude_cli" ? "claude" : "agy");
  const resolvedPath = resolveWorkerCommand(binaryName);
  if (!resolvedPath) {
    return {
      target,
      kind: "executor",
      status: "blocked",
      detail: `Binary '${binaryName}' not found on PATH.`,
      effectiveModel: runtime.effectiveModel,
      effectiveEffort: runtime.effectiveEffort,
      fallbackHint: "Install the CLI binary or route tasks to another ready executor.",
      latencyMs: Math.round(performance.now() - started),
    };
  }

  if (def.kind === "codex_cli") {
    const version = runVersionProbe(resolvedPath, ["--version"], undefined, env);
    if (!version.ok) {
      return {
        target,
        kind: "executor",
        status: "blocked",
        resolvedPath,
        detail: `codex --version failed: ${version.stderr || version.output || "unknown error"}`,
        effectiveModel: runtime.effectiveModel,
        effectiveEffort: runtime.effectiveEffort,
        fallbackHint: "Verify Codex CLI installation or fall back to claude-cli / builtin-api.",
        latencyMs: Math.round(performance.now() - started),
      };
    }

    const userMeta = readCodexUserConfigMeta(codexHome);
    const synced = syncCodexWorkerProfile({
      profileBaseName: DEFAULT_CODEX_WORKER_PROFILE_BASE,
      codexHome,
      memories: false,
      omitSkillDescriptions: true,
      approvalPolicy: "never",
    });

    const helpProbe = runVersionProbe(
      resolvedPath,
      ["exec", "-p", synced.profileName, "--help"],
      undefined,
      env,
    );
    if (!helpProbe.ok || /Error loading config\.toml/i.test(helpProbe.stderr)) {
      return {
        target,
        kind: "executor",
        status: "blocked",
        resolvedPath,
        profileName: synced.profileName,
        disabledUserMcps: synced.disabledUserMcps,
        effectiveModel: runtime.effectiveModel,
        effectiveEffort: runtime.effectiveEffort,
        detail: `Codex profile '${synced.profileName}' validation failed: ${helpProbe.stderr || helpProbe.output}`,
        fallbackHint: "Inspect ~/.codex/config.toml syntax or switch to another ready executor.",
        latencyMs: Math.round(performance.now() - started),
      };
    }

    return {
      target,
      kind: "executor",
      status: "ready",
      resolvedPath,
      effectiveModel: runtime.effectiveModel,
      effectiveEffort: runtime.effectiveEffort,
      profileName: synced.profileName,
      disabledUserMcps: synced.disabledUserMcps,
      detail: `${version.output || "codex"} ready (${runtime.effectiveModel} via ${runtime.effectiveModelSource}, effort=${runtime.effectiveEffort}); profile '${synced.profileName}' (${synced.state}, ${synced.disabledUserMcps}/${userMeta.mcpServers.length} user MCPs disabled, ${synced.disabledUserPlugins} plugins disabled).`,
      latencyMs: Math.round(performance.now() - started),
    };
  }

  if (def.kind === "agy_cli") {
    return {
      target,
      kind: "executor",
      status: runtime.available ? "ready" : "blocked",
      resolvedPath,
      effectiveModel: runtime.effectiveModel,
      effectiveEffort: runtime.effectiveEffort,
      detail: runtime.available
        ? `agy ready (${runtime.effectiveModel}, effort=${runtime.effectiveEffort}).`
        : runtime.notes || "agy CLI unavailable or not signed in.",
      fallbackHint: runtime.available
        ? undefined
        : "Sign in to Antigravity CLI or use codex-cli / claude-cli.",
      latencyMs: Math.round(performance.now() - started),
    };
  }

  const probe = runVersionProbe(resolvedPath, ["--version"], undefined, env);
  return {
    target,
    kind: "executor",
    status: probe.ok ? "ready" : "blocked",
    resolvedPath,
    effectiveModel: runtime.effectiveModel,
    effectiveEffort: runtime.effectiveEffort,
    detail: probe.ok
      ? `${probe.output || binaryName} ready (${runtime.effectiveModel} via ${runtime.effectiveModelSource}, effort=${runtime.effectiveEffort}).`
      : `${binaryName} --version failed: ${probe.stderr || probe.output || "unknown error"}`,
    fallbackHint: probe.ok
      ? undefined
      : "Verify CLI authentication/installation or route to another ready executor.",
    latencyMs: Math.round(performance.now() - started),
  };
}

function probeLiveHandshake(
  binary: string,
  args: string[],
  input: string | undefined,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ ok: boolean; stdout: string; stderr: string; error?: string }> {
  const launch = workerCommand(binary, args);
  return new Promise((resolve) => {
    const child = spawn(launch.command, launch.args, {
      cwd,
      env,
      detached: process.platform !== "win32",
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let error: string | undefined;
    const timeout = setTimeout(() => {
      error = `Live handshake timed out after ${timeoutMs} ms`;
      if (child.pid !== undefined) {
        try {
          if (process.platform === "win32") terminateProcessTree(child.pid);
          else killProcessSignal(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
      child.stdout.destroy();
      child.stderr.destroy();
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout = (stdout + chunk).slice(-16_384);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-16_384);
    });
    child.stdin.on("error", () => {
      // A CLI may exit before reading the prompt.
    });
    child.once("error", (failure) => {
      error ??= failure.message;
    });
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      resolve({ ok: !error && code === 0, stdout, stderr, error: error ?? (signal || undefined) });
    });
    child.stdin.end(input);
  });
}

export async function checkLiveHandshake(
  result: PreflightTargetResult,
  def: ExecutorDefinition,
  model: string | undefined,
  timeoutMs: number,
  codexHome?: string,
): Promise<PreflightTargetResult> {
  if (result.status !== "ready" || !result.resolvedPath) return result;
  const started = performance.now();
  const tempRoot = path.resolve(os.tmpdir());
  let cwd: string | undefined;
  try {
    cwd = fs.mkdtempSync(path.join(tempRoot, "vc-preflight-"));
    const prompt = "Reply with OK";
    const extraEnv: Record<string, string> = {};
    const modelArgs = model ? ["--model", model] : [];
    let args: string[];
    let input: string | undefined;
    switch (def.kind) {
      case "codex_cli":
        if (codexHome) extraEnv.CODEX_HOME = codexHome;
        args = [
          "exec",
          "--profile",
          result.profileName ?? DEFAULT_CODEX_WORKER_PROFILE_BASE,
          "--sandbox",
          "read-only",
          "--ephemeral",
          "--skip-git-repo-check",
          "--color",
          "never",
          ...modelArgs,
          "-",
        ];
        input = prompt;
        break;
      case "claude_cli": {
        const { mcpConfigPath } = buildClaudeIsolationBundle({}, cwd);
        args = [
          "-p",
          "--output-format",
          "text",
          "--permission-mode",
          "dontAsk",
          "--permission-prompts",
          "none",
          "--no-session-persistence",
          "--disable-slash-commands",
          "--strict-mcp-config",
          "--mcp-config",
          mcpConfigPath,
          "--tools",
          "",
          ...modelArgs,
        ];
        input = prompt;
        break;
      }
      case "agy_cli": {
        const isolated = buildAgyIsolationSettings(
          { model },
          { modelHasEmbeddedEffort: Boolean(model && agyModelEffort(model)) },
        );
        args = isolated.args;
        input = `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;
        extraEnv.VIDEOCREATOR_AGY_CHILD = "1";
        break;
      }
      default:
        return result;
    }
    const probe = await probeLiveHandshake(
      result.resolvedPath,
      args,
      input,
      cwd,
      workerProcessEnv(extraEnv, { passEnv: def.passEnv }),
      timeoutMs,
    );
    const output = `${probe.stderr}\n${probe.stdout}`.trim();
    const detail =
      [probe.error, output].filter(Boolean).join("\n") ||
      (probe.ok ? "Live handshake completed." : "CLI exited unsuccessfully without output.");
    const latencyMs = Math.round(performance.now() - started);
    const liveHandshake = { attempted: true, ok: probe.ok, detail, latencyMs };
    const updated = { ...result, liveHandshake, latencyMs: result.latencyMs + latencyMs };
    if (probe.ok) {
      defaultWorkerCircuitBreaker.recordSuccess(result.target, model);
      return updated;
    }
    const classification = classifyUpstreamWorkerFailure(output);
    if (classification.shouldTripCircuit) {
      defaultWorkerCircuitBreaker.recordFailure(result.target, output, model);
      const { open, kind, cooldownUntil, reason } = defaultWorkerCircuitBreaker.check(
        result.target,
        model,
      );
      return {
        ...updated,
        status: circuitStatus(kind),
        detail: classification.reason,
        circuitState: { open, kind, cooldownUntil, reason },
        fallbackHint: circuitFallbackHint(kind),
      };
    }
    return {
      ...updated,
      status: "degraded",
      detail: "Live handshake failed.",
      fallbackHint:
        "Verify the CLI and its upstream connection, or route to another ready executor.",
    };
  } catch (error) {
    const latencyMs = Math.round(performance.now() - started);
    return {
      ...result,
      status: "degraded",
      detail: "Live handshake could not complete.",
      latencyMs: result.latencyMs + latencyMs,
      liveHandshake: { attempted: true, ok: false, detail: String(error), latencyMs },
      fallbackHint: "Verify the CLI installation, or route to another ready executor.",
    };
  } finally {
    if (cwd && path.dirname(cwd) === tempRoot) {
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    }
  }
}

export async function runExecutorPreflight(options: {
  targets: readonly string[];
  targetSpecs?: readonly PreflightTargetSpec[];
  executors: Record<string, ExecutorDefinition>;
  codexHome?: string;
  probeMode?: "fast" | "live";
  liveProbeTimeoutMs?: number;
  executorRegistry?: RoleExecutorRegistry;
}): Promise<PreflightTargetResult[]> {
  const { probeMode = "fast", liveProbeTimeoutMs = 20_000 } = options;
  const executorRegistry = options.executorRegistry ?? defaultRoleExecutorRegistry;
  const codexHome = options.codexHome ? path.resolve(options.codexHome) : undefined;
  const legacyTargets: PreflightTargetSpec[] = options.targets.map((target) => ({ target }));
  const targetSpecs = options.targetSpecs?.length
    ? [
        ...new Map(
          [...legacyTargets, ...options.targetSpecs].map((spec) => [
            JSON.stringify([spec.target, spec.model, spec.effort]),
            spec,
          ]),
        ).values(),
      ]
    : legacyTargets;
  return Promise.all(
    targetSpecs.map(async (spec): Promise<PreflightTargetResult> => {
      const { target, model: requestedModel, effort: requestedEffort, label } = spec;
      const targetInfo = {
        target,
        ...(label !== undefined ? { label } : {}),
        ...(requestedModel !== undefined ? { requestedModel } : {}),
        ...(requestedEffort !== undefined ? { requestedEffort } : {}),
      };
      const def = Object.hasOwn(options.executors, target)
        ? options.executors[target]
        : Object.hasOwn(KNOWN_EXECUTOR_DEFAULTS, target)
          ? KNOWN_EXECUTOR_DEFAULTS[target]
          : undefined;
      if (!def) {
        return {
          ...targetInfo,
          kind: "unknown",
          status: "blocked",
          detail: `Executor '${target}' was not found.`,
          latencyMs: 0,
        };
      }
      if (def.enabled === false) {
        return {
          ...targetInfo,
          kind: "executor",
          status: "disabled",
          detail: `Resource '${target}' is disabled in the plugin registry.`,
          fallbackHint:
            "Resource is disabled (enabled=false). Ask the user for explicit approval before enabling it.",
          latencyMs: 0,
        };
      }
      const started = performance.now();
      const runtimeOptions = {
        ...(codexHome && def.kind === "codex_cli"
          ? { env: { ...process.env, CODEX_HOME: codexHome } }
          : {}),
        probeAgy: def.kind === "agy_cli" ? ("if_missing" as const) : false,
        executorRegistry,
      };
      const overrides =
        requestedModel || requestedEffort
          ? {
              modelOverride: requestedModel,
              effortOverride: normalizeExecutorEffort(requestedEffort),
            }
          : undefined;
      const runtime = resolveExecutorRuntime(target, def, overrides, runtimeOptions);
      const { open, kind, reason, cooldownUntil } = defaultWorkerCircuitBreaker.check(
        target,
        runtime.effectiveModel,
      );
      if (open) {
        return {
          ...targetInfo,
          kind: "executor",
          status: circuitStatus(kind),
          detail: `Worker circuit is open (${kind}) until ${cooldownUntil}. ${reason}`,
          effectiveModel: runtime.effectiveModel,
          effectiveEffort: runtime.effectiveEffort,
          circuitState: { open, kind, cooldownUntil, reason },
          fallbackHint: circuitFallbackHint(kind),
          latencyMs: Math.round(performance.now() - started),
        };
      }
      const probe = await probeExecutorTarget(target, def, runtime, codexHome, executorRegistry);
      const result = {
        ...probe,
        ...targetInfo,
        latencyMs: Math.round(performance.now() - started),
      };
      const model =
        runtime.effectiveModelSource === "cli_default" ? undefined : runtime.effectiveModel;
      return probeMode === "live"
        ? checkLiveHandshake(result, def, model, liveProbeTimeoutMs, codexHome)
        : result;
    }),
  );
}
