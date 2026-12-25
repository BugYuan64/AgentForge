import fs from "node:fs";
import path from "node:path";
import {
  buildAgyIsolationSettings,
  buildClaudeIsolationBundle,
  buildCodexProfileExecArgs,
  DEFAULT_CODEX_WORKER_PROFILE_BASE,
  defaultRoleExecutorRegistry,
  type RoleExecutorRegistry,
  readCodexUserConfigMeta,
  runRoleExecutor,
  syncCodexWorkerProfile,
  type UnifiedWorkerRunResult,
  type WorkerMcpSpec,
} from "../../../../../platform/executors/index.js";
import type { ExecutorDefinition } from "../../shared/contracts/index.js";
import { resolveContainedPath } from "../../shared/paths.js";
import {
  agyModelEffort,
  inspectLocalCliDefaults,
  parseAgyResult,
  resolveExecutorRuntime,
} from "../../video-code/workerRuntime.js";
import { resolveWorkerCommand } from "../discovery.js";
import type { IsolatedWorkerBundle } from "../injector.js";
import { buildRolePrompt, executionFailure, parseRoleOutput } from "./apiAdapter.js";
import type { IRoleExecutor, RoleExecutionRequest, RoleExecutionResult } from "./types.js";

const orchestratorTools = ["storyboard_manage", "shot_code", "render_media", "qc_and_report"];

function resolveModel(def: ExecutorDefinition, req: RoleExecutionRequest): string | undefined {
  const raw = (req.modelOverride ?? def.model)?.trim();
  if (!raw || raw.toLowerCase() === "inherit") return undefined;
  return raw;
}

export function buildWorkerMcpSpecs(bundle: IsolatedWorkerBundle): WorkerMcpSpec[] {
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

export function collectWorkerAttachments(req: RoleExecutionRequest): string[] {
  const candidates = [
    ...(req.bundle.stagedAttachmentPaths ?? []),
    ...(req.contactSheetPath ? [req.contactSheetPath] : []),
    ...(req.attachments ?? []),
  ];
  const seen = new Set<string>();
  const files: string[] = [];
  for (const raw of candidates) {
    const resolved = path.resolve(raw);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) {
      files.push(resolved);
    }
  }
  return files;
}

