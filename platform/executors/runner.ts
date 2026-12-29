import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  type StreamLineInspection,
  UPSTREAM_STREAM_ERROR_CODE,
} from "../contracts/executorRuntime.js";
import { BuiltinExecutorKindSchema } from "../contracts/pluginRegistry.js";
import {
  auditWorkerRun,
  diffWorkDirFiles,
  snapshotWorkDirFiles,
  type WorkerAuditSummary,
} from "./audit.js";
import { defaultRoleExecutorRegistry } from "./builtin/index.js";
import {
  classifyUpstreamWorkerFailure,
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
  killProcessSignal,
  sanitizeWorkerEnv,
  terminateProcessTree,
} from "./processUtils.js";

export interface IsolatedSubprocessOptions {
  binary: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutSec?: number;
  idleTimeoutSec?: number;
  killGraceMs?: number;
  maxOutputBytes?: number;
  streamLogPath?: string;
  streamLogMode?: "raw" | "tagged";
  streamLogStartEvent?: Record<string, unknown>;
  signal?: AbortSignal;
  onSpawn?: (pid: number | undefined) => void;
  onExit?: (pid: number | undefined) => void;
  onActivity?: () => void;
  onHeartbeat?: () => void;
  inspectStreamLine?: (source: "stdout" | "stderr", line: string) => StreamLineInspection;
  streamAbortErrorCode?: string;
}

export interface IsolatedSubprocessOutcome {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  timedOut: boolean;
  idleTimedOut: boolean;
  aborted: boolean;
  spawnError?: string;
  abortError?: unknown;
  streamAbort?: { errorCode: string; reason: string; tripCircuit?: boolean };
}

function appendBoundedUtf8Tail(current: Buffer, chunk: Buffer, maxBytes: number): Buffer {
  if (chunk.length >= maxBytes) return Buffer.from(chunk.subarray(-maxBytes));
  return Buffer.concat([
    current.subarray(Math.max(0, current.length + chunk.length - maxBytes)),
    chunk,
  ]);
}

/**
 * Low-level isolated subprocess runner shared by `runRoleExecutor` and
 * Control Plane `createCliWorkerExecutor`. Guarantees stream-log flushing,
 * idle/wall watchdogs, `onSpawn` throw-to-abort, `onExit` cleanup before
 * settling, and POSIX process-group SIGKILL escalation.
 */
