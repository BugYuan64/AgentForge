import {
  allDomainTools,
  DOMAIN_TOOL_POOLS,
  type DomainToolPoolKey,
  domainPoolForTool,
  type PendingEnableApproval,
  type PluginRegistryConfig,
  RESOURCE_POOLS,
  type RegistryExecutorDefinition,
  type RolesPluginSection,
  type ToolchainPlugin,
} from "../contracts/pluginRegistry.js";
import {
  legacyMcpCategory,
  migratePluginRegistryV2ToV3,
  PluginRegistryError,
  type PluginRegistryPatch,
  prefersTopLevelRoles,
  upgradeLegacySkillPath,
  type ValidateRegistryKernelOptions,
  validatePluginRegistryConfig,
} from "./registryValidation.js";

export function applyRolesOverlayToWorkers(
  workersRaw: unknown,
  rolesRaw: unknown,
  legacyOverride?: Partial<PluginRegistryConfig["workers"]>,
): Record<string, unknown> {
  const workers =
    workersRaw && typeof workersRaw === "object" && !Array.isArray(workersRaw)
      ? { ...(workersRaw as Record<string, unknown>) }
      : {};
  if (!rolesRaw || typeof rolesRaw !== "object" || Array.isArray(rolesRaw)) {
    return workers;
  }
  const roles = rolesRaw as Record<string, unknown>;
  const existingSlots =
    workers.slots && typeof workers.slots === "object" && !Array.isArray(workers.slots)
      ? { ...(workers.slots as Record<string, unknown>) }
      : {};
  if (roles.director !== undefined && legacyOverride?.slots?.director === undefined) {
    existingSlots.director = roles.director;
  }
  if (roles.visualReviewer !== undefined && legacyOverride?.slots?.visual_reviewer === undefined) {
    existingSlots.visual_reviewer = roles.visualReviewer;
  }
  const roleWorkers =
    roles.workers && typeof roles.workers === "object" && !Array.isArray(roles.workers)
      ? (roles.workers as Record<string, unknown>)
      : undefined;
  if (roleWorkers) {
    if (typeof roleWorkers.enabled === "boolean" && legacyOverride?.enabled === undefined) {
      workers.enabled = roleWorkers.enabled;
    }
    if (typeof roleWorkers.notes === "string" && legacyOverride?.notes === undefined) {
      workers.notes = roleWorkers.notes;
    }
    if (
      roleWorkers.slots &&
      typeof roleWorkers.slots === "object" &&
      !Array.isArray(roleWorkers.slots)
    ) {
      for (const [k, v] of Object.entries(roleWorkers.slots as Record<string, unknown>)) {
        if (legacyOverride?.slots?.[k] === undefined) existingSlots[k] = v;
      }
    }
  }
  if (existingSlots.director !== undefined && existingSlots.visual_reviewer !== undefined) {
    workers.slots = existingSlots;
  }
  return workers;
}

type RegistryEntry = Record<string, unknown> & { id: string };

export function mergeArrayById(
  base: readonly { id: string }[],
  override: unknown,
): Record<string, unknown>[] {
  if (!Array.isArray(override)) return base.map((item) => ({ ...item }));
  const result = base.map((item) => ({ ...item }) as Record<string, unknown>);
  for (const rawEntry of override) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const id = typeof entry.id === "string" ? entry.id : undefined;
    if (!id) continue;
    const existingIndex = result.findIndex((item) => item.id === id);
    if (entry.$remove === true) {
      if (existingIndex >= 0) result.splice(existingIndex, 1);
      continue;
    }
    const { $remove: _ignored, ...cleanEntry } = entry;
    if (existingIndex >= 0) {
      result[existingIndex] = { ...result[existingIndex], ...cleanEntry };
    } else {
      result.push(cleanEntry);
    }
  }
  return result;
}

function overrideEntries(override: unknown): RegistryEntry[] {
  if (!Array.isArray(override)) return [];
  return override.filter(
    (entry): entry is RegistryEntry =>
      entry !== null &&
      typeof entry === "object" &&
      typeof entry.id === "string" &&
      Boolean(entry.id),
  );
}

