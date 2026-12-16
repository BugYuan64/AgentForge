import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorkerSubmissionSchema } from "../contracts/index.js";
import { resolveContainedPlatformPath } from "../core/paths.js";
import type { PlatformStore } from "../core/store.js";
import { PLATFORM_WORKER_TOOLS } from "../mcp/policy.js";
import type { TaskAttemptBundle } from "./bundleBuilder.js";
import type { ScheduledWorkUnit } from "./scheduler.js";
import type { ExternalWorkerExecutor } from "./taskRunner.js";

export interface CliWorkerCommandSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export type CliWorkerCommandResolver = (input: {
  unit: ScheduledWorkUnit;
  bundle: TaskAttemptBundle;
}) => CliWorkerCommandSpec | undefined;

const LOG_TAIL_BYTES = 32 * 1024;
const SHUTDOWN_GRACE_MS = 1_000;

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    switch ((error as NodeJS.ErrnoException).code) {
      case "ESRCH":
        return false;
      case "EPERM":
        return true;
      default:
        throw error;
    }
  }
}

function killProcess(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export function terminateProcessTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  if (process.platform === "win32") {
    const result = spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 5_000,
    });
    if (result.status !== 0 && isProcessAlive(pid)) killProcess(pid, "SIGKILL");
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    killProcess(pid, "SIGKILL");
  }
}

function validateCommand(value: unknown): asserts value is CliWorkerCommandSpec {
  const spec = value as Partial<CliWorkerCommandSpec> | null | undefined;
  if (
    typeof spec?.command !== "string" ||
    !spec.command.trim() ||
    !Array.isArray(spec.args) ||
    spec.args.some((arg) => typeof arg !== "string") ||
    (spec.cwd !== undefined && (typeof spec.cwd !== "string" || !spec.cwd.trim())) ||
    (spec.env !== undefined &&
      (!spec.env ||
        typeof spec.env !== "object" ||
        Array.isArray(spec.env) ||
        Object.values(spec.env).some((entry) => typeof entry !== "string")))
  ) {
    throw new Error("Invalid CLI worker command. Expected a non-empty command and string args");
  }
}

const WINDOWS_APPS = /(?:^|[\\/])WindowsApps(?:[\\/]|$)/i;

export function sanitizeWorkerEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extraEnv };
  if (process.platform === "win32") {
    // Windows treats environment keys case-insensitively, including Path and PATH.
    const pathKeys = Object.keys(env).filter((key) => key.toUpperCase() === "PATH");
    const overrideKey = Object.keys(extraEnv ?? {}).findLast((key) => key.toUpperCase() === "PATH");
    const pathKey = pathKeys[0] ?? overrideKey ?? "Path";
    const pathValue = env[overrideKey ?? pathKey];
    for (const key of pathKeys) delete env[key];
    if (pathValue !== undefined) {
      env[pathKey] = pathValue
        .split(path.delimiter)
        .filter((entry) => !WINDOWS_APPS.test(entry.replaceAll('"', "").trim()))
        .join(path.delimiter);
    }
  }
  return env;
}

