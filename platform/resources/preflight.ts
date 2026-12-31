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
import { resolveWorkerCommand } from "../core/processUtils.js";
import { defaultRoleExecutorRegistry } from "../executors/builtin/index.js";
import type { RoleExecutorRegistry } from "../executors/plugin.js";
import {
  type PreflightCheckReport as ExecutorPreflightCheckReport,
  type PreflightTargetResult as ExecutorPreflightTargetResult,
  type PreflightTargetStatus as ExecutorPreflightTargetStatus,
  KNOWN_EXECUTOR_DEFAULTS,
  runExecutorPreflight,
  runVersionProbe,
} from "../executors/preflight.js";
import { defaultComputeBackendRegistry } from "./computeSession.js";
import type { UnifiedResourceRegistryFile } from "./contracts.js";
import { effectiveComputeMap, pluginRegistryToUnifiedResources } from "./migration.js";
import { defaultResourcePluginRegistry, resolveDisabledTags } from "./registry.js";
import { loadUnifiedResourceRegistry } from "./storage.js";

export type PreflightTargetStatus = ExecutorPreflightTargetStatus | "unimplemented_slot";
export type PreflightTargetResult = Omit<ExecutorPreflightTargetResult, "status"> & {
  status: PreflightTargetStatus;
};
export type PreflightCheckReport<TTtsVoices = unknown> = Omit<
  ExecutorPreflightCheckReport<TTtsVoices>,
  "results"
> & { results: PreflightTargetResult[] };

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

