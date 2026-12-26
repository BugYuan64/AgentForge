import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  auditWorkerRun,
  diffWorkDirFiles,
  snapshotWorkDirFiles,
  type WorkerAuditSummary,
} from "./audit.js";
import {
  defaultWorkerCircuitBreaker,
  type UpstreamFailureClassification,
  type WorkerCircuitBreaker,
} from "./circuitBreaker.js";
import type {
  RoleExecutorLaunchRequest,
  RoleExecutorPlugin,
  RoleExecutorRegistry,
  UnifiedWorkerRunResult,
} from "./plugin.js";
import {
  buildSafeSpawnInvocation,
  sanitizeWorkerEnv,
  terminateProcessTree,
} from "./processUtils.js";

export interface RunRoleExecutorOptions {
  registry: RoleExecutorRegistry;
  request: RoleExecutorLaunchRequest;
  timeoutSec?: number;
  /** Idle stall watchdog in seconds (0 disables). Defaults to 240s. */
  idleTimeoutSec?: number;
  allowedWritePrefixes?: string[];
  streamLogPath?: string;
  signal?: AbortSignal;
  circuitBreaker?: WorkerCircuitBreaker;
  useCircuitBreaker?: boolean;
  onSpawn?: (pid: number | undefined) => void;
  onActivity?: () => void;
  directMetadata?: Record<string, unknown>;
}

const DEFAULT_IDLE_TIMEOUT_SEC = 240;
const NON_STREAMING_REASONING_KINDS = new Set(["codex_cli", "agy_cli"]);
const HEAVY_EFFORT_LEVELS = new Set(["high", "xhigh", "max", "ultra"]);

/**
 * Computes the effective idle-stall watchdog timeout.
 * Non-token-streaming CLIs (`codex_cli`, `agy_cli`) emit zero stdout bytes during long
 * high/xhigh/max reasoning turns, so scaling idle budget with wall timeout prevents
 * premature kills while keeping fast detection for streaming CLIs (`claude_cli`).
 */
export function resolveEffectiveIdleTimeoutSec(options: {
  kind: string;
  effort?: string;
  timeoutSec: number;
  idleTimeoutSec?: number;
}): number {
  if (options.idleTimeoutSec !== undefined) return options.idleTimeoutSec;
  const normalizedEffort = options.effort?.trim().toLowerCase();
  if (
    NON_STREAMING_REASONING_KINDS.has(options.kind) &&
    normalizedEffort &&
    HEAVY_EFFORT_LEVELS.has(normalizedEffort)
  ) {
    return Math.min(
      options.timeoutSec,
      Math.max(DEFAULT_IDLE_TIMEOUT_SEC, Math.round(options.timeoutSec * 0.75)),
    );
  }
  return DEFAULT_IDLE_TIMEOUT_SEC;
}

function mergeEventAudit(
  base: WorkerAuditSummary,
  plugin: RoleExecutorPlugin,
  stdout: string,
  allowedMcpIds: ReadonlySet<string>,
): WorkerAuditSummary {
  if (!plugin.auditEvents) return base;
  const extra = plugin.auditEvents(stdout, allowedMcpIds);
  const hits = new Set([...base.suspiciousHits, ...extra.suspiciousHits]);
  return {
    ...base,
    inputTokens: Math.max(base.inputTokens, extra.inputTokens),
    cachedInputTokens: Math.max(base.cachedInputTokens, extra.cachedInputTokens),
    outputTokens: Math.max(base.outputTokens, extra.outputTokens),
    reasoningTokens: Math.max(base.reasoningTokens, extra.reasoningTokens),
    commandCount: Math.max(base.commandCount, extra.commandCount),
    failedCommandCount: Math.max(base.failedCommandCount, extra.failedCommandCount),
    mcpCallCount: Math.max(base.mcpCallCount, extra.mcpCallCount),
    suspiciousHits: [...hits].sort(),
  };
}

function buildAuditSummary(input: {
  plugin: RoleExecutorPlugin;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  allowedMcpIds: string[];
  changedFiles: string[];
  allowedWritePrefixes?: string[];
}): WorkerAuditSummary {
  const knownKind =
    input.plugin.kind === "codex_cli" ||
    input.plugin.kind === "claude_cli" ||
    input.plugin.kind === "agy_cli" ||
    input.plugin.kind === "builtin_api" ||
    input.plugin.kind === "deterministic_local"
      ? input.plugin.kind
      : "deterministic_local";
  const base = auditWorkerRun({
    kind: knownKind,
    stdout: input.stdout,
    stderr: input.stderr,
    exitCode: input.exitCode,
    durationMs: input.durationMs,
    allowedMcpIds: input.allowedMcpIds,
    changedFiles: input.changedFiles,
    allowedWritePrefixes: input.allowedWritePrefixes,
  });
  return mergeEventAudit(base, input.plugin, input.stdout, new Set(input.allowedMcpIds));
}

