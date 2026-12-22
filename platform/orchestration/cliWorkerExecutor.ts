import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { WorkerSubmissionSchema } from "../contracts/index.js";
import { resolveContainedPlatformPath } from "../core/paths.js";
import type { PlatformStore } from "../core/store.js";
import { PLATFORM_WORKER_TOOLS } from "../mcp/policy.js";
import {
  auditWorkerRun,
  buildAgyIsolationSettings,
  buildClaudeIsolationBundle,
  buildCodexProfileExecArgs,
  buildSafeSpawnInvocation,
  defaultRoleExecutorRegistry,
  defaultWorkerCircuitBreaker,
  diffWorkDirFiles,
  executePlatformApiWorker,
  executePlatformDeterministicWorker,
  isProcessAlive,
  killProcessSignal,
  normalizeExecutorModel,
  type RoleExecutorRegistry,
  readCodexUserConfigMeta,
  runRoleExecutor,
  sanitizeWorkerEnv,
  snapshotWorkDirFiles,
  syncCodexWorkerProfile,
  terminateProcessTree,
  WINDOWS_APPS_PATTERN,
} from "../workers/index.js";
import type { TaskAttemptBundle } from "./bundleBuilder.js";
import type { ScheduledWorkUnit } from "./scheduler.js";
import type { ExternalWorkerExecutor } from "./taskRunner.js";

export { isProcessAlive, sanitizeWorkerEnv, terminateProcessTree };

export interface CliWorkerCommandSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
  passEnv?: string[];
  cwd?: string;
  profileName?: string;
  cleanup?: () => void;
  stdinPayload?: string;
  executorKind?: "codex_cli" | "claude_cli" | "agy_cli" | "gemini_cli" | (string & {});
  allowedMcpIds?: string[];
}

export type CliWorkerCommandResolver = (input: {
  unit: ScheduledWorkUnit;
  bundle: TaskAttemptBundle;
}) => CliWorkerCommandSpec | undefined;

const LOG_TAIL_BYTES = 32 * 1024;
const SHUTDOWN_GRACE_MS = 1_000;

function validateCommand(value: unknown): asserts value is CliWorkerCommandSpec {
  const spec = value as Partial<CliWorkerCommandSpec> | null | undefined;
  if (
    typeof spec?.command !== "string" ||
    !spec.command.trim() ||
    !Array.isArray(spec.args) ||
    spec.args.some((arg) => typeof arg !== "string") ||
    (spec.cwd !== undefined && (typeof spec.cwd !== "string" || !spec.cwd.trim())) ||
    (spec.passEnv !== undefined &&
      (!Array.isArray(spec.passEnv) || spec.passEnv.some((key) => typeof key !== "string"))) ||
    (spec.env !== undefined &&
      (!spec.env ||
        typeof spec.env !== "object" ||
        Array.isArray(spec.env) ||
        Object.values(spec.env).some((entry) => typeof entry !== "string")))
  ) {
    throw new Error("Invalid CLI worker command. Expected a non-empty command and string args");
  }
}

export function readCodexUserMcpServerIds(codexHome?: string): string[] {
  return readCodexUserConfigMeta(codexHome).mcpServers.map((server) => server.id);
}

