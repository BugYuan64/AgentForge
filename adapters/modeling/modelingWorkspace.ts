import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  type CreationProject,
  type DomainPatchOperation,
  type DomainPatchResult,
  type DomainWorkspaceHandler,
  EntityIdSchema,
} from "../../platform/contracts/index.js";
import {
  atomicWritePlatformFile,
  normalizePlatformRelativePath,
  PlatformPathError,
  resolveContainedPlatformPath,
} from "../../platform/core/paths.js";

const modelSchema = z.object({
  artifactId: EntityIdSchema.optional(),
  relativePath: z.string().transform((value, context) => {
    try {
      if (value.includes(":")) throw new Error("Invalid relative model path");
      return normalizePlatformRelativePath(value);
    } catch (error) {
      context.addIssue({ code: "custom", message: (error as Error).message });
      return z.NEVER;
    }
  }),
  materialId: z.string().min(1).optional(),
  scale: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]).optional(),
  notes: z.string().optional(),
});
const renderSettingsSchema = z.object({
  engine: z.string().min(1),
  samples: z.number().int().positive(),
  hdriId: z.string().min(1).optional(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
const sceneSchema = z.object({
  schemaVersion: z.literal(1),
  workspaceId: EntityIdSchema,
  revision: z.number().int().positive(),
  models: z.record(z.string().min(1), modelSchema),
  renderSettings: renderSettingsSchema,
  updatedAt: z.string(),
});
const patchSchema = z
  .object({
    models: z.record(z.string().min(1), modelSchema.partial().strict()).optional(),
    renderSettings: renderSettingsSchema.partial().strict().optional(),
  })
  .strict();

type Scene = z.infer<typeof sceneSchema>;

export class ModelingDomainWorkspaceHandler implements DomainWorkspaceHandler {
  readonly kind = "modeling" as const;

  constructor(private readonly dataRoot: string) {}

  ensureWorkspace(
    project: CreationProject,
    workspaceId: string,
    metadata: Record<string, unknown> = {},
  ) {
    return this.ensureWorkspaceAtRoot(
      project,
      workspaceId,
      this.workspaceRoot(project, workspaceId),
      metadata,
    );
  }

  ensureWorkspaceAtRoot(
    project: CreationProject,
    workspaceId: string,
    rootAbsolutePath: string,
    metadata: Record<string, unknown> = {},
  ) {
    const rootRelativePath = this.workspaceRelativePath(project, workspaceId);
    const filename = this.scenePath(rootAbsolutePath);
    const existing = this.readScene(filename);
    const scene = existing ?? this.initialScene(workspaceId);
    if (!existing) this.writeScene(filename, scene);
    return { rootRelativePath, revision: scene.revision, metadata };
  }

  getRevision(project: CreationProject, workspaceId: string): number {
    return this.getRevisionAtRoot(project, workspaceId, this.workspaceRoot(project, workspaceId));
  }

  getRevisionAtRoot(
    _project: CreationProject,
    _workspaceId: string,
    rootAbsolutePath: string,
  ): number {
    return this.readScene(this.scenePath(rootAbsolutePath))?.revision ?? 1;
  }

  applyPatch(project: CreationProject, patch: DomainPatchOperation): DomainPatchResult {
    return this.applyPatchAtRoot(project, patch, this.workspaceRoot(project, patch.workspaceId));
  }

  applyPatchAtRoot(
    _project: CreationProject,
    patch: DomainPatchOperation,
    rootAbsolutePath: string,
  ): DomainPatchResult {
    const { baseRevision } = patch;
    const workspaceId = EntityIdSchema.parse(patch.workspaceId);
    const filename = this.scenePath(rootAbsolutePath);
    const scene = this.readScene(filename) ?? this.initialScene(workspaceId);
    const failure = (
      code: "revision_conflict" | "schema_invalid" | "unsupported_patch" | "scope_violation",
      message: string,
    ): DomainPatchResult => ({
      ok: false,
      conflict: {
        code,
        workspaceKind: this.kind,
        workspaceId,
        expectedRevision: baseRevision,
        actualRevision: scene.revision,
        message,
        details: {},
      },
    });
    if (baseRevision !== scene.revision) {
      return failure(
        "revision_conflict",
        `Expected revision ${baseRevision}, found ${scene.revision}`,
      );
    }
    if (patch.workspaceKind !== this.kind) {
      return failure(
        "scope_violation",
        `Expected a modeling workspace patch, received '${patch.workspaceKind}'`,
      );
    }
    if (patch.patchKind !== "modeling_scene_patch") {
      return failure("unsupported_patch", `Unsupported modeling patch '${patch.patchKind}'`);
    }
    const payload = patchSchema.safeParse(patch.payload);
    if (!payload.success) return failure("schema_invalid", payload.error.message);

    const models = new Map(Object.entries(scene.models));
    for (const [id, update] of Object.entries(payload.data.models ?? {})) {
      const model = modelSchema.safeParse({ ...models.get(id), ...update });
      if (!model.success) return failure("schema_invalid", `Model '${id}': ${model.error.message}`);
      models.set(id, model.data);
    }
    const newRevision = scene.revision + 1;
    this.writeScene(filename, {
      ...scene,
      models: Object.fromEntries(models),
      renderSettings: { ...scene.renderSettings, ...payload.data.renderSettings },
      revision: newRevision,
      updatedAt: new Date().toISOString(),
    });
    return {
      ok: true,
      workspaceKind: this.kind,
      workspaceId,
      newRevision,
      changedPaths: ["scene.json"],
      summary: patch.summary,
    };
  }

  private workspaceRelativePath(project: CreationProject, workspaceId: string): string {
    const projectId = EntityIdSchema.parse(project.id);
    const id = EntityIdSchema.parse(workspaceId);
    return `creation-projects/${projectId}/workspaces/modeling/${id}`;
  }

  private workspaceRoot(project: CreationProject, workspaceId: string): string {
    return resolveContainedPlatformPath(
      this.dataRoot,
      this.workspaceRelativePath(project, workspaceId),
    );
  }

  private scenePath(rootAbsolutePath: string): string {
    const root = path.resolve(rootAbsolutePath);
    if (fs.lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new PlatformPathError(`Symlink traversal rejected: ${root}`);
    }
    return resolveContainedPlatformPath(root, "scene.json");
  }

  private initialScene(workspaceId: string): Scene {
    return {
      schemaVersion: 1,
      workspaceId,
      revision: 1,
      models: {},
      renderSettings: { engine: "CYCLES", samples: 32, width: 1920, height: 1080 },
      updatedAt: new Date().toISOString(),
    };
  }

  private readScene(filename: string): Scene | undefined {
    try {
      return sceneSchema.parse(JSON.parse(fs.readFileSync(filename, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private writeScene(filename: string, scene: Scene): void {
    atomicWritePlatformFile(
      path.dirname(filename),
      filename,
      `${JSON.stringify(scene, null, 2)}\n`,
    );
  }
}
