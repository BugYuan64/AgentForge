import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { loadRootPluginRegistry } from "../../../../platform/config/index.js";
import {
  type CreationProject,
  type DomainPatchConflict,
  type DomainPatchOperation,
  type DomainPatchResult,
  type DomainWorkspaceHandler,
  Sha256Schema,
} from "../../../../platform/contracts/index.js";
import { atomicWritePlatformFile } from "../../../../platform/core/paths.js";
import {
  AssetRecordSchema,
  CustomShotSchema,
  PluginRegistryConfigSchema,
  ProjectIdSchema,
  type ProjectState,
  ShotIdSchema,
  ShotSchema,
  StoryboardSchema,
  ThemeIdSchema,
  VideoCategorySchema,
} from "../shared/contracts/index.js";
import { sha256File, sha256String, shortId } from "../shared/hash.js";
import { normalizeSafeRelativePath, resolveContainedPath } from "../shared/paths.js";
import { getAllowedCustomShotImports } from "../shared/pluginRegistry.js";
import { RevisionConflictError, VideoWorkspace, withProjectDirLock } from "../shared/workspace.js";
import { validateCustomShotSource, writeCustomShot } from "./customShotSandbox.js";

const propsSchema = z.record(z.string(), z.unknown());
const shotEditSchema = z.object({
  shotId: ShotIdSchema,
  title: z.string().optional(),
  durationInFrames: z.number().optional(),
  props: propsSchema,
});
const assetImportSchema = z.object({
  sourcePath: z.string().min(1),
  assetId: AssetRecordSchema.shape.id.optional(),
  kind: AssetRecordSchema.shape.kind,
  filename: z.string().min(1).optional(),
  durationSec: z.number().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  sampleAspectRatio: z.string().optional(),
  pixFmt: z.string().optional(),
  colorSpace: z.string().optional(),
  colorPrimaries: z.string().optional(),
  colorTransfer: z.string().optional(),
  diffusionProvenance: z.record(z.string(), z.unknown()).optional(),
});

const attachAssetAndUpsertShotSchema = z.object({
  asset: assetImportSchema.extend({
    createdAt: z.string().datetime().optional(),
    sha256: Sha256Schema.optional(),
  }),
  shot: ShotSchema,
});