export function buildDefaultCliWorkerCommand(
  unit: ScheduledWorkUnit,
  bundle: TaskAttemptBundle,
  registry: RoleExecutorRegistry = defaultRoleExecutorRegistry,
): CliWorkerCommandSpec {
  const { executorId = unit.executorId, model: rawModel, effort } = unit.task.executorPolicy;
  const model = normalizeExecutorModel(rawModel);

  const readBundledMcps = () => {
    const { mcpServers } = JSON.parse(fs.readFileSync(bundle.mcpConfigPath, "utf8")) as {
      mcpServers?: { videocreator?: { command: string; args: string[]; cwd?: string } };
    };
    const allowedMcps: NonNullable<Parameters<typeof syncCodexWorkerProfile>[0]>["allowedMcps"] =
      [];
    if (mcpServers?.videocreator) {
      const { command, args, cwd } = mcpServers.videocreator;
      allowedMcps.push({
        id: "videocreator_worker",
        transport: "stdio",
        command,
        args,
        cwd,
        approvedTools: [...PLATFORM_WORKER_TOOLS],
      });
    }
    // Narrow exception #2: explicitly whitelisted single-purpose deterministic companion MCPs.
    const rawCompanions = unit.task.parameters.companionMcps;
    if (Array.isArray(rawCompanions)) {
      for (const entry of rawCompanions) {
        if (!entry || typeof entry !== "object") continue;
        const item = entry as Record<string, unknown>;
        const id = typeof item.id === "string" ? item.id.trim() : "";
        const transport = item.transport === "http" ? "http" : "stdio";
        if (!id || id === "videocreator" || id === "videocreator_worker") continue;
        if (transport === "http" && typeof item.url === "string" && item.url.trim()) {
          allowedMcps.push({
            id,
            transport: "http",
            url: item.url.trim(),
            approvedTools: Array.isArray(item.approvedTools)
              ? item.approvedTools.filter((t): t is string => typeof t === "string")
              : [],
          });
        } else if (
          transport === "stdio" &&
          typeof item.command === "string" &&
          item.command.trim()
        ) {
          allowedMcps.push({
            id,
            transport: "stdio",
            command: item.command.trim(),
            args: Array.isArray(item.args)
              ? item.args.filter((a): a is string => typeof a === "string")
              : [],
            cwd: typeof item.cwd === "string" ? item.cwd : undefined,
            approvedTools: Array.isArray(item.approvedTools)
              ? item.approvedTools.filter((t): t is string => typeof t === "string")
              : [],
          });
        }
      }
    }
    return { mcpServers, allowedMcps };
  };

  switch (executorId) {
    case "codex":
    case "codex-cli": {
      const { allowedMcps } = readBundledMcps();
      const profile = syncCodexWorkerProfile({
        profileBaseName: "vc-worker",
        memories: false,
        omitSkillDescriptions: true,
        approvalPolicy: "never",
        allowedMcps,
      });
      return {
        command: "codex",
        cwd: bundle.workDir,
        profileName: profile.profileName,
        cleanup: profile.cleanup,
        executorKind: "codex_cli",
        allowedMcpIds: Object.values(profile.effectiveMcpIds),
        args: buildCodexProfileExecArgs({
          workDir: bundle.workDir,
          profileName: profile.profileName,
          sandbox: "workspace-write",
          model,
          effort,
        }),
      };
    }
    case "claude":
    case "claude-cli": {
      const { mcpServers, allowedMcps } = readBundledMcps();
      const hasVc = Boolean(mcpServers?.videocreator);
      const claudeMcps = allowedMcps.map((entry) =>
        entry.id === "videocreator_worker" ? { ...entry, id: "videocreator" } : entry,
      );
      const claudeBundle = buildClaudeIsolationBundle(
        {
          model,
          effort,
          allowedMcps: claudeMcps,
        },
        bundle.workDir,
        {
          disableBuiltins: true,
          allowedTools: hasVc
            ? PLATFORM_WORKER_TOOLS.map((name) => `mcp__videocreator__${name}`)
            : [],
        },
      );
      return {
        command: "claude",
        cwd: bundle.workDir,
        executorKind: "claude_cli",
        allowedMcpIds: claudeBundle.allowedMcpIds,
        args: claudeBundle.args,
      };
    }
    case "gemini":
    case "gemini-cli": {
      const { allowedMcps } = readBundledMcps();
      const allowedMcpIds = allowedMcps.map((m) =>
        m.id === "videocreator_worker" ? "videocreator" : m.id,
      );
      return {
        command: "gemini",
        cwd: bundle.workDir,
        executorKind: "gemini_cli",
        allowedMcpIds,
        args: [
          "--prompt",
          "Follow the task supplied on stdin.",
          "--output-format",
          "json",
          "--allowed-mcp-server-names",
          allowedMcpIds.join(","),
          ...(model ? ["--model", model] : []),
        ],
      };
    }
    case "agy":
    case "agy-cli": {
      const agy = buildAgyIsolationSettings({ model, effort });
      const contract = fs.existsSync(bundle.contractPath)
        ? fs.readFileSync(bundle.contractPath, "utf8")
        : `Complete task ${unit.task.id}: ${unit.task.objective}`;
      const content = [
        "Use only the task contract below. MCP and command tools are disabled for this read-only worker.",
        `Respond with a single JSON object matching WorkerSubmissionSchema: {"attemptId":${JSON.stringify(unit.attempt.attemptId)},"taskId":${JSON.stringify(unit.task.id)},"summary":"...","outputs":[],"patches":[],"selfChecks":[]}.`,
        "",
        contract,
      ].join("\n");
      return {
        command: "agy",
        cwd: bundle.workDir,
        env: { VIDEOCREATOR_AGY_CHILD: "1" },
        executorKind: "agy_cli",
        allowedMcpIds: [],
        stdinPayload: `${JSON.stringify({ event: "user", message: { content } })}\n`,
        args: agy.args,
      };
    }
    default: {
      const customKind = executorId.replaceAll("-", "_");
      const plugin = registry.get(executorId) ?? registry.get(customKind);
      if (plugin?.prepareCliLaunch) {
        const { allowedMcps } = readBundledMcps();
        const maybePrepared = plugin.prepareCliLaunch({
          executorId,
          def: { id: executorId, kind: plugin.kind, model, effort },
          workDir: bundle.workDir,
          prompt: fs.existsSync(bundle.contractPath)
            ? fs.readFileSync(bundle.contractPath, "utf8")
            : `Complete task ${unit.task.id}: ${unit.task.objective}`,
          sandbox: "workspace-write",
          model,
          effort,
          allowedMcps,
          mcpConfigPath: bundle.mcpConfigPath,
        });
        if (!(maybePrepared instanceof Promise)) {
          return {
            command: maybePrepared.binary,
            args: maybePrepared.args,
            cwd: bundle.workDir,
            env: maybePrepared.env,
            passEnv: maybePrepared.passEnv,
            profileName: maybePrepared.profileName,
            cleanup: maybePrepared.cleanup,
            stdinPayload: maybePrepared.stdin,
            executorKind: plugin.kind,
            allowedMcpIds: maybePrepared.allowedMcpIds,
          };
        }
      }
      throw new Error(`No CLI worker command configured for executor '${executorId}'`);
    }
  }
}