/**
 * Single canonical worker runner shared by Control DAG workers, Platform Director,
 * Platform Visual Reviewer, Media workers, and Modeling Blender scene coders.
 * Enforces safe Windows `.cmd` invocation, secret-stripped env, wall-clock & idle watchdogs,
 * process-tree cleanup, circuit breaker recording, and directory-diff write-scope auditing.
 */
export async function runRoleExecutor(
  options: RunRoleExecutorOptions,
): Promise<UnifiedWorkerRunResult> {
  const { registry, request } = options;
  const plugin = registry.require(request.def.kind);
  const breaker = options.circuitBreaker ?? defaultWorkerCircuitBreaker;
  const useBreaker = options.useCircuitBreaker === true;
  const modelKey = request.model ?? request.def.model;

  if (useBreaker) {
    const state = breaker.check(request.executorId, modelKey);
    if (state.open) {
      throw new Error(
        `Executor '${request.executorId}' is circuit-open (${state.kind ?? "upstream_failure"}) until ${state.cooldownUntil ?? "cooldown expiry"}: ${state.reason ?? "recent upstream failure"}`,
      );
    }
  }

  const started = performance.now();
  const streamLogRel = options.streamLogPath
    ? path.relative(request.workDir, path.resolve(options.streamLogPath)).replaceAll("\\", "/")
    : undefined;

  // Direct (non-CLI) plugin execution path (e.g. builtin_api, deterministic_local, custom in-process plugins)
  if (plugin.executeDirect && !plugin.prepareCliLaunch) {
    const beforeFiles = fs.existsSync(request.workDir)
      ? snapshotWorkDirFiles(request.workDir)
      : new Map();
    const directTimeoutMs =
      options.timeoutSec !== undefined
        ? Math.max(50, Math.round(options.timeoutSec * 1_000))
        : undefined;
    const directSignal =
      directTimeoutMs !== undefined
        ? options.signal
          ? AbortSignal.any([AbortSignal.timeout(directTimeoutMs), options.signal])
          : AbortSignal.timeout(directTimeoutMs)
        : options.signal;
    const direct = await plugin.executeDirect({
      executorId: request.executorId,
      def: request.def,
      workDir: request.workDir,
      prompt: request.prompt,
      model: request.model,
      effort: request.effort,
      attachments: request.attachments,
      signal: directSignal,
      metadata: options.directMetadata,
    });
    const durationMs = Math.round(performance.now() - started);
    const changedFiles = (
      fs.existsSync(request.workDir) ? diffWorkDirFiles(beforeFiles, request.workDir) : []
    ).filter((file) => file !== streamLogRel);
    const baseAudit = buildAuditSummary({
      plugin,
      stdout: direct.stdout,
      stderr: direct.stderr ?? "",
      exitCode: direct.exitCode,
      durationMs,
      allowedMcpIds: [],
      changedFiles,
      allowedWritePrefixes: options.allowedWritePrefixes,
    });
    const audit: WorkerAuditSummary = {
      ...baseAudit,
      inputTokens: direct.tokenUsage?.inputTokens ?? baseAudit.inputTokens,
      cachedInputTokens: direct.tokenUsage?.cachedInputTokens ?? baseAudit.cachedInputTokens,
      outputTokens: direct.tokenUsage?.outputTokens ?? baseAudit.outputTokens,
      reasoningTokens: direct.tokenUsage?.reasoningTokens ?? baseAudit.reasoningTokens,
    };
    const parsed =
      direct.json !== undefined || direct.text !== undefined
        ? { text: direct.text, json: direct.json, rawStdout: direct.stdout }
        : plugin.parseOutput({
            stdout: direct.stdout,
            stderr: direct.stderr ?? "",
            exitCode: direct.exitCode,
            lastMessagePath: request.outputLastMessagePath,
          });
    const failureClassification = direct.ok
      ? null
      : plugin.classifyError({
          stdout: direct.stdout,
          stderr: direct.stderr ?? direct.error ?? "",
          exitCode: direct.exitCode,
        });
    if (useBreaker) {
      if (direct.ok) breaker.recordSuccess(request.executorId, modelKey);
      else if (failureClassification) {
        breaker.recordFailure(
          request.executorId,
          direct.stderr || direct.error || failureClassification.reason,
          modelKey,
          failureClassification.cooldownMs,
        );
      }
    }
    return {
      ok: direct.ok,
      executorId: request.executorId,
      kind: plugin.kind,
      exitCode: direct.exitCode,
      timedOut: false,
      idleTimedOut: false,
      aborted: false,
      stdout: direct.stdout,
      stderr: direct.stderr ?? "",
      parsed,
      audit,
      durationMs,
      failureClassification,
      error: direct.error,
    };
  }

  if (!plugin.prepareCliLaunch) {
    throw new Error(
      `RoleExecutorPlugin '${plugin.kind}' implements neither prepareCliLaunch nor executeDirect.`,
    );
  }

  const prepared = await plugin.prepareCliLaunch(request);
  // Snapshot workDir AFTER prepareCliLaunch so platform-generated isolation files (e.g. claude-mcp-config.json) are not misattributed to worker writes.
  const beforeFiles = fs.existsSync(request.workDir)
    ? snapshotWorkDirFiles(request.workDir)
    : new Map();
  const effectiveTimeoutSec = options.timeoutSec ?? 300;
  const timeoutMs = Math.max(50, Math.round(effectiveTimeoutSec * 1_000));
  const idleTimeoutSec = resolveEffectiveIdleTimeoutSec({
    kind: plugin.kind,
    effort: request.effort ?? request.def.currentEffort ?? request.def.effort ?? undefined,
    timeoutSec: effectiveTimeoutSec,
    idleTimeoutSec: options.idleTimeoutSec,
  });
  const idleTimeoutMs = idleTimeoutSec > 0 ? Math.max(50, Math.round(idleTimeoutSec * 1_000)) : 0;
  let streamLog: fs.WriteStream | undefined;
  const resolvedStreamLogPath = options.streamLogPath
    ? path.resolve(options.streamLogPath)
    : undefined;
  if (resolvedStreamLogPath) {
    fs.mkdirSync(path.dirname(resolvedStreamLogPath), { recursive: true });
    streamLog = fs.createWriteStream(resolvedStreamLogPath, { flags: "w", encoding: "utf8" });
    streamLog.write(
      `${JSON.stringify({
        event: "agentforge.runner.start",
        ts: new Date().toISOString(),
        executorId: request.executorId,
        kind: plugin.kind,
        model: request.model ?? request.def.currentModel ?? request.def.model,
        effort: request.effort ?? request.def.currentEffort ?? request.def.effort,
        timeoutSec: effectiveTimeoutSec,
        idleTimeoutSec,
      })}\n`,
    );
  }

  try {
    const invocation = buildSafeSpawnInvocation(prepared.binary, prepared.args);
    const mergedPassEnv = [
      ...new Set([...(request.def.passEnv ?? []), ...(prepared.passEnv ?? [])]),
    ];
    const env = sanitizeWorkerEnv(
      { ...(request.extraEnv ?? {}), ...(prepared.env ?? {}) },
      { passEnv: mergedPassEnv },
    );

    const execOutcome = await new Promise<{
      stdout: string;
      stderr: string;
      exitCode: number | null;
      timedOut: boolean;
      idleTimedOut: boolean;
      aborted: boolean;
      spawnError?: string;
    }>((resolve) => {
      const child = spawn(invocation.command, invocation.args, {
        cwd: request.workDir,
        env,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
      options.onSpawn?.(child.pid);

      let stdout = "";
      let stderr = "";
      let settled = false;
      let timedOut = false;
      let idleTimedOut = false;
      let aborted = false;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;

      const clearTimers = () => {
        clearTimeout(wallTimer);
        if (idleTimer) clearTimeout(idleTimer);
      };

      const killChild = () => {
        if (child.pid) terminateProcessTree(child.pid);
        else {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore already-exited child.
          }
        }
      };

      const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        if (idleTimeoutMs <= 0 || settled) return;
        idleTimer = setTimeout(() => {
          idleTimedOut = true;
          streamLog?.write(
            `${JSON.stringify({
              event: "agentforge.runner.idle_timeout",
              ts: new Date().toISOString(),
              idleTimeoutSec,
            })}\n`,
          );
          killChild();
        }, idleTimeoutMs);
        idleTimer.unref?.();
      };

      const wallTimer = setTimeout(() => {
        timedOut = true;
        streamLog?.write(
          `${JSON.stringify({
            event: "agentforge.runner.wall_timeout",
            ts: new Date().toISOString(),
            timeoutSec: effectiveTimeoutSec,
          })}\n`,
        );
        killChild();
      }, timeoutMs);
      wallTimer.unref?.();
      resetIdleTimer();

      const onAbort = () => {
        aborted = true;
        killChild();
      };
      if (options.signal?.aborted) {
        onAbort();
      } else {
        options.signal?.addEventListener("abort", onAbort, { once: true });
      }

      const finish = (exitCode: number | null, spawnError?: string) => {
        if (settled) return;
        settled = true;
        clearTimers();
        options.signal?.removeEventListener("abort", onAbort);
        options.onSpawn?.(undefined);
        resolve({ stdout, stderr, exitCode, timedOut, idleTimedOut, aborted, spawnError });
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stdout += text;
        streamLog?.write(text);
        options.onActivity?.();
        resetIdleTimer();
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stderr += text;
        streamLog?.write(text);
        options.onActivity?.();
        resetIdleTimer();
      });
      child.once("error", (err) => {
        finish(null, err.message);
      });
      child.once("close", (code) => {
        finish(code);
      });

      child.stdin?.on("error", () => {});
      if (prepared.stdin !== undefined) {
        child.stdin?.end(prepared.stdin, "utf8");
      } else {
        child.stdin?.end();
      }
    });

    const durationMs = Math.round(performance.now() - started);
    const changedFiles = (
      fs.existsSync(request.workDir) ? diffWorkDirFiles(beforeFiles, request.workDir) : []
    ).filter((file) => file !== streamLogRel);
    const allowedMcpIds =
      prepared.allowedMcpIds ?? (request.allowedMcps ?? []).map((spec) => spec.id);
    const audit = buildAuditSummary({
      plugin,
      stdout: execOutcome.stdout,
      stderr: execOutcome.stderr,
      exitCode: execOutcome.exitCode,
      durationMs,
      allowedMcpIds,
      changedFiles,
      allowedWritePrefixes: options.allowedWritePrefixes,
    });
    const parsed = plugin.parseOutput({
      stdout: execOutcome.stdout,
      stderr: execOutcome.stderr,
      exitCode: execOutcome.exitCode,
      lastMessagePath: request.outputLastMessagePath,
    });
    const ok =
      !execOutcome.spawnError &&
      !execOutcome.timedOut &&
      !execOutcome.idleTimedOut &&
      !execOutcome.aborted &&
      execOutcome.exitCode === 0;
    const failureClassification: UpstreamFailureClassification | null = ok
      ? null
      : plugin.classifyError({
          stdout: execOutcome.stdout,
          stderr: execOutcome.stderr || execOutcome.spawnError || "",
          exitCode: execOutcome.exitCode,
        });

    if (useBreaker) {
      if (ok) breaker.recordSuccess(request.executorId, modelKey);
      else if (failureClassification) {
        breaker.recordFailure(
          request.executorId,
          execOutcome.stderr || execOutcome.spawnError || failureClassification.reason,
          modelKey,
          failureClassification.cooldownMs,
        );
      }
    }

    const error = ok
      ? undefined
      : execOutcome.spawnError
        ? `Failed to spawn '${prepared.binary}': ${execOutcome.spawnError}`
        : execOutcome.aborted
          ? `Executor '${request.executorId}' aborted by caller signal.`
          : execOutcome.idleTimedOut
            ? `Executor '${request.executorId}' hit idle timeout after ${idleTimeoutSec}s without output.`
            : execOutcome.timedOut
              ? `Executor '${request.executorId}' timed out after ${options.timeoutSec ?? 300}s.`
              : execOutcome.stderr.trim() ||
                execOutcome.stdout.trim().slice(-500) ||
                `Executor '${request.executorId}' exited with code ${execOutcome.exitCode}`;

    return {
      ok,
      executorId: request.executorId,
      kind: plugin.kind,
      exitCode: execOutcome.exitCode,
      timedOut: execOutcome.timedOut,
      idleTimedOut: execOutcome.idleTimedOut,
      aborted: execOutcome.aborted,
      stdout: execOutcome.stdout,
      stderr: execOutcome.stderr,
      parsed,
      audit,
      durationMs,
      profileName: prepared.profileName,
      ...(resolvedStreamLogPath ? { streamLogPath: resolvedStreamLogPath } : {}),
      failureClassification,
      error,
    };
  } finally {
    if (streamLog) {
      await new Promise<void>((resolve) => streamLog!.end(resolve));
    }
    prepared.cleanup?.();
  }
}