function collectCodexImageAttachments(req: RoleExecutionRequest): string[] {
  return collectWorkerAttachments(req).filter((resolved) =>
    /\.(?:png|jpe?g|webp|gif)$/i.test(resolved),
  );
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
      profileBaseName: DEFAULT_CODEX_WORKER_PROFILE_BASE,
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

export function readRoleOutputFromDisk(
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
          summary: extractedSummary ?? "Authored custom shot via output/shot.tsx",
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

/**
 * Thin video-domain CLI adapter delegating all subprocess execution, isolation,
 * streaming log capture, idle/wall-clock watchdogs, and auditing to the canonical
 * `platform/executors/` microkernel runner (`runRoleExecutor`).
 */
export abstract class CliAdapter implements IRoleExecutor {
  abstract readonly kind: "codex_cli" | "claude_cli" | "agy_cli";
  protected abstract readonly defaultBinary: string;

  constructor(
    readonly id: string,
    protected readonly def: ExecutorDefinition,
    protected readonly registry: RoleExecutorRegistry = defaultRoleExecutorRegistry,
  ) {}

  isAvailable(): boolean {
    return resolveWorkerCommand(this.def.binary ?? this.defaultBinary) !== undefined;
  }

  protected resolvePrompt(req: RoleExecutionRequest): string {
    return buildRolePrompt(req, true);
  }

  protected resolveModelAndEffort(req: RoleExecutionRequest): {
    model?: string;
    effort?: string;
  } {
    return {
      model: resolveModel(this.def, req),
      effort: req.effortOverride ?? this.def.effort,
    };
  }

  protected resolveOutputLastMessagePath(_req: RoleExecutionRequest): string | undefined {
    return undefined;
  }

  protected extractPayload(run: UnifiedWorkerRunResult): unknown {
    return run.parsed.json ?? run.parsed.text ?? run.stdout;
  }

  async execute(req: RoleExecutionRequest): Promise<RoleExecutionResult> {
    const started = performance.now();
    const logPath = path.join(req.bundle.workerDir, "worker.log");
    try {
      const binary = resolveWorkerCommand(this.def.binary ?? this.defaultBinary);
      if (!binary) {
        return executionFailure(
          this.id,
          0,
          `${this.def.binary ?? this.defaultBinary} is unavailable`,
        );
      }
      const { model, effort } = this.resolveModelAndEffort(req);
      const run = await runRoleExecutor({
        registry: this.registry,
        request: {
          executorId: this.id,
          def: {
            id: this.id,
            kind: this.kind,
            binary,
            model: (this.def as { currentModel?: string | null }).currentModel ?? this.def.model,
            effort:
              (this.def as { currentEffort?: string | null }).currentEffort ?? this.def.effort,
            extraArgs: this.def.extraArgs,
            passEnv: this.def.passEnv,
            apiBaseUrl: this.def.apiBaseUrl,
            apiKeyEnv: this.def.apiKeyEnv,
          },
          workDir: req.bundle.workerDir,
          prompt: this.resolvePrompt(req),
          sandbox: "workspace-write",
          model,
          effort,
          attachments: collectWorkerAttachments(req),
          allowedTools: ["Read", "Write", "Edit", "Glob", "Grep"],
          disallowedTools: req.bundle.includeVideoCreatorMcp
            ? orchestratorTools.map((tool) => `mcp__videocreator__${tool}`)
            : undefined,
          allowedMcps: buildWorkerMcpSpecs(req.bundle),
          outputLastMessagePath: this.resolveOutputLastMessagePath(req),
        },
        timeoutSec: req.timeoutSec,
        idleTimeoutSec: req.idleTimeoutSec,
        allowedWritePrefixes: ["output"],
        streamLogPath: logPath,
        signal: req.signal,
        onSpawn: req.onPid,
        onActivity: req.onActivity,
        useCircuitBreaker: false,
      });

      if (!run.ok) {
        const message = run.failureClassification?.shouldTripCircuit
          ? run.failureClassification.reason
          : (run.error ?? `CLI exited with ${run.exitCode}`);
        return {
          ...executionFailure(this.id, run.durationMs, message),
          logPath: fs.existsSync(logPath) ? logPath : undefined,
          audit: run.audit,
          profileName: run.profileName,
        };
      }

      let extracted: unknown;
      try {
        extracted = this.extractPayload(run);
      } catch (extractError) {
        const fromDisk = readRoleOutputFromDisk(req);
        if (!fromDisk) throw extractError;
        return {
          ...parseRoleOutput(fromDisk.payload, req, this.id, run.durationMs),
          logPath: fs.existsSync(logPath) ? logPath : undefined,
          audit: run.audit,
          profileName: run.profileName,
          outputFilePath: fromDisk.outputFilePath,
        };
      }

      const fromDisk = readRoleOutputFromDisk(req, extracted);
      if (fromDisk) {
        return {
          ...parseRoleOutput(fromDisk.payload, req, this.id, run.durationMs),
          logPath: fs.existsSync(logPath) ? logPath : undefined,
          audit: run.audit,
          profileName: run.profileName,
          outputFilePath: fromDisk.outputFilePath,
        };
      }

      return {
        ...parseRoleOutput(extracted, req, this.id, run.durationMs),
        logPath: fs.existsSync(logPath) ? logPath : undefined,
        audit: run.audit,
        profileName: run.profileName,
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

  protected override resolveOutputLastMessagePath(req: RoleExecutionRequest): string {
    return path.join(
      req.bundle.outputDir ?? path.join(req.bundle.workerDir, "output"),
      "last-message.txt",
    );
  }
}

export class ClaudeCodeCliAdapter extends CliAdapter {
  readonly kind = "claude_cli";
  protected readonly defaultBinary = "claude";

  protected override extractPayload(run: UnifiedWorkerRunResult): unknown {
    const trimmed = run.stdout.trim();
    if (trimmed.startsWith("{")) {
      try {
        const body = outputObject(JSON.parse(trimmed));
        if (body?.is_error === true || body?.error !== undefined) {
          throw new Error("CLI reported an execution error");
        }
      } catch (err) {
        if (err instanceof Error && err.message === "CLI reported an execution error") {
          throw err;
        }
      }
    }
    return super.extractPayload(run);
  }
}

export class AgyCliAdapter extends CliAdapter {
  readonly kind = "agy_cli";
  protected readonly defaultBinary = "agy";

  override isAvailable(): boolean {
    const binary = resolveWorkerCommand(this.def.binary ?? this.defaultBinary);
    return Boolean(
      binary &&
        inspectLocalCliDefaults(this.kind, { binary, probeAgy: "if_missing" }).availableModels
          .length,
    );
  }

  protected override resolveModelAndEffort(req: RoleExecutionRequest): {
    model?: string;
    effort?: string;
  } {
    const runtime = resolveExecutorRuntime(this.id, this.def, req, { probeAgy: "if_missing" });
    if (!runtime.available) throw new Error(runtime.notes);
    if (this.def.extraArgs.some((arg) => /^--(?:model|effort)(?:=|$)/.test(arg))) {
      throw new Error("Set agy model and effort on the worker definition, outside extraArgs");
    }
    const model =
      runtime.effectiveModelSource === "cli_default" ? undefined : runtime.effectiveModel;
    const effort = req.effortOverride ?? this.def.effort ?? "max";
    return { model, effort };
  }

  protected override resolvePrompt(req: RoleExecutionRequest): string {
    return [
      "Use only the supplied storyboard and staged files. MCP and command tools are disabled for this read-only task.",
      buildRolePrompt(req, true, true),
    ].join("\n\n");
  }

  protected override extractPayload(run: UnifiedWorkerRunResult): unknown {
    const result = parseAgyResult(run.stdout);
    return result.structured_output ?? result.response;
  }
}
