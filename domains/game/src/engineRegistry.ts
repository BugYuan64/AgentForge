import fs from "node:fs";
import { z } from "zod";
import { isToolDisabled, ResourceDisabledError } from "../../../platform/config/runtimeContext.js";
import type {
  AdapterEnvironmentProbe,
  CreationProject,
  DomainAdapter,
  DomainPatchOperation,
  DomainPatchResult,
  DomainWorkspaceHandler,
  GameEngineDescriptor,
  ResourceSet,
  WorkspaceArtifactResolver,
  WorkspaceRef,
} from "../../../platform/contracts/index.js";
import { PlatformPathError, resolveContainedPlatformPath } from "../../../platform/core/paths.js";
import { webH5EngineModule } from "./engines/webH5/webH5EngineModule.js";
import { GameDomainAdapter, type GodotProbeOptions } from "./gameAdapter.js";
import { godot4ResourceSets } from "./gameProviders.js";
import {
  type GameEngineWorkspaceDriver,
  GodotWorkspaceDriver,
  patchConflict,
  resolveExplicitWorkspaceRoot,
  resolveGameWorkspace,
} from "./gameWorkspace.js";

export type { GameEngineWorkspaceDriver };
export { webH5EngineModule };

type PatchOptions = {
  workspaceRootOverride?: string;
  artifactResolver?: WorkspaceArtifactResolver;
};

type AdapterDependencies = {
  repoRoot: string;
  dataRoot: string;
  godotProbeOptions?: GodotProbeOptions;
};

export interface GameEngineModule {
  readonly engineId: string;
  readonly toolId: string;
  readonly name: string;
  readonly adapterId: string;
  readonly skillId: string;
  readonly addonToolIds: readonly string[];
  readonly planTemplateIds: readonly string[];
  readonly notes?: string;
  createAdapter(deps: AdapterDependencies): DomainAdapter;
  createResourceSets(options?: { isEnabled?: (toolId: string) => boolean }): ResourceSet[];
  createWorkspaceDriver(dataRoot: string): GameEngineWorkspaceDriver;
}

export const godot4EngineModule: GameEngineModule = {
  engineId: "godot4",
  toolId: "godot",
  name: "Godot 4.x",
  adapterId: "game-godot",
  skillId: "game-godot-4",
  addonToolIds: ["godot-export-templates"],
  planTemplateIds: [
    "dag-godot-4-playable-slice",
    "dag-godot-4-release-export",
    "dag-cross-domain-3d-to-video-and-game",
  ],
  notes: "Graphical capture requires a graphics session. Export requires matching Godot templates.",
  createAdapter: ({ repoRoot, dataRoot, godotProbeOptions }) =>
    new GameDomainAdapter({ repoRoot, dataRoot, probeOptions: godotProbeOptions }),
  createResourceSets: (options) => godot4ResourceSets(options),
  createWorkspaceDriver: (dataRoot) => new GodotWorkspaceDriver(dataRoot),
};

export function createDefaultGameEngineRegistry(): GameEngineRegistry {
  const registry = new GameEngineRegistry();
  registry.register(godot4EngineModule);
  registry.register(webH5EngineModule);
  return registry;
}

export class GameEngineRegistry {
  private readonly modules = new Map<string, GameEngineModule>();

  register(module: GameEngineModule): GameEngineModule {
    if (this.get(module.engineId)) throw new Error(`Duplicate game engine ID '${module.engineId}'`);
    if (this.getByAdapterId(module.adapterId)) {
      throw new Error(`Duplicate game adapter ID '${module.adapterId}'`);
    }
    this.modules.set(module.engineId, module);
    return module;
  }

  get(engineId: string): GameEngineModule | undefined {
    return this.modules.get(engineId);
  }

  getByToolId(toolId: string): GameEngineModule | undefined {
    return this.list().find((module) => module.toolId === toolId);
  }

  normalizeEngineId(engineOrToolId: string): string {
    return (
      this.get(engineOrToolId)?.engineId ??
      this.getByToolId(engineOrToolId)?.engineId ??
      (engineOrToolId === "godot" ? "godot4" : engineOrToolId)
    );
  }

  getByAdapterId(adapterId: string): GameEngineModule | undefined {
    return this.list().find((module) => module.adapterId === adapterId);
  }

