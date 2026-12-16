import {
  type AdapterEnvironmentProbe,
  CapabilityNameSchema,
  type DomainAdapter,
  type ResourceCandidate,
  type ResourceProvider,
  type ResourceSelectionDecision,
  type ResourceSelectionRequest,
  type ResourceSet,
  ResourceSetSchema,
  type WorkspaceKind,
} from "../contracts/index.js";

export class ResourceSelectionError extends Error {
  constructor(
    message: string,
    readonly candidates: ResourceCandidate[] = [],
  ) {
    super(message);
    this.name = "ResourceSelectionError";
  }
}

export type ResourceProviderResolver = (provider: ResourceProvider) => DomainAdapter | undefined;

export interface ResolveResourceSetInput {
  capability: string;
  workspaceKind?: WorkspaceKind;
  request?: Partial<ResourceSelectionRequest>;
  resourceSetId?: string;
  probeSnapshot?: AdapterEnvironmentProbe[];
}

export interface ResolvedResourceProvider {
  provider: ResourceProvider;
  adapter: DomainAdapter;
  decision: ResourceSelectionDecision;
}

const costRank = { low: 0, medium: 1, high: 2 } as const;

function probeFor(
  adapter: DomainAdapter,
  probes?: AdapterEnvironmentProbe[],
): AdapterEnvironmentProbe {
  return (
    probes?.find((probe) => probe.adapterId === adapter.id) ??
    (() => {
      try {
        return adapter.probe();
      } catch (error) {
        return {
          adapterId: adapter.id,
          workspaceKind: adapter.workspaceKind,
          available: false,
          tools: [],
          capabilities: [],
          notes: error instanceof Error ? error.message : String(error),
        };
      }
    })()
  );
}

function normalizeRequest(request?: Partial<ResourceSelectionRequest>): ResourceSelectionRequest {
  return {
    resourceSetId: request?.resourceSetId,
    requestedProviderId: request?.requestedProviderId,
    requiredFeatures: [...new Set(request?.requiredFeatures ?? [])],
    preferredProviders: [...new Set(request?.preferredProviders ?? [])],
    allowFallback: request?.allowFallback ?? true,
  };
}

export class ResourceSetRegistry {
  private readonly sets = new Map<string, ResourceSet>();

  constructor(
    private readonly resolveAdapter: ResourceProviderResolver,
    sets: ResourceSet[] = [],
  ) {
    for (const raw of sets) this.register(raw);
  }

  register(raw: ResourceSet): ResourceSet {
    const set = ResourceSetSchema.parse(raw);
    if (this.sets.has(set.id)) throw new Error(`Resource set '${set.id}' is already registered`);
    this.sets.set(set.id, set);
    return set;
  }