function defaultGodotExportTemplatesDir(): string {
  const home = os.homedir();
  if (process.platform === "win32") {
    return path.join(
      process.env.APPDATA || path.join(home, "AppData", "Roaming"),
      "Godot",
      "export_templates",
    );
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Godot", "export_templates");
  }
  return path.join(
    process.env.XDG_DATA_HOME || path.join(home, ".local", "share"),
    "godot",
    "export_templates",
  );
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
    const rawDir =
      tool.command?.trim() ||
      process.env.GODOT_EXPORT_TEMPLATES_DIR?.trim() ||
      defaultGodotExportTemplatesDir();
    const dir = path.resolve(repoRoot, rawDir);
    const exists = fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory();
    const versions = exists ? findGodotTemplateVersions(dir) : [];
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
      resolvedPath: exists ? dir : undefined,
      detail: matched
        ? `Export templates ready at ${dir} (versions: ${versions.join(", ")}${godotVersion ? `; matched Godot ${godotVersion}` : ""}).`
        : godotVersion
          ? `Installed Godot export template versions: [${versions.join(", ")}], expected '${godotVersion}' under '${dir}'.`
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

function expandRequestedTargets(
  rawTargets: string[],
  knownIds: ReadonlySet<string>,
  computeIds: ReadonlySet<string>,
): string[] {
  const expanded = rawTargets.flatMap((raw) => {
    const token = raw.trim();
    if (!token) return [];
    if (computeIds.has(token)) return [token];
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
  let unified: UnifiedResourceRegistryFile;
  try {
    unified = loadUnifiedResourceRegistry(options.repoRoot, {
      configPath: options.pluginsConfigPath,
      hydrateContext: false,
    }).unified;
  } catch {
    unified = pluginRegistryToUnifiedResources(config);
  }
  const unifiedResources = options.loadConfig
    ? pluginRegistryToUnifiedResources(config).resources
    : unified.resources;
  const computeBackends = effectiveComputeMap(unified);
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
          ...computeBackends.keys(),
        ]),
        new Set(computeBackends.keys()),
      )
    : [
        ...(workersEnabled
          ? Object.keys(executors)
          : [...new Set(["codex-cli", "deterministic-local", ...expertExecutorIds])]),
        ...["ffmpeg", "ffprobe", "chromium", "edge-tts"].filter((id) =>
          tools.some((tool) => tool.id === id),
        ),
      ];

  const uniqueTargets = [...new Set(targets)];
  const executorTargets: string[] = [];
  const otherResults = new Map<string, PreflightTargetResult>();

  const pendingOther = uniqueTargets.map(async (target) => {
    const tool = tools.find((entry) => entry.id === target);
    const parentDetail = tool && disabledParentToolDetail(tool, tools);
    if (parentDetail) {
      otherResults.set(target, { ...disabledTarget(target, "tool"), detail: parentDetail });
      return;
    }
    const provider = providers.find((entry) => entry.id === target);
    const videoProvider = videoProviders.find((entry) => entry.id === target);
    const mcp = mcps.find((entry) => entry.id === target);
    const isExecutor =
      Object.hasOwn(executors, target) ||
      (!tool &&
        !provider &&
        !videoProvider &&
        !mcp &&
        Object.hasOwn(KNOWN_EXECUTOR_DEFAULTS, target));
    if (isExecutor) {
      executorTargets.push(target);
      return;
    }
    if (provider && videoProvider) {
      const unifiedEntry = unifiedResources.find((entry) => entry.id === target);
      if (unifiedEntry) {
        const enabledState = defaultResourcePluginRegistry.evaluateEnabledState(
          unifiedEntry,
          unifiedResources,
        );
        if (!enabledState.enabled) {
          otherResults.set(target, disabledTarget(target, "video_diffusion"));
          return;
        }
        const disabledTags = resolveDisabledTags(unifiedEntry);
        if (
          disabledTags.includes("category:image_provider") &&
          disabledTags.includes("category:video_provider")
        ) {
          otherResults.set(target, {
            ...disabledTarget(target, "video_diffusion"),
            detail: `Both 'category:image_provider' and 'category:video_provider' are disabled via disabledTags for '${target}'.`,
          });
          return;
        }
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
        otherResults.set(target, {
          target,
          kind: "video_diffusion",
          status: mappedStatus,
          detail:
            disabledTags.length > 0
              ? `${report.detail} (disabledTags: ${disabledTags.join(", ")})`
              : report.detail,
          resolvedPath: report.resolvedPath,
          fallbackHint: report.fallbackHint,
          latencyMs: Math.round(performance.now() - probeStart),
        });
        return;
      }
    }
    if (provider) {
      otherResults.set(
        target,
        provider.enabled === false
          ? disabledTarget(target, "diffusion")
          : await probeDiffusionTarget(provider, options.repoRoot),
      );
      return;
    }
    if (videoProvider) {
      otherResults.set(
        target,
        videoProvider.enabled === false
          ? disabledTarget(target, "video_diffusion")
          : await probeVideoDiffusionTarget(videoProvider, options.repoRoot),
      );
      return;
    }
    if (tool?.enabled === false) {
      otherResults.set(target, disabledTarget(target, mcp ? "mcp" : "tool"));
      return;
    }
    if (mcp) {
      otherResults.set(
        target,
        mcp.enabled === false
          ? disabledTarget(target, "mcp")
          : await probeMcpTarget(mcp, options.repoRoot),
      );
      return;
    }
    if (tool) {
      otherResults.set(target, probeToolTarget(tool, options.repoRoot, tools));
      return;
    }
    const compute = computeBackends.get(target);
    if (compute) {
      const probeStart = performance.now();
      const report = await defaultComputeBackendRegistry.probeBackend(target, compute, {
        repoRoot: options.repoRoot,
        probeMode,
        ...(probeMode === "live" ? { timeoutMs: liveProbeTimeoutMs } : {}),
      });
      otherResults.set(target, {
        target,
        kind: "tool",
        status: report.status,
        detail: report.detail,
        resolvedPath: report.resolvedPath,
        fallbackHint: report.fallbackHint,
        latencyMs: Math.round(performance.now() - probeStart),
      });
      return;
    }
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
      otherResults.set(target, {
        target,
        kind: "tool",
        status: mappedStatus,
        detail: report.detail,
        resolvedPath: report.resolvedPath,
        fallbackHint: report.fallbackHint,
        latencyMs: Math.round(performance.now() - probeStart),
      });
      return;
    }
    otherResults.set(target, {
      target,
      kind: "unknown",
      status: "blocked",
      detail: `Target '${target}' was not found in executors, compute backends, providers, domain tools, or companion MCPs.`,
      latencyMs: 0,
    });
  });

  await Promise.all(pendingOther);
  const executorResultsList =
    executorTargets.length > 0
      ? await runExecutorPreflight({
          targets: executorTargets,
          executors,
          codexHome,
          probeMode,
          liveProbeTimeoutMs,
          executorRegistry,
        })
      : [];
  const executorById = new Map(executorResultsList.map((r) => [r.target, r]));
  const results = uniqueTargets
    .map((target) => executorById.get(target) ?? otherResults.get(target))
    .filter((r): r is PreflightTargetResult => Boolean(r));

  const includeTtsVoices =
    !options.targets?.length ||
    targets.some((id) => tools.some((tool) => tool.id === id && tool.category === "tts"));

  return {
    ok: results.every((r) => r.status !== "blocked" && r.status !== "unimplemented_slot"),
    checkedAt: new Date().toISOString(),
    probeMode,
    totalLatencyMs: Math.round(performance.now() - started),
    results,
    ...(includeTtsVoices && options.getTtsVoices
      ? { ttsVoices: options.getTtsVoices(config) }
      : {}),
  };
}
