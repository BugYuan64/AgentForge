import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  findBrowserExecutable,
  findGodotTemplateVersions,
  normalizeGodotVersion,
  resolveCommandOnPath,
} from "../config/envCheck.js";
import {
  disabledParentToolDetail,
  loadRootPluginRegistry,
  prefersTopLevelRoles,
  resolveRegistryRoleBinding,
} from "../config/registryKernel.js";
import {
  allDomainTools,
  allImageProviders,
  collectMcpCapableResources,
  type DiffusionProviderPlugin,
  type ExternalMcpPlugin,
  isUnadaptedL0ToolId,
  type PluginRegistryConfig,
  type ToolchainPlugin,
  type VideoProviderPlugin,
} from "../contracts/pluginRegistry.js";
import { pluginRegistryToUnifiedResources } from "../resources/migration.js";
import { defaultResourcePluginRegistry } from "../resources/registry.js";
import { defaultRoleExecutorRegistry } from "./builtin/index.js";
import { classifyUpstreamWorkerFailure, defaultWorkerCircuitBreaker } from "./circuitBreaker.js";
import {
  buildAgyIsolationSettings,
  buildClaudeIsolationBundle,
  DEFAULT_CODEX_WORKER_PROFILE_BASE,
  readCodexUserConfigMeta,
  syncCodexWorkerProfile,
} from "./isolation.js";
import type { RoleExecutorRegistry } from "./plugin.js";
import {
  buildSafeSpawnInvocation,
  killProcessSignal,
  resolveWorkerCommand,
  sanitizeWorkerEnv,
  terminateProcessTree,
} from "./processUtils.js";
import { agyModelEffort, type ExecutorDefinition, resolveExecutorRuntime } from "./runtime.js";

const workerCommand = buildSafeSpawnInvocation;
const workerProcessEnv = sanitizeWorkerEnv;

export type PreflightTargetStatus = "ready" | "degraded" | "blocked" | "disabled";

