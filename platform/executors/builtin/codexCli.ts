import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCommandOnPath } from "../../config/envCheck.js";
import {
  inferModelFamily,
  type PlatformExecutorEffort,
  type PlatformExecutorModelCatalog,
} from "../../contracts/expertSlots.js";
import { classifyUpstreamWorkerFailure } from "../circuitBreaker.js";
import {
  buildCodexProfileExecArgs,
  DEFAULT_CODEX_WORKER_PROFILE_BASE,
  readCodexUserConfigMeta,
  syncCodexWorkerProfile,
} from "../isolation.js";
import {
  type ExecutorPluginProbeContext,
  extractJsonObject,
  normalizeExecutorEffort,
  normalizeExecutorModel,
  type RoleExecutorPlugin,
  type RoleExecutorRuntimeDef,
} from "../plugin.js";
import { buildSafeSpawnInvocation, sanitizeWorkerEnv } from "../processUtils.js";

const KIND = "codex_cli";

function readCodexModelConfig(codexHome: string): Map<string, string> {
  const config = new Map<string, string>();
  try {
    const content = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith("[")) break;
      const match =
        /^(model|model_reasoning_effort|model_catalog_json)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/.exec(
          line,
        );
      if (!match?.[1] || !match[2]) continue;
      const value: string = match[2].startsWith("'") ? match[2].slice(1, -1) : JSON.parse(match[2]);
      if (value.trim()) config.set(match[1], value.trim());
    }
  } catch {
    // Keep defaults optional when config.toml is missing or unreadable.
  }
  return config;
}

interface CodexCatalogModelMeta {
  slug: string;
  displayName?: string;
  supportedEfforts?: PlatformExecutorEffort[];
}

function readCodexCatalogModels(codexHome: string, file?: string): CodexCatalogModelMeta[] {
  if (!file) return [];
  try {
    const root = fs.realpathSync(codexHome);
    const catalogPath = fs.realpathSync(path.resolve(codexHome, file));
    const relative = path.relative(root, catalogPath);
    // Resolve links before checking that the catalog stays inside CODEX_HOME.
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative) ||
      !fs.statSync(catalogPath).isFile()
    ) {
      return [];
    }
    const parsed = JSON.parse(fs.readFileSync(catalogPath, "utf8").replace(/^\uFEFF/, "")) as {
      models?: Array<{
        slug?: unknown;
        display_name?: unknown;
        supported_reasoning_levels?: Array<{ effort?: unknown } | null>;
      } | null>;
    } | null;
    if (!Array.isArray(parsed?.models)) return [];
    const seen = new Map<string, CodexCatalogModelMeta>();
    for (const entry of parsed.models) {
      const slug = typeof entry?.slug === "string" ? normalizeExecutorModel(entry.slug) : undefined;
      if (!slug || slug.length > 160) continue;
      const displayName =
        typeof entry?.display_name === "string" && entry.display_name.trim()
          ? entry.display_name.trim().slice(0, 200)
          : undefined;
      const efforts = Array.isArray(entry?.supported_reasoning_levels)
        ? entry.supported_reasoning_levels
            .map((lvl) =>
              typeof lvl?.effort === "string" ? normalizeExecutorEffort(lvl.effort) : undefined,
            )
            .filter((e): e is PlatformExecutorEffort => Boolean(e))
        : [];
      seen.set(slug, {
        slug,
        displayName,
        supportedEfforts: efforts.length > 0 ? [...new Set(efforts)] : undefined,
      });
    }
    return [...seen.values()];
  } catch {
    return [];
  }
}

function resolveBinaryPath(binary?: string): string | undefined {
  const configured = binary?.trim() || "codex";
  if (path.isAbsolute(configured)) {
    return fs.statSync(configured, { throwIfNoEntry: false })?.isFile() ? configured : undefined;
  }
  return resolveCommandOnPath(configured);
}