export function normalizeLegacyOverrides(
  base: PluginRegistryConfig,
  override: Record<string, unknown>,
): void {
  const mcpOverrides = new Map(overrideEntries(override.mcps).map((entry) => [entry.id, entry]));
  const referencedMcps = new Set<string>();
  const images = new Map<string, RegistryEntry>();
  for (const provider of [
    ...overrideEntries(override.diffusionProviders),
    ...overrideEntries(override.imageProviders),
  ]) {
    images.set(provider.id, { ...images.get(provider.id), ...provider });
  }
  for (const [id, provider] of images) {
    const { mcpServerId, ...embedded } = provider;
    if (typeof mcpServerId !== "string") continue;
    const linked = mcpOverrides.get(mcpServerId);
    if (!linked) {
      images.set(id, embedded);
      continue;
    }
    const { id: _linkedId, name: _linkedName, $remove, enabled, ...transport } = linked;
    const previous = base.imageProviders.find((entry) => entry.id === id);
    images.set(id, {
      ...embedded,
      ...transport,
      enabled:
        (provider.enabled ?? previous?.enabled ?? true) === true &&
        $remove !== true &&
        (enabled ?? previous?.enabled ?? false) === true,
      transport: transport.transport ?? previous?.transport ?? "stdio",
    });
    referencedMcps.add(mcpServerId);
  }

  const toolsById = new Map(allDomainTools(base).map((tool) => [tool.id, tool]));
  const tools: Record<DomainToolPoolKey, RegistryEntry[]> = {
    modelingTools: [],
    browserCapture: [],
    audioTools: [],
    mediaTools: [],
    gameTools: [],
  };
  const poolById = new Map(
    DOMAIN_TOOL_POOLS.flatMap((pool) => base[pool].map((tool) => [tool.id, pool] as const)),
  );
  for (const tool of overrideEntries(override.tools)) {
    const existing = toolsById.get(tool.id);
    const category = tool.category as ToolchainPlugin["category"] | undefined;
    const pool =
      poolById.get(tool.id) ??
      domainPoolForTool({ id: tool.id, category: category ?? "custom_cli" });
    tools[pool].push(category || !existing ? tool : { category: existing.category, ...tool });
  }
  for (const mcp of mcpOverrides.values()) {
    if (referencedMcps.has(mcp.id)) continue;
    if (mcp.id === "comfy-mcp") {
      const id = base.imageProviders.some((entry) => entry.id === "comfyui-mcp")
        ? "comfyui-mcp"
        : mcp.id;
      const previous = base.imageProviders.find((entry) => entry.id === id);
      const provider = images.get(id);
      const { name, $remove, ...transport } = mcp;
      images.set(id, {
        kind: "mcp_tool",
        mcpToolName: "generate_image",
        transport: previous?.transport ?? "stdio",
        ...(previous || name === undefined ? {} : { name }),
        ...provider,
        ...transport,
        id,
        enabled:
          $remove === true
            ? false
            : provider?.enabled === false
              ? false
              : (mcp.enabled ?? provider?.enabled ?? previous?.enabled ?? false),
        ...(id === mcp.id && $remove === true ? { $remove } : {}),
      });
      continue;
    }
    const existing = toolsById.get(mcp.id);
    const category = existing?.category ?? legacyMcpCategory(mcp.id);
    const pool = poolById.get(mcp.id) ?? domainPoolForTool({ id: mcp.id, category });
    tools[pool].push({
      category,
      transport: existing?.transport ?? "stdio",
      enabled: existing?.enabled ?? false,
      ...mcp,
    });
  }
  for (const pool of DOMAIN_TOOL_POOLS) {
    if (tools[pool].length > 0)
      override[pool] = [...tools[pool], ...overrideEntries(override[pool])];
  }
  if (images.size > 0) override.imageProviders = [...images.values()];
  if (Array.isArray(override.skills)) {
    override.skills = override.skills.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
      const rec = entry as Record<string, unknown>;
      if (typeof rec.path !== "string") return rec;
      const upgraded = upgradeLegacySkillPath(rec.path);
      return upgraded === rec.path ? rec : { ...rec, path: upgraded };
    });
  }
}

