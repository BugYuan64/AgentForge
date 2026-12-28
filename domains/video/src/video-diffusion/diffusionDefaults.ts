import { AsyncLocalStorage } from "node:async_hooks";
import {
  loadProjectDiffusionDefaults,
  type RecordVideoDiffusionLastUsedOptions,
  readDiffusionDefaults,
  recordVideoDiffusionLastUsed,
  resolveDiffusionDefaultsPath,
  writebackProjectDiffusionDefaults,
} from "../../../../platform/config/diffusionDefaultsStore.js";
import { isToolDisabled } from "../../../../platform/config/runtimeContext.js";
import {
  type DiffusionDefaultsStoreData,
  type DiffusionDefaultsWritebackResult,
  type DiffusionParamSource,
  type DiffusionProviderRoster,
  type DiffusionReusableParams,
  type DiffusionReusableParamsPatch,
  DiffusionReusableParamsPatchSchema,
  DiffusionReusableParamsSchema,
  type DiffusionRosterProviderSummary,
  type DiffusionStage,
  type DiffusionWritebackContext,
  type VideoProviderLastUsedEntry,
} from "../../../../platform/contracts/diffusionDefaults.js";
import type { VideoGenMode, VideoResolution } from "../../../../platform/contracts/index.js";
import {
  buildCardInputFromVideoProvider,
  buildResourceCardSummary,
} from "../../../../platform/resources/resourceCard.js";
import type { VideoProviderPlugin } from "../shared/contracts/index.js";

const DIFFUSION_RES_RANK: Record<string, number> = {
  "480p": 480,
  "720p": 720,
  "1080p": 1080,
  "2k": 1440,
  "4k": 2160,
};

const fallbackProviderScope = new AsyncLocalStorage<string>();

// The diffusion adapter resolves task parameters again. Scope the fallback policy to that attempt.
export function withDiffusionProviderFallback<T>(providerId: string, run: () => T): T {
  return fallbackProviderScope.run(providerId, run);
}

export function highestSupportedResolution(
  provider: VideoProviderPlugin,
): VideoResolution | undefined {
  const list = provider.supportedResolutions;
  if (!list || list.length === 0) return undefined;
  return [...list].sort(
    (a, b) =>
      (DIFFUSION_RES_RANK[b.toLowerCase()] ?? 0) - (DIFFUSION_RES_RANK[a.toLowerCase()] ?? 0),
  )[0];
}

export type ParamSourceMap = Partial<Record<keyof DiffusionReusableParams, DiffusionParamSource>>;

export function mergeDiffusionConfigPatch(
  base: DiffusionReusableParams | undefined,
  patch: DiffusionReusableParamsPatch,
): DiffusionReusableParams {
  const cleanPatch = DiffusionReusableParamsPatchSchema.parse(patch);
  const next: Record<string, unknown> = { ...(base ?? {}) };
  for (const [key, value] of Object.entries(cleanPatch)) {
    if (value === undefined) continue;
    if (value === null) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }
  return DiffusionReusableParamsSchema.parse(next);
}