  getByPatchKind(patchKind: string, dataRoot = process.cwd()): GameEngineModule | undefined {
    return this.list().find((module) =>
      module.createWorkspaceDriver(dataRoot).patchKinds.includes(patchKind),
    );
  }

  list(): GameEngineModule[] {
    return [...this.modules.values()];
  }

  listAdapters(deps: AdapterDependencies): DomainAdapter[] {
    return this.list().map((module) => module.createAdapter(deps));
  }

  listResourceSets(options?: { isEnabled?: (toolId: string) => boolean }): ResourceSet[] {
    return this.list().flatMap((module) => module.createResourceSets(options));
  }

  createWorkspaceRouter(
    dataRoot: string,
    options?: { bypassDisabledCheck?: boolean },
  ): GameEngineWorkspaceRouter {
    return new GameEngineWorkspaceRouter(dataRoot, this, options);
  }

  describeEngines(probes: AdapterEnvironmentProbe[] = []): GameEngineDescriptor[] {
    return this.list().map((module) => {
      const probe = probes.find((item) => item.adapterId === module.adapterId);
      const tool = probe?.tools.find((item) => item.toolId === module.toolId);
      const enabled = !isToolDisabled(module.toolId);
      return {
        engineId: module.engineId,
        toolId: module.toolId,
        name: module.name,
        adapterId: module.adapterId,
        skillId: module.skillId,
        enabled,
        available: enabled && (tool?.available ?? probe?.available ?? false),
        resourceSetIds: module.createResourceSets().map((set) => set.id),
        addonToolIds: [...module.addonToolIds],
        planTemplateIds: [...module.planTemplateIds],
        detail: enabled
          ? (tool?.detail ?? probe?.notes ?? "Engine has not been probed").slice(0, 400)
          : `Engine '${module.toolId}' is disabled in plugin registry`,
        notes: module.notes,
      };
    });
  }
}

// Only the routing fields are shared. Each driver validates its own workspace format.
const WorkspaceHeader = z.object({
  engine: z.string().min(1).optional(),
  revision: z.number().int().positive().optional(),
});

function workspaceLock(
  project: CreationProject,
  workspaceId: string,
  root: string,
  registry?: GameEngineRegistry,
) {
  const ref = project.workspaceRefs.find(
    (item) => item.kind === "game" && item.workspaceId === workspaceId,
  );
  const filename = resolveContainedPlatformPath(root, "workspace.json");
  const header = fs.existsSync(filename)
    ? WorkspaceHeader.parse(JSON.parse(fs.readFileSync(filename, "utf8")))
    : undefined;
  const rawEngine = header?.engine ?? ref?.metadata.engine;
  const engine =
    typeof rawEngine === "string"
      ? (registry?.normalizeEngineId(rawEngine) ?? (rawEngine === "godot" ? "godot4" : rawEngine))
      : rawEngine;
  return {
    engine,
    revision: header?.revision ?? ref?.revision ?? 1,
  };
}

export class GameEngineWorkspaceRouter implements DomainWorkspaceHandler {
  readonly workspaceKind = "game" as const;
  readonly kind = this.workspaceKind;

  constructor(
    private readonly dataRoot: string,
    private readonly registry: GameEngineRegistry,
    private readonly options: { bypassDisabledCheck?: boolean } = {},
  ) {}

  private resolveEngine(engine: unknown, project?: CreationProject): GameEngineModule {
    const requested =
      engine ?? project?.metadata?.engine ?? project?.metadata?.gameEngine ?? undefined;
    if (requested === undefined) {
      const modules = this.registry.list();
      if (modules.length === 1) return modules[0]!;
      const enabledModules = modules.filter((m) => !isToolDisabled(m.toolId));
      if (enabledModules.length >= 1) return enabledModules[0]!;
      if (modules.length > 0) return modules[0]!;
      throw new Error("Select a single registered engine for the game workspace");
    }
    const module =
      typeof requested === "string"
        ? (this.registry.get(requested) ??
          this.registry.getByToolId(requested) ??
          (requested === "godot" ? this.registry.get("godot4") : undefined))
        : undefined;
    if (!module) throw new Error(`Unknown game engine '${String(requested)}'`);
    return module;
  }

  private assertEnabled(module: GameEngineModule): void {
    if (!this.options.bypassDisabledCheck && isToolDisabled(module.toolId)) {
      throw new ResourceDisabledError("gameTools", module.toolId);
    }
  }

