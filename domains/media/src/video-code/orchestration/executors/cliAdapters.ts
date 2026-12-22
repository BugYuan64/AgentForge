import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  auditWorkerRun,
  buildAgyIsolationSettings,
  buildClaudeIsolationBundle,
  buildCodexProfileExecArgs,
  classifyUpstreamWorkerFailure,
  diffWorkDirFiles,
  readCodexUserConfigMeta,
  snapshotWorkDirFiles,
  syncCodexWorkerProfile,
  type WorkerAuditSummary,
  type WorkerMcpSpec,
} from "../../../../../../platform/workers/index.js";
import {
  killProcessSignal,
  terminateProcessTree,
} from "../../../../../../platform/workers/processUtils.js";
import type { ExecutorDefinition } from "../../../shared/contracts/index.js";
import { resolveContainedPath } from "../../../shared/paths.js";
import {
  agyModelEffort,
  inspectLocalCliDefaults,
  parseAgyResult,
  resolveExecutorRuntime,
} from "../../workerRuntime.js";
import { resolveWorkerCommand, workerCommand, workerProcessEnv } from "../discovery.js";
import type { IsolatedWorkerBundle } from "../injector.js";
import { buildRolePrompt, executionFailure, parseRoleOutput } from "./apiAdapter.js";
import type { IRoleExecutor, RoleExecutionRequest, RoleExecutionResult } from "./types.js";

const orchestratorTools = ["storyboard_manage", "shot_code", "render_media", "qc_and_report"];

function resolveModel(def: ExecutorDefinition, req: RoleExecutionRequest): string | undefined {
  const raw = (req.modelOverride ?? def.model)?.trim();
  if (!raw || raw.toLowerCase() === "inherit") return undefined;
  return raw;
}

function modelArgs(def: ExecutorDefinition, req: RoleExecutionRequest): string[] {
  const model = resolveModel(def, req);
  return model ? ["--model", model] : [];
}

function buildWorkerMcpSpecs(bundle: IsolatedWorkerBundle): WorkerMcpSpec[] {
  const specs: WorkerMcpSpec[] = [];
  if (bundle.includeVideoCreatorMcp) {
    const entry = bundle.mcpArgs[1];
    specs.push({
      id: "videocreator",
      transport: "stdio",
      command: process.execPath,
      args: bundle.mcpArgs,
      cwd: entry ? path.resolve(path.dirname(entry), "../..") : undefined,
      disabledTools: orchestratorTools,
    });
  }
  for (const mcp of bundle.companionMcps) {
    if (mcp.transport === "http" && mcp.url) {
      specs.push({ id: mcp.id, transport: "http", url: mcp.url });
    } else if (mcp.command) {
      specs.push({
        id: mcp.id,
        transport: "stdio",
        command: mcp.command,
        args: mcp.args,
        env: mcp.env,
      });
    }
  }
  return specs;
}

function collectCodexImageAttachments(req: RoleExecutionRequest): string[] {
  const candidates = [
    ...(req.bundle.stagedAttachmentPaths ?? []),
    ...(req.contactSheetPath ? [req.contactSheetPath] : []),
    ...(req.attachments ?? []),
  ];
  const seen = new Set<string>();
  const images: string[] = [];
  for (const raw of candidates) {
    const resolved = path.resolve(raw);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (
      /\.(?:png|jpe?g|webp|gif)$/i.test(resolved) &&
      fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()
    ) {
      images.push(resolved);
    }
  }
  return images;
}

export function readCodexUserMcpIds(): string[] {
  return readCodexUserConfigMeta().mcpServers.map((s) => s.id);
}