function candidateMergeKey(entry: Record<string, unknown>): string | undefined {
  if (typeof entry.candidateId === "string" && entry.candidateId.trim()) {
    return entry.candidateId.trim();
  }
  if (typeof entry.executorId === "string" && entry.executorId.trim()) {
    return entry.executorId.trim();
  }
  return undefined;
}

export function mergeSlotCandidates(base: unknown, override: unknown): unknown {
  if (override === undefined) return base;
  if (!Array.isArray(override)) return override;
  const map = new Map<string, Record<string, unknown>>();
  if (Array.isArray(base)) {
    for (const item of base) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      const key = candidateMergeKey(entry);
      if (key) map.set(key, { ...entry });
    }
  }
  for (const item of override) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    let key = candidateMergeKey(entry);
    if (!key) continue;
    // Allow patching an existing candidate with candidateId by its executorId when unambiguous
    if (
      !map.has(key) &&
      typeof entry.candidateId !== "string" &&
      typeof entry.executorId === "string"
    ) {
      const matchingKeys = [...map.entries()]
        .filter(([, existing]) => existing.executorId === entry.executorId)
        .map(([k]) => k);
      if (matchingKeys.length === 1) key = matchingKeys[0]!;
    }
    if (entry.$remove === true) {
      map.delete(key);
      continue;
    }
    const { $remove: _ignore, ...clean } = entry;
    map.set(key, { ...(map.get(key) ?? {}), ...clean });
  }
  return [...map.values()];
}

function mergeSingleRoleBinding(
  baseSlot: Record<string, unknown> | undefined,
  patchSlot: unknown,
  replace = false,
): unknown {
  if (patchSlot === undefined) return baseSlot;
  if (
    replace ||
    !baseSlot ||
    !patchSlot ||
    typeof patchSlot !== "object" ||
    Array.isArray(patchSlot)
  ) {
    return patchSlot;
  }
  const patchObj = patchSlot as Record<string, unknown>;
  const candidatesExplicitlyChanged =
    patchObj.candidates !== undefined &&
    (patchObj.adapters === undefined ||
      JSON.stringify(patchObj.adapters) === JSON.stringify(baseSlot.adapters));
  const adaptersExplicitlyChanged =
    patchObj.adapters !== undefined &&
    (patchObj.candidates === undefined ||
      JSON.stringify(patchObj.candidates) === JSON.stringify(baseSlot.candidates));
  const mergedCandidates =
    baseSlot.candidates !== undefined || patchObj.candidates !== undefined
      ? mergeSlotCandidates(baseSlot.candidates, patchObj.candidates)
      : undefined;
  const mergedAdapters =
    baseSlot.adapters !== undefined || patchObj.adapters !== undefined
      ? mergeSlotCandidates(baseSlot.adapters ?? baseSlot.candidates, patchObj.adapters)
      : undefined;
  const canonicalList = candidatesExplicitlyChanged
    ? mergedCandidates
    : adaptersExplicitlyChanged
      ? mergedAdapters
      : (mergedCandidates ?? mergedAdapters);
  return {
    ...baseSlot,
    ...patchObj,
    ...(canonicalList !== undefined ? { candidates: canonicalList } : {}),
    ...(baseSlot.adapters !== undefined || patchObj.adapters !== undefined
      ? { adapters: canonicalList }
      : {}),
  };
}

export function mergeExecutorsRecord(
  base: Record<string, RegistryExecutorDefinition>,
  override: unknown,
  replace = false,
): Record<string, unknown> {
  if (!override || typeof override !== "object" || Array.isArray(override)) return base;
  const patchMap = override as Record<string, unknown>;
  if (replace) return patchMap;
  const out: Record<string, unknown> = { ...base };
  for (const [id, def] of Object.entries(patchMap)) {
    if (def && typeof def === "object" && !Array.isArray(def)) {
      if ((def as Record<string, unknown>).$remove === true) {
        delete out[id];
        continue;
      }
      out[id] = { ...(base[id] ?? {}), ...(def as Record<string, unknown>) };
    } else {
      out[id] = def;
    }
  }
  return out;
}