export function validateDiffusionParamsForProvider(
  provider: VideoProviderPlugin,
  params: DiffusionReusableParams,
): { ok: boolean; errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (params.mode && !provider.modes.includes(params.mode)) {
    errors.push(
      `Provider '${provider.id}' does not support mode '${params.mode}' (supported: ${provider.modes.join(", ")}).`,
    );
  }
  const minDuration = provider.minDurationSec ?? provider.durationRangeSec?.[0];
  if (
    params.durationSec !== undefined &&
    minDuration !== undefined &&
    params.durationSec < minDuration
  ) {
    errors.push(
      `Provider '${provider.id}' requires durationSec >= ${minDuration}s (got ${params.durationSec}s).`,
    );
  }
  if (params.durationSec !== undefined && provider.durationRangeSec) {
    const [min, max] = provider.durationRangeSec;
    if (params.durationSec < min || params.durationSec > max) {
      errors.push(
        `Provider '${provider.id}' does not support durationSec=${params.durationSec} (supported range: ${min}-${max}s).`,
      );
    }
  }
  if (
    params.durationSec !== undefined &&
    provider.supportedDurations?.length &&
    !provider.supportedDurations.some((allowed) => Math.abs(allowed - params.durationSec!) <= 0.01)
  ) {
    errors.push(
      `Provider '${provider.id}' does not support durationSec=${params.durationSec} (supported durations: ${provider.supportedDurations.join(", ")}s).`,
    );
  }
  if (params.seed !== undefined && provider.supportsSeed === false) {
    warnings.push(
      `Provider '${provider.id}' declares supportsSeed=false; seed will not lock output determinism.`,
    );
  }
  if (params.stage === "draft" && provider.supportsDraftToFinal === false) {
    warnings.push(
      `Provider '${provider.id}' declares supportsDraftToFinal=false; promoting a draft will re-generate rather than upscale.`,
    );
  }
  if (
    params.resolution &&
    provider.supportedResolutions?.length &&
    !provider.supportedResolutions.includes(params.resolution)
  ) {
    errors.push(
      `Provider '${provider.id}' does not support resolution '${params.resolution}' (supported: ${provider.supportedResolutions.join(", ")}).`,
    );
  }
  if (params.enableAudio === true && !provider.supportsNativeAudio) {
    warnings.push(
      `Provider '${provider.id}' declares supportsNativeAudio=false; enableAudio may be ignored by this backend.`,
    );
  }
  return { ok: errors.length === 0, errors, warnings };
}

export function isProviderCurrentlyEnabled(provider: VideoProviderPlugin): boolean {
  return provider.enabled === true && !isToolDisabled(provider.id);
}

export function selectDefaultVideoProvider(
  providers: readonly VideoProviderPlugin[],
  defaults?: DiffusionDefaultsStoreData,
  projectDefaults?: DiffusionDefaultsStoreData,
): {
  provider?: VideoProviderPlugin;
  source: "last_used" | "plugin_default" | "first_enabled" | "none";
} {
  for (const activeId of [
    projectDefaults?.activeVideoProviderId,
    defaults?.activeVideoProviderId,
  ]) {
    if (activeId === undefined) continue;
    const matched = providers.find((p) => p.id === activeId && isProviderCurrentlyEnabled(p));
    if (matched) return { provider: matched, source: "last_used" };
  }
  const flagged = providers.find((p) => p.isDefault && isProviderCurrentlyEnabled(p));
  if (flagged) return { provider: flagged, source: "plugin_default" };
  const firstEnabled = providers.find((p) => isProviderCurrentlyEnabled(p));
  if (firstEnabled) return { provider: firstEnabled, source: "first_enabled" };
  return { provider: undefined, source: "none" };
}

export function resolvePreferredProviderId(input: {
  providers: readonly VideoProviderPlugin[];
  defaults?: DiffusionDefaultsStoreData;
  projectDir?: string;
  explicitProviderId?: string;
  approvedDraftProviderId?: string;
  shotProviderId?: string;
  compiledProviderId?: string;
  storyboardProviderId?: string;
  proposalProviderId?: string;
}): { providerId?: string; source?: DiffusionParamSource } {
  const candidates: Array<[string | undefined, DiffusionParamSource]> = [
    [input.explicitProviderId, "explicit"],
    [input.approvedDraftProviderId, "approved_draft"],
    [input.shotProviderId, "shot"],
    [input.compiledProviderId, "shot"],
    [input.storyboardProviderId, "storyboard"],
    [input.proposalProviderId, "proposal"],
  ];
  for (const [id, source] of candidates) {
    if (id?.trim()) return { providerId: id.trim(), source };
  }
  const projectDefaults = input.projectDir
    ? loadProjectDiffusionDefaults(input.projectDir)
    : undefined;
  const selected = selectDefaultVideoProvider(input.providers, input.defaults, projectDefaults);
  if (!selected.provider) return {};
  return {
    providerId: selected.provider.id,
    source: selected.source === "last_used" ? "last_used" : "plugin_default",
  };
}

