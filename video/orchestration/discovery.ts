import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  type AgentsConfig,
  AgentsConfigSchema,
  type DetectedAgent,
  WorkerRoleSchema,
} from "../contracts/index.js";
import { resolveCommandOnPath } from "../core/envCheck.js";
import { loadProjectEnv } from "../core/envLoader.js";
import { shortId } from "../core/hash.js";
import { inspectLocalCliDefaults } from "../core/workerRuntime.js";

const localId = "deterministic-local";
const apiId = "builtin-api";
const cliAgents = [
  { id: "codex-cli", kind: "codex_cli", binary: "codex" },
  { id: "claude-cli", kind: "claude_cli", binary: "claude" },
  { id: "gemini-cli", kind: "gemini_cli", binary: "gemini" },
  { id: "agy-cli", kind: "agy_cli", binary: "agy" },
] as const;

export class AgentsConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AgentsConfigError";
  }
}

const windowsApps = /(?:^|[\\/])WindowsApps(?:[\\/]|$)/i;

export function workerProcessEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (process.platform === "win32") {
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "Path";
    env[pathKey] = env[pathKey]
      ?.split(path.delimiter)
      .filter((entry) => !windowsApps.test(entry.replaceAll('"', "")))
      .join(path.delimiter);
  }
  return env;
}

export function resolveWorkerCommand(binary: string): string | undefined {
  if (process.platform !== "win32") {
    return path.isAbsolute(binary)
      ? fs.existsSync(binary)
        ? binary
        : undefined
      : resolveCommandOnPath(binary);
  }
  const launchable = (filename: string) =>
    !windowsApps.test(filename) && /\.(exe|com|cmd|bat)$/i.test(filename);
  const resolved = path.isAbsolute(binary) ? binary : resolveCommandOnPath(binary);
  if (
    resolved &&
    launchable(resolved) &&
    fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()
  )
    return resolved;
  const directories = path.isAbsolute(binary)
    ? [path.dirname(binary)]
    : (Object.entries(workerProcessEnv()).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "")
        .split(path.delimiter)
        .filter(Boolean);
  for (const directory of directories) {
    for (const extension of ["", ".exe", ".com", ".cmd", ".bat"]) {
      const candidate = path.resolve(
        directory.replaceAll('"', ""),
        path.basename(binary) + extension,
      );
      if (launchable(candidate) && fs.statSync(candidate, { throwIfNoEntry: false })?.isFile())
        return candidate;
    }
  }
  return undefined;
}

export function workerCommand(binary: string, args: string[]) {
  if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(binary)) {
    return { command: binary, args, windowsVerbatimArguments: false };
  }
  // Keep quoting balanced across cmd.exe and the batch shim's argument forwarding.
  function quote(value: string): string {
    if (/[\r\n\0]/.test(value)) throw new Error("Windows batch arguments must fit on one line");
    return `"${value
      .replace(/(\\*)"/g, '$1$1""')
      .replace(/(\\*)$/, "$1$1")
      .replace(/%/g, "%%cd:~,%")}"`;
  }
  return {
    command: process.env.ComSpec ?? "cmd.exe",
    args: ["/d", "/v:off", "/s", "/c", `"${[binary, ...args].map(quote).join(" ")}"`],
    windowsVerbatimArguments: true,
  };
}

export function detectLocalAgents(): DetectedAgent[] {
  const detected: DetectedAgent[] = cliAgents.map((agent) => {
    const resolvedPath = resolveWorkerCommand(agent.binary);
    const cliDefaults = inspectLocalCliDefaults(agent.kind, { binary: resolvedPath });
    const modelMeta = {
      ...(cliDefaults.defaultModel ? { defaultModel: cliDefaults.defaultModel } : {}),
      ...(cliDefaults.defaultEffort ? { defaultEffort: cliDefaults.defaultEffort } : {}),
      ...(cliDefaults.availableModels.length > 0
        ? { availableModels: cliDefaults.availableModels }
        : {}),
    };
    const capabilities = { supportsHeadless: true, supportsMultimodal: true };
    if (agent.kind === "agy_cli") {
      return {
        ...agent,
        ...capabilities,
        ...modelMeta,
        resolvedPath,
        available: !cliDefaults.unavailableReason,
        notes: cliDefaults.unavailableReason,
      };
    }
    if (!resolvedPath)
      return {
        ...agent,
        ...capabilities,
        ...modelMeta,
        available: false,
        notes: "Command not found on PATH",
      };
    try {
      const { command, args, windowsVerbatimArguments } = workerCommand(resolvedPath, [
        "--version",
      ]);
      const probe = spawnSync(command, args, {
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
        windowsVerbatimArguments,
        stdio: ["ignore", "pipe", "pipe"],
        env: workerProcessEnv(),
      });
      if (probe.error || probe.status !== 0) throw new Error("Version probe failed");
      const version = (probe.stdout || probe.stderr)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      return { ...agent, ...capabilities, ...modelMeta, resolvedPath, version, available: true };
    } catch {
      return {
        ...agent,
        ...capabilities,
        ...modelMeta,
        resolvedPath,
        available: false,
        notes: "Version probe failed or timed out",
      };
    }
  });
  const apiDefaults = inspectLocalCliDefaults("builtin_api");
  return [
    ...detected,
    {
      id: apiId,
      binary: apiId,
      kind: "builtin_api",
      defaultModel: apiDefaults.defaultModel,
      availableModels: apiDefaults.availableModels,
      supportsHeadless: true,
      supportsMultimodal: true,
      available: [
        "VIDEOCREATOR_API_KEY",
        "AGENTFORGE_API_KEY",
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
      ].some((name) => Boolean(process.env[name]?.trim())),
    },
    {
      id: localId,
      binary: localId,
      kind: "deterministic_local",
      defaultModel: "deterministic-local",
      available: true,
      supportsHeadless: true,
      supportsMultimodal: false,
    },
  ];
}

