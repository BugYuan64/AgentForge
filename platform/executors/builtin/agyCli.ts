import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type StreamLineInspection,
  UPSTREAM_STREAM_ERROR_CODE,
} from "../../contracts/executorRuntime.js";
import {
  inferModelFamily,
  type PlatformExecutorEffort,
  type PlatformExecutorModelCatalog,
  type PlatformModelCatalogEntry,
} from "../../contracts/expertSlots.js";
import { buildSafeSpawnInvocation, resolveWorkerCommand } from "../../core/processUtils.js";
import { classifyUpstreamWorkerFailure } from "../circuitBreaker.js";
import { buildAgyIsolationSettings } from "../isolation.js";
import {
  type ExecutorPluginProbeContext,
  extractJsonObject,
  normalizeExecutorEffort,
  normalizeExecutorModel,
  type RoleExecutorPlugin,
  type RoleExecutorRuntimeDef,
} from "../plugin.js";

const KIND = "agy_cli";
const EMBEDDED_EFFORT_RE = /-(none|low|medium|high|xhigh|max|ultra)$/i;
type AgyModelCatalog = Pick<PlatformExecutorModelCatalog, "models" | "unavailableReason">;
const AGY_CATALOG_TTL_MS = 120_000;
const AGY_CATALOG_ERROR_TTL_MS = 15_000;
const agyModelCatalogs = new Map<string, { catalog: AgyModelCatalog; cachedAt: number }>();

export function clearAgyModelCatalogCacheForTest(): void {
  agyModelCatalogs.clear();
}

export function agyModelHasEmbeddedEffort(model?: string): boolean {
  return Boolean(model && EMBEDDED_EFFORT_RE.test(model.trim()));
}

function resolveBinaryPath(binary?: string): string | undefined {
  const resolved = resolveWorkerCommand(binary?.trim() || "agy");
  return resolved && fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()
    ? resolved
    : undefined;
}

function readAgyModelCatalog(
  executable: string,
  homeDir: string,
  ctx?: ExecutorPluginProbeContext,
): AgyModelCatalog {
  const key = JSON.stringify([executable, homeDir]);
  const cached = agyModelCatalogs.get(key);
  const ttl = cached?.catalog.unavailableReason ? AGY_CATALOG_ERROR_TTL_MS : AGY_CATALOG_TTL_MS;
  const freshCatalog = cached && Date.now() - cached.cachedAt < ttl ? cached.catalog : undefined;
  if (freshCatalog && !ctx?.forceRefresh) return freshCatalog;

  const env = ctx?.env ?? process.env;
  if (process.env.VIDEOCREATOR_AGY_CHILD === "1" || env.VIDEOCREATOR_AGY_CHILD === "1") {
    return (
      freshCatalog ?? { models: [], unavailableReason: "agy model catalog probe skipped in child." }
    );
  }
  const invocation = buildSafeSpawnInvocation(executable, ["models"]);
  const result = spawnSync(invocation.command, invocation.args, {
    env: { ...env, VIDEOCREATOR_AGY_CHILD: "1" },
    encoding: "utf8",
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    timeout: ctx?.timeoutMs ?? 12_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const signedOut = /sign[ -]in|signed out|not (?:logged|signed) in|authentication required/i.test(
    `${result.stderr} ${result.stdout}`,
  );
  const models = new Map<string, PlatformModelCatalogEntry>();
  if (!signedOut && !result.error && result.status === 0) {
    // agy models prints a model ID and display name separated by a tab.
    for (const row of result.stdout.split(/\r?\n/)) {
      const [, id, displayName] = /^([\w./:-]+)\t+(.+)$/.exec(row.trim()) ?? [];
      if (!id || id.length > 160 || !displayName) continue;
      models.set(id, {
        id,
        displayName: displayName.length <= 200 ? displayName : undefined,
        modelFamily: inferModelFamily(id, KIND),
        supportsMultimodal: true,
        embeddedEffort: EMBEDDED_EFFORT_RE.exec(id)?.[1]?.toLowerCase(),
      });
    }
  }
  const rawModels = [...models.values()];
  const siblingEffortsByBase = new Map<string, Set<PlatformExecutorEffort>>();
  for (const m of rawModels) {
    const eff = normalizeExecutorEffort(m.embeddedEffort);
    if (!eff) continue;
    const base = m.id.replace(EMBEDDED_EFFORT_RE, "");
    const set = siblingEffortsByBase.get(base) ?? new Set<PlatformExecutorEffort>();
    set.add(eff);
    siblingEffortsByBase.set(base, set);
  }
  const enrichedModels: PlatformModelCatalogEntry[] = rawModels.map((m) => {
    const base = m.id.replace(EMBEDDED_EFFORT_RE, "");
    const sibs = siblingEffortsByBase.get(base);
    const embedded = normalizeExecutorEffort(m.embeddedEffort);
    return {
      ...m,
      supportedEfforts:
        sibs && sibs.size > 0
          ? [...sibs]
          : embedded
            ? [embedded]
            : ["low", "medium", "high", "xhigh", "max"],
    };
  });
  const catalog: AgyModelCatalog = { models: enrichedModels };
  if (signedOut) {
    catalog.unavailableReason = "Sign in to Antigravity CLI before dispatching agy.";
  } else if (!models.size) {
    catalog.unavailableReason = "agy models failed or returned an empty catalog.";
  }
  agyModelCatalogs.set(key, { catalog, cachedAt: Date.now() });
  return catalog;
}

function readAgySettingsModel(homeDir: string): string | undefined {
  try {
    const settingsPath = path.join(homeDir, ".gemini", "antigravity-cli", "settings.json");
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, "")) as {
      model?: unknown;
    } | null;
    return typeof settings?.model === "string" ? normalizeExecutorModel(settings.model) : undefined;
  } catch {
    return undefined;
  }
}

