import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCommandOnPath } from "../config/envCheck.js";
import type {
  EffectiveValueSource,
  ExecutorDefinition,
  ExecutorEffort,
  ExecutorKind,
  ModelRoutingAdvisory,
  ResolvedWorkerRuntime,
  WorkerRole,
} from "../contracts/executorRuntime.js";
import { inferModelFamily } from "../contracts/expertSlots.js";
import { buildSafeSpawnInvocation, resolveWorkerCommand } from "../core/processUtils.js";
import { defaultRoleExecutorRegistry } from "./builtin/index.js";
import type { RoleExecutorRegistry } from "./plugin.js";

export type {
  EffectiveValueSource,
  ExecutorDefinition,
  ExecutorEffort,
  ExecutorKind,
  ExecutorTier,
  ModelRoutingAdvisory,
  ResolvedWorkerRuntime,
  WorkerRole,
} from "../contracts/executorRuntime.js";
export {
  EffectiveValueSourceSchema,
  ExecutorDefinitionSchema,
  ExecutorEffortSchema,
  ExecutorTierSchema,
  ModelRoutingAdvisorySchema,
  ResolvedWorkerRuntimeSchema,
} from "../contracts/executorRuntime.js";

export interface LocalCliDefaults {
  defaultModel?: string;
  defaultModelSource?: Exclude<EffectiveValueSource, "call_override" | "plugin_config">;
  defaultEffort?: string;
  defaultEffortSource?: Exclude<EffectiveValueSource, "call_override" | "plugin_config">;
  availableModels: string[];
  unavailableReason?: string;
}

export interface RuntimeInspectOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  binary?: string;
  probeAgy?: boolean | "if_missing";
  executorRegistry?: RoleExecutorRegistry;
}

const MAX_CONFIG_BYTES = 512 * 1024;
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;

function readSmallTextFile(filePath: string, maxBytes = MAX_CONFIG_BYTES): string | undefined {
  try {
    const stat = fs.statSync(filePath, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > maxBytes) return undefined;
    return fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return undefined;
  }
}

function parseTopLevelTomlString(content: string, key: string): string | undefined {
  // Only read top-level scalar assignments before the first `[table]` header.
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `^\\s*${escaped}\\s*=\\s*(?:"([^"\\r\\n]+)"|'([^'\\r\\n]+)')\\s*(?:#.*)?$`,
  );
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) break;
    const match = pattern.exec(line);
    if (match) return (match[1] ?? match[2])?.trim() || undefined;
  }
  return undefined;
}