export function buildDefaultAgentsConfig(detected = detectLocalAgents()): AgentsConfig {
  const isHeadless = (id: string) =>
    detected.some((agent) => agent.id === id && agent.available && agent.supportsHeadless);
  const bind = (preferred: string[], skills: string[]) => ({
    primary: preferred.find(isHeadless) ?? localId,
    fallback: localId,
    skills,
  });
  return validateAgentsConfig({
    brains: { mode: "external_only", recommended: "external" },
    executors: {
      ...Object.fromEntries(cliAgents.map(({ id, kind, binary }) => [id, { kind, binary }])),
      [apiId]: { kind: "builtin_api" },
      [localId]: { kind: "deterministic_local" },
    },
    workers: {
      director: bind(
        ["claude-cli", "codex-cli"],
        ["product-promo", "tech-explainer", "code-video", "video-shotcraft"],
      ),
      template_filler: {
        primary: detected.some((agent) => agent.id === apiId && agent.available) ? apiId : localId,
        fallback: localId,
        skills: ["marketing-batch", "motion-poster", "code-video-showcase"],
      },
      shot_coder: bind(
        ["codex-cli", "claude-cli"],
        ["ui-demo", "data-viz", "remotion-markup", "remotion-best-practices", "playwright"],
      ),
      visual_reviewer: bind(["claude-cli", "codex-cli"], ["visual-qc-review", "code-video"]),
    },
  });
}

export function validateAgentsConfig(raw: unknown): AgentsConfig {
  const parsed = AgentsConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AgentsConfigError(
      parsed.error.issues
        .map(({ path: field, message }) => `${field.join(".") || "config"}: ${message}`)
        .join("; "),
    );
  }
  const config = parsed.data;
  const check = (field: string, id: string | undefined) => {
    if (id !== undefined && !Object.hasOwn(config.executors, id)) {
      throw new AgentsConfigError(`${field} references unknown executor '${id}'`);
    }
  };
  for (const role of WorkerRoleSchema.options) {
    check(`workers.${role}.primary`, config.workers[role].primary);
    check(`workers.${role}.fallback`, config.workers[role].fallback);
  }
  return config;
}

export function loadOrCreateAgentsConfig(
  repoRoot: string,
  configPath?: string,
): {
  config: AgentsConfig;
  configPath: string;
  detected: DetectedAgent[];
} {
  loadProjectEnv(repoRoot);
  const filename = path.resolve(repoRoot, configPath ?? "videocreator.agents.json");
  const detected = detectLocalAgents();
  const read = () =>
    validateAgentsConfig(JSON.parse(fs.readFileSync(filename, "utf8").replace(/^\uFEFF/, "")));
  let config: AgentsConfig;
  try {
    try {
      config = read();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      config = buildDefaultAgentsConfig(detected);
      writeConfig(filename, config, true);
      config = read();
    }
  } catch (error) {
    throw new AgentsConfigError(
      `Could not load agents config '${filename}': ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return { config, configPath: filename, detected };
}

function writeConfig(filename: string, config: AgentsConfig, createOnly = false): void {
  const temporary = path.join(path.dirname(filename), `.${shortId("agents")}.tmp`);
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
  });
  try {
    if (createOnly) {
      try {
        fs.linkSync(temporary, filename);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    } else {
      fs.renameSync(temporary, filename);
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function saveAgentsConfig(configPath: string, config: AgentsConfig): AgentsConfig {
  const validated = validateAgentsConfig(config);
  const filename = path.resolve(configPath);
  try {
    writeConfig(filename, validated);
  } catch (error) {
    throw new AgentsConfigError(`Could not save agents config '${filename}'`, { cause: error });
  }
  return validated;
}