export async function runIsolatedSubprocess(
  options: IsolatedSubprocessOptions,
): Promise<IsolatedSubprocessOutcome> {
  const timeoutMs =
    options.timeoutSec !== undefined && options.timeoutSec > 0
      ? Math.max(50, Math.round(options.timeoutSec * 1_000))
      : 0;
  const idleTimeoutSec = options.idleTimeoutSec ?? 0;
  const idleTimeoutMs = idleTimeoutSec > 0 ? Math.max(50, Math.round(idleTimeoutSec * 1_000)) : 0;
  const killGraceMs = options.killGraceMs ?? 1_000;
  const maxOutputBytes = options.maxOutputBytes;
  const streamLogMode = options.streamLogMode ?? "raw";
  const windows = process.platform === "win32";

  let streamLog: fs.WriteStream | undefined;
  const resolvedStreamLogPath = options.streamLogPath
    ? path.resolve(options.streamLogPath)
    : undefined;
  if (resolvedStreamLogPath) {
    fs.mkdirSync(path.dirname(resolvedStreamLogPath), { recursive: true });
    streamLog = fs.createWriteStream(resolvedStreamLogPath, { flags: "w", encoding: "utf8" });
    if (options.streamLogStartEvent) {
      streamLog.write(`${JSON.stringify(options.streamLogStartEvent)}\n`);
    }
  }

  try {
    const invocation = buildSafeSpawnInvocation(options.binary, options.args);
    return await new Promise<IsolatedSubprocessOutcome>((resolve) => {
      const child = spawn(invocation.command, invocation.args, {
        cwd: options.cwd,
        env: options.env,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        detached: !windows,
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let stdoutBuf: Buffer = Buffer.alloc(0);
      let stderrBuf: Buffer = Buffer.alloc(0);
      let settled = false;
      let stopping = false;
      let timedOut = false;
      let idleTimedOut = false;
      let aborted = false;
      let abortError: unknown;
      let streamAbort: { errorCode: string; reason: string } | undefined;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let wallTimer: ReturnType<typeof setTimeout> | undefined;
      let forceKill: ReturnType<typeof setTimeout> | undefined;
      const startedAt = Date.now();
      let lastOutputAt = startedAt;
      let streamLogNeedsNewline = false;
      const pendingLines = { stdout: "", stderr: "" };
      const pid = child.pid;

      const clearTimers = () => {
        if (wallTimer) clearTimeout(wallTimer);
        if (idleTimer) clearTimeout(idleTimer);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
      };

      const killRemainingGroup = () => {
        if (pid === undefined || windows) return;
        try {
          killProcessSignal(-pid, "SIGKILL");
        } catch (error) {
          abortError ??= error;
        }
      };

      const killChild = (reason?: unknown) => {
        if (reason !== undefined) abortError ??= reason;
        if (stopping) return;
        stopping = true;
        if (pid !== undefined) {
          try {
            terminateProcessTree(pid);
            if (!windows && killGraceMs > 0) {
              forceKill = setTimeout(() => {
                forceKill = undefined;
                killRemainingGroup();
              }, killGraceMs);
              forceKill.unref?.();
            }
          } catch (error) {
            abortError ??= error;
          }
        } else {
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
          if (streamLogMode === "raw") {
            streamLog?.write(
              `${JSON.stringify({
                event: "agentforge.runner.idle_timeout",
                ts: new Date().toISOString(),
                idleTimeoutSec,
              })}\n`,
            );
          }
          killChild();
        }, idleTimeoutMs);
        idleTimer.unref?.();
      };

      if (timeoutMs > 0) {
        wallTimer = setTimeout(() => {
          timedOut = true;
          if (streamLogMode === "raw") {
            streamLog?.write(
              `${JSON.stringify({
                event: "agentforge.runner.wall_timeout",
                ts: new Date().toISOString(),
                timeoutSec: options.timeoutSec,
              })}\n`,
            );
          }
          killChild();
        }, timeoutMs);
        wallTimer.unref?.();
      }

      const heartbeatTimer =
        options.onHeartbeat || (streamLog && streamLogMode === "raw")
          ? setInterval(() => {
              if (settled) return;
              options.onHeartbeat?.();
              if (!streamLog || streamLogMode !== "raw") return;
              const now = Date.now();
              streamLog.write(
                `${streamLogNeedsNewline ? "\n" : ""}${JSON.stringify({
                  event: "agentforge.runner.heartbeat",
                  ts: new Date(now).toISOString(),
                  elapsedSec: Math.round((now - startedAt) / 1_000),
                  lastOutputAgoSec: Math.round((now - lastOutputAt) / 1_000),
                })}\n`,
              );
              streamLogNeedsNewline = false;
            }, 15_000)
          : undefined;
      heartbeatTimer?.unref?.();
      resetIdleTimer();

      const onAbort = () => {
        aborted = true;
        killChild();
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      const finish = (
        exitCode: number | null,
        exitSignal: NodeJS.Signals | null,
        spawnError?: string,
      ) => {
        if (settled) return;
        settled = true;
        clearTimers();
        if (forceKill) {
          clearTimeout(forceKill);
          forceKill = undefined;
          killRemainingGroup();
        }
        options.signal?.removeEventListener("abort", onAbort);
        options.onExit?.(pid);
        resolve({
          stdout: maxOutputBytes ? stdoutBuf.toString("utf8") : stdout,
          stderr: maxOutputBytes ? stderrBuf.toString("utf8") : stderr,
          exitCode,
          exitSignal,
          timedOut,
          idleTimedOut,
          aborted,
          spawnError,
          abortError,
          streamAbort,
        });
      };

      const inspectChunk = (source: "stdout" | "stderr", text: string) => {
        const inspectStreamLine = options.inspectStreamLine;
        if (!inspectStreamLine) {
          resetIdleTimer();
          return;
        }
        if (timedOut || idleTimedOut || aborted) return;
        const lines = (pendingLines[source] + text).split("\n");
        pendingLines[source] = lines.pop() ?? "";
        for (const rawLine of lines) {
          const inspection = inspectStreamLine(source, rawLine.replace(/\r$/, ""));
          if (inspection.fatalError) {
            streamAbort = {
              errorCode:
                inspection.errorCode ?? options.streamAbortErrorCode ?? UPSTREAM_STREAM_ERROR_CODE,
              reason: inspection.fatalError,
              ...(inspection.tripCircuit !== undefined
                ? { tripCircuit: inspection.tripCircuit }
                : {}),
            };
            if (streamLogMode === "raw") {
              streamLog?.write(
                (text.endsWith("\n") ? "" : "\n") +
                  JSON.stringify({
                    event: "agentforge.runner.stream_abort",
                    ts: new Date().toISOString(),
                    source,
                    ...streamAbort,
                  }) +
                  "\n",
              );
            }
            killChild();
            finish(null, null);
            return;
          }
          if (inspection.isProgress === true && !inspection.softError) resetIdleTimer();
        }
      };

      const onData = (source: "stdout" | "stderr", text: string, rawChunk?: Buffer) => {
        if (settled) return;
        lastOutputAt = Date.now();
        if (maxOutputBytes && rawChunk) {
          if (source === "stdout")
            stdoutBuf = appendBoundedUtf8Tail(stdoutBuf, rawChunk, maxOutputBytes);
          else stderrBuf = appendBoundedUtf8Tail(stderrBuf, rawChunk, maxOutputBytes);
        } else if (source === "stdout") {
          stdout += text;
        } else {
          stderr += text;
        }
        if (streamLog) {
          if (streamLogMode === "tagged") {
            streamLog.write(`[${source}] `);
            streamLog.write(text);
            if (text.length > 0 && !text.endsWith("\n")) streamLog.write("\n");
          } else {
            streamLog.write(text);
            if (text) streamLogNeedsNewline = !text.endsWith("\n");
          }
        }
        options.onActivity?.();
        inspectChunk(source, text);
      };

      for (const source of ["stdout", "stderr"] as const) {
        const stream = child[source];
        const decoder = new StringDecoder("utf8");
        stream?.on("data", (chunk: Buffer) => onData(source, decoder.write(chunk), chunk));
        stream?.once("end", () => {
          const tail = decoder.end();
          if (tail) onData(source, tail);
        });
      }

      let spawnErrMsg: string | undefined;
      child.once("error", (err) => {
        spawnErrMsg = err.message;
        abortError ??= err;
        finish(null, null, spawnErrMsg);
      });
      child.once("close", (code, exitSignal) => {
        finish(code, exitSignal, spawnErrMsg);
      });

      try {
        options.onSpawn?.(pid);
      } catch (error) {
        killChild(error);
      }
      if (options.signal?.aborted) {
        onAbort();
      }

      child.stdin?.on("error", () => {
        /* A CLI may close stdin early. */
      });
      if (options.stdin !== undefined) {
        child.stdin?.end(options.stdin, "utf8");
      } else {
        child.stdin?.end();
      }
    });
  } finally {
    if (streamLog) {
      await new Promise<void>((resolve) => streamLog!.end(resolve));
    }
  }
}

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
  /** Fired periodically while the child process is alive without touching idle-stall `lastOutputAt`. */
  onHeartbeat?: () => void;
  directMetadata?: Record<string, unknown>;
}

type StreamAwareExecutorPlugin = RoleExecutorPlugin & {
  nonStreamingReasoning?: boolean;
  inspectStreamLine?(line: string, state: Record<string, unknown>): StreamLineInspection;
};

type RoleExecutorRunResult = UnifiedWorkerRunResult & { errorCode?: string; retryable?: boolean };

const DEFAULT_IDLE_TIMEOUT_SEC = 240;
const HEAVY_EFFORT_LEVELS = new Set(["high", "xhigh", "max", "ultra"]);

/**
 * Computes the effective idle-stall watchdog timeout.
 * Non-token-streaming CLIs can stay quiet during long reasoning turns. Scale
 * their idle budget with the wall timeout for heavy reasoning efforts.
 */
export function resolveEffectiveIdleTimeoutSec(options: {
  kind: string;
  effort?: string;
  timeoutSec: number;
  idleTimeoutSec?: number;
  idleTimeoutRatio?: number;
  nonStreamingReasoning?: boolean;
}): number {
  if (options.idleTimeoutSec !== undefined) return options.idleTimeoutSec;
  const normalizedEffort = options.effort?.trim().toLowerCase();
  const builtin = defaultRoleExecutorRegistry.get(options.kind) as
    | StreamAwareExecutorPlugin
    | undefined;
  const nonStreamingReasoning =
    options.nonStreamingReasoning ?? builtin?.nonStreamingReasoning ?? options.kind === "codex_cli";
  if (nonStreamingReasoning && normalizedEffort && HEAVY_EFFORT_LEVELS.has(normalizedEffort)) {
    const { idleTimeoutRatio } = options;
    const ratio =
      idleTimeoutRatio !== undefined && Number.isFinite(idleTimeoutRatio)
        ? Math.min(1, Math.max(Number.MIN_VALUE, idleTimeoutRatio))
        : 0.75;
    return Math.min(
      options.timeoutSec,
      Math.max(DEFAULT_IDLE_TIMEOUT_SEC, Math.round(options.timeoutSec * ratio)),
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
  const knownKind = BuiltinExecutorKindSchema.safeParse(input.plugin.kind);
  const base = auditWorkerRun({
    kind: knownKind.success ? knownKind.data : "deterministic_local",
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
): Promise<RoleExecutorRunResult> {
  const { registry, request } = options;
  const plugin = registry.require(request.def.kind) as StreamAwareExecutorPlugin;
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

  const prepared = await plugin.prepareCliLaunch({
    ...request,
    ...(request.timeoutSec === undefined && options.timeoutSec !== undefined
      ? { timeoutSec: options.timeoutSec }
      : {}),
  });
  // Snapshot workDir AFTER prepareCliLaunch so platform-generated isolation files (e.g. claude-mcp-config.json) are not misattributed to worker writes.
  const beforeFiles = fs.existsSync(request.workDir)
    ? snapshotWorkDirFiles(request.workDir)
    : new Map();
  const effectiveTimeoutSec = options.timeoutSec ?? 300;
  const idleTimeoutSec = resolveEffectiveIdleTimeoutSec({
    kind: plugin.kind,
    effort: request.effort ?? request.def.currentEffort ?? request.def.effort ?? undefined,
    timeoutSec: effectiveTimeoutSec,
    idleTimeoutSec: options.idleTimeoutSec,
    nonStreamingReasoning: plugin.nonStreamingReasoning,
  });
  const idleTimeoutMs = idleTimeoutSec > 0 ? Math.max(50, Math.round(idleTimeoutSec * 1_000)) : 0;
  const resolvedStreamLogPath = options.streamLogPath
    ? path.resolve(options.streamLogPath)
    : undefined;
  const lineState: Record<string, unknown> = {};

  try {
    const mergedPassEnv = [
      ...new Set([...(request.def.passEnv ?? []), ...(prepared.passEnv ?? [])]),
    ];
    const env = sanitizeWorkerEnv(
      { ...(request.extraEnv ?? {}), ...(prepared.env ?? {}) },
      { passEnv: mergedPassEnv },
    );

    const execOutcome = await runIsolatedSubprocess({
      binary: prepared.binary,
      args: prepared.args,
      cwd: request.workDir,
      env,
      stdin: prepared.stdin,
      timeoutSec: effectiveTimeoutSec,
      idleTimeoutSec: idleTimeoutMs > 0 ? idleTimeoutSec : 0,
      streamLogPath: resolvedStreamLogPath,
      streamLogMode: "raw",
      streamLogStartEvent: {
        event: "agentforge.runner.start",
        ts: new Date().toISOString(),
        executorId: request.executorId,
        kind: plugin.kind,
        model: request.model ?? request.def.currentModel ?? request.def.model,
        effort: request.effort ?? request.def.currentEffort ?? request.def.effort,
        timeoutSec: effectiveTimeoutSec,
        idleTimeoutSec,
      },
      signal: options.signal,
      onSpawn: (pid) => options.onSpawn?.(pid),
      onExit: () => options.onSpawn?.(undefined),
      onActivity: options.onActivity,
      onHeartbeat: options.onHeartbeat,
      streamAbortErrorCode: UPSTREAM_STREAM_ERROR_CODE,
      inspectStreamLine: plugin.inspectStreamLine
        ? (_source, line) => plugin.inspectStreamLine!.call(plugin, line, lineState)
        : undefined,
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
    const { streamAbort } = execOutcome;
    const shouldTripStreamBreaker = Boolean(streamAbort && streamAbort.tripCircuit !== false);
    const streamFailure = streamAbort && `${streamAbort.errorCode}: ${streamAbort.reason}`;
    const streamBreakerFailure = shouldTripStreamBreaker
      ? `${UPSTREAM_STREAM_ERROR_CODE}: ${streamAbort!.reason}`
      : undefined;
    const parsed = streamAbort
      ? { rawStdout: execOutcome.stdout }
      : plugin.parseOutput({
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
      !streamAbort &&
      execOutcome.exitCode === 0;
    const failureClassification: UpstreamFailureClassification | null = streamBreakerFailure
      ? classifyUpstreamWorkerFailure(streamBreakerFailure)
      : streamAbort || ok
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
          streamBreakerFailure ||
            execOutcome.stderr ||
            execOutcome.spawnError ||
            failureClassification.reason,
          modelKey,
          failureClassification.cooldownMs,
        );
      }
    }

    const error =
      streamFailure ??
      (ok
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
                  `Executor '${request.executorId}' exited with code ${execOutcome.exitCode}`);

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
      ...(streamAbort
        ? { errorCode: streamAbort.errorCode, retryable: streamAbort.tripCircuit !== false }
        : {}),
      error,
    };
  } finally {
    prepared.cleanup?.();
  }
}