export interface ResolveEffectiveDiffusionParamsInput {
  provider: VideoProviderPlugin;
  defaults?: DiffusionDefaultsStoreData;
  projectDir?: string;
  useProviderModelDefaults?: boolean;
  env?: NodeJS.ProcessEnv;
  explicit?: DiffusionReusableParams;
  approvedDraft?: DiffusionReusableParams;
  shot?: DiffusionReusableParams;
  compiled?: DiffusionReusableParams;
  storyboard?: DiffusionReusableParams;
  proposal?: DiffusionReusableParams;
  availableRefRoles?: readonly string[];
  allowModeFallback?: boolean;
  forbidT2vDowngrade?: boolean;
  isDraftToFinal?: boolean;
  draftOnly?: boolean;
  persistDefaults?: boolean;
  persistSeed?: boolean;
  submittedAtMs?: number;
}

export interface ResolvedEffectiveDiffusionParams {
  providerId: string;
  effective: DiffusionReusableParams;
  stage: DiffusionStage;
  requestedMode?: VideoGenMode;
  resolvedMode: VideoGenMode;
  modeFallbackReason?: string;
  paramSources: ParamSourceMap;
  envOverrideHint?: string;
  writebackContext: DiffusionWritebackContext;
}

function normalizeStageInput(
  stage: DiffusionStage | undefined,
  draftOnly: boolean | undefined,
  isDraftToFinal: boolean | undefined,
): DiffusionStage | undefined {
  if (isDraftToFinal) return "final";
  if (stage) return stage;
  if (draftOnly === true) return "draft";
  if (draftOnly === false) return "final";
  return undefined;
}

/**
 * Resolves diffusion parameters in precedence order:
 * explicit > approved_draft > shot/compiled > storyboard > proposal > project last_used > global last_used > env > plugin_default
 *
 * `last_used` intentionally takes precedence over `.env` (e.g. `MUSE_VIDEO_MODEL`) so user
 * parameter changes persisted after successful runs immediately become the next default.
 */
