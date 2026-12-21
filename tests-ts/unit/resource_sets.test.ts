import { describe, expect, it, vi } from "vitest";
import { modelingGenerateResourceSet } from "../../domains/modeling/src/modelingProviders.js";
import type { ResourceSet } from "../../platform/contracts/index.js";
import {
  PlanTaskInputSchema,
  ResourceProviderSchema,
  ResourceSetSchema,
} from "../../platform/contracts/index.js";
import {
  ResourceSelectionError,
  ResourceSetRegistry,
} from "../../platform/orchestration/resourceSetRegistry.js";

const baseProvider = {
  resourceSetId: "modeling.generate_model",
  name: "Provider",
  description: "Provider description",
  outputKinds: ["model_3d"],
};

function set(overrides: Record<string, unknown> = {}): ResourceSet {
  return {
    id: "modeling.generate_model",
    name: "Model generation",
    description: "Test model generation",
    capability: "modeling.generate_glb",
    workspaceKind: "modeling",
    providers: [
      {
        ...baseProvider,
        id: "provider-a",
        adapterId: "adapter-a",
        kind: "adapter",
        optionalTools: [],
        enabled: true,
        notes: "",
        features: ["procedural", "fast"],
        requiredTools: [],
        priority: 100,
        estimatedCost: "low",
      },
      {
        ...baseProvider,
        id: "provider-b",
        adapterId: "adapter-b",
        kind: "adapter",
        optionalTools: [],
        enabled: true,
        notes: "",
        features: ["organic", "scene"],
        requiredTools: ["blender-3d"],
        priority: 120,
        estimatedCost: "high",
      },
    ],
    ...overrides,
  };
}

function adapter(id: string, available = true, workspaceKind: "modeling" | "video" = "modeling") {
  return {
    id,
    workspaceKind,
    probe: () => ({
      adapterId: id,
      workspaceKind,
      available,
      tools: [{ toolId: "blender-3d", available }],
      capabilities: [],
      notes: available ? "ready" : "unavailable",
    }),
    capabilities: () => [
      {
        capability: "modeling.generate_glb",
        adapterId: id,
        workspaceKind,
        description: "Generate",
        outputKinds: ["model_3d"],
      },
    ],
    executeTask: async () => ({ submission: { outputs: [], patches: [] } }),
  };
}