function inspectAgyModels(def: RoleExecutorRuntimeDef, ctx?: ExecutorPluginProbeContext) {
  const resolvedPath = resolveBinaryPath(def.binary);
  const homeDir = ctx?.homeDir ?? os.homedir();
  const { models, unavailableReason } = resolvedPath
    ? readAgyModelCatalog(resolvedPath, homeDir, ctx)
    : { models: [], unavailableReason: "agy command unavailable." };
  const settingsModel = readAgySettingsModel(homeDir);
  const selected =
    models.find((model) => model.id === settingsModel) ??
    models.find((model) => model.displayName === settingsModel && settingsModel !== undefined);
  const defaultModel = selected?.id ?? settingsModel;
  const embeddedDefaultEffort = normalizeExecutorEffort(
    selected?.embeddedEffort ?? EMBEDDED_EFFORT_RE.exec(defaultModel ?? "")?.[1]?.toLowerCase(),
  );
  const catalog: PlatformExecutorModelCatalog = {
    executorId: def.id,
    kind: KIND,
    available: !unavailableReason,
    defaultModel,
    defaultModelSource: defaultModel ? "cli_config" : undefined,
    defaultEffort: embeddedDefaultEffort ?? "max",
    defaultEffortSource: embeddedDefaultEffort ? "cli_config" : "builtin",
    models,
    unavailableReason,
  };
  return { catalog, resolvedPath };
}

export function buildAgyStdinPayload(
  prompt: string,
  attachments?: string[],
  sandbox?: "read-only" | "workspace-write",
  workerDir?: string,
): string {
  const validImages = (attachments ?? [])
    .map((file) => path.resolve(file))
    .filter(
      (file) =>
        /^\.(?:png|jpe?g|webp)$/i.test(path.extname(file)) &&
        fs.statSync(file, { throwIfNoEntry: false })?.isFile(),
    );
  const attachmentBlock = validImages.length
    ? `\n\n## Attached Evidence Images (Inspect EVERY file via read_file before deciding)\n${validImages.map((file) => `- ${file}`).join("\n")}`
    : "";
  let stagedListing = "";
  if (workerDir) {
    try {
      const entries = fs
        .readdirSync(workerDir, { withFileTypes: true })
        .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
        .sort()
        .slice(0, 40);
      if (entries.length > 0) {
        stagedListing = `\n\n## Staged Workspace Entries (read_file only)\n${entries.map((name) => `- ${name}`).join("\n")}`;
      }
    } catch {
      // Optional listing only.
    }
  }
  const sandboxNote =
    sandbox === "workspace-write"
      ? "\nNote: Shell/run_command is disabled in this sandbox; inspect files with read_file only. Workspace file writes are enabled inside this isolated directory via write_file. If a file write fails, return ONLY the complete requested JSON object directly in your final response."
      : "\nNote: Shell/run_command is disabled in this sandbox (do NOT call run_command/Get-ChildItem/ls); inspect staged files with read_file only. If file writes (write_file) are disabled in this sandbox, return ONLY the complete requested JSON object directly in your final response.";
  const combinedPrompt = prompt + attachmentBlock + stagedListing + sandboxNote;
  return `${JSON.stringify({ event: "user", message: { content: combinedPrompt } })}\n`;
}

export interface AgyTerminalResult {
  conversation_id?: string;
  response?: string;
  structured_output?: unknown;
  status?: string;
}

function parseAgyJsonLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export function parseAgyTerminalResult(stdout: string): AgyTerminalResult {
  let lastResult: AgyTerminalResult | undefined;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const parsed = parseAgyJsonLine(rawLine);
    if (parsed && (parsed.event === "result" || parsed.type === "result")) {
      const inner =
        parsed.result && typeof parsed.result === "object" && !Array.isArray(parsed.result)
          ? (parsed.result as Record<string, unknown>)
          : undefined;
      const status = typeof inner?.status === "string" ? inner.status : undefined;
      if (inner?.error !== undefined || parsed.error !== undefined) {
        throw new Error("Agy CLI exited without a successful terminal result (error reported)");
      }
      const conversation_id =
        typeof inner?.conversation_id === "string"
          ? inner.conversation_id
          : typeof parsed.conversation_id === "string"
            ? parsed.conversation_id
            : undefined;
      const response =
        typeof inner?.response === "string"
          ? inner.response
          : typeof parsed.result === "string"
            ? parsed.result
            : undefined;
      lastResult = {
        conversation_id,
        response,
        structured_output: inner?.structured_output,
        status,
      };
    }
  }
  if (!lastResult) {
    throw new Error("Agy CLI exited without a successful terminal result");
  }
  if (lastResult.status && lastResult.status.toUpperCase() !== "SUCCESS") {
    throw new Error(
      `Agy CLI exited without a successful terminal result (status=${lastResult.status})`,
    );
  }
  return lastResult;
}

export function extractAgyOutputText(stdout: string): {
  text: string;
  structured?: unknown;
} {
  try {
    const { response, structured_output: structured } = parseAgyTerminalResult(stdout);
    if (structured !== undefined) {
      return {
        text: typeof structured === "string" ? structured : JSON.stringify(structured),
        structured,
      };
    }
    if (response !== undefined) return { text: response };
  } catch {
    // Failed or incomplete streams can still contain useful diagnostic output.
  }

  let lastResultText: string | undefined;
  let structured: unknown;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const event = parseAgyJsonLine(rawLine);
    if (!event) continue;
    const result =
      event.result && typeof event.result === "object"
        ? (event.result as Record<string, unknown>)
        : undefined;
    if (event.event === "result" || event.type === "result") {
      if (result?.structured_output !== undefined) {
        structured = result.structured_output;
        lastResultText = typeof structured === "string" ? structured : JSON.stringify(structured);
      } else if (typeof result?.response === "string") {
        lastResultText = result.response;
      } else if (typeof event.result === "string") {
        lastResultText = event.result;
      }
    } else if (typeof event.response === "string" && event.response.trim()) {
      lastResultText = event.response.trim();
    }
  }
  return { text: lastResultText ?? stdout.trim(), structured };
}

