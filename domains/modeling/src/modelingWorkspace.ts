import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  type CreationProject,
  type DomainPatchOperation,
  type DomainPatchResult,
  type DomainWorkspaceHandler,
  EntityIdSchema,
  type WorkspaceArtifactResolver,
} from "../../../platform/contracts/index.js";
import { sha256FileStream } from "../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  normalizePlatformRelativePath,
  PlatformPathError,
  resolveContainedPlatformPath,
} from "../../../platform/core/paths.js";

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
const sceneScriptSchema = z.object({
  artifactId: EntityIdSchema.optional(),
  relativePath: z.string().min(1),
  verified: z.boolean().optional(),
  smokePassed: z.boolean().optional(),
  notes: z.string().optional(),
});
const derivedAssetSchema = z.object({
  derivedAssetId: z.string().min(1),
  relativePath: z.string().min(1),
  operation: z.string().min(1),
  derivedFromPath: z.string().optional(),
  sha256: z.string().optional(),
});
const sceneSchema = z.object({
  schemaVersion: z.literal(1),
  workspaceId: EntityIdSchema,
  revision: z.number().int().positive(),
  models: z.record(z.string().min(1), modelSchema),
  scenes: z.record(z.string().min(1), sceneScriptSchema).optional(),
  blends: z.record(z.string().min(1), z.string().min(1)).optional(),
  renders: z.record(z.string().min(1), z.string().min(1)).optional(),
  derivedAssets: z.record(z.string().min(1), derivedAssetSchema).optional(),
  draftApprovals: z
    .record(z.string().min(1), z.enum(["pending", "approved", "rejected"]))
    .optional(),
  latestQcId: z.string().min(1).optional(),
  latestReportId: z.string().min(1).optional(),
  renderSettings: renderSettingsSchema,
  updatedAt: z.string(),
});
const patchSchema = z
  .object({
    models: z
      .record(
        z.string().min(1),
        modelSchema
          .extend({ materialId: modelSchema.shape.materialId.nullable() })
          .partial()
          .strict(),
      )
      .optional(),
    scenes: z.record(z.string().min(1), sceneScriptSchema.partial().strict()).optional(),
    blends: z.record(z.string().min(1), z.string().min(1)).optional(),
    renders: z.record(z.string().min(1), z.string().min(1)).optional(),
    derivedAssets: z.record(z.string().min(1), derivedAssetSchema).optional(),
    draftApprovals: z
      .record(z.string().min(1), z.enum(["pending", "approved", "rejected"]))
      .optional(),
    latestQcId: z.string().min(1).optional(),
    latestReportId: z.string().min(1).optional(),
    renderSettings: renderSettingsSchema.partial().strict().optional(),
    copyModelArtifacts: z
      .array(
        z
          .object({
            artifactId: EntityIdSchema,
            modelKey: z.string().min(1).max(120),
            relativePath: z.string().min(1).max(260),
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();

const artifactCopySchema = z.object({
  id: EntityIdSchema,
  casRelativePath: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().nonnegative(),
  filename: z.string().min(1),
  kind: z.string().min(1),
});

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
    resolveArtifact?: WorkspaceArtifactResolver,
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
      const previous = models.get(id);
      const next = { ...previous, ...update };
      if (update.materialId === null) delete next.materialId;
      if (
        previous &&
        update.relativePath &&
        update.relativePath !== previous.relativePath &&
        !update.artifactId
      ) {
        delete next.artifactId;
      }
      const model = modelSchema.safeParse(next);
      if (!model.success) return failure("schema_invalid", `Model '${id}': ${model.error.message}`);
      models.set(id, model.data);
    }
    const copiedPaths: string[] = [];
    for (const copy of payload.data.copyModelArtifacts ?? []) {
      const model = models.get(copy.modelKey);
      if (!model) {
        return failure(
          "schema_invalid",
          `Cannot copy artifact for unknown model '${copy.modelKey}'`,
        );
      }
      const artifact = resolveArtifact?.(copy.artifactId);
      const parsedArtifact = artifactCopySchema.safeParse(artifact);
      if (!parsedArtifact.success) {
        return failure(
          "schema_invalid",
          `Artifact '${copy.artifactId}' is not available in the immutable CAS`,
        );
      }
      if (parsedArtifact.data.id !== copy.artifactId || parsedArtifact.data.kind !== "model_3d") {
        return failure("schema_invalid", `Artifact '${copy.artifactId}' must be a model_3d output`);
      }
      if (parsedArtifact.data.sha256 !== copy.sha256) {
        return failure(
          "schema_invalid",
          `Artifact '${copy.artifactId}' SHA-256 does not match the patch binding`,
        );
      }
      if (model.artifactId !== copy.artifactId || model.relativePath !== copy.relativePath) {
        return failure(
          "schema_invalid",
          `Artifact copy for '${copy.modelKey}' must match the scene model binding`,
        );
      }
      if (!/\.(?:glb)$/i.test(copy.relativePath)) {
        return failure("schema_invalid", `Model copy '${copy.relativePath}' must be a GLB file`);
      }
      const source = resolveContainedPlatformPath(
        this.dataRoot,
        parsedArtifact.data.casRelativePath,
      );
      const destination = resolveContainedPlatformPath(rootAbsolutePath, copy.relativePath);
      const actual = sha256FileStream(source);
      if (
        actual.sha256 !== parsedArtifact.data.sha256 ||
        actual.size !== parsedArtifact.data.size
      ) {
        return failure(
          "schema_invalid",
          `Artifact '${copy.artifactId}' failed CAS integrity verification before workspace copy`,
        );
      }
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      try {
        fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const copied = sha256FileStream(destination);
      if (copied.sha256 !== actual.sha256 || copied.size !== actual.size) {
        return failure(
          "revision_conflict",
          `Workspace file at '${copy.relativePath}' differs from its CAS artifact`,
        );
      }
      copiedPaths.push(copy.relativePath);
    }
    const nextScenes = payload.data.scenes
      ? Object.fromEntries(
          Object.entries({ ...(scene.scenes ?? {}), ...payload.data.scenes }).map(([k, v]) => [
            k,
            {
              ...(scene.scenes?.[k] ?? {}),
              ...v,
              relativePath: normalizePlatformRelativePath(
                v.relativePath ?? scene.scenes?.[k]?.relativePath ?? `${k}.py`,
              ),
            },
          ]),
        )
      : scene.scenes;
    const newRevision = scene.revision + 1;
    this.writeScene(filename, {
      ...scene,
      models: Object.fromEntries(models),
      ...(nextScenes ? { scenes: nextScenes } : {}),
      ...(payload.data.blends
        ? { blends: { ...(scene.blends ?? {}), ...payload.data.blends } }
        : {}),
      ...(payload.data.renders
        ? { renders: { ...(scene.renders ?? {}), ...payload.data.renders } }
        : {}),
      ...(payload.data.derivedAssets
        ? { derivedAssets: { ...(scene.derivedAssets ?? {}), ...payload.data.derivedAssets } }
        : {}),
      ...(payload.data.draftApprovals
        ? { draftApprovals: { ...(scene.draftApprovals ?? {}), ...payload.data.draftApprovals } }
        : {}),
      ...(payload.data.latestQcId ? { latestQcId: payload.data.latestQcId } : {}),
      ...(payload.data.latestReportId ? { latestReportId: payload.data.latestReportId } : {}),
      renderSettings: { ...scene.renderSettings, ...payload.data.renderSettings },
      revision: newRevision,
      updatedAt: new Date().toISOString(),
    });
    return {
      ok: true,
      workspaceKind: this.kind,
      workspaceId,
      newRevision,
      changedPaths: ["scene.json", ...copiedPaths],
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