export function mergeRolesSection(
  base: RolesPluginSection | undefined,
  raw: unknown,
  replace = false,
): unknown {
  if (raw === undefined) return base;
  if (replace || !raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const override = raw as Record<string, unknown>;
  const baseObj = base ?? {};
  const baseWorkers = baseObj.workers;
  const patchWorkers =
    override.workers && typeof override.workers === "object" && !Array.isArray(override.workers)
      ? (override.workers as Record<string, unknown>)
      : undefined;
  const mergedWorkerSlots =
    patchWorkers?.slots === undefined
      ? baseWorkers?.slots
      : Object.fromEntries(
          Object.entries({
            ...(baseWorkers?.slots ?? {}),
            ...(patchWorkers.slots as Record<string, unknown>),
          }).map(([role, def]) => [
            role,
            mergeSingleRoleBinding(
              (baseWorkers?.slots as Record<string, Record<string, unknown>> | undefined)?.[role],
              def,
              false,
            ),
          ]),
        );
  const patchBrain =
    override.brain && typeof override.brain === "object" && !Array.isArray(override.brain)
      ? (override.brain as Record<string, unknown>)
      : undefined;
  return {
    ...baseObj,
    ...(patchBrain
      ? {
          brain: {
            ...(baseObj.brain ?? { enabled: true, entries: [] }),
            ...patchBrain,
            ...(patchBrain.entries !== undefined
              ? { entries: mergeArrayById(baseObj.brain?.entries ?? [], patchBrain.entries) }
              : {}),
          },
        }
      : {}),
    ...(override.director !== undefined
      ? {
          director: mergeSingleRoleBinding(
            baseObj.director as Record<string, unknown> | undefined,
            override.director,
            false,
          ),
        }
      : {}),
    ...(override.visualReviewer !== undefined
      ? {
          visualReviewer: mergeSingleRoleBinding(
            baseObj.visualReviewer as Record<string, unknown> | undefined,
            override.visualReviewer,
            false,
          ),
        }
      : {}),
    ...(patchWorkers
      ? {
          workers: {
            ...(baseWorkers ?? { enabled: false }),
            ...patchWorkers,
            ...(baseWorkers?.adapters !== undefined || patchWorkers.adapters !== undefined
              ? {
                  adapters: mergeSlotCandidates(baseWorkers?.adapters, patchWorkers.adapters),
                }
              : {}),
            ...(mergedWorkerSlots ? { slots: mergedWorkerSlots } : {}),
          },
        }
      : {}),
  };
}

export function mergeWorkersSection(
  base: PluginRegistryConfig["workers"],
  raw: unknown,
  replace = false,
): unknown {
  const override = raw as Record<string, unknown> | undefined;
  if (!override) return base;
  const executors = override.executors as Record<string, unknown> | undefined;
  const slots = override.slots as Record<string, unknown> | undefined;
  const mergedSlots =
    slots === undefined
      ? base.slots
      : replace
        ? slots
        : Object.fromEntries(
            Object.entries({ ...(base.slots ?? {}), ...slots }).map(([role, def]) => {
              const baseSlot = (
                base.slots as Record<string, Record<string, unknown>> | undefined
              )?.[role];
              if (
                !Object.hasOwn(slots, role) ||
                !def ||
                typeof def !== "object" ||
                Array.isArray(def) ||
                !baseSlot
              ) {
                return [role, def];
              }
              return [role, mergeSingleRoleBinding(baseSlot, def, false)];
            }),
          );
  return {
    ...base,
    ...override,
    executors:
      executors === undefined
        ? base.executors
        : replace || override.replaceExecutors === true
          ? executors
          : Object.fromEntries(
              Object.entries({ ...base.executors, ...executors }).map(([id, def]) => [
                id,
                Object.hasOwn(executors, id) && def && typeof def === "object"
                  ? { ...base.executors[id], ...def }
                  : def,
              ]),
            ),
    slots: mergedSlots,
  };
}

export function mergePluginRegistryConfigs(
  base: PluginRegistryConfig,
  overrideRaw: unknown,
  options: ValidateRegistryKernelOptions = {},
): PluginRegistryConfig {
  if (!overrideRaw || typeof overrideRaw !== "object" || Array.isArray(overrideRaw)) {
    throw new PluginRegistryError("Local plugin override must be a JSON object.");
  }
  const override = { ...overrideRaw } as Record<string, unknown>;
  if (override.mergeStrategy === "replace") {
    const replacement =
      prefersTopLevelRoles(base.schemaVersion) &&
      (override.schemaVersion === undefined ||
        override.schemaVersion === 2 ||
        override.schemaVersion === 3)
        ? { ...override, schemaVersion: base.schemaVersion }
        : override;
    const replaced = validatePluginRegistryConfig(replacement, options);
    return {
      ...replaced,
      videoProviders:
        !Object.hasOwn(override, "videoProviders") && base.videoProviders.length > 0
          ? base.videoProviders
          : replaced.videoProviders,
    };
  }
  const canonical = migratePluginRegistryV2ToV3(base, options);

  let v2Base = canonical;
  if (base.mcps?.length || base.diffusionProviders?.length || base.tools?.length) {
    const legacyMcps = overrideEntries(override.mcps).filter((entry) =>
      base.mcps?.some((mcp) => mcp.id === entry.id),
    );
    const legacyProviders = overrideEntries(override.diffusionProviders).filter((entry) =>
      base.diffusionProviders?.some((provider) => provider.id === entry.id),
    );
    const mcps = mergeArrayById(
      base.mcps ?? [],
      legacyMcps.map((entry) =>
        entry.$remove === true &&
        base.diffusionProviders?.some((provider) => provider.mcpServerId === entry.id)
          ? { id: entry.id, enabled: false }
          : entry,
      ),
    );
    const diffusionProviders = mergeArrayById(base.diffusionProviders ?? [], legacyProviders);
    v2Base = migratePluginRegistryV2ToV3({ ...base, mcps, diffusionProviders }, options);
    override.mcps = overrideEntries(override.mcps).filter(
      (entry) => !legacyMcps.some((mcp) => mcp.id === entry.id),
    );
    override.diffusionProviders = overrideEntries(override.diffusionProviders).filter(
      (entry) => !legacyProviders.some((provider) => provider.id === entry.id),
    );
  }
  normalizeLegacyOverrides(v2Base, override);
  const pools = Object.fromEntries(
    RESOURCE_POOLS.map((pool) => [pool, mergeArrayById(v2Base[pool], override[pool])]),
  );
  const mergedWorkersBase = mergeWorkersSection(v2Base.workers, override.workers);
  const mergedExecutors =
    override.executors !== undefined
      ? mergeExecutorsRecord(
          v2Base.executors ?? v2Base.workers.executors,
          override.executors,
          false,
        )
      : (mergedWorkersBase as { executors?: unknown }).executors;
  const mergedRoles =
    override.roles !== undefined
      ? mergeRolesSection(v2Base.roles, override.roles, false)
      : override.brains !== undefined
        ? { ...v2Base.roles, brain: { ...v2Base.roles?.brain, entries: pools.brains } }
        : v2Base.roles;
  let mergedWorkers =
    !prefersTopLevelRoles(v2Base.schemaVersion) && override.roles !== undefined
      ? applyRolesOverlayToWorkers(
          mergedWorkersBase,
          mergedRoles,
          override.workers as PluginRegistryPatch["workers"],
        )
      : mergedWorkersBase;
  if (override.executors !== undefined && mergedExecutors !== undefined) {
    mergedWorkers = {
      ...(mergedWorkers as Record<string, unknown>),
      executors: mergedExecutors,
    };
  }
  return validatePluginRegistryConfig(
    {
      ...v2Base,
      ...pools,
      ...(mergedExecutors !== undefined ? { executors: mergedExecutors } : {}),
      ...(mergedRoles !== undefined ? { roles: mergedRoles } : { roles: undefined }),
      workers: mergedWorkers,
    },
    options,
  );
}

export function detectEnableChanges(
  current: PluginRegistryConfig,
  next: PluginRegistryConfig,
): PendingEnableApproval[] {
  const changes: PendingEnableApproval[] = [];
  const compare = (
    category: string,
    id: string,
    previousEnabled: boolean | null,
    requestedEnabled: boolean | null,
  ) => {
    if (
      previousEnabled === requestedEnabled ||
      (previousEnabled === null && requestedEnabled === false)
    )
      return;
    changes.push({
      category,
      id,
      previousEnabled,
      requestedEnabled,
      action:
        requestedEnabled === null
          ? "removed"
          : previousEnabled === null
            ? "added_enabled"
            : "toggled",
    });
  };
  const comparePool = (
    category: string,
    previous: ReadonlyArray<{ id: string; enabled: boolean }>,
    requested: ReadonlyArray<{ id: string; enabled: boolean }>,
  ) => {
    const before = new Map(previous.map(({ id, enabled }) => [id, enabled]));
    const after = new Map(requested.map(({ id, enabled }) => [id, enabled]));
    for (const id of new Set([...before.keys(), ...after.keys()])) {
      compare(category, id, before.get(id) ?? null, after.get(id) ?? null);
    }
  };
  for (const pool of RESOURCE_POOLS) comparePool(pool, current[pool], next[pool]);
  compare("workers", "enabled", current.workers.enabled, next.workers.enabled);
  const executors = (config: PluginRegistryConfig) =>
    Object.entries(config.workers.executors).map(([id, def]) => ({ id, enabled: def.enabled }));
  comparePool("workers.executors", executors(current), executors(next));
  const allRoles = new Set([
    ...Object.keys(current.workers.slots ?? {}),
    ...Object.keys(next.workers.slots ?? {}),
  ]);
  for (const role of allRoles) {
    const prevSlot = (
      current.workers.slots as
        | Record<
            string,
            { enabled?: boolean; candidates?: Array<{ executorId: string; enabled: boolean }> }
          >
        | undefined
    )?.[role];
    const nextSlot = (
      next.workers.slots as
        | Record<
            string,
            { enabled?: boolean; candidates?: Array<{ executorId: string; enabled: boolean }> }
          >
        | undefined
    )?.[role];
    if (prevSlot || nextSlot) {
      compare(
        "workers.slots",
        role,
        prevSlot ? (prevSlot.enabled ?? true) : null,
        nextSlot ? (nextSlot.enabled ?? true) : null,
      );
      const prevCandidates = (prevSlot?.candidates ?? []).map((c) => ({
        id: (c as { candidateId?: string }).candidateId ?? c.executorId,
        enabled: c.enabled,
      }));
      const nextCandidates = (nextSlot?.candidates ?? []).map((c) => ({
        id: (c as { candidateId?: string }).candidateId ?? c.executorId,
        enabled: c.enabled,
      }));
      if (prevCandidates.length > 0 || nextCandidates.length > 0) {
        comparePool(`workers.slots.${role}.candidates`, prevCandidates, nextCandidates);
      }
    }
  }
  const prevWorkerAdapters = (current.roles?.workers?.adapters ?? []).map((c) => ({
    id: c.candidateId ?? c.executorId,
    enabled: c.enabled,
  }));
  const nextWorkerAdapters = (next.roles?.workers?.adapters ?? []).map((c) => ({
    id: c.candidateId ?? c.executorId,
    enabled: c.enabled,
  }));
  if (prevWorkerAdapters.length > 0 || nextWorkerAdapters.length > 0) {
    comparePool("roles.workers.adapters", prevWorkerAdapters, nextWorkerAdapters);
  }
  for (const [roleKey, label] of [
    ["director", "director"],
    ["visualReviewer", "visual_reviewer"],
  ] as const) {
    if (allRoles.has(label)) continue;
    const prevRole = current.roles?.[roleKey];
    const nextRole = next.roles?.[roleKey];
    if (!prevRole && !nextRole) continue;
    compare(
      "roles",
      label,
      prevRole ? (prevRole.enabled ?? true) : null,
      nextRole ? (nextRole.enabled ?? true) : null,
    );
    const prevAdapters = (prevRole?.adapters ?? prevRole?.candidates ?? []).map((c) => ({
      id: c.candidateId ?? c.executorId,
      enabled: c.enabled,
    }));
    const nextAdapters = (nextRole?.adapters ?? nextRole?.candidates ?? []).map((c) => ({
      id: c.candidateId ?? c.executorId,
      enabled: c.enabled,
    }));
    if (prevAdapters.length > 0 || nextAdapters.length > 0) {
      comparePool(`roles.${label}.adapters`, prevAdapters, nextAdapters);
    }
  }
  return changes;
}