export function readCodexUserMcpServerIds(codexHome?: string): string[] {
  const configPath = path.join(
    codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"),
    "config.toml",
  );
  let config: string;
  try {
    config = fs.readFileSync(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const ids = new Set<string>();
  for (const line of config.split(/\r?\n/)) {
    // Match a single server key, including quoted keys with dots, but skip nested tables.
    const header =
      /^\s*\[\s*mcp_servers\s*\.\s*(?:([\w-]+)|"((?:[^"\\]|\\["\\btnfr]|\\u[\da-fA-F]{4}|\\U[\da-fA-F]{8})*)"|'([^']*)')\s*\]\s*(?:#.*)?$/.exec(
        line,
      );
    if (!header) continue;
    const [, bareKey, basicKey, literalKey] = header;
    // TOML also supports eight-digit Unicode escapes in double-quoted keys.
    const jsonKey = basicKey?.replace(/\\(?:\\|U([\da-fA-F]{8}))/g, (sequence, codePoint) => {
      if (codePoint === undefined) return sequence;
      return JSON.stringify(String.fromCodePoint(Number.parseInt(codePoint, 16))).slice(1, -1);
    });
    const id = jsonKey === undefined ? (bareKey ?? literalKey) : JSON.parse(`"${jsonKey}"`);
    if (id !== undefined) ids.add(id);
  }
  return [...ids];
}

export function buildDefaultCliWorkerCommand(
  unit: ScheduledWorkUnit,
  bundle: TaskAttemptBundle,
): CliWorkerCommandSpec {
  const { executorId = unit.executorId, model, effort } = unit.task.executorPolicy;
  const modelArgs = model ? ["--model", model] : [];
  switch (executorId) {
    case "codex":
    case "codex-cli": {
      const { mcpServers } = JSON.parse(fs.readFileSync(bundle.mcpConfigPath, "utf8"));
      const { command, args, cwd } = mcpServers.videocreator;
      const serverKey = "videocreator_worker";
      const serverArgs = [
        ...Object.entries({ command, args, cwd, enabled: true }).flatMap(([key, value]) => [
          "-c",
          `mcp_servers.${serverKey}.${key}=${JSON.stringify(value)}`,
        ]),
        ...PLATFORM_WORKER_TOOLS.flatMap((toolName) => [
          "-c",
          `mcp_servers.${serverKey}.tools.${toolName}.approval_mode="approve"`,
        ]),
      ];
      const disabledUserMcpArgs = readCodexUserMcpServerIds()
        .filter((id) => id !== serverKey)
        .flatMap((id) => {
          const key = /^[\w-]+$/.test(id) ? id : JSON.stringify(id);
          return ["-c", `mcp_servers.${key}.enabled=false`];
        });
      return {
        command: "codex",
        cwd: bundle.workDir,
        args: [
          "exec",
          "--ephemeral",
          "--skip-git-repo-check",
          "-C",
          bundle.workDir,
          "-s",
          "workspace-write",
          "-c",
          'approval_policy="never"',
          "-c",
          "features.memories=false",
          "--json",
          ...disabledUserMcpArgs,
          ...serverArgs,
          ...modelArgs,
          ...(effort ? ["-c", `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
          "-",
        ],
      };
    }
    case "claude":
    case "claude-cli": {
      const allowedWorkerTools = PLATFORM_WORKER_TOOLS.map(
        (name) => `mcp__videocreator__${name}`,
      ).join(",");
      return {
        command: "claude",
        cwd: bundle.workDir,
        args: [
          "-p",
          "--output-format",
          "json",
          "--no-session-persistence",
          "--disable-slash-commands",
          "--mcp-config",
          bundle.mcpConfigPath,
          "--strict-mcp-config",
          "--tools",
          "",
          "--allowedTools",
          allowedWorkerTools,
          "--permission-mode",
          "dontAsk",
          ...modelArgs,
          ...(effort ? ["--effort", effort === "ultra" ? "max" : effort] : []),
        ],
      };
    }
    default:
      throw new Error(`No CLI worker command configured for executor '${executorId}'`);
  }
}

function defaultCommand(unit: ScheduledWorkUnit, bundle: TaskAttemptBundle): CliWorkerCommandSpec {
  return buildDefaultCliWorkerCommand(unit, bundle);
}

function windowsCommandPath(command: string, cwd: string, env: NodeJS.ProcessEnv): string {
  if (WINDOWS_APPS.test(path.resolve(cwd, command))) {
    throw new Error("Windows Store aliases cannot be used as CLI worker commands");
  }
  if (path.extname(command)) return command;
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
  const searchDirs = /[\\/:]/.test(command)
    ? [cwd]
    : [cwd, ...(env[pathKey ?? "Path"] ?? "").split(path.delimiter).filter(Boolean)];
  for (const directory of searchDirs) {
    for (const extension of [".exe", ".com", ".cmd", ".bat"]) {
      const candidate = path.resolve(cwd, directory.replace(/^"|"$/g, ""), command + extension);
      if (WINDOWS_APPS.test(candidate)) continue;
      if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
    }
  }
  return command;
}

function windowsBatchArguments(command: string, args: string[]): string[] {
  // cmd.exe removes the outer quotes. The inner quotes protect spaces and shell metacharacters.
  const quoted = [command, ...args].map((value) => {
    if (/[\r\n\0]/.test(value)) throw new Error("Windows batch arguments must fit on one line");
    return `"${value
      .replace(/(\\*)"/g, '$1$1""')
      .replace(/(\\*)$/, "$1$1")
      .replace(/%/g, "%%cd:~,%")}"`;
  });
  return ["/d", "/v:off", "/s", "/c", `"${quoted.join(" ")}"`];
}

function appendTail(tail: Buffer, chunk: Buffer): Buffer {
  if (chunk.length >= LOG_TAIL_BYTES) return Buffer.from(chunk.subarray(-LOG_TAIL_BYTES));
  return Buffer.concat([
    tail.subarray(Math.max(0, tail.length + chunk.length - LOG_TAIL_BYTES)),
    chunk,
  ]);
}

export function createCliWorkerExecutor(options: {
  store: PlatformStore;
  resolveCommand?: CliWorkerCommandResolver;
}): ExternalWorkerExecutor {
  return async ({ unit, bundle, signal }) => {
    signal.throwIfAborted();
    const supplied = options.resolveCommand?.({ unit, bundle });
    const explicit =
      supplied === undefined && Object.hasOwn(unit.task.parameters, "_workerCommand");
    const spec = explicit
      ? unit.task.parameters._workerCommand
      : (supplied ?? defaultCommand(unit, bundle));
    validateCommand(spec);
    const prompt =
      supplied === undefined && !explicit
        ? "Use the task-scoped MCP tools to complete this task: call worker_get_task_contract to read your contract and objective, call worker_read_input_artifact for declared inputs, call worker_stage_output to write staged outputs, and call worker_submit_result to submit the final result.\n"
        : undefined;
    const { attempt } = unit;
    const { store } = options;
    const cwd = path.resolve(bundle.workDir, spec.cwd ?? ".");
    const env = sanitizeWorkerEnv(spec.env);
    const windows = process.platform === "win32";
    const command = windows ? windowsCommandPath(spec.command, cwd, env) : spec.command;
    const batch = windows && /\.(cmd|bat)$/i.test(command);
    const child = spawn(
      batch ? (process.env.ComSpec ?? "cmd.exe") : command,
      batch ? windowsBatchArguments(command, spec.args) : spec.args,
      {
        cwd,
        env,
        windowsHide: true,
        windowsVerbatimArguments: batch,
        detached: !windows,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stdout: Buffer = Buffer.alloc(0);
    let stderr: Buffer = Buffer.alloc(0);
    let executionError: unknown;
    let forceKill: NodeJS.Timeout | undefined;
    let stopping = false;
    const pid = child.pid;
    const killRemainingGroup = () => {
      if (pid === undefined) return;
      try {
        killProcess(-pid, "SIGKILL");
      } catch (error) {
        executionError ??= error;
      }
    };
    const abort = () => {
      if (pid === undefined || stopping) return;
      stopping = true;
      try {
        terminateProcessTree(pid);
        if (!windows) {
          forceKill = setTimeout(() => {
            forceKill = undefined;
            killRemainingGroup();
          }, SHUTDOWN_GRACE_MS).unref();
        }
      } catch (error) {
        executionError ??= error;
      }
    };
    const closed = new Promise<{ code: number | null; exitSignal: NodeJS.Signals | null }>(
      (resolve) => {
        child.once("error", (error) => {
          executionError ??= error;
        });
        child.once("close", (code, exitSignal) => resolve({ code, exitSignal }));
      },
    );
    child.stdout.on("data", (chunk: Buffer) => {
      stdout = appendTail(stdout, chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = appendTail(stderr, chunk);
    });
    child.stdin.on("error", () => {
      /* A CLI may close stdin early. */
    });
    signal.addEventListener("abort", abort, { once: true });
    try {
      if (pid !== undefined) {
        store.transaction(() => {
          store.assertAttemptLeaseHeld(attempt.attemptId, attempt.ownerId, unit.claimKeys);
          store.updateAttemptWorkerPid(attempt.attemptId, attempt.ownerId, pid);
        });
      }
    } catch (error) {
      executionError = error;
      abort();
    }
    if (signal.aborted) abort();
    child.stdin.end(prompt);
    const status = await closed.finally(() => {
      signal.removeEventListener("abort", abort);
      if (forceKill) {
        clearTimeout(forceKill);
        killRemainingGroup();
      }
      if (pid !== undefined) {
        store.transaction(() => {
          if (store.getAttempt(attempt.attemptId)?.workerPid === pid) {
            store.updateAttemptWorkerPid(attempt.attemptId, attempt.ownerId);
          }
        });
      }
    });
    signal.throwIfAborted();
    const logs = `[stdout]\n${stdout.toString("utf8")}\n[stderr]\n${stderr.toString("utf8")}`;
    if (executionError || status.code !== 0) {
      const reason = executionError ?? `exit ${status.exitSignal ?? status.code}`;
      throw new Error(`CLI worker '${spec.command}' failed (${String(reason)})\n${logs}`, {
        cause: executionError,
      });
    }
    try {
      const submissionPath = resolveContainedPlatformPath(bundle.workDir, "submission.json");
      if (!fs.lstatSync(submissionPath, { throwIfNoEntry: false })?.isFile()) {
        throw new Error("Expected a regular submission.json file");
      }
      const submission = WorkerSubmissionSchema.parse(
        JSON.parse(fs.readFileSync(submissionPath, "utf8")),
      );
      return { submission, logs };
    } catch (error) {
      throw new Error(
        `CLI worker '${spec.command}' did not produce a valid submission.json: ${String(error)}\n${logs}`,
        { cause: error },
      );
    }
  };
}
