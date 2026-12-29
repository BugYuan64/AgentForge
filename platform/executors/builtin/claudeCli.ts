import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCommandOnPath } from "../../config/envCheck.js";
import {
  INTERACTIVE_PROMPT_ERROR_CODE,
  type StreamLineInspection,
} from "../../contracts/executorRuntime.js";
import {
  inferModelFamily,
  type PlatformExecutorModelCatalog,
} from "../../contracts/expertSlots.js";
import { classifyUpstreamWorkerFailure } from "../circuitBreaker.js";
import { buildClaudeIsolationBundle } from "../isolation.js";
import {
  type ExecutorPluginProbeContext,
  extractJsonObject,
  normalizeExecutorEffort,
  normalizeExecutorModel,
  type RoleExecutorPlugin,
  type RoleExecutorRuntimeDef,
} from "../plugin.js";
import { buildSafeSpawnInvocation, sanitizeWorkerEnv } from "../processUtils.js";

const KIND = "claude_cli";
const MODEL_ENV_KEYS = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
] as const;

const CLAUDE_SUPPORTED_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const CLAUDE_INTERACTIVE_DISALLOWED_TOOLS = [
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
] as const;
const CLAUDE_FAST_FAIL_INTERACTIVE_TOOLS = new Set(["AskUserQuestion", "request_user_input"]);

type ClaudeOutputEvent = {
  type?: string;
  result?: unknown;
  structured_output?: unknown;
  event?: { type?: string; content_block?: { type?: string; name?: unknown } };
  message?: {
    content?: Array<{ type?: string; text?: unknown; name?: unknown } | null> | string;
  };
};

function parseClaudeOutputEvent(raw: string): ClaudeOutputEvent | undefined {
  const line = raw.trim();
  if (!line.startsWith("{")) return undefined;
  try {
    return JSON.parse(line) as ClaudeOutputEvent;
  } catch {
    // Ignore diagnostics and incomplete events.
    return undefined;
  }
}

function readClaudeSettings(configDir: string) {
  try {
    const content = fs.readFileSync(path.join(configDir, "settings.json"), "utf8");
    return JSON.parse(content.replace(/^\uFEFF/, "")) as {
      model?: unknown;
      effortLevel?: unknown;
      env?: Partial<Record<(typeof MODEL_ENV_KEYS)[number], unknown>>;
    } | null;
  } catch {
    return undefined;
  }
}

function resolveBinaryPath(binary?: string): string | undefined {
  const configured = binary?.trim() || "claude";
  if (path.isAbsolute(configured)) {
    return fs.statSync(configured, { throwIfNoEntry: false })?.isFile() ? configured : undefined;
  }
  return resolveCommandOnPath(configured);
}

function inspectClaudeModels(def: RoleExecutorRuntimeDef, ctx?: ExecutorPluginProbeContext) {
  const env = ctx?.env ?? process.env;
  const configDir = path.resolve(
    env.CLAUDE_CONFIG_DIR?.trim() || path.join(ctx?.homeDir ?? os.homedir(), ".claude"),
  );
  const settings = readClaudeSettings(configDir);
  const alias = (key: (typeof MODEL_ENV_KEYS)[number]) => {
    const value = settings?.env?.[key];
    return typeof value === "string" ? normalizeExecutorModel(value) : undefined;
  };
  const configModel =
    (typeof settings?.model === "string" ? normalizeExecutorModel(settings.model) : undefined) ??
    alias("ANTHROPIC_MODEL") ??
    alias("ANTHROPIC_DEFAULT_SONNET_MODEL");
  const envModel =
    normalizeExecutorModel(env.ANTHROPIC_MODEL) ?? normalizeExecutorModel(env.CLAUDE_MODEL);
  const defaultModel = envModel ?? configModel;
  const defaultEffort =
    typeof settings?.effortLevel === "string"
      ? settings.effortLevel.trim() || undefined
      : undefined;
  // Settings may contain credentials in env. Only inspect the listed model keys.
  const ids = new Set([defaultModel, ...MODEL_ENV_KEYS.map(alias)]);
  ids.delete(undefined);
  const resolvedPath = resolveBinaryPath(def.binary);
  let unavailableReason: string | undefined;
  if (resolvedPath) {
    const invocation = buildSafeSpawnInvocation(resolvedPath, ["--version"]);
    const result = spawnSync(invocation.command, invocation.args, {
      encoding: "utf8",
      timeout: ctx?.timeoutMs ?? 4_000,
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      stdio: "ignore",
      env: sanitizeWorkerEnv({ CLAUDE_CONFIG_DIR: configDir }, { passEnv: def.passEnv }),
    });
    if (result.error || result.status !== 0) unavailableReason = "claude --version failed.";
  } else {
    unavailableReason = `Binary '${def.binary?.trim() || "claude"}' not found on PATH.`;
  }
  const catalog: PlatformExecutorModelCatalog = {
    executorId: def.id,
    kind: KIND,
    available: !unavailableReason,
    defaultModel,
    defaultModelSource: envModel ? "env" : configModel ? "cli_config" : undefined,
    defaultEffort,
    defaultEffortSource: defaultEffort ? "cli_config" : undefined,
    models: Array.from(ids).flatMap((id) =>
      id
        ? [
            {
              id,
              modelFamily: inferModelFamily(id, KIND),
              supportsMultimodal: true,
              supportedEfforts: [...CLAUDE_SUPPORTED_EFFORTS],
            },
          ]
        : [],
    ),
    unavailableReason,
  };
  return { catalog, resolvedPath };
}