export interface PreflightTargetResult {
  target: string;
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

const KNOWN_EXECUTOR_DEFAULTS: Record<string, ExecutorDefinition> = {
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

function runVersionProbe(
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

async function probeHttpReachable(
  url: string,
  timeoutMs = 1_500,
): Promise<{ reachable: boolean; status?: number; detail: string }> {
  try {
    const res = await fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return {
      reachable: res.status < 500,
      status: res.status,
      detail: `HTTP ${res.status}`,
    };
  } catch (error) {
    return {
      reachable: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

async function probeExecutorTarget(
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
      model: def.model,
      effort: def.effort,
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
    (def.kind === "codex_cli"
      ? "codex"
      : def.kind === "claude_cli"
        ? "claude"
        : def.kind === "agy_cli"
          ? "agy"
          : "gemini");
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

    // Verify `codex exec -p agentforge-worker --help` exits cleanly without config.toml transport errors.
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

function circuitStatus(kind?: string): PreflightTargetStatus {
  return kind === "http_403_auth" ? "blocked" : "degraded";
}

function circuitFallbackHint(kind?: string): string {
  return kind === "http_403_auth"
    ? "Verify the worker credentials and upstream client access, or route to another ready executor."
    : "Use another ready executor or retry after the cooldown expires.";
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

async function checkLiveHandshake(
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
          "plan",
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

function resolveToolCommand(repoRoot: string, command: string): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  if (path.isAbsolute(trimmed)) {
    return fs.statSync(trimmed, { throwIfNoEntry: false })?.isFile() ? trimmed : undefined;
  }
  if (trimmed.startsWith(".") || /[\\/]/.test(trimmed)) {
    const resolved = path.resolve(repoRoot, trimmed);
    return fs.statSync(resolved, { throwIfNoEntry: false })?.isFile() ? resolved : undefined;
  }
  return resolveWorkerCommand(trimmed) ?? resolveCommandOnPath(trimmed);
}

function probeToolTarget(
  tool: ToolchainPlugin,
  repoRoot: string,
  tools: ToolchainPlugin[],
): PreflightTargetResult {
  const started = performance.now();
  if (isUnadaptedL0ToolId(tool.id)) {
    return {
      target: tool.id,
      kind: "tool",
      status: "blocked",
      detail: `No runtime plugin adapter is registered for '${tool.id}' yet (unimplemented_slot — adapt before pooling).`,
      latencyMs: Math.round(performance.now() - started),
    };
  }
  if (tool.id === "chromium") {
    const customCmd = tool.command?.trim();
    const resolvedPath =
      (customCmd ? resolveToolCommand(repoRoot, customCmd) : undefined) ?? findBrowserExecutable();
    return {
      target: tool.id,
      kind: "tool",
      status: resolvedPath ? "ready" : "blocked",
      resolvedPath,
      detail: resolvedPath
        ? `Browser executable ready at ${resolvedPath}.`
        : "No Chromium/Chrome executable found.",
      fallbackHint: resolvedPath
        ? undefined
        : "Install Chrome/Edge or configure browserCapture.chromium.command.",
      latencyMs: Math.round(performance.now() - started),
    };
  }

  if (tool.id === "openai-tts") {
    const keyConfigured = Boolean(tool.apiKeyEnv && process.env[tool.apiKeyEnv]?.trim());
    const baseConfigured = !tool.baseUrlEnv || Boolean(process.env[tool.baseUrlEnv]?.trim());
    const ready = keyConfigured && baseConfigured;
    return {
      target: tool.id,
      kind: "tool",
      status: ready ? "ready" : "blocked",
      detail: ready
        ? `OpenAI-compatible TTS configured via ${tool.apiKeyEnv}.`
        : !keyConfigured
          ? `Missing ${tool.apiKeyEnv ?? "VIDEOCREATOR_TTS_API_KEY"} env variable.`
          : `Missing ${tool.baseUrlEnv} env variable.`,
      fallbackHint: "Use edge-tts (local neural TTS) or deterministic TTS.",
      latencyMs: Math.round(performance.now() - started),
    };
  }

  if (tool.id === "godot-export-templates") {
    const rawDir = tool.command?.trim();
    const dir = rawDir
      ? path.isAbsolute(rawDir)
        ? rawDir
        : path.resolve(repoRoot, rawDir)
      : undefined;
    const exists = Boolean(dir && fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory());
    if (!exists || !dir) {
      return {
        target: tool.id,
        kind: "tool",
        status: "blocked",
        detail: "Godot export templates root directory not configured or missing.",
        latencyMs: Math.round(performance.now() - started),
      };
    }
    const versions = findGodotTemplateVersions(dir);
    const godotTool = tools.find((entry) => entry.id === "godot" && entry.enabled);
    const godotPath = godotTool?.command
      ? resolveToolCommand(repoRoot, godotTool.command)
      : undefined;
    const godotVersion = godotPath
      ? normalizeGodotVersion(runVersionProbe(godotPath, ["--version"]).output)
      : undefined;
    const matched = godotVersion ? versions.includes(godotVersion) : versions.length > 0;
    return {
      target: tool.id,
      kind: "tool",
      status: matched ? "ready" : "blocked",
      resolvedPath: dir,
      detail: matched
        ? `Export templates ready at ${dir} (versions: ${versions.join(", ")}${godotVersion ? `; matched Godot ${godotVersion}` : ""}).`
        : godotVersion
          ? `Export templates at ${dir} have [${versions.join(", ")}], expected exact match for Godot '${godotVersion}'.`
          : `No non-empty Godot export templates found under ${dir}.`,
      latencyMs: Math.round(performance.now() - started),
    };
  }

  const command = tool.command?.trim();
  if (!command) {
    return {
      target: tool.id,
      kind: "tool",
      status: "blocked",
      detail: `Tool '${tool.id}' has no command configured.`,
      latencyMs: Math.round(performance.now() - started),
    };
  }

  const resolvedPath = resolveToolCommand(repoRoot, command);
  if (!resolvedPath) {
    return {
      target: tool.id,
      kind: "tool",
      status: "blocked",
      detail: `Command '${command}' for tool '${tool.id}' not found on PATH or repo root.`,
      fallbackHint:
        tool.id === "edge-tts"
          ? "Install edge-tts (`pip install edge-tts`) or fall back to deterministic TTS."
          : undefined,
      latencyMs: Math.round(performance.now() - started),
    };
  }

  const probeArgs = (tool.probeArgs?.length ? tool.probeArgs : ["--version"]).map((arg) => {
    if (
      !arg.startsWith("-") &&
      !path.isAbsolute(arg) &&
      /[\\/]/.test(arg) &&
      fs.statSync(path.resolve(repoRoot, arg), { throwIfNoEntry: false })?.isFile()
    ) {
      return path.resolve(repoRoot, arg);
    }
    return arg;
  });
  const probe = runVersionProbe(resolvedPath, probeArgs);
  if (!probe.ok) {
    return {
      target: tool.id,
      kind: "tool",
      status: "blocked",
      resolvedPath,
      detail: `'${command} ${probeArgs.join(" ")}' failed: ${probe.stderr || probe.output || "non-zero exit"}`,
      latencyMs: Math.round(performance.now() - started),
    };
  }

  return {
    target: tool.id,
    kind: "tool",
    status: "ready",
    resolvedPath,
    detail: `${probe.output || tool.id} ready.`,
    latencyMs: Math.round(performance.now() - started),
  };
}

async function probeMcpTarget(
  mcp: Pick<ExternalMcpPlugin, "id" | "transport" | "command" | "url">,
  repoRoot: string,
): Promise<PreflightTargetResult> {
  const started = performance.now();
  if (mcp.transport === "http") {
    if (!mcp.url) {
      return {
        target: mcp.id,
        kind: "mcp",
        status: "blocked",
        detail: `HTTP MCP '${mcp.id}' has no url configured.`,
        latencyMs: Math.round(performance.now() - started),
      };
    }
    const ping = await probeHttpReachable(mcp.url);
    return {
      target: mcp.id,
      kind: "mcp",
      status: ping.reachable ? "ready" : "blocked",
      detail: ping.reachable
        ? `HTTP MCP '${mcp.id}' reachable (${ping.detail}).`
        : `HTTP MCP '${mcp.id}' unreachable at ${mcp.url}: ${ping.detail}`,
      fallbackHint: ping.reachable ? undefined : "Start the remote MCP server or skip this MCP.",
      latencyMs: Math.round(performance.now() - started),
    };
  }

  const command = mcp.command?.trim();
  if (!command) {
    return {
      target: mcp.id,
      kind: "mcp",
      status: "blocked",
      detail: `Stdio MCP '${mcp.id}' has no command configured.`,
      latencyMs: Math.round(performance.now() - started),
    };
  }
  const resolvedPath = resolveToolCommand(repoRoot, command);
  if (!resolvedPath) {
    return {
      target: mcp.id,
      kind: "mcp",
      status: "blocked",
      detail: `Command '${command}' for MCP '${mcp.id}' not found on PATH.`,
      fallbackHint: "Install the companion CLI or proceed without this optional MCP.",
      latencyMs: Math.round(performance.now() - started),
    };
  }

  // Extra live service heartbeat for local ComfyUI if probing comfy-mcp/comfyui-mcp/comfyui-video-mcp.
  if (mcp.id === "comfy-mcp" || mcp.id === "comfyui-mcp" || mcp.id === "comfyui-video-mcp") {
    const comfyUrl = `${(process.env.COMFY_URL?.trim() || "http://127.0.0.1:8188").replace(/\/+$/, "")}/system_stats`;
    const ping = await probeHttpReachable(comfyUrl, 1_500);
    if (!ping.reachable) {
      return {
        target: mcp.id,
        kind: "mcp",
        status: "degraded",
        resolvedPath,
        detail: `CLI '${command}' found, but local ComfyUI endpoint (${comfyUrl}) is not reachable (${ping.detail}).`,
        fallbackHint:
          "Start local ComfyUI, use external Brain image generation (maxConcurrency<=2), or fall back to procedural SVG/Remotion.",
        latencyMs: Math.round(performance.now() - started),
      };
    }
  }

  return {
    target: mcp.id,
    kind: "mcp",
    status: "ready",
    resolvedPath,
    detail: `Stdio MCP '${mcp.id}' launcher '${command}' ready.`,
    latencyMs: Math.round(performance.now() - started),
  };
}

async function probeDiffusionTarget(
  provider: DiffusionProviderPlugin,
  repoRoot: string,
): Promise<PreflightTargetResult> {
  const started = performance.now();
  if (provider.kind === "external_brain_agent" || provider.kind === "external_agent_import") {
    return {
      target: provider.id,
      kind: "diffusion",
      status: "ready",
      detail: "External image generation handoff enabled (import_reference).",
      latencyMs: Math.round(performance.now() - started),
    };
  }
  if (provider.kind === "mcp_tool") {
    if (!provider.transport) {
      return {
        target: provider.id,
        kind: "diffusion",
        status: "blocked",
        detail: "MCP image provider has no transport configured.",
        latencyMs: Math.round(performance.now() - started),
      };
    }
    const mcpResult = await probeMcpTarget(
      { ...provider, transport: provider.transport },
      repoRoot,
    );
    return {
      target: provider.id,
      kind: "diffusion",
      status: mcpResult.status,
      resolvedPath: mcpResult.resolvedPath,
      detail: `MCP diffusion provider (${provider.id}/${provider.mcpToolName ?? "default"}): ${mcpResult.detail}`,
      fallbackHint: mcpResult.fallbackHint,
      latencyMs: Math.round(performance.now() - started),
    };
  }
  if (provider.kind === "openai_compatible_image") {
    const hasKey = Boolean(provider.apiKeyEnv && process.env[provider.apiKeyEnv]?.trim());
    const hasBaseUrl = Boolean(
      provider.endpointUrl?.trim() ||
        (provider.baseUrlEnv && process.env[provider.baseUrlEnv]?.trim()),
    );
    const hasModel = Boolean(!provider.modelEnv || process.env[provider.modelEnv]?.trim());
    const ready = hasKey && hasBaseUrl && hasModel;
    return {
      target: provider.id,
      kind: "diffusion",
      status: ready ? "ready" : "blocked",
      detail: ready
        ? `OpenAI-compatible image provider configured via ${provider.apiKeyEnv}.`
        : !hasKey
          ? `Missing ${provider.apiKeyEnv ?? "API key"} env variable.`
          : !hasBaseUrl
            ? `Missing endpointUrl or ${provider.baseUrlEnv ?? "baseUrlEnv"} configuration.`
            : `Missing ${provider.modelEnv ?? "modelEnv"} env variable.`,
      latencyMs: Math.round(performance.now() - started),
    };
  }
  if (provider.kind === "http_protocol") {
    if (!provider.endpointUrl) {
      return {
        target: provider.id,
        kind: "diffusion",
        status: "blocked",
        detail: "HTTP diffusion provider has no endpointUrl configured.",
        latencyMs: Math.round(performance.now() - started),
      };
    }
    const ping = await probeHttpReachable(provider.endpointUrl, 1_500);
    return {
      target: provider.id,
      kind: "diffusion",
      status: ping.reachable ? "ready" : "blocked",
      detail: ping.reachable
        ? `HTTP diffusion endpoint reachable (${ping.detail}).`
        : `HTTP diffusion endpoint unreachable: ${ping.detail}`,
      latencyMs: Math.round(performance.now() - started),
    };
  }
  const binary =
    provider.command?.trim() ||
    (provider.kind === "codex_cli" ? "codex" : provider.kind === "agy_cli" ? "agy" : "");
  const resolvedPath = binary ? resolveToolCommand(repoRoot, binary) : undefined;
  return {
    target: provider.id,
    kind: "diffusion",
    status: resolvedPath ? "ready" : "blocked",
    resolvedPath,
    detail: resolvedPath
      ? `CLI diffusion provider '${provider.id}' (${provider.kind}) resolved at ${resolvedPath}.`
      : `CLI command '${binary || "(unset)"}' not found for diffusion provider '${provider.id}'.`,
    latencyMs: Math.round(performance.now() - started),
  };
}

async function probeVideoDiffusionTarget(
  provider: VideoProviderPlugin,
  repoRoot: string,
): Promise<PreflightTargetResult> {
  const started = performance.now();
  if (provider.kind === "external_brain_agent") {
    return {
      target: provider.id,
      kind: "video_diffusion",
      status: "ready",
      detail: "External video generation handoff enabled (import_reference).",
      latencyMs: Math.round(performance.now() - started),
    };
  }
  if (provider.kind === "mcp_tool") {
    if (!provider.transport) {
      return {
        target: provider.id,
        kind: "video_diffusion",
        status: "blocked",
        detail: "MCP video provider has no transport configured.",
        latencyMs: Math.round(performance.now() - started),
      };
    }
    const mcpResult = await probeMcpTarget(
      {
        id: provider.id,
        transport: provider.transport,
        command: provider.command,
        url: provider.url,
      },
      repoRoot,
    );
    return {
      target: provider.id,
      kind: "video_diffusion",
      status: mcpResult.status,
      resolvedPath: mcpResult.resolvedPath,
      detail: `MCP video diffusion provider (${provider.id}/${provider.mcpToolName ?? "default"}): ${mcpResult.detail}`,
      fallbackHint: mcpResult.fallbackHint,
      latencyMs: Math.round(performance.now() - started),
    };
  }
  if (provider.kind === "http_api") {
    const baseUrlEnv = provider.baseUrlEnv?.trim();
    const apiKeyEnv = provider.apiKeyEnv?.trim();
    const modelEnv = provider.modelEnv?.trim();
    const baseUrl = baseUrlEnv ? process.env[baseUrlEnv]?.trim() : undefined;
    const apiKey = apiKeyEnv ? process.env[apiKeyEnv]?.trim() : undefined;
    const model = (modelEnv ? process.env[modelEnv]?.trim() : undefined) || provider.defaultModel;
    const missing: string[] = [];
    if (!baseUrl) missing.push(baseUrlEnv ?? "baseUrlEnv");
    if (!apiKey) missing.push(apiKeyEnv ?? "apiKeyEnv");
    if (!model) missing.push(modelEnv ?? "defaultModel");
    const validScheme = /^https?:\/\//i.test(baseUrl ?? "");
    const ready = missing.length === 0 && validScheme;
    return {
      target: provider.id,
      kind: "video_diffusion",
      status: ready ? "ready" : "blocked",
      detail: ready
        ? `HTTP video API provider '${provider.id}' configured (${baseUrlEnv ?? "env"}, endpoint=${provider.endpointPath ?? "/videos"}, model=${model}).`
        : `HTTP video API provider '${provider.id}' missing/invalid env: ${missing.join(", ") || "invalid baseUrl scheme"}.`,
      fallbackHint: ready
        ? undefined
        : "Set the configured env vars in gitignored .env (never commit API keys).",
      latencyMs: Math.round(performance.now() - started),
    };
  }
  const binary = provider.command?.trim() || "";
  let resolvedPath = binary ? resolveToolCommand(repoRoot, binary) : undefined;
  if (!resolvedPath && binary === "kling-plugin") {
    const home = process.env.USERPROFILE ?? process.env.HOME;
    const candidate = home
      ? process.platform === "win32"
        ? path.join(home, ".kling", "bin", "kling-plugin.cmd")
        : path.join(home, ".kling", "bin", "kling-plugin")
      : undefined;
    if (candidate && fs.existsSync(candidate)) resolvedPath = candidate;
  }
  return {
    target: provider.id,
    kind: "video_diffusion",
    status: resolvedPath ? "ready" : "blocked",
    resolvedPath,
    detail: resolvedPath
      ? `CLI video diffusion provider '${provider.id}' resolved at ${resolvedPath}.`
      : `CLI command '${binary || "(unset)"}' not found for video diffusion provider '${provider.id}'.`,
    latencyMs: Math.round(performance.now() - started),
  };
}

const DOMAIN_TARGET_GROUPS: Record<string, string[]> = {
  video: ["ffmpeg", "ffprobe", "chromium", "edge-tts", "kokoro-local"],
  video_diffusion: ["kling-cli", "comfyui-video-mcp"],
  image: ["chromium", "external-brain-image-gen", "agy-image", "codex-image", "comfyui-mcp"],
  modeling: ["blender-3d", "sculta-mcp"],
  game: ["godot", "godot-export-templates"],
};

function expandRequestedTargets(rawTargets: string[], knownIds: ReadonlySet<string>): string[] {
  const expanded = rawTargets.flatMap((raw) => {
    const token = raw.trim();
    if (!token) return [];
    const group = Object.hasOwn(DOMAIN_TARGET_GROUPS, token.toLowerCase())
      ? DOMAIN_TARGET_GROUPS[token.toLowerCase()]
      : undefined;
    return group ? group.filter((id) => knownIds.has(id)) : [token];
  });
  return [...new Set(expanded)];
}

function disabledTarget(
  target: string,
  kind: PreflightTargetResult["kind"],
): PreflightTargetResult {
  return {
    target,
    kind,
    status: "disabled",
    detail: `Resource '${target}' is disabled in the plugin registry.`,
    fallbackHint:
      "Resource is disabled (enabled=false). Ask the user for explicit approval before enabling it.",
    latencyMs: 0,
  };
}

export async function runPreflightCheck<TTtsVoices = unknown>(options: {
  repoRoot: string;
  pluginsConfigPath?: string;
  targets?: string[];
  codexHome?: string;
  probeMode?: "fast" | "live";
  liveProbeTimeoutMs?: number;
  executorRegistry?: RoleExecutorRegistry;
  loadConfig?: (repoRoot: string, configPath?: string) => PluginRegistryConfig;
  getTtsVoices?: (config: PluginRegistryConfig) => TTtsVoices;
}): Promise<PreflightCheckReport<TTtsVoices>> {
  const started = performance.now();
  const { probeMode = "fast", liveProbeTimeoutMs = 20_000 } = options;
  const executorRegistry = options.executorRegistry ?? defaultRoleExecutorRegistry;
  const codexHome = options.codexHome ? path.resolve(options.codexHome) : undefined;
  const config = options.loadConfig
    ? options.loadConfig(options.repoRoot, options.pluginsConfigPath)
    : loadRootPluginRegistry(options.repoRoot, { configPath: options.pluginsConfigPath }).config;
  const tools = allDomainTools(config);
  const providers = allImageProviders(config);
  const videoProviders = config.videoProviders;
  const mcps = collectMcpCapableResources(config);
  const preferTopLevelRoles = prefersTopLevelRoles(config.schemaVersion);
  const executors = preferTopLevelRoles
    ? { ...config.workers.executors, ...config.executors }
    : { ...config.executors, ...config.workers.executors };
  const workersEnabled = preferTopLevelRoles
    ? (config.roles?.workers?.enabled ?? config.workers.enabled)
    : config.workers.enabled;
  const unifiedResources = pluginRegistryToUnifiedResources(config).resources;
  const expertExecutorIds = [
    resolveRegistryRoleBinding(config, "director"),
    resolveRegistryRoleBinding(config, "visual_reviewer"),
  ].flatMap((slot) => {
    if (!slot || slot.enabled === false) return [];
    return [
      slot.primary,
      ...(slot.fallback ? [slot.fallback] : []),
      ...(slot.adapters?.length ? slot.adapters : (slot.candidates ?? []))
        .filter((c) => c.enabled)
        .map((c) => c.executorId),
    ].filter((id): id is string => Boolean(id && Object.hasOwn(executors, id)));
  });
  const targets = options.targets?.length
    ? expandRequestedTargets(
        options.targets,
        new Set([
          ...Object.keys(executors),
          ...[...tools, ...providers, ...videoProviders, ...mcps].map(({ id }) => id),
          ...unifiedResources.map(({ id }) => id),
        ]),
      )
    : [
        ...(workersEnabled
          ? Object.keys(executors)
          : [...new Set(["codex-cli", "deterministic-local", ...expertExecutorIds])]),
        ...["ffmpeg", "ffprobe", "chromium", "edge-tts"].filter((id) =>
          tools.some((tool) => tool.id === id),
        ),
      ];

  const results = await Promise.all(
    [...new Set(targets)].map(async (target): Promise<PreflightTargetResult> => {
      const tool = tools.find((entry) => entry.id === target);
      const parentDetail = tool && disabledParentToolDetail(tool, tools);
      if (parentDetail) return { ...disabledTarget(target, "tool"), detail: parentDetail };
      const provider = providers.find((entry) => entry.id === target);
      const videoProvider = videoProviders.find((entry) => entry.id === target);
      const mcp = mcps.find((entry) => entry.id === target);
      const def = Object.hasOwn(executors, target)
        ? executors[target]
        : !tool && !provider && !mcp && Object.hasOwn(KNOWN_EXECUTOR_DEFAULTS, target)
          ? KNOWN_EXECUTOR_DEFAULTS[target]
          : undefined;
      if (def) {
        if (def.enabled === false) return disabledTarget(target, "executor");
        const started = performance.now();
        const runtimeOptions = {
          ...(codexHome && def.kind === "codex_cli"
            ? { env: { ...process.env, CODEX_HOME: codexHome } }
            : {}),
          probeAgy: def.kind === "agy_cli" ? ("if_missing" as const) : false,
          executorRegistry,
        };
        const runtime = resolveExecutorRuntime(target, def, undefined, runtimeOptions);
        const { open, kind, reason, cooldownUntil } = defaultWorkerCircuitBreaker.check(
          target,
          runtime.effectiveModel,
        );
        if (open) {
          return {
            target,
            kind: "executor",
            status: circuitStatus(kind),
            detail: `Worker circuit is open (${kind}) until ${cooldownUntil}. ${reason}`,
            effectiveModel: runtime.effectiveModel,
            effectiveEffort: runtime.effectiveEffort,
            circuitState: { open, kind, reason, cooldownUntil },
            fallbackHint: circuitFallbackHint(kind),
            latencyMs: Math.round(performance.now() - started),
          };
        }
        const result = await probeExecutorTarget(target, def, runtime, codexHome, executorRegistry);
        result.latencyMs = Math.round(performance.now() - started);
        const model =
          runtime.effectiveModelSource === "cli_default" ? undefined : runtime.effectiveModel;
        return probeMode === "live"
          ? checkLiveHandshake(result, def, model, liveProbeTimeoutMs, codexHome)
          : result;
      }
      if (provider) {
        return provider.enabled === false
          ? disabledTarget(target, "diffusion")
          : probeDiffusionTarget(provider, options.repoRoot);
      }
      if (videoProvider) {
        return videoProvider.enabled === false
          ? disabledTarget(target, "video_diffusion")
          : probeVideoDiffusionTarget(videoProvider, options.repoRoot);
      }
      if (tool?.enabled === false) return disabledTarget(target, mcp ? "mcp" : "tool");
      if (mcp)
        return mcp.enabled === false
          ? disabledTarget(target, "mcp")
          : probeMcpTarget(mcp, options.repoRoot);
      if (tool) return probeToolTarget(tool, options.repoRoot, tools);
      const unifiedEntry = unifiedResources.find((entry) => entry.id === target);
      if (unifiedEntry) {
        const probeStart = performance.now();
        const report = await defaultResourcePluginRegistry.probeEntry(
          unifiedEntry,
          unifiedResources,
          { repoRoot: options.repoRoot },
        );
        const mappedStatus: PreflightTargetStatus =
          report.status === "ready"
            ? "ready"
            : report.status === "disabled"
              ? "disabled"
              : report.status === "degraded"
                ? "degraded"
                : "blocked";
        return {
          target,
          kind: "tool",
          status: mappedStatus,
          detail: report.detail,
          resolvedPath: report.resolvedPath,
          fallbackHint: report.fallbackHint,
          latencyMs: Math.round(performance.now() - probeStart),
        };
      }
      return {
        target,
        kind: "unknown",
        status: "blocked",
        detail: `Target '${target}' was not found in executors, image providers, domain tools, or companion MCPs.`,
        latencyMs: 0,
      };
    }),
  );

  const includeTtsVoices =
    !options.targets?.length ||
    targets.some((id) => tools.some((tool) => tool.id === id && tool.category === "tts"));

  return {
    ok: results.every((r) => r.status !== "blocked"),
    checkedAt: new Date().toISOString(),
    probeMode,
    totalLatencyMs: Math.round(performance.now() - started),
    results,
    ...(includeTtsVoices && options.getTtsVoices
      ? { ttsVoices: options.getTtsVoices(config) }
      : {}),
  };
}