export function buildCodexExecArgs(
  req: RoleExecutionRequest,
  def: ExecutorDefinition,
  options?: { profileName?: string; outputLastMessagePath?: string },
): string[] {
  const profileName =
    options?.profileName ??
    syncCodexWorkerProfile({
      profileBaseName: "vc-worker",
      memories: false,
      omitSkillDescriptions: true,
      approvalPolicy: "never",
      allowedMcps: buildWorkerMcpSpecs(req.bundle),
    }).profileName;

  return buildCodexProfileExecArgs({
    workDir: req.bundle.workerDir,
    profileName,
    sandbox: "workspace-write",
    model: resolveModel(def, req),
    effort: req.effortOverride ?? def.effort,
    attachments: collectCodexImageAttachments(req),
    extraArgs: def.extraArgs,
    outputLastMessagePath: options?.outputLastMessagePath,
  });
}

export function buildClaudeCliArgs(req: RoleExecutionRequest, def: ExecutorDefinition): string[] {
  const effort = req.effortOverride ?? def.effort;
  const bundle = buildClaudeIsolationBundle(
    {
      model: resolveModel(def, req),
      effort,
      extraArgs: def.extraArgs,
      allowedMcps: buildWorkerMcpSpecs(req.bundle),
    },
    req.bundle.workerDir,
    {
      disallowedTools: req.bundle.includeVideoCreatorMcp
        ? orchestratorTools.map((tool) => `mcp__videocreator__${tool}`)
        : undefined,
    },
  );
  return bundle.args;
}

export function buildGeminiCliArgs(req: RoleExecutionRequest, def: ExecutorDefinition): string[] {
  const allowedMcps = [
    ...(req.bundle.includeVideoCreatorMcp ? ["videocreator"] : []),
    ...req.bundle.companionMcpIds,
  ];
  return [
    "--prompt",
    "Follow the task supplied on stdin.",
    "--output-format",
    "json",
    // An explicit empty allowlist prevents inheriting host MCPs.
    "--allowed-mcp-server-names",
    allowedMcps.join(","),
    ...modelArgs(def, req),
    ...def.extraArgs,
  ];
}