  list(): ResourceSet[] {
    return [...this.sets.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((set) => ({
        ...set,
        providers: set.providers.map((provider) => ({ ...provider })),
      }));
  }

  describe(probes?: AdapterEnvironmentProbe[]) {
    return this.list().map((set) => ({
      ...set,
      providers: set.providers.map((provider) => {
        const adapter = this.resolveAdapter(provider);
        const probe = adapter ? probeFor(adapter, probes) : undefined;
        const toolAvailability = Object.fromEntries(
          provider.requiredTools.map((toolId) => [
            toolId,
            probe?.tools.find((tool) => tool.toolId === toolId)?.available ?? false,
          ]),
        );
        return {
          ...provider,
          adapterAvailable: probe?.available ?? false,
          toolAvailability,
          availabilityDetail:
            probe?.notes ?? (adapter ? "Adapter probe unavailable" : "Adapter not registered"),
        };
      }),
    }));
  }

  resolve(input: ResolveResourceSetInput): ResolvedResourceProvider {
    const request = normalizeRequest(input.request);
    const capability = CapabilityNameSchema.parse(input.capability);
    const requestedSetId = input.resourceSetId ?? request.resourceSetId;
    const sets = requestedSetId
      ? [this.sets.get(requestedSetId)].filter((set): set is ResourceSet => Boolean(set))
      : [...this.sets.values()].filter((set) => set.capability === capability);
    if (requestedSetId && sets.length === 0)
      throw new ResourceSelectionError(`Unknown resource set '${requestedSetId}'`);
    if (sets.length === 0)
      throw new ResourceSelectionError(
        `No resource set is registered for capability '${capability}'`,
      );

    const candidates: Array<{
      provider: ResourceProvider;
      adapter?: DomainAdapter;
      candidate: ResourceCandidate;
      sortKey: [number, number, number, number, string];
    }> = [];

    for (const set of sets) {
      if (set.capability !== capability) continue;
      if (input.workspaceKind && set.workspaceKind && set.workspaceKind !== input.workspaceKind)
        continue;
      for (const provider of set.providers) {
        const adapter = this.resolveAdapter(provider);
        const reasons: string[] = [];
        const missingFeatures = request.requiredFeatures.filter(
          (feature) => !provider.features.includes(feature),
        );
        const probe = adapter ? probeFor(adapter, input.probeSnapshot) : undefined;
        const adaptedCapabilities = adapter?.capabilities() ?? [];
        const declares = adaptedCapabilities.some((item) => item.capability === capability);
        const probeTools = new Map((probe?.tools ?? []).map((tool) => [tool.toolId, tool]));
        const missingTools = provider.requiredTools.filter(
          (tool) => !probeTools.get(tool)?.available,
        );
        const forcedProviderMismatch =
          request.requestedProviderId !== undefined &&
          !request.allowFallback &&
          provider.id !== request.requestedProviderId;
        const featureScore = provider.features.filter((feature) =>
          request.requiredFeatures.includes(feature),
        ).length;
        const eligible =
          provider.enabled &&
          adapter !== undefined &&
          declares &&
          probe?.available === true &&
          (!input.workspaceKind || adapter.workspaceKind === input.workspaceKind) &&
          missingFeatures.length === 0 &&
          missingTools.length === 0 &&
          !forcedProviderMismatch;
        if (!provider.enabled) reasons.push("provider disabled");
        if (!adapter) reasons.push("adapter not registered");
        if (adapter && !declares) reasons.push("adapter does not declare requested capability");
        if (probe && !probe.available) reasons.push(`adapter unavailable: ${probe.notes}`);
        if (input.workspaceKind && adapter && adapter.workspaceKind !== input.workspaceKind)
          reasons.push(
            `workspace kind ${adapter.workspaceKind} does not match ${input.workspaceKind}`,
          );
        if (missingFeatures.length > 0)
          reasons.push(`missing features: ${missingFeatures.join(", ")}`);
        if (missingTools.length > 0) reasons.push(`missing tools: ${missingTools.join(", ")}`);
        if (forcedProviderMismatch)
          reasons.push(`provider differs from required provider '${request.requestedProviderId}'`);
        if (eligible) reasons.push("eligible");

        const preferenceIndex = request.preferredProviders.indexOf(provider.id);
        const requestedPriority =
          request.requestedProviderId === provider.id
            ? 0
            : preferenceIndex >= 0
              ? preferenceIndex + 1
              : Number.MAX_SAFE_INTEGER;
        const sortKey: [number, number, number, number, string] = [
          requestedPriority,
          -featureScore,
          -provider.priority,
          costRank[provider.estimatedCost],
          provider.id,
        ];
        candidates.push({
          provider,
          adapter,
          candidate: {
            providerId: provider.id,
            eligible,
            reasons,
            missingFeatures,
            missingTools,
          },
          sortKey,
        });
      }
    }

    const eligible = candidates
      .filter(({ candidate }) => candidate.eligible)
      .sort((a, b) => {
        for (let index = 0; index < a.sortKey.length; index += 1) {
          if (a.sortKey[index]! < b.sortKey[index]!) return -1;
          if (a.sortKey[index]! > b.sortKey[index]!) return 1;
        }
        return 0;
      });
    eligible.forEach((entry, index) => {
      entry.candidate.rank = index + 1;
      entry.candidate.score = Math.max(
        0,
        1000 + entry.provider.priority - index * 10 - costRank[entry.provider.estimatedCost],
      );
    });

    const chosen = eligible[0];
    if (!chosen?.adapter) {
      const ordered = candidates.map(({ candidate }) => candidate);
      throw new ResourceSelectionError(
        `No eligible provider for capability '${capability}'${
          request.requiredFeatures.length
            ? ` with features [${request.requiredFeatures.join(", ")}]`
            : ""
        }`,
        ordered,
      );
    }
    const decision: ResourceSelectionDecision = {
      resourceSetId: sets.find((set) =>
        set.providers.some((provider) => provider.id === chosen.provider.id),
      )?.id,
      providerId: chosen.provider.id,
      capability,
      requestedProviderId: request.requestedProviderId ?? request.preferredProviders[0],
      reasons: [
        `selected provider '${chosen.provider.id}'`,
        request.requestedProviderId
          ? request.requestedProviderId === chosen.provider.id
            ? `requested provider '${request.requestedProviderId}' is available`
            : `requested provider '${request.requestedProviderId}' unavailable; fallback enabled`
          : "selected from eligible providers",
        `resource set '${sets.find((set) => set.providers.some((provider) => provider.id === chosen.provider.id))?.id ?? "unknown"}'`,
        ...(chosen.provider.features.length
          ? [`features: ${chosen.provider.features.join(", ")}`]
          : []),
        chosen.provider.requiredTools.length
          ? `required tools: ${chosen.provider.requiredTools.join(", ")}`
          : "no external tools required",
        `priority ${chosen.provider.priority}`,
      ],
      candidates: candidates.map(({ candidate }) => candidate),
    };
    return { provider: chosen.provider, adapter: chosen.adapter!, decision };
  }
}

export function resourceSetRegistryFromAdapters(
  adapters: { get(adapterId: string): DomainAdapter | undefined },
  sets: ResourceSet[] = [],
): ResourceSetRegistry {
  return new ResourceSetRegistry(
    (provider) => (provider.adapterId ? adapters.get(provider.adapterId) : undefined),
    sets,
  );
}