function defaultCommand(unit: ScheduledWorkUnit, bundle: TaskAttemptBundle): CliWorkerCommandSpec {
  return buildDefaultCliWorkerCommand(unit, bundle);
}

function windowsCommandPath(command: string, cwd: string, env: NodeJS.ProcessEnv): string {
  if (WINDOWS_APPS_PATTERN.test(path.resolve(cwd, command))) {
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
      if (WINDOWS_APPS_PATTERN.test(candidate)) continue;
      if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
    }
  }
  return command;
}

function appendTail(tail: Buffer, chunk: Buffer): Buffer {
  if (chunk.length >= LOG_TAIL_BYTES) return Buffer.from(chunk.subarray(-LOG_TAIL_BYTES));
  return Buffer.concat([
    tail.subarray(Math.max(0, tail.length + chunk.length - LOG_TAIL_BYTES)),
    chunk,
  ]);
}

function parseAgySubmission(stdout: string): unknown {
  const stream = stdout.trimEnd();
  const lastLine = stream.slice(stream.lastIndexOf("\n") + 1);
  const event = JSON.parse(lastLine) as {
    event?: unknown;
    result?: {
      status?: unknown;
      error?: unknown;
      structured_output?: unknown;
      response?: unknown;
    };
  };
  const result = event?.result;
  if (event?.event !== "result" || result?.status !== "SUCCESS" || result.error) {
    throw new Error("agy did not return a successful terminal result");
  }
  const raw = result.structured_output ?? result.response;
  return typeof raw === "string"
    ? JSON.parse(raw.trim().replace(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i, "$1"))
    : raw;
}

