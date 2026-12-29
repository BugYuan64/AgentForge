import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sha256CanonicalJson } from "../core/hash.js";
import { resolveContainedPlatformPath } from "../core/paths.js";

export { sanitizeWorkerEnv } from "./processUtils.js";

export const DEFAULT_CODEX_WORKER_PROFILE_BASE = "agentforge-worker" as const;

export type WorkerSandboxMode = "read-only" | "workspace-write";
export type WorkerEffortLevel = "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

export interface WorkerMcpSpec {
  id: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  approvedTools?: string[];
  disabledTools?: string[];
}

export interface WorkerIsolationSpec {
  profileBaseName?: string;
  codexHome?: string;
  memories?: boolean;
  omitSkillDescriptions?: boolean;
  sandbox?: WorkerSandboxMode;
  approvalPolicy?: "never" | "on-request";
  allowedMcps?: WorkerMcpSpec[];
  attachments?: string[];
  model?: string;
  effort?: WorkerEffortLevel;
  extraArgs?: string[];
  /** Optional path to a JSON Schema file enforced natively by CLIs that support `--json-schema`. */
  jsonSchemaPath?: string;
  /** For `agy_cli`, use embedded server (`--no-server`) to avoid shared-server contention across parallel workers. */
  noServer?: boolean;
  /** Optional `--print-timeout <N>s` for `agy_cli`. */
  printTimeoutSec?: number;
}

export interface CodexUserConfigMeta {
  codexHome: string;
  configPath: string;
  exists: boolean;
  mcpServers: Array<{ id: string; rawKey: string; transport: "http" | "stdio" | "unknown" }>;
  pluginKeys: string[];
}

export interface SyncedCodexProfile {
  profileName: string;
  profilePath: string;
  isBaseline: boolean;
  disabledUserMcps: number;
  disabledUserPlugins: number;
  effectiveMcpIds: Record<string, string>;
  state: "written" | "unchanged";
  cleanup: () => void;
}

export interface ClaudeIsolationBundle {
  mcpConfigPath: string;
  allowedMcpIds: string[];
  args: string[];
}

export interface AgyIsolationSpec {
  settings: Record<string, unknown>;
  args: string[];
}

// Only direct table headers contain host keys. Keep the original TOML spelling for overrides.
const hostHeader =
  /^\s*\[\s*(mcp_servers|plugins)\s*\.\s*([\w-]+|"(?:[^"\\]|\\["\\btnfr]|\\u[\da-fA-F]{4}|\\U[\da-fA-F]{8})*"|'[^']*')\s*\]\s*(?:#.*)?$/;

function decodeKey(raw: string): string {
  if (raw.startsWith("'")) return raw.slice(1, -1);
  if (!raw.startsWith('"')) return raw;
  // JSON supports the TOML basic key escapes except eight-digit Unicode code points.
  return JSON.parse(
    raw.replace(/\\(?:\\|U([\da-fA-F]{8}))/g, (sequence, code) =>
      code === undefined
        ? sequence
        : JSON.stringify(String.fromCodePoint(Number.parseInt(code, 16))).slice(1, -1),
    ),
  );
}

// Ignore table-like text inside TOML multiline strings, including example configs.
function multilineDelimiter(line: string, delimiter: string | undefined): string | undefined {
  let quote = delimiter;
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (quote) {
      if (char === "\\" && quote.startsWith('"')) {
        i++;
      } else if (line.startsWith(quote, i)) {
        i += quote.length - 1;
        if (quote.length === 3) {
          while (line[i + 1] === char) i++;
        }
        quote = undefined;
      }
    } else if (char === "#") {
      break;
    } else if (char === '"' || char === "'") {
      quote = line.startsWith(char.repeat(3), i) ? char.repeat(3) : char;
      i += quote.length - 1;
    }
  }
  return quote?.length === 3 ? quote : undefined;
}