function uniqueStrings(values: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value?.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function inspectCodexDefaults(homeDir: string, env: NodeJS.ProcessEnv): LocalCliDefaults {
  const codexHome = env.CODEX_HOME?.trim()
    ? path.resolve(env.CODEX_HOME.trim())
    : path.join(homeDir, ".codex");
  const configText = readSmallTextFile(path.join(codexHome, "config.toml"));
  const configModel = configText ? parseTopLevelTomlString(configText, "model") : undefined;
  const configEffort = configText
    ? parseTopLevelTomlString(configText, "model_reasoning_effort")
    : undefined;
  const catalogRel = configText
    ? parseTopLevelTomlString(configText, "model_catalog_json")
    : undefined;

  const catalogModels: string[] = [];
  if (catalogRel) {
    const catalogPath = path.isAbsolute(catalogRel)
      ? catalogRel
      : path.resolve(codexHome, catalogRel);
    // Keep catalog reads strictly within codexHome to avoid traversing unrelated paths.
    const relCheck = path.relative(codexHome, catalogPath);
    if (!relCheck.startsWith("..") && !path.isAbsolute(relCheck)) {
      const catalogText = readSmallTextFile(catalogPath, MAX_CATALOG_BYTES);
      if (catalogText) {
        try {
          const parsed = JSON.parse(catalogText) as {
            models?: Array<{ slug?: unknown }>;
          };
          if (Array.isArray(parsed.models)) {
            for (const entry of parsed.models) {
              if (typeof entry?.slug === "string" && entry.slug.trim()) {
                catalogModels.push(entry.slug.trim());
              }
            }
          }
        } catch {
          // Ignore malformed catalog JSON.
        }
      }
    }
  }

  const envModel = env.CODEX_MODEL?.trim() || undefined;
  const defaultModel = envModel ?? configModel;
  const defaultModelSource = envModel ? "env" : configModel ? "cli_config" : undefined;

  return {
    defaultModel,
    defaultModelSource,
    defaultEffort: configEffort,
    defaultEffortSource: configEffort ? "cli_config" : undefined,
    availableModels: uniqueStrings([defaultModel, ...catalogModels]),
  };
}

function inspectClaudeDefaults(homeDir: string, env: NodeJS.ProcessEnv): LocalCliDefaults {
  const claudeDir = env.CLAUDE_CONFIG_DIR?.trim()
    ? path.resolve(env.CLAUDE_CONFIG_DIR.trim())
    : path.join(homeDir, ".claude");
  const settingsText = readSmallTextFile(path.join(claudeDir, "settings.json"));

  let settingsModel: string | undefined;
  let settingsEffort: string | undefined;
  const aliasModels: Array<string | undefined> = [];

  if (settingsText) {
    try {
      const parsed = JSON.parse(settingsText) as {
        model?: unknown;
        effortLevel?: unknown;
        env?: Record<string, unknown>;
      };
      if (typeof parsed.model === "string" && parsed.model.trim()) {
        settingsModel = parsed.model.trim();
      }
      if (typeof parsed.effortLevel === "string" && parsed.effortLevel.trim()) {
        settingsEffort = parsed.effortLevel.trim();
      }
      if (parsed.env && typeof parsed.env === "object") {
        // Read ONLY non-secret model name keys — never read API keys, auth tokens, or base URLs.
        const modelKeys = [
          "ANTHROPIC_MODEL",
          "ANTHROPIC_DEFAULT_OPUS_MODEL",
          "ANTHROPIC_DEFAULT_SONNET_MODEL",
          "ANTHROPIC_DEFAULT_HAIKU_MODEL",
          "CLAUDE_CODE_SUBAGENT_MODEL",
        ] as const;
        for (const key of modelKeys) {
          const val = parsed.env[key];
          if (typeof val === "string" && val.trim()) {
            aliasModels.push(val.trim());
          }
        }
        if (!settingsModel && typeof parsed.env.ANTHROPIC_MODEL === "string") {
          settingsModel = parsed.env.ANTHROPIC_MODEL.trim() || undefined;
        }
        if (!settingsModel && typeof parsed.env.ANTHROPIC_DEFAULT_SONNET_MODEL === "string") {
          settingsModel = parsed.env.ANTHROPIC_DEFAULT_SONNET_MODEL.trim() || undefined;
        }
      }
    } catch {
      // Ignore malformed settings JSON.
    }
  }

  const envModel = env.ANTHROPIC_MODEL?.trim() || env.CLAUDE_MODEL?.trim() || undefined;
  const defaultModel = envModel ?? settingsModel;
  const defaultModelSource = envModel ? "env" : settingsModel ? "cli_config" : undefined;

  return {
    defaultModel,
    defaultModelSource,
    defaultEffort: settingsEffort,
    defaultEffortSource: settingsEffort ? "cli_config" : undefined,
    availableModels: uniqueStrings([defaultModel, ...aliasModels]),
  };
}

// The CLI's version probe also succeeds when signed out. Query only its model catalog,
// and share the result across registry probes and the dispatch preflight in this process.
const AGY_CATALOG_TTL_MS = 120_000;
const AGY_CATALOG_ERROR_TTL_MS = 15_000;
const agyCatalogs = new Map<
  string,
  { catalog: { models: Map<string, string>; error?: string }; cachedAt: number }
>();

// Antigravity lists some effort levels as separate immutable model IDs. A second
// --effort parameter conflicts with these IDs, even if the requested value is max.
const agyEfforts = ["max", "xhigh", "high", "medium", "low", "none"];

export function agyModelEffort(id: string): string | undefined {
  return agyEfforts.find((level) => id.endsWith(`-${level}`));
}

// Read only the last NDJSON event. Earlier tool messages can contain partial results.
export function parseAgyResult(stdout: string): Record<string, unknown> {
  const stream = stdout.trimEnd();
  let event: { event?: unknown; result?: Record<string, unknown> } | null;
  try {
    event = JSON.parse(stream.slice(stream.lastIndexOf("\n") + 1));
  } catch {
    throw new Error("agy returned an invalid terminal result");
  }
  const result = event?.result;
  if (event?.event !== "result" || result?.status !== "SUCCESS" || result.error) {
    throw new Error("agy did not return a successful terminal result");
  }
  return result;
}

function inspectAgyDefaults(
  homeDir: string,
  binary: string,
  probe: RuntimeInspectOptions["probeAgy"],
): LocalCliDefaults {
  const executable = path.isAbsolute(binary) ? binary : resolveWorkerCommand(binary);
  const defaults: LocalCliDefaults = {
    defaultEffort: "max",
    defaultEffortSource: "builtin",
    availableModels: [],
  };
  if (!executable) return { ...defaults, unavailableReason: "agy command unavailable" };
  const cached = agyCatalogs.get(executable);
  const ttl = cached?.catalog.error ? AGY_CATALOG_ERROR_TTL_MS : AGY_CATALOG_TTL_MS;
  let catalog = cached && Date.now() - cached.cachedAt < ttl ? cached.catalog : undefined;
  const shouldProbe = probe === true || (probe === "if_missing" && !catalog);
  if (shouldProbe && process.env.VIDEOCREATOR_AGY_CHILD !== "1") {
    const invocation = buildSafeSpawnInvocation(executable, ["models"]);
    const result = spawnSync(invocation.command, invocation.args, {
      env: { ...process.env, VIDEOCREATOR_AGY_CHILD: "1" },
      encoding: "utf8",
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      timeout: 12_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const models = new Map<string, string>();
    if (result.status === 0) {
      // `agy models` lists an ID and a display name separated by a tab.
      for (const row of result.stdout.split(/\r?\n/)) {
        const entry = /^([\w./:-]+)\t+(.+)$/.exec(row.trim());
        if (entry) models.set(entry[1]!, entry[2]!);
      }
    }
    let error: string | undefined;
    if (!models.size) {
      error = /sign in|not logged in|authentication required/i.test(
        `${result.stderr} ${result.stdout}`,
      )
        ? "Sign in to Antigravity CLI before dispatching agy"
        : "agy models failed or returned an empty catalog";
    }
    catalog = { models, error };
    agyCatalogs.set(executable, { catalog, cachedAt: Date.now() });
  }
  if (!catalog) {
    return { ...defaults, unavailableReason: "Run detect_agents to verify the agy model catalog" };
  }
  defaults.unavailableReason = catalog.error;
  defaults.availableModels = [...catalog.models.keys()];
  const settings = readSmallTextFile(
    path.join(homeDir, ".gemini", "antigravity-cli", "settings.json"),
  );
  if (settings) {
    try {
      const label: unknown = JSON.parse(settings).model;
      const selected = [...catalog.models].find(([id, name]) => label === name || label === id);
      if (selected) {
        defaults.defaultModel = selected[0];
        defaults.defaultModelSource = "cli_config";
      }
    } catch {
      // Ignore malformed settings rather than assuming the first catalog model is selected.
    }
  }
  return defaults;
}

export function inspectLocalCliDefaults(
  kind: ExecutorKind,
  options: RuntimeInspectOptions = {},
): LocalCliDefaults {
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  switch (kind) {
    case "codex_cli":
      return inspectCodexDefaults(homeDir, env);
    case "claude_cli":
      return inspectClaudeDefaults(homeDir, env);
    case "agy_cli":
      return inspectAgyDefaults(homeDir, options.binary?.trim() || "agy", options.probeAgy);
    case "builtin_api": {
      const envModel =
        env.VIDEOCREATOR_API_MODEL?.trim() ||
        env.AGENTFORGE_API_MODEL?.trim() ||
        env.OPENAI_MODEL?.trim() ||
        undefined;
      return {
        defaultModel: envModel ?? "gpt-4o-mini",
        defaultModelSource: envModel ? "env" : "builtin",
        availableModels: uniqueStrings([envModel ?? "gpt-4o-mini"]),
      };
    }
    case "deterministic_local":
      return {
        defaultModel: "deterministic-local",
        defaultModelSource: "builtin",
        defaultEffort: "n/a",
        defaultEffortSource: "builtin",
        availableModels: ["deterministic-local"],
      };
    default: {
      const registry = options.executorRegistry ?? defaultRoleExecutorRegistry;
      const plugin = registry.get(kind);
      if (!plugin) {
        return {
          availableModels: [],
          unavailableReason: `No RoleExecutorPlugin registered for executor kind '${kind}'`,
        };
      }
      return {
        defaultModel: plugin.kind,
        defaultModelSource: "builtin",
        availableModels: [plugin.kind],
      };
    }
  }
}

function isExecutorAvailable(
  def: ExecutorDefinition,
  env: NodeJS.ProcessEnv,
  registry: RoleExecutorRegistry = defaultRoleExecutorRegistry,
): boolean {
  if (def.kind === "deterministic_local") return true;
  if (def.kind === "builtin_api") {
    return Boolean(
      (def.apiKeyEnv ? env[def.apiKeyEnv]?.trim() : undefined) ||
        env.VIDEOCREATOR_API_KEY?.trim() ||
        env.AGENTFORGE_API_KEY?.trim() ||
        env.OPENAI_API_KEY?.trim() ||
        env.ANTHROPIC_API_KEY?.trim(),
    );
  }
  if (def.kind !== "codex_cli" && def.kind !== "claude_cli" && def.kind !== "agy_cli") {
    const plugin = registry.get(def.kind);
    if (!plugin) return false;
    const pluginBin = def.binary?.trim() || plugin.defaultBinary?.trim();
    if (!pluginBin) return Boolean(plugin.executeDirect);
    return path.isAbsolute(pluginBin)
      ? (fs.statSync(pluginBin, { throwIfNoEntry: false })?.isFile() ?? false)
      : Boolean(resolveCommandOnPath(pluginBin));
  }
  const bin = def.binary?.trim() || (def.kind === "codex_cli" ? "codex" : "claude");
  const resolved = resolveWorkerCommand(bin);
  return Boolean(resolved && fs.statSync(resolved, { throwIfNoEntry: false })?.isFile());
}

export function resolveExecutorRuntime(
  executorId: string,
  def: ExecutorDefinition,
  overrides?: { modelOverride?: string; effortOverride?: ExecutorEffort },
  options: RuntimeInspectOptions = {},
): ResolvedWorkerRuntime {
  const enabled = def.enabled !== false;
  if (!enabled) {
    return {
      executorId,
      kind: def.kind,
      enabled,
      binary: def.binary,
      tier: def.tier,
      available: false,
      configuredModel: def.model,
      effectiveModel: def.model ?? "disabled",
      effectiveModelSource: def.model ? "plugin_config" : "builtin",
      configuredEffort: def.effort,
      effectiveEffort: def.effort ?? "disabled",
      effectiveEffortSource: def.effort ? "plugin_config" : "builtin",
      availableModels: [],
      maxConcurrency: def.maxConcurrency,
      capabilities: def.capabilities,
      recommendedRoles: def.recommendedRoles,
      notes: def.notes,
    };
  }
  const env = options.env ?? process.env;
  const defaults = inspectLocalCliDefaults(def.kind, { ...options, binary: def.binary });

  const rawOverrideModel = overrides?.modelOverride?.trim();
  const overrideModel =
    rawOverrideModel && rawOverrideModel.toLowerCase() !== "inherit" ? rawOverrideModel : undefined;
  const rawConfiguredModel = (
    (def as { currentModel?: string | null }).currentModel ?? def.model
  )?.trim();
  const configuredModel =
    rawConfiguredModel && rawConfiguredModel.toLowerCase() !== "inherit"
      ? rawConfiguredModel
      : undefined;
  let effectiveModel: string;
  let effectiveModelSource: EffectiveValueSource;
  if (overrideModel) {
    effectiveModel = overrideModel;
    effectiveModelSource = "call_override";
  } else if (configuredModel) {
    effectiveModel = configuredModel;
    effectiveModelSource = "plugin_config";
  } else if (defaults.defaultModel) {
    effectiveModel = defaults.defaultModel;
    effectiveModelSource = defaults.defaultModelSource ?? "cli_config";
  } else {
    effectiveModel = "cli-default (unresolved)";
    effectiveModelSource = "cli_default";
  }

  const overrideEffort = overrides?.effortOverride;
  const configuredEffort =
    (def as { currentEffort?: ExecutorEffort | null }).currentEffort ?? def.effort;
  let effectiveEffort: string;
  let effectiveEffortSource: EffectiveValueSource;
  if (overrideEffort) {
    effectiveEffort = overrideEffort;
    effectiveEffortSource = "call_override";
  } else if (configuredEffort) {
    effectiveEffort = configuredEffort;
    effectiveEffortSource = "plugin_config";
  } else if (defaults.defaultEffort) {
    effectiveEffort = defaults.defaultEffort;
    effectiveEffortSource = defaults.defaultEffortSource ?? "cli_config";
  } else {
    effectiveEffort = "cli-default";
    effectiveEffortSource = "cli_default";
  }

  let reason = defaults.unavailableReason;
  if (def.kind === "agy_cli") {
    if (effectiveEffort === "ultra") effectiveEffort = "max";
    const embeddedEffort = agyModelEffort(effectiveModel);
    if (
      !reason &&
      effectiveModelSource !== "cli_default" &&
      !defaults.availableModels.includes(effectiveModel)
    ) {
      reason = "Selected model is absent from the agy catalog";
    } else if (embeddedEffort) {
      const prefix = effectiveModel.slice(0, -embeddedEffort.length);
      const requested = effectiveEffort === "max" ? agyEfforts : [effectiveEffort];
      const supported = requested.find((level) =>
        defaults.availableModels.includes(prefix + level),
      );
      if (supported) {
        effectiveModel = prefix + supported;
        effectiveEffort = supported;
      } else if (!reason) {
        reason = "Selected effort is absent from the agy model family";
      }
    }
  }

  return {
    executorId,
    kind: def.kind,
    enabled,
    binary: def.binary,
    tier: def.tier,
    available:
      def.kind === "agy_cli"
        ? !reason
        : isExecutorAvailable(def, env, options.executorRegistry ?? defaultRoleExecutorRegistry),
    configuredModel,
    effectiveModel,
    effectiveModelSource,
    configuredEffort,
    effectiveEffort,
    effectiveEffortSource,
    availableModels:
      def.kind === "agy_cli"
        ? defaults.availableModels
        : uniqueStrings([effectiveModel, ...defaults.availableModels]),
    maxConcurrency: def.maxConcurrency,
    capabilities: def.capabilities,
    recommendedRoles: def.recommendedRoles,
    notes: reason ? `${reason}. ${def.notes}`.trim() : def.notes,
  };
}

export function resolveAllWorkerRuntimes(
  executors: Record<string, ExecutorDefinition>,
  options: RuntimeInspectOptions = {},
): ResolvedWorkerRuntime[] {
  return Object.entries(executors).map(([id, def]) =>
    resolveExecutorRuntime(id, def, undefined, options),
  );
}

export function buildModelRoutingAdvisory(
  workersEnabled: boolean,
  runtimes: ResolvedWorkerRuntime[],
  slots?: Partial<
    Record<
      WorkerRole,
      {
        primary?: string;
        fallback?: string;
        candidates?: Array<{
          executorId: string;
          enabled?: boolean;
          currentModel?: string | null;
          model?: string;
        }>;
      }
    >
  >,
): ModelRoutingAdvisory {
  if (!workersEnabled) {
    return {
      status: "workers_disabled",
      warnings: [],
      summary: "Optional worker orchestration is disabled (direct external MCP mode).",
    };
  }
  const llmWorkers = runtimes.filter((r) => r.enabled && r.kind !== "deterministic_local");
  const warnings: string[] = [];

  if (slots) {
    const slotModel = (role: string, rt?: ResolvedWorkerRuntime): string | undefined => {
      if (!rt) return undefined;
      const cand = slots[role]?.candidates?.find(
        (c) => c.executorId === rt.executorId && c.enabled !== false,
      );
      const raw = cand?.currentModel ?? cand?.model ?? rt.effectiveModel;
      return raw && raw !== "cli-default (unresolved)" && raw !== "deterministic-local"
        ? raw
        : undefined;
    };
    const reviewerRt = runtimes.find((r) => r.executorId === slots.visual_reviewer?.primary);
    const directorRt = runtimes.find((r) => r.executorId === slots.director?.primary);
    const coderExecutorId =
      slots.shot_coder?.primary ??
      Object.entries(slots).find(
        ([k, v]) => k !== "director" && k !== "visual_reviewer" && Boolean(v?.primary),
      )?.[1]?.primary;
    const coderRt = coderExecutorId
      ? runtimes.find((r) => r.executorId === coderExecutorId)
      : undefined;
    if (reviewerRt?.kind === "deterministic_local") {
      warnings.push(
        "visual_reviewer slot is bound to non-multimodal 'deterministic-local' (supportsMultimodal=false); visual review will return 'needs_brain_visual_review' until bound to a multimodal CLI executor.",
      );
    } else if (reviewerRt?.enabled) {
      const reviewerModel = slotModel("visual_reviewer", reviewerRt);
      const reviewerFamily = inferModelFamily(reviewerModel, reviewerRt.kind);
      const sharesAuthor = (
        [
          ["director", directorRt],
          ["shot_coder", coderRt],
        ] as const
      ).some(([role, rt]) => {
        if (!rt) return false;
        const authorModel = slotModel(role, rt);
        const authorFamily = inferModelFamily(authorModel, rt.kind);
        if (reviewerModel && authorModel && reviewerModel === authorModel) return true;
        if (reviewerFamily && authorFamily && reviewerFamily === authorFamily) return true;
        return (
          rt.executorId === reviewerRt.executorId &&
          (!reviewerModel || !authorModel || reviewerFamily === authorFamily)
        );
      });
      if (sharesAuthor) {
        warnings.push(
          "visual_reviewer shares a model family or unresolved executor with the director or shot_coder. Use a heterogeneous VLM model family for visual_reviewer to reduce author blindness.",
        );
      }
    }
  }

  // Warn if any worker is configured below maximum thinking effort.
  const downgradedEffort = llmWorkers.filter(
    (r) => r.effectiveEffort === "low" || r.effectiveEffort === "medium",
  );
  if (downgradedEffort.length > 0) {
    warnings.push(
      `Effort downgraded on [${downgradedEffort.map((r) => `${r.executorId}:${r.effectiveEffort}`).join(", ")}]. Recommended policy: keep effort at 'max' and differentiate task difficulty by model tier instead.`,
    );
  }

  // Evaluate model differentiation across all configured LLM workers (one profile per CLI or multi-profile).
  const distinctTiers = new Set(llmWorkers.map((r) => r.tier));
  const distinctModels = new Set(llmWorkers.map((r) => r.effectiveModel));

  // Also detect redundant same-CLI profiles across tiers sharing one model.
  const byKind = new Map<ExecutorKind, ResolvedWorkerRuntime[]>();
  for (const rt of llmWorkers) {
    const group = byKind.get(rt.kind) ?? [];
    group.push(rt);
    byKind.set(rt.kind, group);
  }
  let redundantSameKindTiers = false;
  for (const [kind, group] of byKind.entries()) {
    const kindTiers = new Set(group.map((r) => r.tier));
    if (kindTiers.size < 2) continue;
    const kindModels = new Set(group.map((r) => r.effectiveModel));
    if (kindModels.size === 1) {
      redundantSameKindTiers = true;
      const sharedModel = [...kindModels][0]!;
      warnings.push(
        `${kind} profiles [${group.map((r) => `${r.executorId}(${r.tier})`).join(", ")}] all resolve to the same effective model '${sharedModel}'. Simplify to one profile per worker CLI or assign distinct models per profile.`,
      );
    }
  }

  const mapSummary = llmWorkers
    .map((r) => `${r.executorId}[${r.tier}, effort=${r.effectiveEffort}] -> ${r.effectiveModel}`)
    .join(" | ");

  if (distinctTiers.size < 2) {
    return {
      status: "single_tier",
      warnings,
      summary: `${llmWorkers.length} LLM worker(s) configured on one tier (${mapSummary}). Verify effectiveModel before dispatch.`,
    };
  }
  if (distinctModels.size < 2 || redundantSameKindTiers) {
    if (distinctModels.size < 2 && !redundantSameKindTiers) {
      const sharedModel = [...distinctModels][0] ?? "unknown";
      warnings.push(
        `All configured tiers [${[...distinctTiers].join(", ")}] currently resolve to the same effective model '${sharedModel}'.`,
      );
    }
    return {
      status: "shared_model_across_tiers",
      warnings,
      summary: `Multiple tiers share the same effective model (${mapSummary}). Inspect workerRuntimes before dispatch.`,
    };
  }
  return {
    status: "differentiated",
    warnings,
    summary: `Worker tiers map to distinct effective models (${mapSummary}). Route high-difficulty tasks to stronger models and lightweight tasks to lighter models while keeping effort='max'.`,
  };
}
