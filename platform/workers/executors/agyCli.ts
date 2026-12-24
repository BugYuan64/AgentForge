import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCommandOnPath } from "../../config/envCheck.js";
import {
  inferModelFamily,
  type PlatformExecutorEffort,
  type PlatformExecutorModelCatalog,
  type PlatformModelCatalogEntry,
} from "../../contracts/expertSlots.js";
import { classifyUpstreamWorkerFailure } from "../circuitBreaker.js";
import {
  type ExecutorPluginProbeContext,
  extractJsonObject,
  normalizeExecutorEffort,
  normalizeExecutorModel,
  type RoleExecutorPlugin,
  type RoleExecutorRuntimeDef,
} from "../executorPlugin.js";
import { buildAgyIsolationSettings } from "../isolation.js";

const KIND = "agy_cli";
const EMBEDDED_EFFORT_RE = /-(none|low|medium|high|xhigh|max|ultra)$/i;
type AgyModelCatalog = Pick<PlatformExecutorModelCatalog, "models" | "unavailableReason">;
const agyModelCatalogs = new Map<string, AgyModelCatalog>();

export function clearAgyModelCatalogCache(): void {
  agyModelCatalogs.clear();
}

export function agyModelHasEmbeddedEffort(model?: string): boolean {
  return Boolean(model && EMBEDDED_EFFORT_RE.test(model.trim()));
}

function resolveBinaryPath(binary?: string): string | undefined {
  const configured = binary?.trim() || "agy";
  if (path.isAbsolute(configured)) {
    return fs.statSync(configured, { throwIfNoEntry: false })?.isFile() ? configured : undefined;
  }
  return resolveCommandOnPath(configured);
}

function readAgyModelCatalog(
  executable: string,
  homeDir: string,
  ctx?: ExecutorPluginProbeContext,
): AgyModelCatalog {
  const key = JSON.stringify([executable, homeDir]);
  const cached = agyModelCatalogs.get(key);
  if (cached && !ctx?.forceRefresh) return cached;

  const env = ctx?.env ?? process.env;
  if (process.env.VIDEOCREATOR_AGY_CHILD === "1" || env.VIDEOCREATOR_AGY_CHILD === "1") {
    return cached ?? { models: [], unavailableReason: "agy model catalog probe skipped in child." };
  }
  const result = spawnSync(executable, ["models"], {
    env: { ...env, VIDEOCREATOR_AGY_CHILD: "1" },
    encoding: "utf8",
    windowsHide: true,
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
  agyModelCatalogs.set(key, catalog);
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

function imageMimeType(filePath: string): string | undefined {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  return undefined;
}

function buildAgyStdinPayload(prompt: string, attachments?: string[]): string {
  const validImages = (attachments ?? [])
    .map((p) => {
      const resolved = path.resolve(p);
      const mime = imageMimeType(resolved);
      if (!mime || !fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) return undefined;
      return { resolved, mime };
    })
    .filter((entry): entry is { resolved: string; mime: string } => Boolean(entry));

  if (validImages.length === 0) {
    return `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;
  }

  const content: Array<Record<string, unknown>> = [{ type: "text", text: prompt }];
  for (const img of validImages) {
    const data = fs.readFileSync(img.resolved).toString("base64");
    content.push({
      type: "image",
      source: { type: "base64", media_type: img.mime, data },
    });
  }
  return `${JSON.stringify({ event: "user", message: { content } })}\n`;
}

export function extractAgyOutputText(stdout: string): {
  text: string;
  structured?: unknown;
} {
  let lastResultText: string | undefined;
  let structured: unknown;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      const result =
        event.result && typeof event.result === "object"
          ? (event.result as Record<string, unknown>)
          : undefined;
      if (event.event === "result" || event.type === "result") {
        if (result?.structured_output !== undefined) {
          structured = result.structured_output;
          lastResultText =
            typeof result.structured_output === "string"
              ? result.structured_output
              : JSON.stringify(result.structured_output);
        } else if (typeof result?.response === "string") {
          lastResultText = result.response;
        } else if (typeof event.result === "string") {
          lastResultText = event.result;
        }
      } else if (typeof event.response === "string" && event.response.trim()) {
        lastResultText = event.response.trim();
      }
    } catch {
      // Ignore diagnostic lines.
    }
  }
  return { text: lastResultText ?? stdout.trim(), structured };
}

export const agyCliExecutorPlugin: RoleExecutorPlugin = {
  kind: KIND,
  defaultBinary: "agy",
  supportsMultimodal: true,
  supportsZeroMcp: true,
  supportsStructuredJson: true,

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
    const iso = buildAgyIsolationSettings(
      { model, effort, extraArgs: req.def.extraArgs },
      { modelHasEmbeddedEffort: agyModelHasEmbeddedEffort(model) },
    );
    return {
      binary,
      args: iso.args,
      stdin: buildAgyStdinPayload(req.prompt, req.attachments),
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
