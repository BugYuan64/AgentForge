import {
  loadRootPluginRegistry,
  type PluginSaveTarget,
  saveRootPluginRegistry,
} from "../../config/registryKernel.js";
import { ResourceDisabledError } from "../../config/runtimeContext.js";
import {
  inferModelFamily,
  type PlatformExecutorEffort,
  type PlatformExecutorKind,
  type PlatformExecutorModelCatalog,
  type PlatformSlotRole,
  type RoleModelSwitchRequest,
  RoleModelSwitchRequestSchema,
  type RoleModelSwitchResult,
  RoleModelSwitchResultSchema,
  type WorkerAllocationSlot,
  type WorkerLastUsedSelection,
} from "../../contracts/expertSlots.js";
import type { RegistryRoleBinding } from "../../contracts/pluginRegistry.js";
import { defaultRoleExecutorRegistry } from "../../executors/builtin/index.js";
import {
  type ExecutorPluginProbeContext,
  normalizeExecutorEffort,
  normalizeExecutorModel,
  type RoleExecutorRegistry,
  type RoleExecutorRuntimeDef,
  resolveEffectiveAdapterEffort,
  resolveEffectiveAdapterModel,
} from "../../executors/plugin.js";
import { collectWorkerSlotIds } from "../worker/slotRegistry.js";
import {
  buildRoleExecutionRoster,
  loadPlatformRoleSlotConfig,
  type ResolvedPlatformExpertCandidate,
  type ResolvedPlatformRoleSlot,
  type RoleExecutionRoster,
} from "./slotConfig.js";
export interface RoleModelCatalogReport {
  executors: Record<
    string,
    PlatformExecutorModelCatalog & {
      enabled: boolean;
      currentModel?: string | null;
      currentEffort?: string | null;
      effectiveModel?: string;
      effectiveEffort?: string;
      modelFamily?: string;
    }
  >;
  roles: {
    brain: { enabled: boolean; count: number; ids: string[] };
    director: ResolvedPlatformRoleSlot;
    visualReviewer: ResolvedPlatformRoleSlot;
    workers: {
      enabled: boolean;
      adapters: ResolvedPlatformExpertCandidate[];
      lastUsed: WorkerLastUsedSelection;
      slots: Record<string, ResolvedPlatformRoleSlot>;
    };
  };
  roster: RoleExecutionRoster;
}

/**
 * Inspects live model catalogs from all configured Layer-1 executor plugins and resolves
 * current annotated models & available model choices across all four top-level roles.
 */
export async function listRoleModelCatalog(options: {
  repoRoot: string;
  configPath?: string;
  probeContext?: ExecutorPluginProbeContext;
  registry?: RoleExecutorRegistry;
}): Promise<RoleModelCatalogReport> {
  const registry = options.registry ?? defaultRoleExecutorRegistry;
  const loaded = loadRootPluginRegistry(options.repoRoot, {
    configPath: options.configPath,
    hydrateContext: false,
  });
  const config = loaded.config;
  const allExecutors = config.executors ?? config.workers.executors;
  const executors: RoleModelCatalogReport["executors"] = {};
  for (const [id, def] of Object.entries(allExecutors)) {
    const runtimeDef: RoleExecutorRuntimeDef = {
      id,
      kind: def.kind,
      enabled: def.enabled,
      binary: def.binary,
      currentModel: def.currentModel ?? def.model ?? null,
      currentEffort: def.currentEffort ?? def.effort ?? null,
      model: def.currentModel ?? def.model,
      effort: def.currentEffort ?? def.effort,
      modelFamily: def.modelFamily,
      apiBaseUrl: def.apiBaseUrl,
      apiKeyEnv: def.apiKeyEnv,
      passEnv: def.passEnv,
      extraArgs: def.extraArgs,
      tier: def.tier,
      maxConcurrency: def.maxConcurrency,
    };
    const catalog = await registry.listModels(runtimeDef, options.probeContext);
    const resolved = resolveEffectiveAdapterModel({
      executorCurrentModel: def.currentModel ?? def.model,
      probedDefaultModel: catalog.defaultModel,
    });
    const resolvedEffort = resolveEffectiveAdapterEffort({
      executorCurrentEffort: def.currentEffort ?? def.effort,
      probedDefaultEffort: catalog.defaultEffort,
    });
    executors[id] = {
      ...catalog,
      enabled: def.enabled,
      currentModel: def.currentModel ?? def.model ?? null,
      currentEffort: def.currentEffort ?? def.effort ?? null,
      effectiveModel: resolved.model,
      effectiveEffort: resolvedEffort.effort,
      modelFamily: def.modelFamily ?? inferModelFamily(resolved.model, def.kind),
    };
  }
  const loadSlot = (role: PlatformSlotRole) =>
    loadPlatformRoleSlotConfig({
      repoRoot: options.repoRoot,
      role,
      configPath: options.configPath,
      registry,
    });
  const brainEntries = config.roles?.brain?.entries ?? config.brains;
  const dynamicWorkerSlotIds = collectWorkerSlotIds(
    config.roles?.workers?.slots,
    config.workers.slots,
  );
  const workerSlots: Record<string, ResolvedPlatformRoleSlot> = Object.fromEntries(
    dynamicWorkerSlotIds.map((roleId) => [roleId, loadSlot(roleId)]),
  );
  const roster = buildRoleExecutionRoster({
    repoRoot: options.repoRoot,
    configPath: options.configPath,
    registry,
  });
  return {
    executors,
    roles: {
      brain: {
        enabled: config.roles?.brain?.enabled ?? true,
        count: brainEntries.length,
        ids: brainEntries.map((b) => b.id),
      },
      director: loadSlot("director"),
      visualReviewer: loadSlot("visual_reviewer"),
      workers: {
        enabled: config.roles?.workers?.enabled ?? config.workers.enabled,
        adapters:
          Object.values(workerSlots).find((slot) => slot.adapters.length > 0)?.adapters ?? [],
        lastUsed: roster.workers.lastUsed,
        slots: workerSlots,
      },
    },
    roster,
  };
}

