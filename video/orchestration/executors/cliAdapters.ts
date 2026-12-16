import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExecutorDefinition } from "../../contracts/index.js";
import {
  agyModelEffort,
  inspectLocalCliDefaults,
  parseAgyResult,
  resolveExecutorRuntime,
} from "../../core/workerRuntime.js";
import { resolveWorkerCommand, workerCommand, workerProcessEnv } from "../discovery.js";
import { buildRolePrompt, executionFailure, parseRoleOutput } from "./apiAdapter.js";
import type { IRoleExecutor, RoleExecutionRequest, RoleExecutionResult } from "./types.js";

const orchestratorTools = [
  "set_shot_props",
  "write_custom_shot",
  "render_shot_preview",
  "submit_review",
];

function modelArgs(def: ExecutorDefinition, req: RoleExecutionRequest): string[] {
  const model = req.modelOverride ?? def.model;
  return model ? ["--model", model] : [];
}

function codexEffortValue(effort: NonNullable<ExecutorDefinition["effort"]>): string {
  // Pass all Codex reasoning effort levels directly (never downgrade max/ultra).
  return effort;
}

function cappedEffortValue(effort: NonNullable<ExecutorDefinition["effort"]>): string {
  switch (effort) {
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max":
      return effort;
    case "ultra":
      return "max";
  }
}

export function readCodexUserMcpIds(): string[] {
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
  let config: string;
  try {
    config = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const ids = new Set<string>();
  for (const line of config.split(/\r?\n/)) {
    const header = /^\s*\[mcp_servers\.([^\]]+)\]\s*$/.exec(line);
    if (!header) continue;
    const key = header[1]!.trim();
    // Ignore nested tables such as [mcp_servers.server.env].
    const id = /^[\w-]+$/.test(key)
      ? key
      : /^(?:"([^"\\]+)"|'([^']+)')$/.exec(key)?.slice(1).find(Boolean);
    if (id) ids.add(id);
  }
  return [...ids];
}

export function buildCodexExecArgs(req: RoleExecutionRequest, def: ExecutorDefinition): string[] {
  const name = "mcp_servers.videocreator";
  const entry = req.bundle.mcpArgs[1];
  const allowedMcpIds = new Set(["videocreator", ...req.bundle.companionMcpIds]);
  const isolationArgs = ["-c", "features.memories=false"];
  for (const id of readCodexUserMcpIds()) {
    if (allowedMcpIds.has(id)) continue;
    const key = /^[\w-]+$/.test(id) ? id : JSON.stringify(id);
    isolationArgs.push("-c", `mcp_servers.${key}.enabled=false`);
  }
  const companionArgs: string[] = [];
  for (const mcp of req.bundle.companionMcps) {
    const key = `mcp_servers.${JSON.stringify(mcp.id)}`;
    if (mcp.transport === "http" && mcp.url) {
      companionArgs.push("-c", `${key}.url=${JSON.stringify(mcp.url)}`);
    } else if (mcp.command) {
      companionArgs.push("-c", `${key}.command=${JSON.stringify(mcp.command)}`);
      companionArgs.push("-c", `${key}.args=${JSON.stringify(mcp.args)}`);
      for (const [envKey, envVal] of Object.entries(mcp.env)) {
        companionArgs.push("-c", `${key}.env.${JSON.stringify(envKey)}=${JSON.stringify(envVal)}`);
      }
    }
  }
  return [
    "exec",
    "--ephemeral",
    "--skip-git-repo-check",
    "-C",
    req.bundle.workerDir,
    "-s",
    "workspace-write",
    "-c",
    'approval_policy="never"',
    "--json",
    "-c",
    `${name}.command=${JSON.stringify(process.execPath)}`,
    "-c",
    `${name}.args=${JSON.stringify(req.bundle.mcpArgs)}`,
    ...(entry
      ? ["-c", `${name}.cwd=${JSON.stringify(path.resolve(path.dirname(entry), "../.."))}`]
      : []),
    "-c",
    `${name}.disabled_tools=${JSON.stringify(orchestratorTools)}`,
    ...companionArgs,
    ...modelArgs(def, req),
    ...(() => {
      const effort = req.effortOverride ?? def.effort;
      return effort
        ? ["-c", `model_reasoning_effort=${JSON.stringify(codexEffortValue(effort))}`]
        : [];
    })(),
    ...def.extraArgs,
    ...isolationArgs,
    "-",
  ];
}

export function buildClaudeCliArgs(req: RoleExecutionRequest, def: ExecutorDefinition): string[] {
  const effort = req.effortOverride ?? def.effort;
  return [
    "-p",
    "--output-format",
    "json",
    "--mcp-config",
    req.bundle.mcpConfigPath,
    "--strict-mcp-config",
    "--disallowedTools",
    orchestratorTools.map((tool) => `mcp__videocreator__${tool}`).join(","),
    ...modelArgs(def, req),
    ...(effort ? ["--effort", cappedEffortValue(effort)] : []),
    ...def.extraArgs,
  ];
}