function inspectCodexModels(def: RoleExecutorRuntimeDef, ctx?: ExecutorPluginProbeContext) {
  const env = ctx?.env ?? process.env;
  const codexHome = path.resolve(
    ctx?.codexHome?.trim() ||
      env.CODEX_HOME?.trim() ||
      path.join(ctx?.homeDir ?? os.homedir(), ".codex"),
  );
  const config = readCodexModelConfig(codexHome);
  const envModel = normalizeExecutorModel(env.CODEX_MODEL);
  const configModel = normalizeExecutorModel(config.get("model"));
  const defaultModel = envModel ?? configModel;
  const defaultEffort = config.get("model_reasoning_effort");
  const catalogEntries = readCodexCatalogModels(codexHome, config.get("model_catalog_json"));
  const catalogModels = catalogEntries.map((entry) => entry.slug);
  const catalogBySlug = new Map(catalogEntries.map((entry) => [entry.slug, entry]));
  const ids = catalogModels.length ? catalogModels : defaultModel ? [defaultModel] : [];
  const resolvedPath = resolveBinaryPath(def.binary);
  let version: string | undefined;
  let unavailableReason: string | undefined;
  if (resolvedPath) {
    const invocation = buildSafeSpawnInvocation(resolvedPath, ["--version"]);
    const result = spawnSync(invocation.command, invocation.args, {
      encoding: "utf8",
      timeout: ctx?.timeoutMs ?? 4_000,
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      stdio: ["ignore", "pipe", "pipe"],
      env: sanitizeWorkerEnv({ CODEX_HOME: codexHome }, { passEnv: def.passEnv }),
    });
    if (result.error || result.status !== 0) {
      unavailableReason = "codex --version failed.";
    } else {
      version = (result.stdout || result.stderr || "codex").trim().split(/\r?\n/)[0];
    }
  } else {
    unavailableReason = `Binary '${def.binary?.trim() || "codex"}' not found on PATH.`;
  }
  const catalog: PlatformExecutorModelCatalog = {
    executorId: def.id,
    kind: KIND,
    available: !unavailableReason,
    defaultModel,
    defaultModelSource: envModel ? "env" : configModel ? "cli_config" : undefined,
    defaultEffort,
    defaultEffortSource: defaultEffort ? "cli_config" : undefined,
    models: ids.map((id) => {
      const meta = catalogBySlug.get(id);
      return {
        id,
        ...(meta?.displayName ? { displayName: meta.displayName } : {}),
        modelFamily: inferModelFamily(id, KIND),
        supportsMultimodal: true,
        supportedEfforts: meta?.supportedEfforts ?? [
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "ultra",
        ],
      };
    }),
    unavailableReason,
  };
  return { catalog, catalogModels, catalogBySlug, codexHome, resolvedPath, version };
}

function extractCodexFinalText(stdout: string, lastMessagePath?: string): string {
  if (lastMessagePath && fs.statSync(lastMessagePath, { throwIfNoEntry: false })?.isFile()) {
    const fileText = fs.readFileSync(lastMessagePath, "utf8").trim();
    if (fileText) return fileText;
  }
  let lastAgentText: string | undefined;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      const item =
        event.item && typeof event.item === "object"
          ? (event.item as Record<string, unknown>)
          : undefined;
      if (
        event.type === "item.completed" &&
        item?.type === "agent_message" &&
        typeof item.text === "string" &&
        item.text.trim()
      ) {
        lastAgentText = item.text.trim();
      } else if (typeof event.message === "string" && event.message.trim()) {
        lastAgentText = event.message.trim();
      }
    } catch {
      // Skip non-JSON diagnostic lines.
    }
  }
  return lastAgentText ?? stdout.trim();
}