/**
 * Explicit model switching API (probe-on-switch, persist-on-success):
 * Validates the target model via the Layer-1 executor plugin's probe/catalog first;
 * ONLY when validation succeeds does it atomically write `currentModel` (and optional
 * `currentEffort`) into the registry override so all subsequent launches default to it.
 */
export async function switchRoleModel(options: {
  repoRoot: string;
  configPath?: string;
  target?: PluginSaveTarget;
  request: RoleModelSwitchRequest;
  probeContext?: ExecutorPluginProbeContext;
  registry?: RoleExecutorRegistry;
}): Promise<RoleModelSwitchResult> {
  const req = RoleModelSwitchRequestSchema.parse(options.request);
  const registry = options.registry ?? defaultRoleExecutorRegistry;
  const loaded = loadRootPluginRegistry(options.repoRoot, {
    configPath: options.configPath,
    hydrateContext: false,
  });
  const config = structuredClone(loaded.config);
  const allExecutors = config.executors ?? config.workers.executors;

  const getRoleBinding = (role: PlatformSlotRole): RegistryRoleBinding | undefined => {
    if (role === "director") return config.roles?.director ?? config.workers.slots?.director;
    if (role === "visual_reviewer") {
      return config.roles?.visualReviewer ?? config.workers.slots?.visual_reviewer;
    }
    return config.roles?.workers?.slots?.[role] ?? config.workers.slots?.[role];
  };

  // Scope: worker_allocation_set — probe EVERY slot's adapter + model + effort before writing!
  if (req.scope === "worker_allocation_set") {
    const rawSlots = req.allocationSet ?? [];
    const validatedSlots: WorkerAllocationSlot[] = [];
    const probeDetails: string[] = [];
    let firstExecutorId = rawSlots[0]?.adapterId ?? "codex-cli";
    let firstKind: PlatformExecutorKind = "codex_cli";
    let firstModel = "unresolved";
    let firstEffort: PlatformExecutorEffort | undefined;
    let firstAvailableModels: string[] = [];

    for (let i = 0; i < rawSlots.length; i++) {
      const slotReq = rawSlots[i]!;
      const adapterId = slotReq.adapterId.trim();
      if (!Object.hasOwn(allExecutors, adapterId)) {
        return RoleModelSwitchResultSchema.parse({
          ok: false,
          scope: req.scope,
          executorId: adapterId,
          kind: "codex_cli",
          currentModel: slotReq.model ?? "unresolved",
          supportsMultimodal: false,
          probeDetail: `Allocation slot #${i}: unknown executor adapter '${adapterId}'.`,
          availableModels: [],
        });
      }
      const execDef = allExecutors[adapterId]!;
      if (execDef.enabled === false) {
        throw new ResourceDisabledError("executors", adapterId);
      }
      const workerAdapterEntry = config.roles?.workers?.adapters?.find(
        (a) => a.executorId === adapterId,
      );
      if (workerAdapterEntry && workerAdapterEntry.enabled === false) {
        throw new ResourceDisabledError("roles.workers.adapters", adapterId);
      }
      const targetModel = normalizeExecutorModel(
        slotReq.model ??
          workerAdapterEntry?.currentModel ??
          workerAdapterEntry?.model ??
          execDef.currentModel ??
          execDef.model,
      );
      const targetEffort = normalizeExecutorEffort(
        slotReq.effort ??
          workerAdapterEntry?.currentEffort ??
          workerAdapterEntry?.effort ??
          execDef.currentEffort ??
          execDef.effort,
      );
      const runtimeDef: RoleExecutorRuntimeDef = {
        id: adapterId,
        kind: execDef.kind,
        enabled: execDef.enabled,
        binary: execDef.binary,
        currentModel: targetModel ?? execDef.currentModel ?? execDef.model ?? null,
        currentEffort: targetEffort ?? execDef.currentEffort ?? execDef.effort ?? null,
        model: targetModel ?? execDef.currentModel ?? execDef.model,
        effort: targetEffort ?? execDef.currentEffort ?? execDef.effort,
        modelFamily: execDef.modelFamily,
        apiBaseUrl: execDef.apiBaseUrl,
        apiKeyEnv: execDef.apiKeyEnv,
        passEnv: execDef.passEnv,
        extraArgs: execDef.extraArgs,
        tier: execDef.tier,
        maxConcurrency: execDef.maxConcurrency,
      };
      const catalog = await registry.listModels(runtimeDef, {
        probeAgyCatalog: true,
        forceRefresh: true,
        ...options.probeContext,
      });
      const resolvedModelToProbe = targetModel ?? catalog.defaultModel;
      if (!resolvedModelToProbe) {
        return RoleModelSwitchResultSchema.parse({
          ok: false,
          scope: req.scope,
          executorId: adapterId,
          kind: execDef.kind,
          currentModel: "unresolved",
          supportsMultimodal: registry.supportsMultimodal(execDef.kind),
          probeDetail: `Allocation slot #${i} (${adapterId}): no model specified and no default model reported by adapter probe.`,
          availableModels: catalog.models.map((m) => m.id),
        });
      }
      const validation = await registry.validateModel(runtimeDef, resolvedModelToProbe, {
        probeAgyCatalog: true,
        forceRefresh: true,
        ...options.probeContext,
      });
      if (!validation.ok) {
        return RoleModelSwitchResultSchema.parse({
          ok: false,
          scope: req.scope,
          executorId: adapterId,
          kind: execDef.kind,
          currentModel: resolvedModelToProbe,
          supportsMultimodal: validation.supportsMultimodal,
          probeDetail: `Allocation slot #${i} (${adapterId}:${resolvedModelToProbe}) probe failed: ${validation.detail}`,
          availableModels: validation.availableModels,
        });
      }
      const resolvedEffort = normalizeExecutorEffort(targetEffort ?? validation.normalizedEffort);
      if (
        targetEffort &&
        validation.supportedEfforts?.length &&
        !validation.supportedEfforts.includes(targetEffort)
      ) {
        return RoleModelSwitchResultSchema.parse({
          ok: false,
          scope: req.scope,
          executorId: adapterId,
          kind: execDef.kind,
          currentModel: validation.normalizedModel ?? resolvedModelToProbe,
          supportsMultimodal: validation.supportsMultimodal,
          probeDetail: `Allocation slot #${i} (${adapterId}:${resolvedModelToProbe}): effort '${targetEffort}' not in supported efforts [${validation.supportedEfforts.join(", ")}].`,
          availableModels: validation.availableModels,
        });
      }
      const finalModel = validation.normalizedModel ?? resolvedModelToProbe;
      validatedSlots.push({
        slotIndex: i,
        adapterId,
        ...(slotReq.candidateId ? { candidateId: slotReq.candidateId } : {}),
        model: finalModel,
        ...(resolvedEffort ? { effort: resolvedEffort } : {}),
      });
      probeDetails.push(`slot#${i}=${adapterId}:${finalModel}(${resolvedEffort ?? "default"})`);
      if (i === 0) {
        firstExecutorId = adapterId;
        firstKind = execDef.kind;
        firstModel = finalModel;
        firstEffort = resolvedEffort;
        firstAvailableModels = validation.availableModels;
      }
    }

    const updatedAt = new Date().toISOString();
    const nextWorkerLastUsed: WorkerLastUsedSelection = {
      concurrency: validatedSlots.length,
      allocationSet: validatedSlots,
      updatedAt,
    };
    if (!config.roles) {
      config.roles = {
        brain: { enabled: true, entries: config.brains },
        workers: { enabled: config.workers.enabled, notes: config.workers.notes },
      };
    }
    if (!config.roles.workers) {
      config.roles.workers = { enabled: config.workers.enabled, notes: config.workers.notes };
    }
    config.roles.workers.lastUsed = nextWorkerLastUsed;
    // Mirror primary & concurrency onto all registered and configured worker sub-slots cleanly
    const subRoleIds = collectWorkerSlotIds(config.roles.workers.slots, config.workers.slots);
    for (const subRole of subRoleIds) {
      const subSlot = config.roles.workers.slots?.[subRole] ?? config.workers.slots?.[subRole];
      if (!subSlot) continue;
      subSlot.primary = firstExecutorId;
      subSlot.primaryCandidateId = validatedSlots[0]?.candidateId ?? firstExecutorId;
      subSlot.maxConcurrency = validatedSlots.length;
      if (config.roles.workers.slots) config.roles.workers.slots[subRole] = subSlot;
      if (config.workers.slots) config.workers.slots[subRole] = subSlot;
    }

    const saved = saveRootPluginRegistry(options.repoRoot, loaded.configPath, config, {
      target: options.target ?? "local",
    });
    return RoleModelSwitchResultSchema.parse({
      ok: true,
      scope: req.scope,
      executorId: firstExecutorId,
      kind: firstKind,
      currentModel: firstModel,
      ...(firstEffort ? { currentEffort: firstEffort } : {}),
      modelFamily: inferModelFamily(firstModel, firstKind),
      supportsMultimodal: registry.supportsMultimodal(firstKind),
      probeDetail: `Verified and persisted worker allocationSet (${validatedSlots.length} slots): ${probeDetails.join(", ")}`,
      persistedPath: saved.effectiveWritePath,
      availableModels: firstAvailableModels,
      lastUsedUpdated: true,
      allocationSet: validatedSlots,
    });
  }

  let targetExecutorId = req.executorId?.trim();
  let targetCandidateId = req.candidateId?.trim();
  let targetRole = req.role;
  let targetBinding: RegistryRoleBinding | undefined;
  let targetCandidateIndex = -1;

  if (req.scope === "role_candidate" || req.scope === "role_last_used") {
    if (!targetRole) {
      throw new Error(`role is required when scope='${req.scope}'.`);
    }
    targetBinding = getRoleBinding(targetRole);
    if (!targetBinding) {
      throw new Error(`Role slot '${targetRole}' is not configured in registry.`);
    }
    const candidates = targetBinding.candidates ?? [];
    if (targetCandidateId) {
      targetCandidateIndex = candidates.findIndex(
        (c) => (c.candidateId?.trim() || c.executorId) === targetCandidateId,
      );
      if (targetCandidateIndex >= 0) {
        targetExecutorId ??= candidates[targetCandidateIndex]!.executorId;
      }
    }
    if (targetCandidateIndex < 0 && targetExecutorId) {
      targetCandidateIndex = candidates.findIndex((c) => c.executorId === targetExecutorId);
    }
    if (targetCandidateIndex < 0 && !targetExecutorId) {
      targetExecutorId = targetBinding.lastUsed?.adapterId ?? targetBinding.primary;
      targetCandidateIndex = candidates.findIndex(
        (c) =>
          (targetBinding!.primaryCandidateId &&
            (c.candidateId?.trim() || c.executorId) === targetBinding!.primaryCandidateId) ||
          c.executorId === targetExecutorId,
      );
    }
    if (targetCandidateIndex >= 0) {
      const cand = candidates[targetCandidateIndex]!;
      targetCandidateId = cand.candidateId?.trim() || cand.executorId;
      targetExecutorId = cand.executorId;
    }
  } else {
    targetRole = undefined;
    if (!targetExecutorId) {
      throw new Error("executorId is required when scope='executor'.");
    }
  }

  if (!targetExecutorId || !Object.hasOwn(allExecutors, targetExecutorId)) {
    throw new Error(`Unknown executor '${targetExecutorId ?? ""}' in plugin registry.`);
  }
  const execDef = allExecutors[targetExecutorId]!;
  if (execDef.enabled === false) {
    throw new ResourceDisabledError("executors", targetExecutorId);
  }
  const requestedModel = req.model!.trim();

  const runtimeDef: RoleExecutorRuntimeDef = {
    id: targetExecutorId,
    kind: execDef.kind,
    enabled: execDef.enabled,
    binary: execDef.binary,
    currentModel: execDef.currentModel ?? execDef.model ?? null,
    currentEffort: req.effort ?? execDef.currentEffort ?? execDef.effort ?? null,
    model: execDef.currentModel ?? execDef.model,
    effort: req.effort ?? execDef.currentEffort ?? execDef.effort,
    modelFamily: execDef.modelFamily,
    apiBaseUrl: execDef.apiBaseUrl,
    apiKeyEnv: execDef.apiKeyEnv,
    passEnv: execDef.passEnv,
    extraArgs: execDef.extraArgs,
    tier: execDef.tier,
    maxConcurrency: execDef.maxConcurrency,
  };

  const validation = await registry.validateModel(runtimeDef, requestedModel, {
    probeAgyCatalog: true,
    forceRefresh: true,
    ...options.probeContext,
  });

  const previousModel =
    (req.scope === "role_candidate" || req.scope === "role_last_used") &&
    targetCandidateIndex >= 0 &&
    targetBinding?.candidates
      ? (targetBinding.candidates[targetCandidateIndex]!.currentModel ??
        targetBinding.candidates[targetCandidateIndex]!.model ??
        execDef.currentModel ??
        execDef.model ??
        null)
      : (execDef.currentModel ?? execDef.model ?? null);
  const previousEffort =
    (req.scope === "role_candidate" || req.scope === "role_last_used") &&
    targetCandidateIndex >= 0 &&
    targetBinding?.candidates
      ? (targetBinding.candidates[targetCandidateIndex]!.currentEffort ??
        targetBinding.candidates[targetCandidateIndex]!.effort ??
        execDef.currentEffort ??
        execDef.effort ??
        null)
      : (execDef.currentEffort ?? execDef.effort ?? null);

  if (!validation.ok) {
    return RoleModelSwitchResultSchema.parse({
      ok: false,
      scope: req.scope,
      ...(targetRole ? { role: targetRole } : {}),
      ...(targetCandidateId ? { candidateId: targetCandidateId } : {}),
      executorId: targetExecutorId,
      kind: execDef.kind,
      previousModel,
      currentModel: previousModel ?? requestedModel,
      previousEffort,
      currentEffort: previousEffort,
      modelFamily: inferModelFamily(previousModel ?? undefined, execDef.kind),
      supportsMultimodal: validation.supportsMultimodal,
      probeDetail: validation.detail,
      availableModels: validation.availableModels,
    });
  }

  if (
    req.effort &&
    validation.supportedEfforts?.length &&
    !validation.supportedEfforts.includes(req.effort)
  ) {
    return RoleModelSwitchResultSchema.parse({
      ok: false,
      scope: req.scope,
      ...(targetRole ? { role: targetRole } : {}),
      ...(targetCandidateId ? { candidateId: targetCandidateId } : {}),
      executorId: targetExecutorId,
      kind: execDef.kind,
      previousModel,
      currentModel: previousModel ?? requestedModel,
      previousEffort,
      currentEffort: previousEffort,
      modelFamily: inferModelFamily(previousModel ?? undefined, execDef.kind),
      supportsMultimodal: validation.supportsMultimodal,
      probeDetail: `Effort '${req.effort}' is not supported for '${targetExecutorId}:${validation.normalizedModel ?? requestedModel}' (supported: ${validation.supportedEfforts.join(", ")}).`,
      availableModels: validation.availableModels,
    });
  }

  if (targetRole === "visual_reviewer" && !validation.supportsMultimodal) {
    return RoleModelSwitchResultSchema.parse({
      ok: false,
      scope: req.scope,
      role: targetRole,
      ...(targetCandidateId ? { candidateId: targetCandidateId } : {}),
      executorId: targetExecutorId,
      kind: execDef.kind,
      previousModel,
      currentModel: previousModel ?? requestedModel,
      previousEffort,
      currentEffort: previousEffort,
      modelFamily: inferModelFamily(previousModel ?? undefined, execDef.kind),
      supportsMultimodal: false,
      probeDetail: `Refused switching visual_reviewer to non-multimodal executor/model '${targetExecutorId}:${requestedModel}'.`,
      availableModels: validation.availableModels,
    });
  }

  const nextModel = validation.normalizedModel ?? requestedModel;
  const nextEffort = normalizeExecutorEffort(req.effort ?? validation.normalizedEffort);
  const nextFamily = validation.modelFamily ?? inferModelFamily(nextModel, execDef.kind);
  let lastUsedUpdated = false;

  if (req.scope === "executor") {
    execDef.currentModel = nextModel;
    execDef.model = nextModel;
    if (nextEffort) {
      execDef.currentEffort = nextEffort;
      execDef.effort = nextEffort;
    }
    if (nextFamily) execDef.modelFamily = nextFamily;
    config.workers.executors[targetExecutorId] = { ...execDef };
    if (config.executors) config.executors[targetExecutorId] = { ...execDef };
  } else if (targetBinding) {
    if (!targetBinding.candidates) targetBinding.candidates = [];
    if (targetCandidateIndex >= 0) {
      const cand = targetBinding.candidates[targetCandidateIndex]!;
      cand.currentModel = nextModel;
      cand.model = nextModel;
      if (nextEffort) {
        cand.currentEffort = nextEffort;
        cand.effort = nextEffort;
      }
      if (!cand.candidateId && targetCandidateId) {
        cand.candidateId = targetCandidateId;
      }
    } else {
      const newCid = targetCandidateId ?? targetExecutorId;
      targetBinding.candidates.push({
        candidateId: newCid,
        executorId: targetExecutorId,
        enabled: true,
        currentModel: nextModel,
        model: nextModel,
        ...(nextEffort ? { currentEffort: nextEffort, effort: nextEffort } : {}),
        priority: 100,
      });
      targetCandidateId = newCid;
    }
    if (targetBinding.adapters) {
      targetBinding.adapters = structuredClone(targetBinding.candidates);
    }
    const isActiveSelection =
      req.scope === "role_last_used" ||
      req.setAsLastUsed === true ||
      (req.setAsLastUsed !== false &&
        (targetBinding.lastUsed?.adapterId === targetExecutorId ||
          targetBinding.primary === targetExecutorId));
    if (isActiveSelection) {
      targetBinding.primary = targetExecutorId;
      targetBinding.primaryCandidateId = targetCandidateId ?? targetExecutorId;
      targetBinding.lastUsed = {
        adapterId: targetExecutorId,
        ...(targetCandidateId ? { candidateId: targetCandidateId } : {}),
        model: nextModel,
        ...(nextEffort ? { effort: nextEffort } : {}),
        updatedAt: new Date().toISOString(),
      };
      lastUsedUpdated = true;
    }
    // Mirror back onto both top-level roles and legacy workers.slots before saving
    if (targetRole === "director") {
      if (config.roles) config.roles.director = targetBinding;
      if (config.workers.slots) config.workers.slots.director = targetBinding;
    } else if (targetRole === "visual_reviewer") {
      if (config.roles) config.roles.visualReviewer = targetBinding;
      if (config.workers.slots) config.workers.slots.visual_reviewer = targetBinding;
    } else if (targetRole) {
      if (config.roles?.workers?.slots) config.roles.workers.slots[targetRole] = targetBinding;
      if (config.workers.slots) config.workers.slots[targetRole] = targetBinding;
    }
  }

  const saved = saveRootPluginRegistry(options.repoRoot, loaded.configPath, config, {
    target: options.target ?? "local",
  });

  return RoleModelSwitchResultSchema.parse({
    ok: true,
    scope: req.scope,
    ...(targetRole ? { role: targetRole } : {}),
    ...(targetCandidateId ? { candidateId: targetCandidateId } : {}),
    executorId: targetExecutorId,
    kind: execDef.kind,
    previousModel,
    currentModel: nextModel,
    previousEffort,
    currentEffort: nextEffort ?? previousEffort,
    modelFamily: nextFamily,
    supportsMultimodal: validation.supportsMultimodal,
    probeDetail: validation.detail,
    persistedPath: saved.effectiveWritePath,
    availableModels: validation.availableModels,
    lastUsedUpdated,
  });
}