export function buildGeminiCliArgs(req: RoleExecutionRequest, def: ExecutorDefinition): string[] {
  const allowedMcps = ["videocreator", ...req.bundle.companionMcpIds].join(",");
  return [
    "--prompt",
    "Follow the task supplied on stdin.",
    "--output-format",
    "json",
    "--allowed-mcp-server-names",
    allowedMcps,
    ...modelArgs(def, req),
    ...def.extraArgs,
  ];
}

export function buildAgyCliArgs(req: RoleExecutionRequest, def: ExecutorDefinition): string[] {
  // agy merges workspace MCPs with user servers. Use only the staged files and
  // storyboard snapshot so the worker cannot mutate the project or call other MCPs.
  const settings = {
    toolPermission: "request-review",
    allowNonWorkspaceAccess: false,
    useG1Credits: false,
    permissions: {
      deny: ["command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"],
    },
  };
  const model = req.modelOverride ?? def.model;
  const effort = cappedEffortValue(req.effortOverride ?? def.effort ?? "max");
  return [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--sandbox",
    "--disable-slash-commands",
    "--settings",
    JSON.stringify(settings),
    ...modelArgs(def, req),
    ...(model && agyModelEffort(model) ? [] : ["--effort", effort]),
    ...def.extraArgs,
  ];
}

function outputObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function codexResponse(stdout: string): unknown {
  let finalMessage: unknown;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = outputObject(JSON.parse(line));
      const item = outputObject(event?.item);
      if (
        event?.type === "item.completed" &&
        item?.type === "agent_message" &&
        typeof item.text === "string"
      ) {
        finalMessage = item.text;
      }
    } catch {
      // Codex can emit informational lines alongside its JSON events.
    }
  }
  return finalMessage ?? stdout;
}

function jsonResponse(stdout: string, field: "result" | "response"): unknown {
  const body = outputObject(JSON.parse(stdout));
  if (body?.is_error === true || body?.error !== undefined)
    throw new Error("CLI reported an execution error");
  return body?.structured_output ?? body?.[field] ?? body;
}

interface ChildOutput {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
  stdout: Buffer[];
  stderr: Buffer[];
}