export function buildAgyCliArgs(req: RoleExecutionRequest, def: ExecutorDefinition): string[] {
  const model = resolveModel(def, req);
  const effort = req.effortOverride ?? def.effort ?? "max";
  return buildAgyIsolationSettings(
    {
      model,
      effort,
      extraArgs: def.extraArgs,
    },
    { modelHasEmbeddedEffort: Boolean(model && agyModelEffort(model)) },
  ).args;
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

function extractOutputMetadata(extracted: unknown): { summary?: string; outputFile?: string } {
  try {
    const parsed: unknown =
      typeof extracted === "string"
        ? JSON.parse(extracted.trim().replace(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i, "$1"))
        : extracted;
    const obj = outputObject(parsed);
    return {
      summary: typeof obj?.summary === "string" ? obj.summary.trim() || undefined : undefined,
      outputFile:
        typeof obj?.outputFile === "string" ? obj.outputFile.trim() || undefined : undefined,
    };
  } catch {
    if (typeof extracted === "string" && extracted.trim()) {
      return { summary: extracted.trim().slice(0, 400) };
    }
    return {};
  }
}

function readRoleOutputFromDisk(
  req: RoleExecutionRequest,
  extracted?: unknown,
): { payload: unknown; outputFilePath: string } | undefined {
  const { summary: extractedSummary, outputFile } = extractOutputMetadata(extracted);
  const outputDir = req.bundle.outputDir ?? path.join(req.bundle.workerDir, "output");
  switch (req.role) {
    case "shot_coder": {
      const file = path.join(outputDir, "shot.tsx");
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
      const code = fs.readFileSync(file, "utf8");
      if (!code.trim()) return undefined;
      return {
        outputFilePath: file,
        payload: {
          summary: extractedSummary ?? `Authored custom shot via output/shot.tsx`,
          customShotCode: code,
        },
      };
    }
    case "director": {
      if (req.directorMode === "ideation") {
        const { workerDir } = req.bundle;
        const file = resolveContainedPath(
          workerDir,
          outputFile ?? path.relative(workerDir, path.join(outputDir, "proposals.json")),
        );
        const relative = path.relative(outputDir, file);
        if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
          throw new Error(
            "Director proposal outputFile must be inside the worker output directory",
          );
        }
        if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
        const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
        return {
          outputFilePath: file,
          payload: {
            ...outputObject(parsed),
            summary: extractedSummary ?? "Authored creative proposals",
          },
        };
      }
      if (req.directorMode === "refine") {
        const file = path.join(outputDir, "refined-spec.json");
        if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        const obj = outputObject(parsed);
        return {
          outputFilePath: file,
          payload: {
            summary: extractedSummary ?? "Authored refined spec via output/refined-spec.json",
            refinedSpec: (obj?.refinedSpec as Record<string, unknown> | undefined) ?? parsed,
          },
        };
      }
      if (req.directorMode === "plan") {
        const file = path.join(outputDir, "plan-draft.json");
        if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        const obj = outputObject(parsed);
        return {
          outputFilePath: file,
          payload: {
            summary: extractedSummary ?? "Authored plan draft via output/plan-draft.json",
            planDraft: obj?.planDraft ?? parsed,
          },
        };
      }
      const file = path.join(outputDir, "storyboard.json");
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      return {
        outputFilePath: file,
        payload: {
          summary: extractedSummary ?? "Authored storyboard via output/storyboard.json",
          storyboard: outputObject(parsed)?.storyboard ?? parsed,
        },
      };
    }
    case "template_filler": {
      const file = path.join(outputDir, "props-patch.json");
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      return {
        outputFilePath: file,
        payload: {
          summary: extractedSummary ?? "Authored template props patch via output/props-patch.json",
          shotPropsPatch: outputObject(parsed)?.shotPropsPatch ?? parsed,
        },
      };
    }
    case "visual_reviewer": {
      const file = path.join(outputDir, "review.json");
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      return {
        outputFilePath: file,
        payload: {
          review: outputObject(parsed)?.review ?? parsed,
        },
      };
    }
  }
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
  logPath: string,
  def: ExecutorDefinition,
): Promise<ChildOutput> {
  return new Promise((resolve) => {
    const launch = workerCommand(binary, args);
    const windows = process.platform === "win32";
    const env = workerProcessEnv(agyChild ? { VIDEOCREATOR_AGY_CHILD: "1" } : undefined, {
      passEnv: def.passEnv,
    });
    let logFd: number | undefined;
    try {
      logFd = fs.openSync(logPath, "w");
    } catch {
      logFd = undefined;
    }
    const writeLogChunk = (tag: "stdout" | "stderr", chunk: Buffer) => {
      if (logFd === undefined) return;
      try {
        fs.writeSync(logFd, `[${tag}] `);
        fs.writeSync(logFd, chunk);
        if (chunk.length > 0 && chunk[chunk.length - 1] !== 0x0a) {
          fs.writeSync(logFd, "\n");
        }
      } catch {
        // Ignore transient log stream errors so execution audit continues.
      }
    };
    const closeLogFd = () => {
      if (logFd === undefined) return;
      try {
        fs.closeSync(logFd);
      } catch {
        // ignore close errors
      }
      logFd = undefined;
    };

    const child = spawn(launch.command, launch.args, {
      cwd: req.bundle.workerDir,
      env,
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      detached: !windows,
      stdio: ["pipe", "pipe", "pipe"],
    });
    req.onPid?.(child.pid);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const pid = child.pid;
    let error: string | undefined;
    let stopping = false;
    let forceKillTimer: NodeJS.Timeout | undefined;
    const killRemainingGroup = () => {
      if (pid === undefined) return;
      try {
        killProcessSignal(-pid, "SIGKILL");
      } catch (failure) {
        error = `${error} (${failure instanceof Error ? failure.message : String(failure)})`;
      }
    };
    const stop = (reason: string) => {
      if (stopping) return;
      stopping = true;
      error = reason;
      if (pid === undefined) return;
      try {
        terminateProcessTree(pid);
      } catch (failure) {
        error = `${reason} (${failure instanceof Error ? failure.message : String(failure)})`;
      }
      if (!windows) {
        // Preserve forced termination if the process group ignores SIGTERM.
        forceKillTimer = setTimeout(() => {
          forceKillTimer = undefined;
          killRemainingGroup();
        }, 1_000).unref();
      }
    };
    const cancel = () =>
      stop(req.signal?.reason instanceof Error ? req.signal.reason.message : "Worker cancelled");
    const timer = setTimeout(
      () => stop(`Worker timed out after ${req.timeoutSec} seconds`),
      Math.max(1, req.timeoutSec * 1_000),
    );
    const effectiveIdleSec =
      req.idleTimeoutSec !== undefined
        ? Math.min(req.timeoutSec, Math.max(0.05, req.idleTimeoutSec))
        : Math.min(req.timeoutSec, 240);
    let idleTimer: NodeJS.Timeout | undefined;
    const armIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(
        () => stop(`Worker idle timeout after ${effectiveIdleSec} seconds without output`),
        Math.max(50, effectiveIdleSec * 1_000),
      );
    };
    armIdleTimer();

    child.stdout.on("data", (chunk: Buffer) => {
      stdout.push(chunk);
      writeLogChunk("stdout", chunk);
      req.onActivity?.();
      armIdleTimer();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr.push(chunk);
      writeLogChunk("stderr", chunk);
      req.onActivity?.();
      armIdleTimer();
    });
    child.stdin.on("error", () => {
      /* A child may close stdin before exiting. */
    });
    child.on("error", (failure) => {
      error ??= failure.message;
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        killRemainingGroup();
      }
      req.signal?.removeEventListener("abort", cancel);
      req.onPid?.(undefined);
      closeLogFd();
      resolve({ code, signal, error, stdout, stderr });
    });
    req.signal?.addEventListener("abort", cancel, { once: true });
    if (req.signal?.aborted) cancel();
    child.stdin.end(prompt);
  });
}