export function resolveEffectiveDiffusionParams(
  input: ResolveEffectiveDiffusionParamsInput,
): ResolvedEffectiveDiffusionParams {
  const env = input.env ?? process.env;
  const { provider } = input;
  // Persisted defaults belong to their record key. The active ID only controls provider selection.
  const projectDefaults = input.projectDir
    ? loadProjectDiffusionDefaults(input.projectDir)
    : undefined;
  const entries = [projectDefaults, input.defaults].map(
    (defaults): VideoProviderLastUsedEntry | undefined => {
      const entries = defaults?.videoProviders;
      return entries && Object.hasOwn(entries, provider.id) ? entries[provider.id] : undefined;
    },
  );
  const useProviderModelDefaults =
    input.useProviderModelDefaults === true || fallbackProviderScope.getStore() === provider.id;

  const paramSources: ParamSourceMap = {};
  const effective: DiffusionReusableParams = { providerId: provider.id };

  const assignIfUnset = <K extends keyof DiffusionReusableParams>(
    key: K,
    value: DiffusionReusableParams[K],
    source: DiffusionParamSource,
  ) => {
    if (value === undefined || effective[key] !== undefined) return;
    effective[key] = value;
    paramSources[key] = source;
  };

  // Determine effective stage first so resolution picks the matching draft/final profile.
  const stageSources: Array<[DiffusionStage | undefined, DiffusionParamSource]> = [
    [normalizeStageInput(input.explicit?.stage, input.draftOnly, input.isDraftToFinal), "explicit"],
    [input.approvedDraft?.stage ? "final" : undefined, "approved_draft"],
    [input.shot?.stage, "shot"],
    [input.compiled?.stage, "shot"],
    [input.storyboard?.stage, "storyboard"],
    [input.proposal?.stage, "proposal"],
  ];
  let resolvedStage: DiffusionStage = "final";
  let stageSource: DiffusionParamSource = "plugin_default";
  for (const [st, src] of stageSources) {
    if (st) {
      resolvedStage = st;
      stageSource = src;
      break;
    }
  }
  // Older ComfyUI registry entries omit supportsDraftToFinal.
  const supportsDraftToFinal =
    provider.supportsDraftToFinal ?? (provider.id === "comfyui-video-mcp" ? false : undefined);
  if (resolvedStage === "draft" && stageSource !== "explicit" && supportsDraftToFinal === false) {
    resolvedStage = "final";
    stageSource = "plugin_default";
  }
  effective.stage = resolvedStage;
  paramSources.stage = stageSource;

  const layers: Array<[DiffusionReusableParams | undefined, DiffusionParamSource]> = [
    [input.explicit, "explicit"],
    [input.approvedDraft, "approved_draft"],
    [input.shot, "shot"],
    [input.compiled, "shot"],
    [input.storyboard, "storyboard"],
    [input.proposal, "proposal"],
  ];

  const scalarKeys = [
    "model",
    "mode",
    "durationSec",
    "aspectRatio",
    "enableAudio",
    "noWatermark",
    "hdr",
    "imageCount",
    "keepOriginalSound",
    "workflowId",
    "seed",
  ] as const;

  for (const key of scalarKeys) {
    const providerSpecific = key === "model" || key === "workflowId";
    for (const [layer, source] of layers) {
      if (!layer) continue;
      if (
        providerSpecific &&
        ((layer.providerId && layer.providerId !== provider.id) ||
          (useProviderModelDefaults && source !== "explicit"))
      ) {
        continue;
      }
      const val = layer[key];
      if (val !== undefined) {
        assignIfUnset(key, val as never, source);
        break;
      }
    }
    if (effective[key] === undefined && !(providerSpecific && useProviderModelDefaults)) {
      for (const entry of entries) {
        assignIfUnset(key, entry?.params[key] as never, "last_used");
      }
    }
  }

  const highestRes =
    highestSupportedResolution(provider) ?? provider.defaultFinalResolution ?? "1080p";
  // Keep draft defaults and provider-quality final defaults separate.
  for (const [layer, source] of layers) {
    if (layer?.resolution !== undefined) {
      assignIfUnset("resolution", layer.resolution, source);
      break;
    }
  }
  if (effective.resolution === undefined) {
    for (const entry of entries) {
      const storedRes = resolvedStage === "draft" ? entry?.draftResolution : entry?.finalResolution;
      if (
        storedRes !== undefined &&
        (resolvedStage === "draft" ||
          ((DIFFUSION_RES_RANK[storedRes] ?? 0) >= (DIFFUSION_RES_RANK[highestRes] ?? 0) &&
            (provider.supportedResolutions?.includes(storedRes) ?? true)))
      ) {
        assignIfUnset("resolution", storedRes, "last_used");
        break;
      }
    }
  }

  // Env fallback (only used when no higher layer or last_used provided a value).
  const envModel =
    !useProviderModelDefaults && provider.modelEnv?.trim()
      ? env[provider.modelEnv.trim()]?.trim()
      : undefined;
  let envOverrideHint: string | undefined;
  if (effective.model === undefined && envModel) {
    assignIfUnset("model", envModel, "env");
  } else if (
    envModel &&
    effective.model &&
    envModel !== effective.model &&
    paramSources.model === "last_used"
  ) {
    envOverrideHint = `Using last-used model '${effective.model}' instead of env ${provider.modelEnv}='${envModel}'.`;
  }

  // Static plugin defaults.
  if (effective.model === undefined && provider.defaultModel?.trim()) {
    assignIfUnset("model", provider.defaultModel.trim(), "plugin_default");
  }
  if (effective.resolution === undefined) {
    const defaultRes =
      resolvedStage === "draft" ? (provider.defaultDraftResolution ?? "480p") : highestRes;
    assignIfUnset("resolution", defaultRes, "plugin_default");
  }

  // Validate mode compatibility with available references when caller permits fallback.
  const requestedMode = effective.mode;
  let resolvedMode: VideoGenMode =
    requestedMode ?? (provider.modes.includes("i2v") ? "i2v" : provider.modes[0]!);
  let modeFallbackReason: string | undefined;
  if (requestedMode && !provider.modes.includes(requestedMode)) {
    resolvedMode = provider.modes.includes("i2v") ? "i2v" : provider.modes[0]!;
    modeFallbackReason = `Mode '${requestedMode}' is unsupported by '${provider.id}'; using '${resolvedMode}'.`;
  } else if (
    input.allowModeFallback &&
    input.availableRefRoles !== undefined &&
    !input.explicit?.mode &&
    paramSources.mode === "last_used"
  ) {
    const roles = new Set(input.availableRefRoles.map((r) => r.trim().toLowerCase()));
    const hasFirst = roles.has("first_frame") || roles.has("subject_image");
    const hasLast = roles.has("last_frame");
    const hasVideo = roles.has("pacing_video") || roles.has("motion_video") || roles.has("video");
    const canFallbackToT2v = input.forbidT2vDowngrade !== true && provider.modes.includes("t2v");
    if (resolvedMode === "first_last" && !(hasFirst && hasLast)) {
      const next =
        hasFirst && provider.modes.includes("i2v")
          ? "i2v"
          : canFallbackToT2v
            ? "t2v"
            : resolvedMode;
      if (next !== resolvedMode) {
        modeFallbackReason = `Last-used mode 'first_last' needs both first_frame and last_frame; falling back to '${next}'.`;
        resolvedMode = next;
      }
    } else if (resolvedMode === "i2v" && !hasFirst && canFallbackToT2v) {
      modeFallbackReason = `Last-used mode 'i2v' has no first_frame reference; falling back to 't2v'.`;
      resolvedMode = "t2v";
    } else if (resolvedMode === "full_ref" && !hasVideo && !hasFirst && canFallbackToT2v) {
      modeFallbackReason = `Last-used mode 'full_ref' has no references; falling back to 't2v'.`;
      resolvedMode = "t2v";
    }
  }
  effective.mode = resolvedMode;
  if (!paramSources.mode) {
    paramSources.mode = "plugin_default";
  }

  // Freeze write-back patch: persist every explicit/plan/shot/storyboard param (and resolved model)
  // that actually drove this generation, never persisting a fallback mode the user didn't choose.
  const patch: DiffusionWritebackContext["patch"] = {};
  const includeField = <K extends keyof DiffusionWritebackContext["patch"]>(key: K) => {
    const val = effective[key];
    if (val === undefined) return;
    if (key === "stage" && val === "draft") return;
    if (key === "mode" && modeFallbackReason) return;
    const src = paramSources[key];
    if (
      key === "model" ||
      src === "explicit" ||
      src === "shot" ||
      src === "storyboard" ||
      src === "proposal"
    ) {
      patch[key] = val as never;
    }
  };
  for (const key of [
    "model",
    "mode",
    "durationSec",
    "aspectRatio",
    "resolution",
    "stage",
    "enableAudio",
    "noWatermark",
    "hdr",
    "imageCount",
    "keepOriginalSound",
    "workflowId",
    "seed",
  ] as const) {
    includeField(key);
  }

  const writebackContext: DiffusionWritebackContext = {
    submittedAtMs: input.submittedAtMs ?? Date.now(),
    providerId: provider.id,
    stage: resolvedStage,
    isDraftToFinal: input.isDraftToFinal === true,
    persistDefaults: input.persistDefaults !== false,
    persistSeed: input.persistSeed !== false,
    patch,
  };

  return {
    providerId: provider.id,
    effective,
    stage: resolvedStage,
    requestedMode,
    resolvedMode,
    ...(modeFallbackReason ? { modeFallbackReason } : {}),
    paramSources,
    ...(envOverrideHint ? { envOverrideHint } : {}),
    writebackContext,
  };
}