export const claudeCliExecutorPlugin: RoleExecutorPlugin & {
  inspectStreamLine(line: string, state: Record<string, unknown>): StreamLineInspection;
} = {
  kind: KIND,
  defaultBinary: "claude",
  supportsMultimodal: true,
  supportsZeroMcp: true,
  supportsStructuredJson: true,
  supportsShell: true,

  resolveBinary(def) {
    return resolveBinaryPath(def.binary);
  },

  prepareCliLaunch(req) {
    const binary = resolveBinaryPath(req.def.binary);
    if (!binary) {
      throw new Error(
        `Claude CLI ('${req.def.binary?.trim() || "claude"}') is not available on PATH.`,
      );
    }
    const validAttachments = (req.attachments ?? [])
      .map((item) => path.resolve(item))
      .filter((item) => fs.statSync(item, { throwIfNoEntry: false })?.isFile());
    const hasAttachments = validAttachments.length > 0;
    const bundle = buildClaudeIsolationBundle(
      {
        model: normalizeExecutorModel(req.model ?? req.def.currentModel ?? req.def.model),
        effort: normalizeExecutorEffort(req.effort ?? req.def.currentEffort ?? req.def.effort),
        extraArgs: req.def.extraArgs,
        allowedMcps: req.allowedMcps ?? [],
      },
      req.workDir,
      hasAttachments
        ? {
            // Multimodal attachment inspection requires Read access inside the isolated workDir.
            // In workspace-write mode, preserve Write/Edit unless explicitly disallowed by caller.
            disableBuiltins: false,
            allowedTools: [
              ...new Set([
                "Read",
                ...(req.sandbox === "workspace-write" &&
                !req.disallowedTools?.includes("Write") &&
                !req.allowedTools?.length
                  ? ["Write", "Edit"]
                  : []),
                ...(req.allowedTools ?? []),
              ]),
            ],
            disallowedTools: [
              ...new Set([
                "Bash",
                ...(req.sandbox === "workspace-write" && !req.disallowedTools?.includes("Write")
                  ? []
                  : ["Edit", "Write"]),
                "WebFetch",
                "WebSearch",
                "NotebookEdit",
                ...CLAUDE_INTERACTIVE_DISALLOWED_TOOLS,
                ...(req.disallowedTools ?? []),
              ]),
            ],
          }
        : req.claudeEmptyTools === true
          ? {
              disableBuiltins: true,
              allowedTools: req.allowedTools,
              disallowedTools: req.disallowedTools,
            }
          : req.sandbox === "read-only"
            ? {
                disableBuiltins: false,
                allowedTools: [...new Set(["Read", "Glob", "Grep", ...(req.allowedTools ?? [])])],
                disallowedTools: [
                  ...new Set([
                    "Bash",
                    "Edit",
                    "Write",
                    "WebFetch",
                    "WebSearch",
                    "NotebookEdit",
                    ...CLAUDE_INTERACTIVE_DISALLOWED_TOOLS,
                    ...(req.disallowedTools ?? []),
                  ]),
                ],
              }
            : {
                // Under `--permission-mode dontAsk`, Claude denies Write/Edit unless explicitly allowlisted.
                disableBuiltins: false,
                allowedTools: req.allowedTools?.length
                  ? [...new Set(["Read", ...req.allowedTools])]
                  : ["Read", "Write", "Edit", "Glob", "Grep"],
                disallowedTools: [
                  ...new Set([
                    "WebFetch",
                    "WebSearch",
                    "NotebookEdit",
                    ...CLAUDE_INTERACTIVE_DISALLOWED_TOOLS,
                    ...(req.disallowedTools ?? []),
                  ]),
                ],
              },
    );
    const attachmentBlock = hasAttachments
      ? `\n\n## Attached Evidence Images (Inspect via Read tool before deciding)\n${validAttachments.map((file) => `- ${file}`).join("\n")}\n`
      : "";
    return {
      binary,
      args: bundle.args,
      stdin: `${req.prompt}${attachmentBlock}`,
      passEnv: req.def.passEnv,
      allowedMcpIds: bundle.allowedMcpIds,
    };
  },

  parseOutput({ stdout }) {
    const trimmed = stdout.trim();
    const envelope = parseClaudeOutputEvent(trimmed);
    let result = envelope?.result;
    let assistantText: string | undefined;
    for (const line of envelope ? [trimmed] : trimmed.split(/\r?\n/)) {
      const event = envelope ?? parseClaudeOutputEvent(line);
      if (event?.type === "result") {
        result = event.structured_output ?? event.result;
        continue;
      }
      const content = event?.type === "assistant" ? event.message?.content : undefined;
      if (typeof content === "string" && content) {
        assistantText = content;
        continue;
      }
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block?.type === "text" && typeof block.text === "string") {
          assistantText = block.text;
        }
      }
    }
    const output = result === undefined ? (assistantText ?? trimmed) : result;
    const text = typeof output === "string" ? output : JSON.stringify(output);
    return {
      text,
      json: typeof output === "object" ? output : extractJsonObject(text),
      rawStdout: stdout,
    };
  },

  inspectStreamLine(line, _state): StreamLineInspection {
    if (!line.trim()) return { isProgress: false };
    const event = parseClaudeOutputEvent(line);
    if (
      event?.type === "stream_event" &&
      event.event?.type === "content_block_start" &&
      event.event.content_block?.type === "tool_use" &&
      typeof event.event.content_block.name === "string" &&
      CLAUDE_FAST_FAIL_INTERACTIVE_TOOLS.has(event.event.content_block.name)
    ) {
      return {
        isProgress: false,
        fatalError: `Claude CLI attempted interactive prompt tool '${event.event.content_block.name}' in headless mode`,
        errorCode: INTERACTIVE_PROMPT_ERROR_CODE,
        tripCircuit: false,
      };
    }
    if (event?.type === "assistant" && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (
          block?.type === "tool_use" &&
          typeof block.name === "string" &&
          CLAUDE_FAST_FAIL_INTERACTIVE_TOOLS.has(block.name)
        ) {
          return {
            isProgress: false,
            fatalError: `Claude CLI attempted interactive prompt tool '${block.name}' in headless mode`,
            errorCode: INTERACTIVE_PROMPT_ERROR_CODE,
            tripCircuit: false,
          };
        }
      }
    }
    return { isProgress: true };
  },

  classifyError({ stdout, stderr, exitCode }) {
    const text = `${stderr}\n${stdout}`.trim();
    if (!text && exitCode === 0) return null;
    const classified = classifyUpstreamWorkerFailure(text);
    return classified.shouldTripCircuit ? classified : null;
  },

  listModels(def, ctx) {
    return inspectClaudeModels(def, ctx).catalog;
  },

  validateModel(def, modelId, ctx) {
    const { catalog } = inspectClaudeModels(def, ctx);
    const availableModels = catalog.models.map((model) => model.id);
    const requested = normalizeExecutorModel(modelId);
    if (!catalog.available || !requested) {
      return {
        ok: false,
        supportsMultimodal: false,
        detail:
          catalog.unavailableReason ??
          "Target model ID must be non-empty and different from 'inherit'.",
        availableModels,
      };
    }
    return {
      ok: true,
      normalizedModel: requested,
      normalizedEffort:
        normalizeExecutorEffort(def.currentEffort ?? def.effort) ??
        normalizeExecutorEffort(catalog.defaultEffort) ??
        "max",
      supportedEfforts: [...CLAUDE_SUPPORTED_EFFORTS],
      modelFamily: inferModelFamily(requested, KIND),
      supportsMultimodal: true,
      detail: `Model '${requested}' accepted by the configured Claude CLI executor.`,
      availableModels,
    };
  },

  async probe(def, ctx) {
    const { catalog, resolvedPath } = inspectClaudeModels(def, ctx);
    const configuredModel = normalizeExecutorModel(def.currentModel ?? def.model);
    const configuredEffort = normalizeExecutorEffort(def.currentEffort ?? def.effort);
    const effectiveModel = configuredModel ?? catalog.defaultModel ?? "claude-default";
    const effectiveEffort = configuredEffort ?? catalog.defaultEffort ?? "default";
    return {
      available: catalog.available,
      status: catalog.available ? "ready" : "blocked",
      detail:
        catalog.unavailableReason ?? `claude ready (${effectiveModel}, effort=${effectiveEffort}).`,
      resolvedPath,
      effectiveModel,
      effectiveModelSource: configuredModel
        ? "plugin_config"
        : (catalog.defaultModelSource ?? "cli_default"),
      effectiveEffort,
      effectiveEffortSource: configuredEffort
        ? "plugin_config"
        : (catalog.defaultEffortSource ?? "cli_default"),
      availableModels: catalog.models.map((model) => model.id),
    };
  },
};
