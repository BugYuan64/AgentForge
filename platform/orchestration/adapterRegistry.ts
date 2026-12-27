import {
  type AdapterEnvironmentProbe,
  type AdapterProbeOptions,
  type CapabilityDeclaration,
  CapabilityNameSchema,
  type CreationProject,
  type DomainAdapter,
  type PlanTaskRecord,
  ResourceClaimKeySchema,
} from "../contracts/index.js";
import { workspaceClaimKey } from "../core/workspaceRegistry.js";

export class AdapterRegistry {
  private readonly adapters = new Map<
    string,
    { adapter: DomainAdapter; capabilities: CapabilityDeclaration[] }
  >();

  register(adapter: DomainAdapter): void {
    const capabilities = adapter.capabilities().map((declaration) => ({
      ...declaration,
      capability: CapabilityNameSchema.parse(declaration.capability),
    }));
    this.adapters.set(adapter.id, { adapter, capabilities });
  }

  get(adapterId: string): DomainAdapter | undefined {
    return this.adapters.get(adapterId)?.adapter;
  }

  listAdapters(): DomainAdapter[] {
    return Array.from(this.adapters.values(), ({ adapter }) => adapter);
  }

  listCapabilities(): CapabilityDeclaration[] {
    return Array.from(this.adapters.values()).flatMap(({ capabilities }) => capabilities);
  }

  resolveForTask(
    task: Pick<PlanTaskRecord, "capability" | "workspaceKind" | "executorPolicy">,
  ): DomainAdapter | undefined {
    const declaresCapability = (capabilities: CapabilityDeclaration[]) =>
      capabilities.some(({ capability }) => capability === task.capability);
    const { adapterId } = task.executorPolicy;
    if (adapterId !== undefined) {
      const entry = this.adapters.get(adapterId);
      return entry && declaresCapability(entry.capabilities) ? entry.adapter : undefined;
    }

    let fallback: DomainAdapter | undefined;
    for (const { adapter, capabilities } of this.adapters.values()) {
      if (!declaresCapability(capabilities)) continue;
      if (adapter.workspaceKind === task.workspaceKind) return adapter;
      fallback ??= adapter;
    }
    return fallback;
  }

  deriveRequiredWriteClaims(
    project: CreationProject,
    task: PlanTaskRecord,
    adapter?: DomainAdapter,
  ): string[] {
    const targetAdapter = adapter ?? this.resolveForTask(task);
    const claims = new Set(targetAdapter?.resolveRequiredWriteClaims?.(project, task) ?? []);
    const registered = targetAdapter && this.adapters.get(targetAdapter.id);
    const declarations =
      registered && registered.adapter === targetAdapter
        ? registered.capabilities
        : targetAdapter?.capabilities();
    const declaration = declarations?.find(({ capability }) => capability === task.capability);
    const workspaceId =
      task.workspaceId ??
      project.workspaceRefs.find(({ kind }) => kind === task.workspaceKind)?.workspaceId ??
      project.id;

    if (
      declaration?.mutatesWorkspace ||
      (task.executorPolicy.mode === "worker" && task.workspaceKind !== "custom")
    ) {
      claims.add(workspaceClaimKey(project.id, task.workspaceKind, workspaceId));
    }

    const placeholders: Record<string, unknown> = {
      projectId: project.id,
      workspaceId,
      shotId: task.parameters.shotId,
      scene: task.parameters.scene,
    };
    for (const template of declaration?.requiredWriteClaims ?? []) {
      const claim = template.replace(
        /\{\{(projectId|workspaceId|shotId|scene)\}\}/g,
        (token, key: string) => {
          const value = placeholders[key];
          return typeof value === "string" && value.length > 0 ? value : token;
        },
      );
      claims.add(claim);
    }

    return [...claims].sort().map((claim) => ResourceClaimKeySchema.parse(claim));
  }

  getCheckScope(checkerId: string, adapter?: DomainAdapter): "artifact" | "workspace" {
    return (
      adapter?.getCheckScope?.(checkerId) ??
      (/\.(workspace_lint|headless_check|visual_capture|verify_qc)$/.test(checkerId)
        ? "workspace"
        : "artifact")
    );
  }

  probeAll(options?: AdapterProbeOptions): AdapterEnvironmentProbe[] {
    return Array.from(this.adapters.values(), ({ adapter, capabilities }) => {
      try {
        return adapter.probe(options);
      } catch (error) {
        return {
          adapterId: adapter.id,
          workspaceKind: adapter.workspaceKind,
          available: false,
          tools: [],
          capabilities,
          notes: error instanceof Error ? error.message : String(error),
        };
      }
    });
  }
}