interface PreparedCliExecution {
  args: string[];
  profileName?: string;
  allowedMcpIds: string[];
  cleanup?: () => void;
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

  protected prepareExecution(req: RoleExecutionRequest): PreparedCliExecution {
    const args = this.buildArgs(req, this.def);
    return {
      args,
      allowedMcpIds: [
        ...(req.bundle.includeVideoCreatorMcp ? ["videocreator"] : []),
        ...req.bundle.companionMcpIds,
      ],
    };
  }

  protected input(req: RoleExecutionRequest): string {
    return buildRolePrompt(req, true);
  }

  async execute(req: RoleExecutionRequest): Promise<RoleExecutionResult> {
    const started = performance.now();
    const logPath = path.join(req.bundle.workerDir, "worker.log");
    let prepared: PreparedCliExecution | undefined;
    try {
      const binary = resolveWorkerCommand(this.def.binary ?? this.defaultBinary);
      if (!binary)
        return executionFailure(
          this.id,
          0,
          `${this.def.binary ?? this.defaultBinary} is unavailable`,
        );
      this.setup(req);
      prepared = this.prepareExecution(req);
      const beforeFiles = snapshotWorkDirFiles(req.bundle.workerDir);
      const output = await runChild(
        binary,
        prepared.args,
        req,
        this.input(req),
        this.kind === "agy_cli",
        logPath,
        this.def,
      );
      const changedFiles = diffWorkDirFiles(beforeFiles, req.bundle.workerDir).filter(
        (file) => file !== "worker.log",
      );
      const stdout = Buffer.concat(output.stdout);
      const stderr = Buffer.concat(output.stderr);
      const stdoutStr = stdout.toString("utf8");
      const stderrStr = stderr.toString("utf8");
      if (!fs.existsSync(logPath)) {
        fs.writeFileSync(
          logPath,
          Buffer.concat([Buffer.from("[stdout]\n"), stdout, Buffer.from("\n[stderr]\n"), stderr]),
        );
      }
      const durationMs = performance.now() - started;
      const audit: WorkerAuditSummary = auditWorkerRun({
        kind: this.kind,
        stdout: stdoutStr,
        stderr: stderrStr,
        exitCode: output.code,
        durationMs,
        allowedMcpIds: prepared.allowedMcpIds,
        changedFiles,
        allowedWritePrefixes: ["output"],
      });
      if (output.error || output.code !== 0) {
        const upstream = classifyUpstreamWorkerFailure(`${stderrStr}\n${stdoutStr}`);
        return {
          ...executionFailure(
            this.id,
            durationMs,
            upstream.shouldTripCircuit
              ? upstream.reason
              : (output.error ?? `CLI exited with ${output.signal ?? output.code}`),
          ),
          logPath,
          audit,
          profileName: prepared.profileName,
        };
      }
      let extracted: unknown;
      try {
        extracted = this.extract(stdoutStr);
      } catch (extractError) {
        // If the worker wrote its artifact file to output/* cleanly, tolerate non-JSON chatter.
        const fromDisk = readRoleOutputFromDisk(req);
        if (!fromDisk) throw extractError;
        return {
          ...parseRoleOutput(fromDisk.payload, req, this.id, durationMs),
          logPath,
          audit,
          profileName: prepared.profileName,
          outputFilePath: fromDisk.outputFilePath,
        };
      }
      const fromDisk = readRoleOutputFromDisk(req, extracted);
      if (fromDisk) {
        return {
          ...parseRoleOutput(fromDisk.payload, req, this.id, durationMs),
          logPath,
          audit,
          profileName: prepared.profileName,
          outputFilePath: fromDisk.outputFilePath,
        };
      }
      return {
        ...parseRoleOutput(extracted, req, this.id, durationMs),
        logPath,
        audit,
        profileName: prepared.profileName,
      };
    } catch (error) {
      return {
        ...executionFailure(
          this.id,
          performance.now() - started,
          error instanceof Error ? error.message : String(error),
        ),
        logPath: fs.existsSync(logPath) ? logPath : undefined,
        profileName: prepared?.profileName,
      };
    } finally {
      prepared?.cleanup?.();
    }
  }
}

