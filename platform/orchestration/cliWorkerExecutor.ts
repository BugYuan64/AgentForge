import fs from "node:fs";
import path from "node:path";
import { WorkerSubmissionSchema } from "../contracts/index.js";
import { resolveContainedPlatformPath } from "../core/paths.js";
import {
  isProcessAlive,
  resolveCliCommandPath,
  sanitizeWorkerEnv,
  terminateProcessTree,
} from "../core/processUtils.js";
import type { PlatformStore } from "../core/store.js";
import {
  auditWorkerRun,
  defaultRoleExecutorRegistry,
  defaultWorkerCircuitBreaker,
  diffWorkDirFiles,
  type RoleExecutorRegistry,
  runIsolatedSubprocess,
  runRoleExecutor,
  snapshotWorkDirFiles,
} from "../executors/index.js";
import {
  executePlatformApiWorker,
  executePlatformDeterministicWorker,
} from "../roles/worker/index.js";
import {
  buildDefaultCliWorkerCommand,
  type CliWorkerCommandResolver,
  type CliWorkerCommandSpec,
  parseAgySubmission,
  validateCliWorkerCommand,
} from "./cliWorkerCommand.js";
import type { ExternalWorkerExecutor } from "./taskRunner.js";

export {
  buildDefaultCliWorkerCommand,
  type CliWorkerCommandResolver,
  type CliWorkerCommandSpec,
  isProcessAlive,
  sanitizeWorkerEnv,
  terminateProcessTree,
};

const LOG_TAIL_BYTES = 32 * 1024;
const SHUTDOWN_GRACE_MS = 1_000;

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
      : (supplied ?? buildDefaultCliWorkerCommand(unit, bundle));
    validateCliWorkerCommand(spec);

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
      const command = resolveCliCommandPath(spec.command, { cwd, env });
      const streamLogPath = resolveContainedPlatformPath(bundle.workDir, "worker.stream.log");
      const rawIdleSec = unit.task.parameters._idleTimeoutSec;
      const idleTimeoutSec =
        typeof rawIdleSec === "number" && Number.isFinite(rawIdleSec) && rawIdleSec > 0
          ? Math.min(unit.task.budget.timeoutSec, Math.max(0.05, rawIdleSec))
          : Math.min(unit.task.budget.timeoutSec, 240);

      const outcome = await runIsolatedSubprocess({
        binary: command,
        args: spec.args,
        cwd,
        env,
        stdin: prompt,
        idleTimeoutSec,
        killGraceMs: SHUTDOWN_GRACE_MS,
        maxOutputBytes: LOG_TAIL_BYTES,
        streamLogPath,
        streamLogMode: "tagged",
        signal,
        onSpawn: (pid) => {
          if (pid !== undefined) {
            store.transaction(() => {
              store.assertAttemptLeaseHeld(attempt.attemptId, attempt.ownerId, unit.claimKeys);
              store.updateAttemptWorkerPid(attempt.attemptId, attempt.ownerId, pid);
            });
          }
        },
        onExit: (pid) => {
          if (pid !== undefined) {
            store.transaction(() => {
              if (store.getAttempt(attempt.attemptId)?.workerPid === pid) {
                store.updateAttemptWorkerPid(attempt.attemptId, attempt.ownerId);
              }
            });
          }
        },
      });

      signal.throwIfAborted();
      const stdoutStr = outcome.stdout;
      const stderrStr = outcome.stderr;
      const changedFiles = diffWorkDirFiles(beforeFiles, bundle.workDir).filter(
        (file) => file !== "worker.log" && file !== "worker.stream.log",
      );
      const auditKind: "codex_cli" | "claude_cli" | "agy_cli" =
        spec.executorKind === "claude_cli"
          ? "claude_cli"
          : spec.executorKind === "agy_cli"
            ? "agy_cli"
            : "codex_cli";
      const audit = auditWorkerRun({
        kind: auditKind,
        stdout: stdoutStr,
        stderr: stderrStr,
        exitCode: outcome.exitCode,
        durationMs: performance.now() - started,
        allowedMcpIds: spec.allowedMcpIds,
        changedFiles,
        allowedWritePrefixes: ["staging", "submission.json"],
      });
      const logs = `[stdout]\n${stdoutStr}\n[stderr]\n${stderrStr}\n[audit]\n${JSON.stringify(audit)}`;
      const executionError = outcome.idleTimedOut
        ? new Error(`CLI worker idle timeout after ${idleTimeoutSec} seconds without output`)
        : (outcome.abortError ?? (outcome.spawnError ? new Error(outcome.spawnError) : undefined));

      if (executionError || outcome.exitCode !== 0) {
        defaultWorkerCircuitBreaker.recordFailure(
          resolvedExecutorId,
          `${stderrStr}\n${stdoutStr}`,
          model,
        );
        const reason = executionError ?? `exit ${outcome.exitSignal ?? outcome.exitCode}`;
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