export function createCliWorkerExecutor(options: {
  store: PlatformStore;
  resolveCommand?: CliWorkerCommandResolver;
  allowExplicitWorkerCommand?: boolean;
  executorRegistry?: RoleExecutorRegistry;
}): ExternalWorkerExecutor {
  const registry = options.executorRegistry ?? defaultRoleExecutorRegistry;
  return async ({ unit, bundle, signal }) => {
    signal.throwIfAborted();
    const supplied = options.resolveCommand?.({ unit, bundle });
    const hasExplicitParam = Object.hasOwn(unit.task.parameters, "_workerCommand");
    if (supplied === undefined && hasExplicitParam && !options.allowExplicitWorkerCommand) {
      throw new Error(
        "Explicit task parameter '_workerCommand' is disabled in production runtime; use a registered executor or options.resolveCommand.",
      );
    }
    const explicit =
      supplied === undefined && hasExplicitParam && Boolean(options.allowExplicitWorkerCommand);
    const resolvedExecutorId = unit.task.executorPolicy.executorId ?? unit.executorId;

    if (supplied === undefined && !explicit) {
      if (resolvedExecutorId === "builtin-api" || resolvedExecutorId === "builtin_api") {
        const out = await executePlatformApiWorker({ unit, bundle, signal });
        return { submission: out.submission, logs: out.logs };
      }
      if (
        resolvedExecutorId === "deterministic-local" ||
        resolvedExecutorId === "deterministic_local"
      ) {
        const out = await executePlatformDeterministicWorker({ unit, bundle });
        return { submission: out.submission, logs: out.logs };
      }
      const customPlugin =
        registry.get(resolvedExecutorId) ?? registry.get(resolvedExecutorId.replaceAll("-", "_"));
      if (customPlugin?.executeDirect && !customPlugin.prepareCliLaunch) {
        const contractText = fs.existsSync(bundle.contractPath)
          ? fs.readFileSync(bundle.contractPath, "utf8")
          : `Complete task ${unit.task.id}: ${unit.task.objective}`;
        const run = await runRoleExecutor({
          registry,
          request: {
            executorId: resolvedExecutorId,
            def: {
              id: resolvedExecutorId,
              kind: customPlugin.kind,
              model: unit.task.executorPolicy.model,
              effort: unit.task.executorPolicy.effort,
            },
            workDir: bundle.workDir,
            prompt: contractText,
            sandbox: "workspace-write",
            model: unit.task.executorPolicy.model,
            effort: unit.task.executorPolicy.effort,
          },
          allowedWritePrefixes: ["staging", "submission.json"],
          signal,
          useCircuitBreaker: true,
        });
        if (!run.ok) throw new Error(run.error ?? `Executor '${resolvedExecutorId}' failed`);
        const submissionPath = resolveContainedPlatformPath(bundle.workDir, "submission.json");
        const rawSubmission = fs.lstatSync(submissionPath, { throwIfNoEntry: false })?.isFile()
          ? JSON.parse(fs.readFileSync(submissionPath, "utf8"))
          : (run.parsed.json ?? {});
        const submission = WorkerSubmissionSchema.parse({
          attemptId: unit.attempt.attemptId,
          taskId: unit.task.id,
          ...(rawSubmission && typeof rawSubmission === "object" ? rawSubmission : {}),
        });
        fs.writeFileSync(submissionPath, `${JSON.stringify(submission, null, 2)}\n`, "utf8");
        return {
          submission,
          logs: `[${customPlugin.kind}]\n${run.stdout}\n[audit]\n${JSON.stringify(run.audit)}\n`,
        };
      }
    }

    const model = unit.task.executorPolicy.model;
    const circuit = defaultWorkerCircuitBreaker.check(resolvedExecutorId, model);
    if (circuit.open) {
      supplied?.cleanup?.();
      throw new Error(
        `CLI worker '${resolvedExecutorId}' circuit is open (${circuit.kind}) until ${circuit.cooldownUntil}. ${circuit.reason}`,
      );
    }
    const spec = explicit
      ? unit.task.parameters._workerCommand
      : (supplied ?? defaultCommand(unit, bundle));
    validateCommand(spec);

    try {
      const started = performance.now();
      const beforeFiles = snapshotWorkDirFiles(bundle.workDir);
      const prompt =
        spec.stdinPayload ??
        (supplied === undefined && !explicit
          ? spec.allowedMcpIds?.length === 0
            ? "Zero-MCP mode: read TASK_CONTRACT.md, inspect inputs/ and any designated skills under skills/, and write all requested outputs strictly inside staging/.\n"
            : "Use the task-scoped MCP tools to complete this task: call worker_get_task_contract to read your contract and objective, call worker_read_input_artifact for declared inputs, call worker_stage_output to write staged outputs, and call worker_submit_result to submit the final result.\n"
          : undefined);
      const { attempt } = unit;
      const { store } = options;
      const resolvedWorkDir = path.resolve(bundle.workDir);
      const cwd =
        !spec.cwd || spec.cwd === "."
          ? resolvedWorkDir
          : resolveContainedPlatformPath(resolvedWorkDir, spec.cwd);
      const env = sanitizeWorkerEnv(spec.env, { passEnv: spec.passEnv });
      const windows = process.platform === "win32";
      const command = windows ? windowsCommandPath(spec.command, cwd, env) : spec.command;
      const invocation = buildSafeSpawnInvocation(command, spec.args);
      const streamLogPath = resolveContainedPlatformPath(bundle.workDir, "worker.stream.log");
      let logFd: number | undefined;
      try {
        logFd = fs.openSync(streamLogPath, "w");
      } catch {
        logFd = undefined;
      }
      const streamLog = (tag: "stdout" | "stderr", chunk: Buffer) => {
        if (logFd === undefined) return;
        try {
          fs.writeSync(logFd, `[${tag}] `);
          fs.writeSync(logFd, chunk);
          if (chunk.length > 0 && chunk[chunk.length - 1] !== 0x0a) {
            fs.writeSync(logFd, "\n");
          }
        } catch {
          // ignore transient stream write errors
        }
      };
      const closeLog = () => {
        if (logFd === undefined) return;
        try {
          fs.closeSync(logFd);
        } catch {
          // ignore close errors
        }
        logFd = undefined;
      };
      const child = spawn(invocation.command, invocation.args, {
        cwd,
        env,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        detached: !windows,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout: Buffer = Buffer.alloc(0);
      let stderr: Buffer = Buffer.alloc(0);
      let executionError: unknown;
      let forceKill: NodeJS.Timeout | undefined;
      let idleTimer: NodeJS.Timeout | undefined;
      let stopping = false;
      const pid = child.pid;
      const killRemainingGroup = () => {
        if (pid === undefined) return;
        try {
          killProcessSignal(-pid, "SIGKILL");
        } catch (error) {
          executionError ??= error;
        }
      };
      const abort = (reason?: Error) => {
        if (reason) executionError ??= reason;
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
      const onSignalAbort = () => abort();
      const rawIdleSec = unit.task.parameters._idleTimeoutSec;
      const idleTimeoutSec =
        typeof rawIdleSec === "number" && Number.isFinite(rawIdleSec) && rawIdleSec > 0
          ? Math.min(unit.task.budget.timeoutSec, Math.max(0.05, rawIdleSec))
          : Math.min(unit.task.budget.timeoutSec, 240);
      const armIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(
          () => {
            abort(
              new Error(`CLI worker idle timeout after ${idleTimeoutSec} seconds without output`),
            );
          },
          Math.max(50, idleTimeoutSec * 1_000),
        );
      };
      armIdleTimer();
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
        streamLog("stdout", chunk);
        armIdleTimer();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = appendTail(stderr, chunk);
        streamLog("stderr", chunk);
        armIdleTimer();
      });
      child.stdin.on("error", () => {
        /* A CLI may close stdin early. */
      });
      signal.addEventListener("abort", onSignalAbort, { once: true });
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
        signal.removeEventListener("abort", onSignalAbort);
        if (idleTimer) clearTimeout(idleTimer);
        if (forceKill) {
          clearTimeout(forceKill);
          killRemainingGroup();
        }
        closeLog();
        if (pid !== undefined) {
          store.transaction(() => {
            if (store.getAttempt(attempt.attemptId)?.workerPid === pid) {
              store.updateAttemptWorkerPid(attempt.attemptId, attempt.ownerId);
            }
          });
        }
      });
      signal.throwIfAborted();
      const stdoutStr = stdout.toString("utf8");
      const stderrStr = stderr.toString("utf8");
      const changedFiles = diffWorkDirFiles(beforeFiles, bundle.workDir).filter(
        (file) => file !== "worker.log" && file !== "worker.stream.log",
      );
      const auditKind: "codex_cli" | "claude_cli" | "gemini_cli" | "agy_cli" =
        spec.executorKind === "claude_cli"
          ? "claude_cli"
          : spec.executorKind === "gemini_cli"
            ? "gemini_cli"
            : spec.executorKind === "agy_cli"
              ? "agy_cli"
              : "codex_cli";
      const audit = auditWorkerRun({
        kind: auditKind,
        stdout: stdoutStr,
        stderr: stderrStr,
        exitCode: status.code,
        durationMs: performance.now() - started,
        allowedMcpIds: spec.allowedMcpIds,
        changedFiles,
        allowedWritePrefixes: ["staging", "submission.json"],
      });
      const logs = `[stdout]\n${stdoutStr}\n[stderr]\n${stderrStr}\n[audit]\n${JSON.stringify(audit)}`;
      if (executionError || status.code !== 0) {
        defaultWorkerCircuitBreaker.recordFailure(
          resolvedExecutorId,
          `${stderrStr}\n${stdoutStr}`,
          model,
        );
        const reason = executionError ?? `exit ${status.exitSignal ?? status.code}`;
        throw new Error(`CLI worker '${spec.command}' failed (${String(reason)})\n${logs}`, {
          cause: executionError,
        });
      }
      try {
        const submissionPath = resolveContainedPlatformPath(bundle.workDir, "submission.json");
        if (
          spec.executorKind === "agy_cli" &&
          !fs.lstatSync(submissionPath, { throwIfNoEntry: false })?.isFile()
        ) {
          const rawAgy = parseAgySubmission(stdoutStr);
          const parsed = WorkerSubmissionSchema.parse(
            rawAgy && typeof rawAgy === "object" && !Array.isArray(rawAgy)
              ? {
                  attemptId: unit.attempt.attemptId,
                  taskId: unit.task.id,
                  ...(rawAgy as Record<string, unknown>),
                }
              : rawAgy,
          );
          fs.writeFileSync(submissionPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
        }
        if (!fs.lstatSync(submissionPath, { throwIfNoEntry: false })?.isFile()) {
          throw new Error("Expected a regular submission.json file");
        }
        const submission = WorkerSubmissionSchema.parse(
          JSON.parse(fs.readFileSync(submissionPath, "utf8")),
        );
        defaultWorkerCircuitBreaker.recordSuccess(resolvedExecutorId, model);
        return { submission, logs };
      } catch (error) {
        throw new Error(
          `CLI worker '${spec.command}' did not produce a valid submission.json: ${String(error)}\n${logs}`,
          { cause: error },
        );
      }
    } finally {
      spec.cleanup?.();
    }
  };
}