export class CodexCliAdapter extends CliAdapter {
  readonly kind = "codex_cli";
  protected readonly defaultBinary = "codex";
  protected readonly buildArgs = buildCodexExecArgs;
  protected readonly extract = codexResponse;

  protected override prepareExecution(req: RoleExecutionRequest): PreparedCliExecution {
    const mcpSpecs = buildWorkerMcpSpecs(req.bundle);
    const synced = syncCodexWorkerProfile({
      profileBaseName: "vc-worker",
      memories: false,
      omitSkillDescriptions: true,
      approvalPolicy: "never",
      allowedMcps: mcpSpecs,
    });
    const outputLastMessagePath = path.join(
      req.bundle.outputDir ?? path.join(req.bundle.workerDir, "output"),
      "last-message.txt",
    );
    const args = buildCodexExecArgs(req, this.def, {
      profileName: synced.profileName,
      outputLastMessagePath,
    });
    return {
      args,
      profileName: synced.profileName,
      allowedMcpIds: Object.values(synced.effectiveMcpIds),
      cleanup: synced.cleanup,
    };
  }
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
    const config = JSON.parse(fs.readFileSync(req.bundle.mcpConfigPath, "utf8")) as {
      mcpServers?: Record<string, Record<string, unknown>>;
    };
    if (config.mcpServers?.videocreator) {
      config.mcpServers.videocreator.excludeTools = orchestratorTools;
    }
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
      buildRolePrompt(req, true, true),
    ].join("\n\n");
    return `${JSON.stringify({ event: "user", message: { content } })}\n`;
  }

  protected extract(stdout: string): unknown {
    const result = parseAgyResult(stdout);
    return result.structured_output ?? result.response;
  }
}