  ensureWorkspace(
    project: CreationProject,
    workspaceId: string,
    metadata: Record<string, unknown> = {},
  ): WorkspaceRef {
    const root = resolveGameWorkspace(this.dataRoot, project.id, workspaceId);
    return this.ensureWorkspaceAtRoot(project, workspaceId, root, metadata);
  }

  ensureWorkspaceAtRoot(
    project: CreationProject,
    workspaceId: string,
    rootAbsolutePath: string,
    metadata: Record<string, unknown> = {},
  ): WorkspaceRef {
    const root = resolveExplicitWorkspaceRoot(rootAbsolutePath);
    const lock = workspaceLock(project, workspaceId, root, this.registry);
    const module = this.resolveEngine(lock.engine ?? metadata.engine, project);
    const normalizedMetadataEngine =
      typeof metadata.engine === "string"
        ? this.registry.normalizeEngineId(metadata.engine)
        : metadata.engine;
    if (normalizedMetadataEngine !== undefined && normalizedMetadataEngine !== module.engineId) {
      throw new Error(`Game workspace '${workspaceId}' is locked to '${module.engineId}'`);
    }
    this.assertEnabled(module);
    const ref = module
      .createWorkspaceDriver(this.dataRoot)
      .ensureWorkspace(project, workspaceId, root);
    return { ...ref, metadata: { ...metadata, ...ref.metadata, engine: module.engineId } };
  }

  getRevision(project: CreationProject, workspaceId: string): number {
    return this.readRevision(project, workspaceId);
  }

  getRevisionAtRoot(project: CreationProject, workspaceId: string, root: string): number {
    return this.readRevision(project, workspaceId, root);
  }

  readRevision(project: CreationProject, workspaceId: string, rootAbsolutePath?: string): number {
    const root =
      rootAbsolutePath === undefined
        ? resolveGameWorkspace(this.dataRoot, project.id, workspaceId)
        : resolveExplicitWorkspaceRoot(rootAbsolutePath);
    const module = this.resolveEngine(
      workspaceLock(project, workspaceId, root, this.registry).engine,
      project,
    );
    return module.createWorkspaceDriver(this.dataRoot).readRevision(project, workspaceId, root);
  }

  applyPatchAtRoot(
    project: CreationProject,
    operation: DomainPatchOperation,
    root: string,
    artifactResolver?: WorkspaceArtifactResolver,
  ): DomainPatchResult {
    return this.applyPatch(project, operation, { workspaceRootOverride: root, artifactResolver });
  }

  applyPatch(
    project: CreationProject,
    operation: DomainPatchOperation,
    options?: PatchOptions,
  ): DomainPatchResult {
    const { workspaceId, patchKind, payload } = operation;
    try {
      const root =
        options?.workspaceRootOverride === undefined
          ? resolveGameWorkspace(this.dataRoot, project.id, workspaceId)
          : resolveExplicitWorkspaceRoot(options.workspaceRootOverride);
      const lock = workspaceLock(project, workspaceId, root, this.registry);
      const owner = this.registry.getByPatchKind(patchKind, this.dataRoot);
      const engine = lock.engine ?? owner?.engineId;
      const normalizedPayloadEngine =
        typeof payload.engine === "string"
          ? this.registry.normalizeEngineId(payload.engine)
          : payload.engine;
      if (
        operation.workspaceKind !== this.kind ||
        (owner && owner.engineId !== engine) ||
        (normalizedPayloadEngine !== undefined && normalizedPayloadEngine !== engine)
      ) {
        return patchConflict(
          operation,
          lock.revision,
          "scope_violation",
          `Patch does not target game engine '${String(engine)}' for workspace '${workspaceId}'`,
        );
      }
      if (!owner) {
        return patchConflict(
          operation,
          lock.revision,
          "unsupported_patch",
          `Unsupported game patch '${patchKind}'`,
        );
      }
      this.assertEnabled(owner);
      return owner.createWorkspaceDriver(this.dataRoot).applyPatch(project, operation, options);
    } catch (error) {
      if (error instanceof PlatformPathError) {
        return patchConflict(operation, operation.baseRevision, "scope_violation", error.message);
      }
      if (error instanceof z.ZodError || error instanceof SyntaxError) {
        return patchConflict(operation, operation.baseRevision, "schema_invalid", error.message);
      }
      throw error;
    }
  }
}