export function readCodexUserConfigMeta(
  codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex"),
): CodexUserConfigMeta {
  const configPath = path.join(codexHome, "config.toml");
  const meta: CodexUserConfigMeta = {
    codexHome,
    configPath,
    exists: false,
    mcpServers: [],
    pluginKeys: [],
  };
  let source: string;
  try {
    source = fs.readFileSync(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return meta;
    throw error;
  }
  meta.exists = true;
  let current: CodexUserConfigMeta["mcpServers"][number] | undefined;
  let delimiter: string | undefined;
  for (const line of source.split(/\r?\n/)) {
    const inString = delimiter !== undefined;
    delimiter = multilineDelimiter(line, delimiter);
    if (inString) continue;
    if (/^\s*\[/.test(line)) {
      current = undefined;
      const header = hostHeader.exec(line);
      if (!header) continue;
      const rawKey = header[2]!;
      if (header[1] === "plugins") {
        meta.pluginKeys.push(rawKey);
      } else {
        current = { id: decodeKey(rawKey), rawKey, transport: "unknown" };
        meta.mcpServers.push(current);
      }
    } else if (current) {
      // Only inspect field names. Host connection details never enter the metadata.
      if (/^\s*url\s*=/.test(line)) current.transport = "http";
      if (/^\s*command\s*=/.test(line)) current.transport = "stdio";
    }
  }
  return meta;
}

function withProfileLock<T>(profilePath: string, action: () => T): T {
  const lockPath = `${profilePath}.lock`;
  const deadline = Date.now() + 5000;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  let fd: number;
  while (true) {
    try {
      fd = fs.openSync(lockPath, "wx");
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Timed out acquiring profile lock ${lockPath}`);
      const lock = fs.lstatSync(lockPath, { throwIfNoEntry: false });
      if (!lock) continue;
      if (Date.now() - lock.mtimeMs > 30_000) {
        fs.rmSync(lockPath, { force: true });
        continue;
      }
      Atomics.wait(wait, 0, 0, Math.min(remaining, 25));
    }
  }
  try {
    return action();
  } finally {
    fs.closeSync(fd);
    fs.rmSync(lockPath, { force: true });
  }
}

function writeConfig(filename: string, text: string): void {
  const temp = `${filename}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, filename);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function tomlKey(value: string): string {
  return /^[\w-]+$/.test(value) ? value : JSON.stringify(value);
}

function allowedServers(spec: WorkerIsolationSpec): WorkerMcpSpec[] {
  const servers = spec.allowedMcps ?? [];
  const ids = new Set<string>();
  for (const server of servers) {
    if (!server.id.trim() || ids.has(server.id))
      throw new Error("Expected unique non-empty MCP IDs");
    ids.add(server.id);
    const endpoint = server.transport === "http" ? server.url : server.command;
    if (!endpoint?.trim())
      throw new Error(`Missing ${server.transport} endpoint for MCP ${server.id}`);
  }
  return servers;
}

function appendServer(lines: string[], id: string, server: WorkerMcpSpec): void {
  const table = `mcp_servers.${tomlKey(id)}`;
  lines.push("", `[${table}]`, "enabled = true");
  if (server.transport === "http") {
    lines.push(`url = ${JSON.stringify(server.url)}`);
  } else {
    lines.push(
      `command = ${JSON.stringify(server.command)}`,
      `args = ${JSON.stringify(server.args ?? [])}`,
    );
    if (server.cwd) lines.push(`cwd = ${JSON.stringify(server.cwd)}`);
  }
  if (server.disabledTools?.length)
    lines.push(`disabled_tools = ${JSON.stringify(server.disabledTools)}`);
  const env = Object.entries(server.env ?? {});
  if (env.length) {
    lines.push("", `[${table}.env]`);
    for (const [key, value] of env) lines.push(`${tomlKey(key)} = ${JSON.stringify(value)}`);
  }
  for (const tool of new Set(server.approvedTools)) {
    lines.push("", `[${table}.tools.${tomlKey(tool)}]`, 'approval_mode = "approve"');
  }
}

export function syncCodexWorkerProfile(spec: WorkerIsolationSpec = {}): SyncedCodexProfile {
  const base = spec.profileBaseName ?? DEFAULT_CODEX_WORKER_PROFILE_BASE;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(base)) throw new Error("Invalid profileBaseName");
  const servers = allowedServers(spec);
  const meta = readCodexUserConfigMeta(spec.codexHome);
  const host = new Map(meta.mcpServers.map(({ id, transport }) => [id, transport]));
  const isBaseline = servers.length === 0;
  const hash = sha256CanonicalJson({ allowedMcps: servers, host: Object.fromEntries(host) }).slice(
    0,
    10,
  );
  const profileName = isBaseline ? base : `${base}-${hash}`;
  fs.mkdirSync(meta.codexHome, { recursive: true });
  const profilePath = resolveContainedPlatformPath(meta.codexHome, `${profileName}.config.toml`);
  const lines = [
    `approval_policy = ${JSON.stringify(spec.approvalPolicy ?? "never")}`,
    "",
    "[features]",
    `memories = ${spec.memories === true}`,
    `omit_skill_descriptions = ${spec.omitSkillDescriptions !== false}`,
  ];
  for (const key of meta.pluginKeys) lines.push("", `[plugins.${key}]`, "enabled = false");

  // Reserve even the task IDs that have not yet been emitted to avoid alias collisions.
  const reserved = new Set([...host.keys(), ...servers.map((server) => server.id)]);
  const effective = new Map<string, string>();
  for (const server of servers) {
    const { id } = server;
    let target = id;
    if (host.has(id) && host.get(id) !== server.transport) {
      const alias = `vc_${id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
      target = alias;
      for (let n = 2; reserved.has(target); n++) target = `${alias}_${n}`;
      reserved.add(target);
    }
    effective.set(id, target);
  }
  let disabledUserMcps = 0;
  for (const { id, rawKey } of meta.mcpServers) {
    if (effective.get(id) === id) continue;
    lines.push("", `[mcp_servers.${rawKey}]`, "enabled = false");
    disabledUserMcps++;
  }
  for (const server of servers) appendServer(lines, effective.get(server.id)!, server);
  const text = `${lines.join("\n")}\n`;
  const state = withProfileLock(profilePath, () => {
    if (fs.existsSync(profilePath) && fs.readFileSync(profilePath, "utf8") === text)
      return "unchanged";
    writeConfig(profilePath, text);
    return "written";
  });
  return {
    profileName,
    profilePath,
    isBaseline,
    disabledUserMcps,
    disabledUserPlugins: meta.pluginKeys.length,
    effectiveMcpIds: Object.fromEntries(effective),
    state,
    cleanup() {
      if (isBaseline) return;
      withProfileLock(profilePath, () => fs.rmSync(profilePath, { force: true }));
    },
  };
}

/**
 * Ensures the baseline Codex Zero-MCP profile (`agentforge-worker.config.toml`) exists
 * in `$CODEX_HOME` (auto-creating the directory and file for first-time users).
 */
export function ensureCodexWorkerProfile(
  options: Pick<
    WorkerIsolationSpec,
    "profileBaseName" | "codexHome" | "memories" | "omitSkillDescriptions" | "approvalPolicy"
  > = {},
): SyncedCodexProfile {
  return syncCodexWorkerProfile({
    profileBaseName: options.profileBaseName ?? DEFAULT_CODEX_WORKER_PROFILE_BASE,
    codexHome: options.codexHome,
    memories: options.memories ?? false,
    omitSkillDescriptions: options.omitSkillDescriptions ?? true,
    approvalPolicy: options.approvalPolicy ?? "never",
    allowedMcps: [],
  });
}

export function buildCodexProfileExecArgs(options: {
  workDir: string;
  profileName: string;
  sandbox?: WorkerSandboxMode;
  model?: string;
  effort?: WorkerEffortLevel;
  attachments?: string[];
  extraArgs?: string[];
  outputLastMessagePath?: string;
}): string[] {
  const extraArgs = options.extraArgs ?? [];
  const conflictingFlags = new Set(["-s", "--sandbox", "-p", "--profile", "-C", "--cd"]);
  for (const arg of extraArgs) {
    const flag = arg.split("=")[0]!;
    if (conflictingFlags.has(flag)) {
      throw new Error(
        `buildCodexProfileExecArgs received duplicate flag '${flag}' in extraArgs; pass it via structured options instead.`,
      );
    }
  }
  return [
    "exec",
    "--ephemeral",
    "--skip-git-repo-check",
    "-C",
    options.workDir,
    "-p",
    options.profileName,
    "-s",
    options.sandbox ?? "workspace-write",
    "--json",
    ...(options.model ? ["--model", options.model] : []),
    ...(options.effort ? ["--effort", options.effort] : []),
    ...(options.outputLastMessagePath ? ["-o", options.outputLastMessagePath] : []),
    ...(options.attachments ?? []).flatMap((file) => ["-i", file]),
    ...extraArgs,
    "-",
  ];
}

function modelArgs(spec: WorkerIsolationSpec, effort?: WorkerEffortLevel): string[] {
  return [
    ...(spec.model ? ["--model", spec.model] : []),
    ...(effort ? ["--effort", effort === "ultra" ? "max" : effort] : []),
    ...(spec.extraArgs ?? []),
  ];
}

export function buildClaudeIsolationBundle(
  spec: WorkerIsolationSpec,
  workDir: string,
  options: { allowedTools?: string[]; disallowedTools?: string[]; disableBuiltins?: boolean } = {},
): ClaudeIsolationBundle {
  const servers = allowedServers(spec);
  const mcpServers = Object.fromEntries(
    servers.map(({ id, transport, command, args, cwd, env, url }) => [
      id,
      transport === "http"
        ? { type: transport, url }
        : { type: transport, command, args: args ?? [], cwd, env },
    ]),
  );
  fs.mkdirSync(workDir, { recursive: true });
  const mcpConfigPath = resolveContainedPlatformPath(workDir, "claude-mcp-config.json");
  writeConfig(mcpConfigPath, JSON.stringify({ mcpServers }, null, 2));
  const { allowedTools, disallowedTools, disableBuiltins } = options;
  return {
    mcpConfigPath,
    allowedMcpIds: servers.map((server) => server.id),
    args: [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--no-session-persistence",
      "--disable-slash-commands",
      "--mcp-config",
      mcpConfigPath,
      "--strict-mcp-config",
      "--permission-mode",
      "dontAsk",
      "--permission-prompts",
      "none",
      ...(disableBuiltins ? ["--tools", ""] : []),
      ...(allowedTools?.length ? ["--allowedTools", allowedTools.join(",")] : []),
      ...(disallowedTools?.length ? ["--disallowedTools", disallowedTools.join(",")] : []),
      ...modelArgs(spec, spec.effort),
    ],
  };
}

export function buildAgyIsolationSettings(
  spec: WorkerIsolationSpec,
  options: { modelHasEmbeddedEffort?: boolean } = {},
): AgyIsolationSpec {
  const allowWorkspaceWrite = spec.sandbox === "workspace-write";
  const deny = allowWorkspaceWrite
    ? ["command(*)", "read_url(*)", "execute_url(*)", "mcp(*)"]
    : ["command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"];
  const settings: Record<string, unknown> = {
    allowNonWorkspaceAccess: false,
    useG1Credits: false,
    permissions: { deny },
  };
  return {
    settings,
    args: [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--sandbox",
      ...(spec.printTimeoutSec !== undefined && spec.printTimeoutSec > 0
        ? ["--print-timeout", `${Math.ceil(spec.printTimeoutSec)}s`]
        : []),
      ...(allowWorkspaceWrite ? ["--mode", "accept-edits"] : []),
      "--disable-slash-commands",
      ...(spec.noServer !== false ? ["--no-server"] : []),
      ...(spec.jsonSchemaPath ? ["--json-schema", spec.jsonSchemaPath] : []),
      "--settings",
      JSON.stringify(settings),
      ...modelArgs(spec, options.modelHasEmbeddedEffort ? undefined : (spec.effort ?? "max")),
    ],
  };
}