function runChild(
  binary: string,
  args: string[],
  req: RoleExecutionRequest,
  prompt: string,
  agyChild: boolean,
): Promise<ChildOutput> {
  return new Promise((resolve) => {
    const launch = workerCommand(binary, args);
    const windows = process.platform === "win32";
    const env = workerProcessEnv();
    if (agyChild) env.VIDEOCREATOR_AGY_CHILD = "1";
    const child = spawn(launch.command, launch.args, {
      cwd: req.bundle.workerDir,
      env,
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      detached: !windows,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let error: string | undefined;
    let stopping = false;
    const stop = (reason: string) => {
      if (stopping) return;
      stopping = true;
      error = reason;
      const pid = child.pid;
      if (!pid) return;
      if (windows) {
        execFile(
          "taskkill.exe",
          ["/pid", String(pid), "/t", "/f"],
          { timeout: 5_000, windowsHide: true },
          (failure) => {
            if (failure) child.kill("SIGKILL");
          },
        );
      } else {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    };
    const cancel = () =>
      stop(req.signal?.reason instanceof Error ? req.signal.reason.message : "Worker cancelled");
    const timer = setTimeout(
      () => stop(`Worker timed out after ${req.timeoutSec} seconds`),
      req.timeoutSec * 1_000,
    );
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.stdin.on("error", () => {
      /* A child may close stdin before exiting. */
    });
    child.on("error", (failure) => {
      error ??= failure.message;
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      req.signal?.removeEventListener("abort", cancel);
      resolve({ code, signal, error, stdout, stderr });
    });
    req.signal?.addEventListener("abort", cancel, { once: true });
    if (req.signal?.aborted) cancel();
    child.stdin.end(prompt);
  });
}

export abstract class CliAdapter implements IRoleExecutor {
  abstract readonly kind: "codex_cli" | "claude_cli" | "gemini_cli" | "agy_cli";
  protected abstract readonly defaultBinary: string;
  protected abstract buildArgs(req: RoleExecutionRequest, def: ExecutorDefinition): string[];
  protected abstract extract(stdout: string): unknown;

  constructor(
    readonly id: string,
    protected readonly def: ExecutorDefinition,
  ) {}

  isAvailable(): boolean {
    return resolveWorkerCommand(this.def.binary ?? this.defaultBinary) !== undefined;
  }

  protected setup(_req: RoleExecutionRequest): void {}

  protected input(req: RoleExecutionRequest): string {
    return buildRolePrompt(req, true);
  }

  async execute(req: RoleExecutionRequest): Promise<RoleExecutionResult> {
    const started = performance.now();
    const logPath = path.join(req.bundle.workerDir, "worker.log");
    try {
      const binary = resolveWorkerCommand(this.def.binary ?? this.defaultBinary);
      if (!binary)
        return executionFailure(
          this.id,
          0,
          `${this.def.binary ?? this.defaultBinary} is unavailable`,
        );
      this.setup(req);
      const output = await runChild(
        binary,
        this.buildArgs(req, this.def),
        req,
        this.input(req),
        this.kind === "agy_cli",
      );
      const stdout = Buffer.concat(output.stdout);
      fs.writeFileSync(
        logPath,
        Buffer.concat([
          Buffer.from("[stdout]\n"),
          stdout,
          Buffer.from("\n[stderr]\n"),
          ...output.stderr,
        ]),
      );
      const durationMs = performance.now() - started;
      if (output.error || output.code !== 0) {
        return {
          ...executionFailure(
            this.id,
            durationMs,
            output.error ?? `CLI exited with ${output.signal ?? output.code}`,
          ),
          logPath,
        };
      }
      return {
        ...parseRoleOutput(this.extract(stdout.toString("utf8")), req, this.id, durationMs),
        logPath,
      };
    } catch (error) {
      return {
        ...executionFailure(
          this.id,
          performance.now() - started,
          error instanceof Error ? error.message : String(error),
        ),
        logPath: fs.existsSync(logPath) ? logPath : undefined,
      };
    }
  }
}

export class CodexCliAdapter extends CliAdapter {
  readonly kind = "codex_cli";
  protected readonly defaultBinary = "codex";
  protected readonly buildArgs = buildCodexExecArgs;
  protected readonly extract = codexResponse;
}

export class ClaudeCodeCliAdapter extends CliAdapter {
  readonly kind = "claude_cli";
  protected readonly defaultBinary = "claude";
  protected readonly buildArgs = buildClaudeCliArgs;
  protected extract(stdout: string): unknown {
    return jsonResponse(stdout, "result");
  }
}

export class GeminiCliAdapter extends CliAdapter {
  readonly kind = "gemini_cli";
  protected readonly defaultBinary = "gemini";
  protected readonly buildArgs = buildGeminiCliArgs;
  protected extract(stdout: string): unknown {
    return jsonResponse(stdout, "response");
  }

  protected setup(req: RoleExecutionRequest): void {
    const settingsDir = path.join(req.bundle.workerDir, ".gemini");
    fs.mkdirSync(settingsDir, { recursive: true });
    const config = JSON.parse(fs.readFileSync(req.bundle.mcpConfigPath, "utf8"));
    config.mcpServers.videocreator.excludeTools = orchestratorTools;
    fs.writeFileSync(
      path.join(settingsDir, "settings.json"),
      JSON.stringify(config, null, 2),
      "utf8",
    );
  }
}

export class AgyCliAdapter extends CliAdapter {
  readonly kind = "agy_cli";
  protected readonly defaultBinary = "agy";

  isAvailable(): boolean {
    const binary = resolveWorkerCommand(this.def.binary ?? this.defaultBinary);
    // A standalone CLI dispatch may be the first request in this process.
    return Boolean(
      binary &&
        inspectLocalCliDefaults(this.kind, { binary, probeAgy: "if_missing" }).availableModels
          .length,
    );
  }

  protected buildArgs(req: RoleExecutionRequest): string[] {
    const runtime = resolveExecutorRuntime(this.id, this.def, req, { probeAgy: "if_missing" });
    if (!runtime.available) throw new Error(runtime.notes);
    if (this.def.extraArgs.some((arg) => /^--(?:model|effort)(?:=|$)/.test(arg))) {
      throw new Error("Set agy model and effort on the worker definition, outside extraArgs");
    }
    const modelOverride =
      runtime.effectiveModelSource === "cli_default" ? undefined : runtime.effectiveModel;
    return buildAgyCliArgs({ ...req, modelOverride }, this.def);
  }

  protected input(req: RoleExecutionRequest): string {
    // NDJSON preserves a single prompt even for multiline TSX and large component catalogs.
    const content = [
      "Use only the supplied storyboard and staged files. MCP and command tools are disabled for this read-only task.",
      super.input(req),
    ].join("\n\n");
    return `${JSON.stringify({ event: "user", message: { content } })}\n`;
  }

  protected extract(stdout: string): unknown {
    const result = parseAgyResult(stdout);
    return result.structured_output ?? result.response;
  }
}