/** Writes the completed run's defaults to the project store or the explicitly selected global store. */
export function writebackDiffusionDefaults(
  options: Omit<RecordVideoDiffusionLastUsedOptions, "filePath"> & {
    dataRoot: string;
    defaultsStorePath?: string;
    projectDir?: string;
    persistGlobalDefaults?: boolean;
  },
): DiffusionDefaultsWritebackResult {
  const { dataRoot, defaultsStorePath, projectDir, persistGlobalDefaults, ...record } = options;
  if (projectDir && persistGlobalDefaults !== true) {
    return writebackProjectDiffusionDefaults(projectDir, record);
  }
  return recordVideoDiffusionLastUsed({
    ...record,
    filePath: resolveDiffusionDefaultsPath(dataRoot, defaultsStorePath),
  });
}

/**
 * Builds the transparent diffusion provider roster shown alongside Phase-1 proposals
 * (mirroring `buildRoleExecutionRoster`) so users always see last-used defaults and sources.
 */
export function buildDiffusionProviderRoster(options: {
  dataRoot: string;
  providers: readonly VideoProviderPlugin[];
  defaultsPath?: string;
  env?: NodeJS.ProcessEnv;
  accountStatusByProvider?: Record<
    string,
    { credits?: number; status?: "ready" | "exhausted" | "unknown" }
  >;
}): DiffusionProviderRoster {
  const storePath = resolveDiffusionDefaultsPath(options.dataRoot, options.defaultsPath);
  const defaults = readDiffusionDefaults(options.dataRoot, options.defaultsPath);
  const accounts = new Map(
    Object.entries(options.accountStatusByProvider ?? {}).map(([providerId, account]) => [
      providerId,
      {
        accountStatus:
          account.credits !== undefined && account.credits <= 0
            ? ("exhausted" as const)
            : (account.status ?? "ready"),
        ...(account.credits !== undefined ? { credits: account.credits } : {}),
      },
    ]),
  );
  const selected = selectDefaultVideoProvider(
    options.providers.filter(
      (provider) => accounts.get(provider.id)?.accountStatus !== "exhausted",
    ),
    defaults,
  );

  const summaries: DiffusionRosterProviderSummary[] = options.providers.map((provider) => {
    const entry = defaults.videoProviders[provider.id];
    const resolved = resolveEffectiveDiffusionParams({
      provider,
      defaults,
      env: options.env,
    });
    return {
      providerId: provider.id,
      name: provider.name,
      kind: provider.kind,
      enabled: isProviderCurrentlyEnabled(provider),
      isDefault: provider.isDefault,
      isActiveDefault: selected.provider?.id === provider.id,
      summary: buildResourceCardSummary(buildCardInputFromVideoProvider(provider)).summary,
      recommendedWorkflow:
        provider.supportsDraftToFinal === true ? "draft_then_upscale" : "direct_final",
      defaultDraftResolution: provider.defaultDraftResolution,
      defaultFinalResolution: provider.defaultFinalResolution,
      ...accounts.get(provider.id),
      modes: [...provider.modes],
      ...(provider.supportedResolutions
        ? { supportedResolutions: [...provider.supportedResolutions] }
        : {}),
      ...(provider.durationRangeSec
        ? { durationRangeSec: [provider.durationRangeSec[0], provider.durationRangeSec[1]] }
        : {}),
      ...(provider.minDurationSec !== undefined ? { minDurationSec: provider.minDurationSec } : {}),
      ...(provider.supportedDurations?.length
        ? { supportedDurations: [...provider.supportedDurations] }
        : {}),
      supportsNativeAudio: provider.supportsNativeAudio,
      ...(provider.supportsDraftToFinal !== undefined
        ? { supportsDraftToFinal: provider.supportsDraftToFinal }
        : {}),
      ...(provider.supportsSeed !== undefined ? { supportsSeed: provider.supportsSeed } : {}),
      ...(provider.supportsFirstFrameDataUrl !== undefined
        ? { supportsFirstFrameDataUrl: provider.supportsFirstFrameDataUrl }
        : {}),
      ...(provider.supportsLastFrameDataUrl !== undefined
        ? { supportsLastFrameDataUrl: provider.supportsLastFrameDataUrl }
        : {}),
      effectiveDefaults: resolved.effective,
      ...(entry?.draftResolution ? { draftResolution: entry.draftResolution } : {}),
      ...(entry?.finalResolution ? { finalResolution: entry.finalResolution } : {}),
      ...(entry?.lastStage ? { lastStage: entry.lastStage } : {}),
      paramSources: resolved.paramSources as Record<string, DiffusionParamSource>,
      ...(resolved.envOverrideHint ? { envOverrideHint: resolved.envOverrideHint } : {}),
      ...(entry?.updatedAt ? { lastUsedUpdatedAt: entry.updatedAt } : {}),
    };
  });

  return {
    selectionPolicy: "last_used_default_no_weights",
    defaultsStorePath: storePath,
    ...(selected.provider ? { activeVideoProviderId: selected.provider.id } : {}),
    activeSelectionSource: selected.source,
    providers: summaries,
    userPromptHint:
      "当前扩散视频资源与可复用参数优先沿用上次成功使用值（last_used > env > plugin_default）。修改方案时仅更新方案本身，生成成功后才写回默认值。草稿和低分辨率成片不会降低后续成片默认值。无需草稿升级的服务默认直接生成其最高分辨率成片。",
  };
}