export const codexCliExecutorPlugin: RoleExecutorPlugin = {
  kind: KIND,
  defaultBinary: "codex",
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
        `Codex CLI ('${req.def.binary?.trim() || "codex"}') is not available on PATH.`,
      );
    }
    const profile = syncCodexWorkerProfile({
      profileBaseName: DEFAULT_CODEX_WORKER_PROFILE_BASE,
      memories: false,
      omitSkillDescriptions: true,
      approvalPolicy: "never",
      allowedMcps: req.allowedMcps ?? [],
    });
    const imagePaths = (req.attachments ?? []).filter((p) => /\.(?:png|jpe?g|webp|gif)$/i.test(p));
    const args = buildCodexProfileExecArgs({
      workDir: req.workDir,
      profileName: profile.profileName,
      sandbox: req.sandbox,
      model: normalizeExecutorModel(req.model ?? req.def.currentModel ?? req.def.model),
      effort: normalizeExecutorEffort(req.effort ?? req.def.currentEffort ?? req.def.effort),
      attachments: imagePaths,
      outputLastMessagePath: req.outputLastMessagePath,
      extraArgs: req.def.extraArgs,
    });
    const attachmentNote =
      imagePaths.length > 0
        ? `\n\n## Attached Images (Already Provided via -i)\nThe ${imagePaths.length} attachment image(s) are already attached directly via -i. Inspect them from the attached multimodal input; do NOT re-open them via view_image.\n`
        : "";
    return {
      binary,
      args,
      stdin: `${req.prompt}${attachmentNote}`,
      profileName: profile.profileName,
      allowedMcpIds: Object.values(profile.effectiveMcpIds),
      passEnv: req.def.passEnv,
      cleanup: profile.cleanup,
    };
  },

  parseOutput({ stdout, lastMessagePath }) {
    const text = extractCodexFinalText(stdout, lastMessagePath);
    return { text, json: extractJsonObject(text), rawStdout: stdout };
  },

  classifyError({ stdout, stderr, exitCode }) {
    const text = `${stderr}\n${stdout}`.trim();
    if (!text && exitCode === 0) return null;
    const classified = classifyUpstreamWorkerFailure(text);
    return classified.shouldTripCircuit ? classified : null;
  },

  listModels(def, ctx) {
    return inspectCodexModels(def, ctx).catalog;
  },

  validateModel(def, modelId, ctx) {
    const { catalog, catalogModels, catalogBySlug } = inspectCodexModels(def, ctx);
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
    if (catalogModels.length && !catalogModels.includes(requested)) {
      return {
        ok: false,
        supportsMultimodal: false,
        detail: `Model '${requested}' is not in the configured Codex catalog for '${def.id}'.`,
        availableModels,
      };
    }
    const supportedEfforts = catalogBySlug.get(requested)?.supportedEfforts ?? [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ];
    return {
      ok: true,
      normalizedModel: requested,
      normalizedEffort:
        normalizeExecutorEffort(def.currentEffort ?? def.effort) ??
        normalizeExecutorEffort(catalog.defaultEffort) ??
        "max",
      supportedEfforts,
      modelFamily: inferModelFamily(requested, KIND),
      supportsMultimodal: true,
      detail: `Model '${requested}' accepted by the configured Codex CLI executor.`,
      availableModels,
    };
  },

  async probe(def, ctx) {
    const { catalog, codexHome, resolvedPath, version } = inspectCodexModels(def, ctx);
    const configuredModel = normalizeExecutorModel(def.currentModel ?? def.model);
    const configuredEffort = normalizeExecutorEffort(def.currentEffort ?? def.effort);
    const effectiveModel = configuredModel ?? catalog.defaultModel ?? "codex-default";
    const effectiveEffort = configuredEffort ?? catalog.defaultEffort ?? "default";
    const defaults = {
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
    if (!catalog.available) {
      return {
        ...defaults,
        available: false,
        status: "blocked",
        detail: catalog.unavailableReason ?? "Codex CLI is unavailable.",
        fallbackHint: resolvedPath
          ? undefined
          : "Install Codex CLI or route tasks to another enabled executor.",
      };
    }
    const meta = readCodexUserConfigMeta(codexHome);
    const synced = syncCodexWorkerProfile({
      profileBaseName: DEFAULT_CODEX_WORKER_PROFILE_BASE,
      codexHome,
      memories: false,
      omitSkillDescriptions: true,
      approvalPolicy: "never",
    });
    return {
      ...defaults,
      available: true,
      status: "ready",
      profileName: synced.profileName,
      disabledUserMcps: synced.disabledUserMcps,
      detail: `${version ?? "codex"} ready (${effectiveModel}, effort=${effectiveEffort}); profile '${synced.profileName}' (${synced.disabledUserMcps}/${meta.mcpServers.length} user MCPs disabled).`,
    };
  },
};