// The core registration API allows overwrites. Domain imports keep each registered asset immutable.
export function prepareImmutableVideoAsset(
  workspace: VideoWorkspace,
  state: ProjectState | undefined,
  options: z.infer<typeof attachAssetAndUpsertShotSchema.shape.asset>,
) {
  const { sourcePath, assetId, kind, createdAt, sha256: expectedHash } = options;
  const filename = normalizeSafeRelativePath(options.filename ?? path.basename(sourcePath));
  if (filename.split("/").some((part) => /[<>"|?*\x00-\x1f]|[. ]$/.test(part))) {
    throw new Error(`Invalid filename '${filename}'`);
  }
  const relativePath = `assets/${filename}`;
  const comparable = (value: string) =>
    process.platform === "win32" ? value.toLowerCase() : value;
  const matches = state?.assets.filter(
    (asset) => asset.id === assetId || comparable(asset.relativePath) === comparable(relativePath),
  );
  const existing = matches?.[0];
  const buffer = fs.readFileSync(sourcePath);
  const sha256 = sha256String(buffer);
  if (expectedHash !== undefined && sha256 !== expectedHash) {
    throw new Error("Staged asset hash differs from the input artifact");
  }
  if (existing && state) {
    if (
      matches?.length !== 1 ||
      (assetId && existing.id !== assetId) ||
      comparable(existing.relativePath) !== comparable(relativePath) ||
      existing.kind !== kind ||
      sha256 !== existing.sha256 ||
      sha256File(workspace.resolveAssetAbsolutePath(state.id, existing.id)).sha256 !==
        existing.sha256
    ) {
      throw new Error(`Asset '${existing.id}' already exists with a different path or content`);
    }
    return { asset: existing, buffer, reused: true };
  }
  const asset = AssetRecordSchema.parse({
    id: assetId ?? shortId("asset"),
    kind,
    relativePath,
    sha256,
    bytes: buffer.byteLength,
    ...(options.durationSec !== undefined ? { durationSec: options.durationSec } : {}),
    ...(options.width !== undefined ? { width: options.width } : {}),
    ...(options.height !== undefined ? { height: options.height } : {}),
    ...(options.sampleAspectRatio ? { sampleAspectRatio: options.sampleAspectRatio } : {}),
    ...(options.pixFmt ? { pixFmt: options.pixFmt } : {}),
    ...(options.colorSpace ? { colorSpace: options.colorSpace } : {}),
    ...(options.colorPrimaries ? { colorPrimaries: options.colorPrimaries } : {}),
    ...(options.colorTransfer ? { colorTransfer: options.colorTransfer } : {}),
    ...(options.diffusionProvenance ? { diffusionProvenance: options.diffusionProvenance } : {}),
    createdAt: createdAt ?? new Date().toISOString(),
  });
  return { asset, buffer, reused: false };
}

export function importImmutableVideoAsset(
  workspace: VideoWorkspace,
  workspaceId: string,
  options: z.infer<typeof assetImportSchema>,
) {
  const { projectDir } = workspace.getProjectPaths(workspaceId);
  return withProjectDirLock(projectDir, () => {
    const project = workspace.loadProject(workspaceId);
    const { asset, buffer, reused } = prepareImmutableVideoAsset(
      workspace,
      project,
      assetImportSchema.parse(options),
    );
    if (reused) return { project, asset };

    const target = resolveContainedPath(projectDir, asset.relativePath);
    const previous = fs.existsSync(target) ? fs.readFileSync(target) : undefined;
    atomicWritePlatformFile(projectDir, target, buffer);
    try {
      return {
        project: workspace.saveProject({ ...project, assets: [...project.assets, asset] }, true),
        asset,
      };
    } catch (error) {
      if (previous) atomicWritePlatformFile(projectDir, target, previous);
      else fs.rmSync(target, { force: true });
      throw error;
    }
  });
}

export function videoProjectOptions(
  project: CreationProject,
  workspaceId: string,
  metadata: Record<string, unknown> = {},
) {
  const category = VideoCategorySchema.safeParse(metadata.category ?? project.metadata.category);
  const theme = ThemeIdSchema.safeParse(metadata.theme ?? project.metadata.theme);
  return {
    id: ProjectIdSchema.parse(workspaceId),
    name: project.name,
    category: category.success ? category.data : undefined,
    theme: theme.success ? theme.data : undefined,
  };
}

function customShotImports(repoRoot: string): string[] {
  const { config } = loadRootPluginRegistry(repoRoot, {
    configPath: "resources/registry/agentforge.resources.json",
    defaultConfig: () => PluginRegistryConfigSchema.parse({}),
    hydrateContext: false,
  });
  return getAllowedCustomShotImports(config);
}

// Keep the stage on the same filesystem so moving the candidate requires no file copies.
function stageVideoWorkspace(rootAbsolutePath: string, workspaceId: string, initialize = false) {
  const id = ProjectIdSchema.parse(workspaceId);
  const root = path.resolve(rootAbsolutePath);
  const existing = fs.lstatSync(root, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory()) throw new Error(`Expected a workspace at '${root}'`);
  const empty = initialize && !!existing && fs.readdirSync(root).length === 0;
  fs.mkdirSync(path.dirname(root), { recursive: true });
  const stage = fs.mkdtempSync(path.join(path.dirname(root), ".vw-stage-"));
  const workspace = new VideoWorkspace(stage);
  const { projectDir } = workspace.getProjectPaths(id);
  const projectsDir = path.dirname(projectDir);
  const restore = () => {
    if (fs.existsSync(projectDir)) fs.renameSync(projectDir, root);
    else if (empty) fs.mkdirSync(root);
    fs.rmdirSync(projectsDir);
    fs.rmdirSync(stage);
  };

  fs.mkdirSync(projectsDir);
  try {
    if (empty) fs.rmdirSync(root);
    else if (existing) fs.renameSync(root, projectDir);
  } catch (error) {
    fs.rmdirSync(projectsDir);
    fs.rmdirSync(stage);
    throw error;
  }
  return { workspace, restore };
}

export function withCandidateVideoWorkspace<T>(
  rootAbsolutePath: string,
  workspaceId: string,
  run: (workspace: VideoWorkspace) => T,
  initialize = false,
): T {
  const { workspace, restore } = stageVideoWorkspace(rootAbsolutePath, workspaceId, initialize);
  try {
    return run(workspace);
  } finally {
    restore();
  }
}

export class VideoDomainWorkspaceHandler implements DomainWorkspaceHandler {
  readonly kind = "video" as const;

  constructor(
    private readonly videoWorkspace: VideoWorkspace,
    private readonly repoRoot: string,
  ) {}

  ensureWorkspace(
    project: CreationProject,
    workspaceId: string,
    metadata: Record<string, unknown> = {},
  ) {
    const { id, ...options } = videoProjectOptions(project, workspaceId, metadata);
    if (!this.videoWorkspace.projectExists(id)) {
      try {
        this.videoWorkspace.createProject({ id, ...options });
      } catch (error) {
        if (!this.videoWorkspace.projectExists(id)) throw error;
      }
    }
    return {
      rootRelativePath: `projects/${id}`,
      revision: this.videoWorkspace.loadProject(id).revision,
      metadata: { ...metadata, videoProjectId: id },
    };
  }

  getRevision(_project: CreationProject, workspaceId: string): number {
    const id = ProjectIdSchema.parse(workspaceId);
    return this.videoWorkspace.projectExists(id) ? this.videoWorkspace.loadProject(id).revision : 1;
  }

  ensureWorkspaceAtRoot(
    project: CreationProject,
    workspaceId: string,
    rootAbsolutePath: string,
    metadata: Record<string, unknown> = {},
  ) {
    return withCandidateVideoWorkspace(
      rootAbsolutePath,
      workspaceId,
      (workspace) =>
        new VideoDomainWorkspaceHandler(workspace, this.repoRoot).ensureWorkspace(
          project,
          workspaceId,
          metadata,
        ),
      true,
    );
  }

  getRevisionAtRoot(
    project: CreationProject,
    workspaceId: string,
    rootAbsolutePath: string,
  ): number {
    return withCandidateVideoWorkspace(rootAbsolutePath, workspaceId, (workspace) =>
      new VideoDomainWorkspaceHandler(workspace, this.repoRoot).getRevision(project, workspaceId),
    );
  }

  async applyPatchAtRoot(
    project: CreationProject,
    patch: DomainPatchOperation,
    rootAbsolutePath: string,
  ): Promise<DomainPatchResult> {
    const { workspace, restore } = stageVideoWorkspace(rootAbsolutePath, patch.workspaceId);
    try {
      return await new VideoDomainWorkspaceHandler(workspace, this.repoRoot).applyPatch(
        project,
        patch,
      );
    } finally {
      restore();
    }
  }

  async applyPatch(
    project: CreationProject,
    patch: DomainPatchOperation,
  ): Promise<DomainPatchResult> {
    const { workspaceId, baseRevision, patchKind, payload } = patch;
    let actualRevision = 1;
    const conflict = (
      code: DomainPatchConflict["code"],
      message: string,
      details: Record<string, unknown> = {},
    ): DomainPatchResult => ({
      ok: false,
      conflict: {
        code,
        workspaceKind: this.kind,
        workspaceId,
        expectedRevision: baseRevision,
        actualRevision,
        message,
        details,
      },
    });
    const revisionConflict = () =>
      conflict(
        "revision_conflict",
        `Expected video revision ${baseRevision}, found ${actualRevision}`,
      );
    const success = (newRevision: number, summary: string, changedPaths: string[] = []) => ({
      ok: true as const,
      workspaceKind: this.kind,
      workspaceId,
      newRevision,
      changedPaths: ["state.json", ...changedPaths].map(
        (file) => `projects/${workspaceId}/${file}`,
      ),
      summary: patch.summary || summary,
    });

    try {
      if (patch.workspaceKind !== this.kind) {
        return conflict(
          "scope_violation",
          `Cannot apply a '${patch.workspaceKind}' patch to video`,
        );
      }
      const state = this.videoWorkspace.loadProject(workspaceId);
      actualRevision = state.revision;
      if (actualRevision !== baseRevision) return revisionConflict();
      const { storyboard } = state;
      switch (patchKind) {
        case "storyboard_patch": {
          const next = this.videoWorkspace.updateStoryboard(
            workspaceId,
            StoryboardSchema.parse(payload.storyboard),
            baseRevision,
          );
          return success(next.revision, "Updated storyboard", ["storyboard.json"]);
        }
        case "shot_props_patch": {
          const { shotId, props, title, durationInFrames } = shotEditSchema.parse(payload);
          const shot = storyboard.shots.find((entry) => entry.id === shotId);
          if (!shot) return conflict("schema_invalid", `Unknown shot '${shotId}'`);
          const shots = storyboard.shots.map((entry) =>
            entry.id === shotId
              ? {
                  ...entry,
                  title: title ?? entry.title,
                  durationInFrames: durationInFrames ?? entry.durationInFrames,
                  props: { ...entry.props, ...props },
                }
              : entry,
          );
          const next = this.videoWorkspace.updateStoryboard(
            workspaceId,
            { ...storyboard, shots },
            baseRevision,
          );
          return success(next.revision, `Updated shot '${shotId}'`, ["storyboard.json"]);
        }
        case "upsert_shot_patch": {
          const shot = ShotSchema.parse(payload.shot);
          const next = this.videoWorkspace.upsertShot(workspaceId, shot, {
            expectedRevision: baseRevision,
          });
          return success(next.revision, `Upserted shot '${shot.id}'`, ["storyboard.json"]);
        }
        case "custom_shot_patch": {
          const { shotId, tsxCode, title, durationInFrames, props } = shotEditSchema
            .extend({
              props: propsSchema.optional(),
              tsxCode: z.string().min(1),
            })
            .parse(payload);
          const shot = storyboard.shots.find((entry) => entry.id === shotId);
          const presetShot = CustomShotSchema.parse({
            ...shot,
            id: shotId,
            kind: "custom",
            customFile: `shots/${shotId}.tsx`,
            title: title ?? shot?.title ?? shotId,
            durationInFrames: durationInFrames ?? shot?.durationInFrames ?? storyboard.fps * 3,
            props: { ...shot?.props, ...props },
          });
          const allowedImports = customShotImports(this.repoRoot);
          const diagnostics = validateCustomShotSource(tsxCode, { allowedImports });
          if (diagnostics.length > 0) {
            return conflict("schema_invalid", "Custom shot validation failed", { diagnostics });
          }
          const result = await writeCustomShot(this.videoWorkspace, workspaceId, shotId, tsxCode, {
            allowedImports,
            repoRoot: this.repoRoot,
            presetShot,
            expectedRevision: baseRevision,
          });
          if (!result.ok || !result.project || !result.relativePath) {
            actualRevision = this.getRevision(project, workspaceId);
            if (actualRevision !== baseRevision) return revisionConflict();
            return conflict("schema_invalid", "Custom shot validation or write failed", {
              diagnostics: result.diagnostics,
            });
          }
          return success(result.project.revision, `Wrote custom shot '${shotId}'`, [
            "storyboard.json",
            result.relativePath,
          ]);
        }
        case "import_asset_patch": {
          const options = assetImportSchema.parse(payload);
          const result = importImmutableVideoAsset(this.videoWorkspace, workspaceId, {
            ...options,
            sourcePath: path.resolve(this.repoRoot, options.sourcePath),
          });
          const reused = result.project.revision === baseRevision;
          const next = reused
            ? this.videoWorkspace.saveProject(result.project, true)
            : result.project;
          return success(
            next.revision,
            `Imported asset '${result.asset.id}'`,
            reused ? [] : [result.asset.relativePath],
          );
        }
        case "attach_asset_and_upsert_shot_patch": {
          const { asset: options, shot } = attachAssetAndUpsertShotSchema.parse(payload);
          const shots = storyboard.shots.some((entry) => entry.id === shot.id)
            ? storyboard.shots.map((entry) => (entry.id === shot.id ? shot : entry))
            : [...storyboard.shots, shot];
          const nextStoryboard = StoryboardSchema.parse({ ...storyboard, shots });
          const { asset, buffer, reused } = prepareImmutableVideoAsset(this.videoWorkspace, state, {
            ...options,
            sourcePath: path.resolve(this.repoRoot, options.sourcePath),
          });
          let revision: number;
          if (reused) {
            revision = this.videoWorkspace.updateStoryboard(
              workspaceId,
              nextStoryboard,
              baseRevision,
            ).revision;
          } else {
            // Save both records at the same revision. Restore the asset file if saving state fails.
            const { projectDir } = this.videoWorkspace.getProjectPaths(workspaceId);
            const target = resolveContainedPath(projectDir, asset.relativePath);
            const previous = fs.existsSync(target) ? fs.readFileSync(target) : undefined;
            atomicWritePlatformFile(projectDir, target, buffer);
            try {
              revision = this.videoWorkspace.saveProject(
                {
                  ...state,
                  assets: [...state.assets, asset],
                  storyboard: nextStoryboard,
                },
                true,
              ).revision;
            } catch (error) {
              if (previous) atomicWritePlatformFile(projectDir, target, previous);
              else fs.rmSync(target, { force: true });
              throw error;
            }
          }
          return success(revision, `Attached asset '${asset.id}' and upserted shot '${shot.id}'`, [
            "storyboard.json",
            ...(reused ? [] : [asset.relativePath]),
          ]);
        }
        default:
          return conflict("unsupported_patch", `Unsupported video patch '${patchKind}'`);
      }
    } catch (error) {
      if (error instanceof RevisionConflictError) {
        actualRevision = this.getRevision(project, workspaceId);
        return revisionConflict();
      }
      if (error instanceof z.ZodError) {
        return conflict("schema_invalid", "Invalid video patch payload", { issues: error.issues });
      }
      return conflict("schema_invalid", error instanceof Error ? error.message : String(error));
    }
  }
}