export const agyCliExecutorPlugin: RoleExecutorPlugin & {
  nonStreamingReasoning: boolean;
  inspectStreamLine(line: string, state: Record<string, unknown>): StreamLineInspection;
} = {
  kind: KIND,
  defaultBinary: "agy",
  supportsMultimodal: true,
  supportsZeroMcp: true,
  supportsStructuredJson: true,
  strictCatalogValidation: true,
  supportsShell: false,
  nonStreamingReasoning: true,

  resolveBinary(def) {
    return resolveBinaryPath(def.binary);
  },

  prepareCliLaunch(req) {
    const binary = resolveBinaryPath(req.def.binary);
    if (!binary) {
      throw new Error(
        `Antigravity CLI ('${req.def.binary?.trim() || "agy"}') is not available on PATH.`,
      );
    }
    const model = normalizeExecutorModel(req.model ?? req.def.currentModel ?? req.def.model);
    const effort =
      normalizeExecutorEffort(req.effort ?? req.def.currentEffort ?? req.def.effort) ?? "max";
    let jsonSchemaPath: string | undefined;
    if (req.jsonSchema && typeof req.jsonSchema === "object") {
      fs.mkdirSync(req.workDir, { recursive: true });
      jsonSchemaPath = path.join(req.workDir, "agy-output-schema.json");
      fs.writeFileSync(jsonSchemaPath, JSON.stringify(req.jsonSchema, null, 2), "utf8");
    }
    const iso = buildAgyIsolationSettings(
      {
        model,
        effort,
        sandbox: req.sandbox,
        extraArgs: req.def.extraArgs,
        jsonSchemaPath,
        ...(req.timeoutSec !== undefined && req.timeoutSec > 0
          ? { printTimeoutSec: req.timeoutSec }
          : {}),
      },
      { modelHasEmbeddedEffort: agyModelHasEmbeddedEffort(model) },
    );
    return {
      binary,
      args: iso.args,
      stdin: buildAgyStdinPayload(req.prompt, req.attachments, req.sandbox, req.workDir),
      env: { VIDEOCREATOR_AGY_CHILD: "1" },
      passEnv: req.def.passEnv,
      allowedMcpIds: [],
    };
  },

  parseOutput({ stdout }) {
    const { text, structured } = extractAgyOutputText(stdout);
    const json =
      structured && typeof structured === "object" ? structured : extractJsonObject(text);
    return { text, json, rawStdout: stdout };
  },

  inspectStreamLine(line, state) {
    const event = parseAgyJsonLine(line);
    if (event?.event !== "step_update") return { isProgress: false };

    // Real agy CLI wraps step fields inside `event.step_update`; fall back to top-level for flat fixtures.
    const nested =
      event.step_update &&
      typeof event.step_update === "object" &&
      !Array.isArray(event.step_update)
        ? (event.step_update as Record<string, unknown>)
        : event;
    const { step_type: stepType, state: stepState } = nested;
    if (stepType === "error_message" || stepState === "ERROR") {
      const consecutiveErrors =
        (typeof state.consecutiveErrors === "number" ? state.consecutiveErrors : 0) + 1;
      state.consecutiveErrors = consecutiveErrors;
      if (consecutiveErrors >= 2) {
        return {
          isProgress: false,
          fatalError: "agy-cli emitted 2 consecutive upstream error_message/ERROR steps",
          errorCode: UPSTREAM_STREAM_ERROR_CODE,
        };
      }
      return { isProgress: false, softError: true };
    }

    if (
      (stepType === "tool" || stepType === "user_input" || stepType === "agent_response") &&
      (stepState === "DONE" || stepState === "ACTIVE")
    ) {
      state.consecutiveErrors = 0;
      return { isProgress: true };
    }
    return { isProgress: false };
  },

  classifyError({ stdout, stderr, exitCode }) {
    const text = `${stderr}\n${stdout}`.trim();
    if (!text && exitCode === 0) return null;
    const classified = classifyUpstreamWorkerFailure(text);
    return classified.shouldTripCircuit ? classified : null;
  },

  listModels(def, ctx) {
    return inspectAgyModels(def, ctx).catalog;
  },

  validateModel(def, modelId, ctx) {
    const { catalog } = inspectAgyModels(def, ctx);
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
    const preferredEffort =
      normalizeExecutorEffort(def.currentEffort ?? def.effort) ?? catalog.defaultEffort;
    const variants = catalog.models.filter(
      (model) => model.embeddedEffort && model.id.replace(EMBEDDED_EFFORT_RE, "") === requested,
    );
    const matched =
      catalog.models.find((model) => model.id === requested) ??
      catalog.models.find((model) => model.displayName === requested) ??
      variants.find((model) => model.embeddedEffort === preferredEffort) ??
      variants[0];
    if (!matched) {
      return {
        ok: false,
        supportsMultimodal: false,
        detail: `Model '${requested}' is not in the live catalog for '${def.id}'.`,
        availableModels,
      };
    }
    return {
      ok: true,
      normalizedModel: matched.id,
      normalizedEffort: normalizeExecutorEffort(matched.embeddedEffort) ?? preferredEffort ?? "max",
      supportedEfforts: matched.supportedEfforts ?? ["low", "medium", "high", "xhigh", "max"],
      modelFamily: matched.modelFamily,
      supportsMultimodal: true,
      detail: `Model '${matched.id}' verified via ${KIND} adapter.`,
      availableModels,
    };
  },

  async probe(def, ctx) {
    const { catalog, resolvedPath } = inspectAgyModels(def, ctx);
    const configuredModel = normalizeExecutorModel(def.currentModel ?? def.model);
    const configuredEffort = normalizeExecutorEffort(def.currentEffort ?? def.effort);
    const effectiveModel = configuredModel ?? catalog.defaultModel ?? "agy-default";
    const embeddedEffort = EMBEDDED_EFFORT_RE.exec(effectiveModel)?.[1]?.toLowerCase();
    const effectiveEffort = embeddedEffort ?? configuredEffort ?? catalog.defaultEffort;
    return {
      available: catalog.available,
      status: catalog.available ? "ready" : "blocked",
      detail:
        catalog.unavailableReason ?? `agy ready (${effectiveModel}, effort=${effectiveEffort}).`,
      resolvedPath,
      effectiveModel,
      effectiveModelSource: configuredModel
        ? "plugin_config"
        : (catalog.defaultModelSource ?? "cli_default"),
      effectiveEffort,
      effectiveEffortSource: embeddedEffort
        ? "model_id"
        : configuredEffort
          ? "plugin_config"
          : "builtin",
      availableModels: catalog.models.map((model) => model.id),
      fallbackHint: resolvedPath
        ? undefined
        : "Install Antigravity CLI (`agy`) or route to codex-cli.",
    };
  },
};