describe("resource sets", () => {
  it("validates provider references and rejects duplicate provider ids", () => {
    expect(ResourceSetSchema.parse(set()).providers).toHaveLength(2);
    const duplicate = set({
      providers: [set().providers[0], set().providers[0]],
    });
    expect(() => ResourceSetSchema.parse(duplicate)).toThrow(/Duplicate provider id/);
    expect(() =>
      ResourceProviderSchema.parse({ ...set().providers[0], resourceSetId: "other" }),
    ).not.toThrow();
    expect(() =>
      ResourceSetSchema.parse({
        ...set(),
        providers: [{ ...set().providers[0], resourceSetId: "other" }],
      }),
    ).toThrow(/must reference resource set/);
  });

  it("selects available providers by requested features, availability, and priority", () => {
    const adapters = new Map<string, any>([
      ["adapter-a", adapter("adapter-a")],
      ["adapter-b", adapter("adapter-b")],
    ]);
    const registry = new ResourceSetRegistry(
      (provider) => (provider.adapterId ? adapters.get(provider.adapterId) : undefined),
      [set()],
    );
    expect(
      registry.resolve({
        capability: "modeling.generate_glb",
        workspaceKind: "modeling",
        request: { requiredFeatures: ["organic"] },
      }).provider.id,
    ).toBe("provider-b");
    expect(
      registry.resolve({
        capability: "modeling.generate_glb",
        workspaceKind: "modeling",
        request: { requestedProviderId: "provider-b", allowFallback: false },
      }).provider.id,
    ).toBe("provider-b");
  });

  it("honors explicit provider and refuses fallback when disabled", () => {
    const adapters = new Map<string, any>([
      ["adapter-a", adapter("adapter-a")],
      ["adapter-b", adapter("adapter-b", false)],
    ]);
    const registry = new ResourceSetRegistry(
      (provider) => (provider.adapterId ? adapters.get(provider.adapterId) : undefined),
      [set()],
    );
    expect(
      registry.resolve({
        capability: "modeling.generate_glb",
        workspaceKind: "modeling",
        request: { requestedProviderId: "provider-a", allowFallback: false },
      }).provider.id,
    ).toBe("provider-a");
    expect(() =>
      registry.resolve({
        capability: "modeling.generate_glb",
        workspaceKind: "modeling",
        request: { requestedProviderId: "provider-b", allowFallback: false },
      }),
    ).toThrow(ResourceSelectionError);
  });

  it("falls back when the requested provider is unavailable and fallback is enabled", () => {
    const adapters = new Map<string, any>([
      ["adapter-a", adapter("adapter-a")],
      ["adapter-b", adapter("adapter-b", false)],
    ]);
    const registry = new ResourceSetRegistry(
      (provider) => (provider.adapterId ? adapters.get(provider.adapterId) : undefined),
      [set()],
    );
    const selected = registry.resolve({
      capability: "modeling.generate_glb",
      workspaceKind: "modeling",
      request: { requestedProviderId: "provider-b", allowFallback: true },
    });
    expect(selected.provider.id).toBe("provider-a");
    expect(selected.decision.reasons.join(" ")).toMatch(/fallback enabled/);
  });

  it("filters by workspace kind and reports unavailable adapters", () => {
    const adapters = new Map<string, any>([
      ["adapter-a", adapter("adapter-a", true, "video")],
      ["adapter-b", adapter("adapter-b", false)],
    ]);
    const registry = new ResourceSetRegistry(
      (provider) => (provider.adapterId ? adapters.get(provider.adapterId) : undefined),
      [set()],
    );
    expect(() =>
      registry.resolve({
        capability: "modeling.generate_glb",
        workspaceKind: "modeling",
      }),
    ).toThrow(ResourceSelectionError);
    expect(
      registry.describe([
        {
          adapterId: "adapter-a",
          workspaceKind: "video",
          available: true,
          tools: [],
          capabilities: [],
          notes: "ready",
        },
      ])[0]?.providers[0],
    ).toMatchObject({ adapterAvailable: true });
  });

  it("exposes modeling providers and backward-compatible plan policies", () => {
    const modelingSet = modelingGenerateResourceSet();
    expect(modelingSet.providers).toHaveLength(3);
    expect(modelingSet.providers.map((provider) => provider.id)).toEqual([
      "builtin-procedural",
      "blender-bpy",
      "sculta-parametric",
    ]);
    expect(modelingSet.providers.map((provider) => provider.features)).toContainEqual(
      expect.arrayContaining(["hard_surface", "parametric"]),
    );
    const task = PlanTaskInputSchema.parse({
      id: "generate",
      title: "Generate",
      objective: "Generate",
      workspaceKind: "modeling",
      capability: "modeling.generate_glb",
      executorPolicy: {
        mode: "adapter",
        resourceSetId: "modeling.generate_model",
        providerId: "blender-bpy",
        requiredFeatures: ["organic"],
        preferredProviders: ["blender-bpy"],
        allowFallback: false,
      },
      outputSpec: { kind: "model_3d" },
    });
    expect(task.executorPolicy).toMatchObject({ providerId: "blender-bpy" });
    expect(
      PlanTaskInputSchema.parse({
        id: "legacy",
        title: "Legacy",
        objective: "Legacy",
        capability: "modeling.generate_glb",
        executorPolicy: { mode: "adapter", adapterId: "modeling" },
        outputSpec: { kind: "model_3d" },
      }).executorPolicy.adapterId,
    ).toBe("modeling");
  });

  it("probes a shared adapter once per request and forwards the union of required tools", () => {
    const shared = adapter("shared");
    const probe = vi.spyOn(shared, "probe");
    const providers = set().providers.map((provider) => ({ ...provider, adapterId: shared.id }));
    const registry = new ResourceSetRegistry(() => shared as any, [set({ providers })]);

    registry.resolve({ capability: "modeling.generate_glb" });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenLastCalledWith({ requiredTools: ["blender-3d"] });
    registry.resolve({ capability: "modeling.generate_glb" });
    expect(probe).toHaveBeenCalledTimes(2);

    registry.describe();
    expect(probe).toHaveBeenCalledTimes(3);
    expect(probe).toHaveBeenLastCalledWith(undefined);
    registry.describe([probe.mock.results[0]!.value]);
    expect(probe).toHaveBeenCalledTimes(3);
  });
});
