import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  type RoleProvenanceEntry,
  RoleProvenanceEntrySchema,
} from "../../../../platform/contracts/roles.js";
import {
  isPathInsideDir,
  ProjectRootRegistry,
  resolveUserProjectDir,
} from "../../../../platform/core/projectRoots.js";
import {
  ASPECT_DIMENSIONS,
  type AssetRecord,
  AssetRecordSchema,
  type CustomShot,
  ProjectIdSchema,
  type ProjectState,
  ProjectStateSchema,
  type ReferenceArtifact,
  ReferenceArtifactSchema,
  type RenderArtifactRecord,
  RenderArtifactRecordSchema,
  type Shot,
  ShotSchema,
  type Storyboard,
  StoryboardSchema,
  TEMPLATE_PRESETS,
  type VideoCategory,
  VideoCategorySchema,
  type VisualComparisonReport,
  VisualComparisonReportSchema,
  type VisualReviewReport,
  VisualReviewReportSchema,
  validateComponentProps,
} from "./contracts/index.js";
import { computeDirectoryHash, sha256Json, sha256String, shortId } from "./hash.js";
import type { CreateProjectOptions, IVideoWorkspace, ProjectPaths } from "./interfaces.js";
import { normalizeSafeRelativePath, resolveContainedPath } from "./paths.js";

const CONTENT_HASH_IGNORES = [
  "renders",
  "references",
  "comparisons",
  "qc",
  "reports",
  "reviews",
  "prompts",
  "audio-analysis",
  ".cache",
  ".tmp",
  ".state.lock",
  "state.json",
];
export const STARTER_SHOT_SOURCE = `import React from "react";
import { AbsoluteFill } from "remotion";

export default function Shot01(): React.ReactElement {
  return <AbsoluteFill style={{ backgroundColor: "#101014" }} />;
}
`;

export function isStarterShotSource(source: string): boolean {
  const normalize = (s: string) => s.replace(/\r\n/g, "\n").trim();
  return normalize(source) === normalize(STARTER_SHOT_SOURCE);
}

const MAX_EMBEDDED_ASSET_BYTES = 16 * 1024 * 1024;
const EMBEDDED_MIME_TYPES = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".svg", "image/svg+xml"],
  [".ttf", "font/ttf"],
  [".otf", "font/otf"],
  [".woff2", "font/woff2"],
  [".glb", "model/gltf-binary"],
  [".hdr", "application/octet-stream"],
  [".exr", "application/octet-stream"],
  [".json", "application/json"],
]);
const TEMPLATE_ASSET_PROP_KEYS = [
  "assetId",
  "productAssetId",
  "modelAssetId",
  "blueprintAssetId",
  "screenAssetId",
  "backdropAssetId",
  "hdriAssetId",
  "videoAssetId",
] as const;

type FileAssetOptions = Parameters<IVideoWorkspace["registerAssetFromFile"]>[2];
type BufferAssetOptions = Parameters<IVideoWorkspace["writeAssetBuffer"]>[2];

export class RevisionConflictError extends Error {
  constructor(projectId: string, expectedRevision: number, actualRevision: number) {
    super(
      `Revision conflict for project '${projectId}': expected ${expectedRevision}, found ${actualRevision}`,
    );
    this.name = "RevisionConflictError";
  }
}

function checkRevision(project: ProjectState, expectedRevision?: number): void {
  if (expectedRevision !== undefined && project.revision !== expectedRevision) {
    throw new RevisionConflictError(project.id, expectedRevision, project.revision);
  }
}

function resolveTemplatePreset(
  templateId: string | undefined,
  category: VideoCategory = "product_promo",
) {
  const preset = TEMPLATE_PRESETS.find((entry) =>
    templateId === undefined ? entry.category === category : entry.id === templateId,
  );
  if (!preset) {
    throw new Error(
      templateId === undefined
        ? `No template preset for category '${category}'`
        : `Unknown template preset '${templateId}'`,
    );
  }
  return preset;
}

function normalizeFilePath(filename: string): string {
  const relativePath = normalizeSafeRelativePath(filename);
  if (relativePath.split("/").some((part) => /[<>"|?*\x00-\x1f]|[. ]$/.test(part))) {
    throw new Error(`Invalid filename '${filename}'`);
  }
  return relativePath;
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

const PROJECT_LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4));
const HELD_PROJECT_LOCKS = new Set<string>();

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function withProjectDirLock<T>(
  projectDir: string,
  fn: () => T,
  timeoutMs = 15_000,
  staleMs = 30_000,
): T {
  const lockPath = path.resolve(projectDir, ".state.lock");
  if (HELD_PROJECT_LOCKS.has(lockPath)) {
    return fn();
  }
  fs.mkdirSync(projectDir, { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const token = `${process.pid}-${randomUUID()}`;
  let acquired = false;
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, token, acquiredAtMs: Date.now() }),
          "utf8",
        );
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      let stale = false;
      try {
        const stat = fs.statSync(lockPath, { throwIfNoEntry: false });
        if (!stat) continue;
        if (Date.now() - stat.mtimeMs > staleMs) {
          stale = true;
        } else {
          const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
            pid?: number;
            acquiredAtMs?: number;
          };
          if (
            typeof parsed.acquiredAtMs === "number" &&
            Date.now() - parsed.acquiredAtMs > staleMs
          ) {
            stale = true;
          } else if (typeof parsed.pid === "number" && !isPidAlive(parsed.pid)) {
            stale = true;
          }
        }
      } catch {
        const stat = fs.statSync(lockPath, { throwIfNoEntry: false });
        if (stat && Date.now() - stat.mtimeMs > 2_000) stale = true;
      }
      if (stale) {
        fs.rmSync(lockPath, { force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for project lock at '${lockPath}'`);
      }
      Atomics.wait(PROJECT_LOCK_SLEEP, 0, 0, 15 + Math.floor(Math.random() * 20));
    }
  }
  HELD_PROJECT_LOCKS.add(lockPath);
  try {
    return fn();
  } finally {
    HELD_PROJECT_LOCKS.delete(lockPath);
    try {
      const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { token?: string };
      if (parsed.token === token) fs.rmSync(lockPath, { force: true });
    } catch {
      // Lock already cleaned up or reclaimed.
    }
  }
}

function atomicWrite(projectDir: string, target: string, data: string | Buffer): void {
  const tempDir = resolveContainedPath(projectDir, ".tmp");
  fs.mkdirSync(tempDir, { recursive: true });
  const temporary = path.join(tempDir, `${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, data, { flag: "wx" });
    let lastErr: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(temporary, target);
        lastErr = undefined;
        break;
      } catch (err) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
          Atomics.wait(PROJECT_LOCK_SLEEP, 0, 0, 15 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export class VideoWorkspace implements IVideoWorkspace {
  readonly dataRoot: string;
  readonly repoRoot?: string;
  private readonly projectRoots: ProjectRootRegistry;

  constructor(dataRoot: string, options?: { repoRoot?: string }) {
    this.dataRoot = path.resolve(dataRoot);
    this.repoRoot = options?.repoRoot ? path.resolve(options.repoRoot) : undefined;
    this.projectRoots = new ProjectRootRegistry(this.dataRoot);
  }

  getProjectPaths(projectId: string): ProjectPaths {
    const id = ProjectIdSchema.parse(projectId);
    const registeredDir = this.projectRoots.get(id);
    const projectDir = registeredDir ?? resolveContainedPath(this.dataRoot, `projects/${id}`);
    return {
      projectDir,
      stateFile: path.join(projectDir, "state.json"),
      storyboardFile: path.join(projectDir, "storyboard.json"),
      assetsDir: path.join(projectDir, "assets"),
      shotsDir: path.join(projectDir, "shots"),
      rendersDir: path.join(projectDir, "renders"),
      shotRendersDir: path.join(projectDir, "renders", "shots"),
      stillsDir: path.join(projectDir, "renders", "stills"),
      referencesDir: path.join(projectDir, "references"),
      comparisonsDir: path.join(projectDir, "comparisons"),
      qcDir: path.join(projectDir, "qc"),
      reportsDir: path.join(projectDir, "reports"),
      reviewsDir: path.join(projectDir, "reviews"),
    };
  }

  projectExists(projectId: string): boolean {
    const { projectDir } = this.getProjectPaths(projectId);
    const stateFile = resolveContainedPath(projectDir, "state.json");
    return fs.statSync(stateFile, { throwIfNoEntry: false })?.isFile() ?? false;
  }

  createProject(options: CreateProjectOptions): ProjectState {
    const id = ProjectIdSchema.parse(options.id ?? shortId("project"));
    const requestedCategory =
      options.category === undefined ? undefined : VideoCategorySchema.parse(options.category);
    const explicitProjectDir = options.projectDir
      ? resolveUserProjectDir(options.projectDir, { repoRoot: this.repoRoot })
      : undefined;
    const existingRegistered = this.projectRoots.get(id);
    if (existingRegistered && !explicitProjectDir) {
      throw new Error(`Project '${id}' already exists`);
    }
    const projectDir = explicitProjectDir ?? resolveContainedPath(this.dataRoot, `projects/${id}`);
    const existingStateFile = path.join(projectDir, "state.json");
    if (explicitProjectDir) {
      if (fs.existsSync(existingStateFile)) {
        throw new Error(`Project '${id}' already exists at '${projectDir}'`);
      }
      if (existingRegistered && existingRegistered !== explicitProjectDir) {
        throw new Error(`Project '${id}' is already registered at '${existingRegistered}'`);
      }
      if (!isPathInsideDir(explicitProjectDir, this.dataRoot)) {
        this.projectRoots.set(id, explicitProjectDir);
      }
    } else if (fs.existsSync(projectDir)) {
      throw new Error(`Project '${id}' already exists`);
    }
    const paths = this.getProjectPaths(id);

    let storyboard: Storyboard;
    let starterShot: CustomShot | undefined;
    let templateId = options.templateId;
    if (options.storyboard) {
      storyboard = StoryboardSchema.parse(options.storyboard);
    } else {
      const preset =
        options.blankCustom === true
          ? undefined
          : resolveTemplatePreset(templateId, requestedCategory);
      templateId = preset?.id;
      const category = requestedCategory ?? preset?.category ?? "narrative_story";
      const fps = options.fps ?? preset?.fps ?? 30;
      const isNarrativeCategory =
        category === "narrative_story" ||
        category === "cultural_explainer" ||
        category === "cinematic_short";
      if (!preset) {
        starterShot = {
          id: "shot-01",
          kind: "custom",
          customFile: "shots/shot-01.tsx",
          title: options.name,
          durationInFrames: fps * 3,
          transition: "cut",
          beatIntent: "hook",
          props: {},
        };
      }
      storyboard = StoryboardSchema.parse({
        title: options.name,
        category,
        theme: options.theme ?? preset?.theme ?? "obsidian-editorial",
        fps,
        ...ASPECT_DIMENSIONS[options.aspect ?? preset?.aspect ?? "16:9"],
        ...(isNarrativeCategory
          ? { subtitleStyle: { mode: "cinema_clean", fontFamily: "serif" } }
          : {}),
        shots: preset
          ? preset.sampleShots.map((shot) => ({ ...shot, kind: "template" }))
          : [starterShot],
      });
    }

    const now = new Date().toISOString();
    const initialState = ProjectStateSchema.parse({
      id,
      name: options.name,
      category: storyboard.category,
      templateId,
      createdAt: now,
      updatedAt: now,
      revision: 1,
      storyboardHash: sha256Json(storyboard),
      contentHash: sha256String(""),
      status: "draft",
      ...(options.creationMode ? { creationMode: options.creationMode } : {}),
      projectDir: paths.projectDir,
      storyboard,
    });
    fs.mkdirSync(paths.projectDir, { recursive: true });
    const directories = [
      paths.assetsDir,
      paths.shotsDir,
      paths.shotRendersDir,
      paths.stillsDir,
      paths.referencesDir,
      paths.comparisonsDir,
      paths.qcDir,
      paths.reportsDir,
      paths.reviewsDir,
    ];
    for (const directory of directories) {
      fs.mkdirSync(directory, { recursive: true });
    }
    if (!starterShot) return this.saveProject(initialState);

    const relativePath = starterShot.customFile;
    const target = resolveContainedPath(paths.projectDir, relativePath);
    fs.writeFileSync(target, STARTER_SHOT_SOURCE, { flag: "wx" });
    initialState.customShots[starterShot.id] = {
      relativePath,
      sha256: sha256String(STARTER_SHOT_SOURCE),
      updatedAt: now,
    };
    try {
      return this.saveProject(initialState);
    } catch (error) {
      fs.rmSync(target, { force: true });
      throw error;
    }
  }

  loadProject(projectId: string): ProjectState {
    const { projectDir } = this.getProjectPaths(projectId);
    const stateFile = resolveContainedPath(projectDir, "state.json");
    if (!fs.existsSync(stateFile)) {
      throw new Error(`Project '${projectId}' does not exist`);
    }
    const project = ProjectStateSchema.parse(JSON.parse(fs.readFileSync(stateFile, "utf8")));
    if (project.id !== projectId) {
      throw new Error(`Stored project ID '${project.id}' does not match '${projectId}'`);
    }
    return project;
  }

  listProjects(): ProjectState[] {
    const seen = new Set<string>();
    const results: ProjectState[] = [];
    const projectsDir = resolveContainedPath(this.dataRoot, "projects");
    if (fs.existsSync(projectsDir)) {
      for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !ProjectIdSchema.safeParse(entry.name).success) continue;
        if (seen.has(entry.name) || !this.projectExists(entry.name)) continue;
        seen.add(entry.name);
        results.push(this.loadProject(entry.name));
      }
    }
    for (const { projectId } of this.projectRoots.list()) {
      if (seen.has(projectId) || !ProjectIdSchema.safeParse(projectId).success) continue;
      if (!this.projectExists(projectId)) continue;
      seen.add(projectId);
      results.push(this.loadProject(projectId));
    }
    return results.sort(
      (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
    );
  }

  saveProject(state: ProjectState, bumpRevision = false): ProjectState {
    const project = ProjectStateSchema.parse(state);
    const { projectDir } = this.getProjectPaths(project.id);
    return withProjectDirLock(projectDir, () => {
      const storyboardFile = resolveContainedPath(projectDir, "storyboard.json");
      const stateFile = resolveContainedPath(projectDir, "state.json");
      const previousStoryboard = fs.existsSync(storyboardFile)
        ? fs.readFileSync(storyboardFile)
        : undefined;
      const storyboardJson = json(project.storyboard);
      const storyboardChanged = previousStoryboard?.toString("utf8") !== storyboardJson;
      if (storyboardChanged) {
        atomicWrite(projectDir, storyboardFile, storyboardJson);
      }

      try {
        const contentHash = this.computeLiveContentHash(project.id);
        if (bumpRevision) {
          project.revision += 1;
          if (
            contentHash !== project.contentHash &&
            (project.status === "qc_passed" || project.status === "approved")
          ) {
            project.status = "stale";
          }
        }
        project.storyboardHash = sha256Json(project.storyboard);
        project.contentHash = contentHash;
        project.updatedAt = new Date().toISOString();
        atomicWrite(projectDir, stateFile, json(project));
        return project;
      } catch (error) {
        if (storyboardChanged) {
          if (previousStoryboard) {
            atomicWrite(projectDir, storyboardFile, previousStoryboard);
          } else {
            fs.rmSync(storyboardFile, { force: true });
          }
        }
        throw error;
      }
    });
  }

  updateStoryboard(
    projectId: string,
    storyboard: Storyboard,
    expectedRevision?: number,
  ): ProjectState {
    const { projectDir } = this.getProjectPaths(projectId);
    return withProjectDirLock(projectDir, () => {
      const project = this.loadProject(projectId);
      checkRevision(project, expectedRevision);
      project.storyboard = StoryboardSchema.parse(storyboard);
      return this.saveProject(project, true);
    });
  }

  setShotProps(
    projectId: string,
    shotId: string,
    props: Record<string, unknown>,
    expectedRevision?: number,
  ): ProjectState {
    const { projectDir } = this.getProjectPaths(projectId);
    return withProjectDirLock(projectDir, () => {
      const project = this.loadProject(projectId);
      checkRevision(project, expectedRevision);
      const shot = project.storyboard.shots.find((entry) => entry.id === shotId);
      if (shot?.kind !== "template") {
        throw new Error(
          shot ? `Shot '${shotId}' is not a template shot` : `Unknown shot '${shotId}'`,
        );
      }
      const merged = validateComponentProps(shot.componentId, { ...shot.props, ...props });
      if (!merged.ok) {
        throw new Error(`Invalid props for shot '${shotId}': ${merged.issues.join("; ")}`);
      }
      shot.props = merged.data;
      return this.updateStoryboard(projectId, project.storyboard, project.revision);
    });
  }

  upsertShot(
    projectId: string,
    rawShot: Shot,
    options?: { index?: number; expectedRevision?: number },
  ): ProjectState {
    const { projectDir } = this.getProjectPaths(projectId);
    return withProjectDirLock(projectDir, () => {
      const project = this.loadProject(projectId);
      checkRevision(project, options?.expectedRevision);
      const shot = ShotSchema.parse(rawShot);
      const shots = [...project.storyboard.shots];
      const existingIndex = shots.findIndex((entry) => entry.id === shot.id);
      if (existingIndex >= 0) {
        shots[existingIndex] = shot;
      } else if (
        options?.index !== undefined &&
        options.index >= 0 &&
        options.index <= shots.length
      ) {
        shots.splice(options.index, 0, shot);
      } else {
        shots.push(shot);
      }
      return this.updateStoryboard(projectId, { ...project.storyboard, shots }, project.revision);
    });
  }

  deleteShot(projectId: string, shotId: string, expectedRevision?: number): ProjectState {
    const { projectDir } = this.getProjectPaths(projectId);
    return withProjectDirLock(projectDir, () => {
      const project = this.loadProject(projectId);
      checkRevision(project, expectedRevision);
      const shots = project.storyboard.shots.filter((entry) => entry.id !== shotId);
      if (shots.length === project.storyboard.shots.length) {
        throw new Error(`Unknown shot '${shotId}' in project '${projectId}'`);
      }
      if (shots.length === 0) {
        throw new Error("Storyboard must retain at least one shot");
      }
      return this.updateStoryboard(projectId, { ...project.storyboard, shots }, project.revision);
    });
  }

  registerAssetFromFile(
    projectId: string,
    sourcePath: string,
    options: FileAssetOptions,
  ): { project: ProjectState; asset: AssetRecord } {
    const { projectDir } = this.getProjectPaths(projectId);
    return withProjectDirLock(projectDir, () => {
      const explicitFilename = Boolean(options.filename?.trim());
      let filename = options.filename ?? path.basename(sourcePath);
      const project = this.loadProject(projectId);
      const findPathCollision = (rel: string) =>
        project.assets.find((entry) => {
          const existing = normalizeSafeRelativePath(entry.relativePath);
          return process.platform === "win32"
            ? existing.toLowerCase() === rel.toLowerCase()
            : existing === rel;
        });
      let relativePath = `assets/${normalizeFilePath(filename)}`;
      let samePath = findPathCollision(relativePath);
      const id = options.id ?? samePath?.id ?? shortId("asset");
      if (samePath && samePath.id !== id) {
        if (!explicitFilename) {
          const ext = path.extname(filename);
          const safeId = id.replace(/[^a-zA-Z0-9_-]/g, "_");
          filename = `${safeId}${ext}`;
          relativePath = `assets/${normalizeFilePath(filename)}`;
          samePath = findPathCollision(relativePath);
        }
        if (samePath && samePath.id !== id) {
          throw new Error(`Asset path '${relativePath}' is already used by '${samePath.id}'`);
        }
      }
      if (options.linkMode === "hardlink") {
        const resolvedSource = path.resolve(sourcePath);
        const target = resolveContainedPath(projectDir, relativePath);
        const stat = fs.statSync(resolvedSource);
        const buffer = fs.readFileSync(resolvedSource);
        const asset = AssetRecordSchema.parse({
          id,
          kind: options.kind,
          relativePath,
          sha256: sha256String(buffer),
          bytes: stat.size,
          durationSec: options.durationSec,
          width: options.width,
          height: options.height,
          sourceUrl: options.sourceUrl,
          ...((options.origin ?? (options.derivedFromAssetId ? "derived" : undefined))
            ? { origin: options.origin ?? "derived" }
            : {}),
          ...(options.derivedFromAssetId ? { derivedFromAssetId: options.derivedFromAssetId } : {}),
          ...(options.editOperation ? { editOperation: options.editOperation } : {}),
          ...(options.editParams ? { editParams: options.editParams } : {}),
          createdAt: new Date().toISOString(),
        });
        const index = project.assets.findIndex((entry) => entry.id === id);
        if (index === -1) project.assets.push(asset);
        else project.assets[index] = asset;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const sameInode = (() => {
          try {
            const tStat = fs.statSync(target);
            return tStat.dev === stat.dev && tStat.ino === stat.ino && stat.ino !== 0;
          } catch {
            return false;
          }
        })();
        if (!sameInode) {
          const tempTarget = `${target}.${randomUUID()}.tmp`;
          try {
            fs.linkSync(resolvedSource, tempTarget);
            fs.renameSync(tempTarget, target);
          } catch {
            fs.rmSync(tempTarget, { force: true });
            // Fallback to atomic copy across volumes/filesystems.
            atomicWrite(projectDir, target, buffer);
          }
        }
        return { project: this.saveProject(project, true), asset };
      }
      return this.writeAssetBuffer(projectId, fs.readFileSync(sourcePath), {
        ...options,
        id,
        filename,
      });
    });
  }

  writeAssetBuffer(
    projectId: string,
    buffer: Buffer,
    options: BufferAssetOptions,
  ): { project: ProjectState; asset: AssetRecord } {
    const { projectDir } = this.getProjectPaths(projectId);
    return withProjectDirLock(projectDir, () => {
      const relativePath = `assets/${normalizeFilePath(options.filename)}`;
      const project = this.loadProject(projectId);
      const target = resolveContainedPath(projectDir, relativePath);
      const samePath = project.assets.find((entry) => {
        const existing = normalizeSafeRelativePath(entry.relativePath);
        return process.platform === "win32"
          ? existing.toLowerCase() === relativePath.toLowerCase()
          : existing === relativePath;
      });
      const id = options.id ?? samePath?.id ?? shortId("asset");
      if (samePath && samePath.id !== id) {
        throw new Error(`Asset path '${relativePath}' is already used by '${samePath.id}'`);
      }
      const asset = AssetRecordSchema.parse({
        id,
        kind: options.kind,
        relativePath,
        sha256: sha256String(buffer),
        bytes: buffer.byteLength,
        durationSec: options.durationSec,
        width: options.width,
        height: options.height,
        sourceUrl: options.sourceUrl,
        ...((options.origin ?? (options.derivedFromAssetId ? "derived" : undefined))
          ? { origin: options.origin ?? "derived" }
          : {}),
        ...(options.derivedFromAssetId ? { derivedFromAssetId: options.derivedFromAssetId } : {}),
        ...(options.editOperation ? { editOperation: options.editOperation } : {}),
        ...(options.editParams ? { editParams: options.editParams } : {}),
        createdAt: new Date().toISOString(),
      });
      const index = project.assets.findIndex((entry) => entry.id === id);
      if (index === -1) {
        project.assets.push(asset);
      } else {
        project.assets[index] = asset;
      }

      const previous = fs.existsSync(target) ? fs.readFileSync(target) : undefined;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      atomicWrite(projectDir, target, buffer);
      try {
        return { project: this.saveProject(project, true), asset };
      } catch (error) {
        if (previous) {
          atomicWrite(projectDir, target, previous);
        } else {
          fs.rmSync(target, { force: true });
        }
        throw error;
      }
    });
  }

  resolveAssetAbsolutePath(projectId: string, assetId: string): string {
    const asset = this.loadProject(projectId).assets.find((entry) => entry.id === assetId);
    if (!asset) {
      throw new Error(`Unknown asset '${assetId}' in project '${projectId}'`);
    }
    return resolveContainedPath(this.getProjectPaths(projectId).projectDir, asset.relativePath);
  }

  private listShotSourceFiles(projectDir: string): string[] {
    const results: string[] = [];
    const shotsDir = resolveContainedPath(projectDir, "shots");
    const shotsStat = fs.lstatSync(shotsDir, { throwIfNoEntry: false });
    if (!shotsStat?.isDirectory()) {
      return results;
    }
    for (const entry of fs.readdirSync(shotsDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".tsx")) {
        results.push(resolveContainedPath(projectDir, `shots/${entry.name}`));
      }
    }
    const sharedDir = resolveContainedPath(projectDir, "shots/_shared");
    const sharedStat = fs.lstatSync(sharedDir, { throwIfNoEntry: false });
    if (sharedStat?.isDirectory()) {
      for (const entry of fs.readdirSync(sharedDir, { withFileTypes: true })) {
        if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name)) {
          results.push(resolveContainedPath(projectDir, `shots/_shared/${entry.name}`));
        }
      }
    }
    return results;
  }

  listReferencedAssetIds(projectId: string): Set<string> {
    const project = this.loadProject(projectId);
    const referenced = new Set<string>();
    const addRef = (value: unknown): void => {
      if (typeof value === "string" && value.length > 0) {
        referenced.add(value);
      }
    };
    const registeredAssetIds = new Set(project.assets.map((asset) => asset.id));

    addRef(project.storyboard.backgroundAudioAssetId);
    addRef(project.storyboard.lyricsAssetId);
    addRef(project.storyboard.fontAssetId);
    addRef(project.storyboard.sansFontAssetId);
    addRef(project.storyboard.monoFontAssetId);
    for (const track of project.storyboard.musicTracks ?? []) {
      addRef(track.assetId);
    }
    for (const cue of project.storyboard.sfxCues ?? []) {
      addRef(cue.assetId);
    }
    for (const shot of project.storyboard.shots) {
      addRef(shot.audioAssetId);
      addRef(shot.captionAssetId);
      addRef(shot.voiceConfig?.referenceAudioAssetId);
      if (shot.kind === "template") {
        for (const key of TEMPLATE_ASSET_PROP_KEYS) {
          addRef(shot.props[key]);
        }
      } else {
        // Custom shots also bind image pairs, logos and source/destination transition frames.
        for (const [key, value] of Object.entries(shot.props)) {
          if (/assetId$/i.test(key) && typeof value === "string" && registeredAssetIds.has(value)) {
            referenced.add(value);
          }
        }
      }
    }
    for (const reference of project.references) {
      addRef(reference.promotedAssetId);
    }

    const unreferencedRegisteredIds = project.assets
      .map((asset) => asset.id)
      .filter((id) => !referenced.has(id));
    if (unreferencedRegisteredIds.length > 0) {
      const { projectDir } = this.getProjectPaths(projectId);
      for (const filePath of this.listShotSourceFiles(projectDir)) {
        const content = fs.readFileSync(filePath, "utf8");
        for (const assetId of unreferencedRegisteredIds) {
          if (referenced.has(assetId)) {
            continue;
          }
          if (
            content.includes(`"${assetId}"`) ||
            content.includes(`'${assetId}'`) ||
            content.includes(`\`${assetId}\``)
          ) {
            referenced.add(assetId);
          }
        }
      }
    }

    return referenced;
  }

  deleteAsset(
    projectId: string,
    assetId: string,
    options?: { force?: boolean; expectedRevision?: number },
  ): { project: ProjectState; deletedAsset: AssetRecord } {
    const { projectDir } = this.getProjectPaths(projectId);
    return withProjectDirLock(projectDir, () => {
      const project = this.loadProject(projectId);
      checkRevision(project, options?.expectedRevision);
      const index = project.assets.findIndex((entry) => entry.id === assetId);
      if (index === -1) {
        throw new Error(`Unknown asset '${assetId}' in project '${projectId}'`);
      }
      const deletedAsset = project.assets[index]!;
      if (options?.force !== true) {
        const referenced = this.listReferencedAssetIds(projectId);
        if (referenced.has(assetId)) {
          throw new Error(
            `Asset '${assetId}' is still referenced by the storyboard, references, or custom shots. Pass force=true to delete anyway.`,
          );
        }
      }

      const target = resolveContainedPath(projectDir, deletedAsset.relativePath);
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) {
        throw new Error(`Asset path '${deletedAsset.relativePath}' must be a regular file`);
      }

      const stagingPath = stat
        ? resolveContainedPath(projectDir, `.tmp/delete-asset-${randomUUID()}.bak`)
        : undefined;
      if (stagingPath) {
        fs.mkdirSync(path.dirname(stagingPath), { recursive: true });
        fs.renameSync(target, stagingPath);
      }

      project.assets = project.assets.filter((entry) => entry.id !== assetId);
      let saved: ProjectState;
      try {
        saved = this.saveProject(project, true);
      } catch (error) {
        if (stagingPath && fs.existsSync(stagingPath)) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.renameSync(stagingPath, target);
        }
        throw error;
      }
      if (stagingPath) {
        fs.rmSync(stagingPath, { force: true });
      }
      return { project: saved, deletedAsset };
    });
  }

  pruneUnusedAssets(
    projectId: string,
    expectedRevision?: number,
  ): { project: ProjectState; removedAssetIds: string[]; freedBytes: number } {
    const { projectDir } = this.getProjectPaths(projectId);
    return withProjectDirLock(projectDir, () => {
      const project = this.loadProject(projectId);
      checkRevision(project, expectedRevision);
      const referenced = this.listReferencedAssetIds(projectId);
      const unused = project.assets.filter((asset) => !referenced.has(asset.id));
      if (unused.length === 0) {
        return { project, removedAssetIds: [], freedBytes: 0 };
      }

      const planned: Array<{ asset: AssetRecord; target: string; exists: boolean; size: number }> =
        [];
      for (const asset of unused) {
        const target = resolveContainedPath(projectDir, asset.relativePath);
        const stat = fs.lstatSync(target, { throwIfNoEntry: false });
        if (stat && !stat.isFile()) {
          throw new Error(`Asset path '${asset.relativePath}' must be a regular file`);
        }
        planned.push({
          asset,
          target,
          exists: Boolean(stat),
          size: stat ? stat.size : 0,
        });
      }

      const stagingDir = planned.some((item) => item.exists)
        ? resolveContainedPath(projectDir, `.tmp/prune-${randomUUID()}`)
        : undefined;
      const moved: Array<{ target: string; stagedPath: string }> = [];
      const removedAssetIds = planned.map((item) => item.asset.id);
      const removedSet = new Set(removedAssetIds);
      const freedBytes = planned.reduce((sum, item) => sum + item.size, 0);

      let saved: ProjectState;
      try {
        if (stagingDir) {
          fs.mkdirSync(stagingDir, { recursive: true });
          for (let idx = 0; idx < planned.length; idx++) {
            const item = planned[idx]!;
            if (!item.exists) {
              continue;
            }
            const stagedPath = path.join(stagingDir, `${idx}.bak`);
            fs.renameSync(item.target, stagedPath);
            moved.push({ target: item.target, stagedPath });
          }
        }
        project.assets = project.assets.filter((asset) => !removedSet.has(asset.id));
        saved = this.saveProject(project, true);
      } catch (error) {
        for (let idx = moved.length - 1; idx >= 0; idx--) {
          const entry = moved[idx]!;
          if (fs.existsSync(entry.stagedPath)) {
            fs.mkdirSync(path.dirname(entry.target), { recursive: true });
            fs.renameSync(entry.stagedPath, entry.target);
          }
        }
        if (stagingDir) {
          fs.rmSync(stagingDir, { recursive: true, force: true });
        }
        throw error;
      }

      if (stagingDir) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }
      return { project: saved, removedAssetIds, freedBytes };
    });
  }

  recordShotRender(projectId: string, artifact: RenderArtifactRecord): ProjectState {
    const render = RenderArtifactRecordSchema.parse(artifact);
    if (render.kind !== "shot_preview" || !render.shotId) {
      throw new Error("A shot render must be a shot_preview artifact with a shotId");
    }
    const { projectDir } = this.getProjectPaths(projectId);
    return withProjectDirLock(projectDir, () => {
      const project = this.loadProject(projectId);
      project.shotRenders = { ...project.shotRenders, [render.shotId!]: render };
      return this.writeRenderMetadata(project);
    });
  }

  recordShotStill(projectId: string, artifact: RenderArtifactRecord): ProjectState {
    const render = RenderArtifactRecordSchema.parse(artifact);
    if (render.kind !== "shot_still" || !render.shotId) {
      throw new Error("A shot still must be a shot_still artifact with a shotId");
    }
    const { projectDir } = this.getProjectPaths(projectId);
    return withProjectDirLock(projectDir, () => {
      const project = this.loadProject(projectId);
      project.shotStills = { ...project.shotStills, [render.shotId!]: render };
      return this.writeRenderMetadata(project);
    });
  }

  recordFinalRender(projectId: string, artifact: RenderArtifactRecord): ProjectState {
    const render = RenderArtifactRecordSchema.parse(artifact);
    if (render.kind !== "final") {
      throw new Error("A final render must be a final artifact");
    }
    const { projectDir } = this.getProjectPaths(projectId);
    return withProjectDirLock(projectDir, () => {
      const project = this.loadProject(projectId);
      project.latestFinalRender = render;
      return this.writeRenderMetadata(project);
    });
  }

  clearProjectBuildMetadata(
    projectId: string,
    options: {
      clearShotRenders?: boolean;
      clearShotStills?: boolean;
      clearComparisons?: boolean;
    },
  ): ProjectState {
    const { projectDir } = this.getProjectPaths(projectId);
    return withProjectDirLock(projectDir, () => {
      const project = this.loadProject(projectId);
      let dirty = false;
      if (options.clearShotRenders && Object.keys(project.shotRenders).length > 0) {
        project.shotRenders = {};
        dirty = true;
      }
      if (options.clearShotStills && Object.keys(project.shotStills).length > 0) {
        project.shotStills = {};
        dirty = true;
      }
      if (options.clearComparisons && project.comparisons.length > 0) {
        project.comparisons = [];
        dirty = true;
      }
      return dirty ? this.writeRenderMetadata(project) : project;
    });
  }

  recordReference(projectId: string, rawRef: ReferenceArtifact): ProjectState {
    const { projectDir } = this.getProjectPaths(projectId);
    return withProjectDirLock(projectDir, () => {
      const reference = ReferenceArtifactSchema.parse(rawRef);
      const project = this.loadProject(projectId);
      const next = project.references.filter((item) => item.id !== reference.id);
      next.unshift(reference);
      project.references = next;
      return this.writeRenderMetadata(project);
    });
  }

  listReferences(projectId: string, shotId?: string): ReferenceArtifact[] {
    const refs = this.loadProject(projectId).references;
    return shotId ? refs.filter((item) => item.shotId === shotId) : refs;
  }

  recordComparison(projectId: string, rawComparison: VisualComparisonReport): ProjectState {
    const comparison = VisualComparisonReportSchema.parse(rawComparison);
    const { projectDir } = this.getProjectPaths(projectId);
    return withProjectDirLock(projectDir, () => {
      const project = this.loadProject(projectId);
      const next = project.comparisons.filter(
        (item) => item.comparisonId !== comparison.comparisonId,
      );
      next.unshift(comparison);
      project.comparisons = next;
      return this.writeRenderMetadata(project);
    });
  }

  listComparisons(projectId: string, shotId?: string): VisualComparisonReport[] {
    const items = this.loadProject(projectId).comparisons;
    return shotId ? items.filter((item) => item.shotId === shotId) : items;
  }

  recordRoleProvenance(projectId: string, rawEntry: RoleProvenanceEntry): ProjectState {
    const entry = RoleProvenanceEntrySchema.parse(rawEntry);
    const { projectDir } = this.getProjectPaths(projectId);
    return withProjectDirLock(projectDir, () => {
      const project = this.loadProject(projectId);
      const next = [...(project.roleProvenance ?? []), entry];
      project.roleProvenance = next;
      return this.writeRenderMetadata(project);
    });
  }

  listRoleProvenance(projectId: string): RoleProvenanceEntry[] {
    return this.loadProject(projectId).roleProvenance ?? [];
  }

  private writeRenderMetadata(project: ProjectState): ProjectState {
    const { projectDir } = this.getProjectPaths(project.id);
    return withProjectDirLock(projectDir, () => {
      project.updatedAt = new Date().toISOString();
      atomicWrite(projectDir, resolveContainedPath(projectDir, "state.json"), json(project));
      return project;
    });
  }

  saveVisualReview(projectId: string, review: VisualReviewReport): VisualReviewReport {
    const report = VisualReviewReportSchema.parse(review);
    if (report.projectId !== projectId) {
      throw new Error(
        `Visual review belongs to project '${report.projectId}', expected '${projectId}'`,
      );
    }
    const { projectDir, reviewsDir } = this.getProjectPaths(projectId);
    if (!this.projectExists(projectId)) {
      throw new Error(`Project '${projectId}' does not exist`);
    }
    const filename = normalizeFilePath(`${report.reviewId}.json`);
    if (filename.includes("/")) {
      throw new Error(`Invalid visual review ID '${report.reviewId}'`);
    }
    const target = resolveContainedPath(projectDir, `reviews/${filename}`);
    fs.mkdirSync(reviewsDir, { recursive: true });
    atomicWrite(projectDir, target, json(report));
    return report;
  }

  listVisualReviews(projectId: string): VisualReviewReport[] {
    const { projectDir } = this.getProjectPaths(projectId);
    const reviewsDir = resolveContainedPath(projectDir, "reviews");
    if (!fs.existsSync(reviewsDir)) {
      return [];
    }
    return fs
      .readdirSync(reviewsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) =>
        VisualReviewReportSchema.parse(
          JSON.parse(fs.readFileSync(path.join(reviewsDir, entry.name), "utf8")),
        ),
      )
      .sort(
        (a, b) => b.createdAt.localeCompare(a.createdAt) || a.reviewId.localeCompare(b.reviewId),
      );
  }

  computeLiveContentHash(projectId: string): string {
    // Recursively hashes deterministic project inputs (storyboard.json, assets/, shots/*.tsx,
    // and shots/_shared/*.ts(x)), excluding ephemeral/derived directories in CONTENT_HASH_IGNORES.
    return computeDirectoryHash(this.getProjectPaths(projectId).projectDir, CONTENT_HASH_IGNORES);
  }

  resolveAssetDataUris(
    projectId: string,
    options?: { assetIds?: Iterable<string>; includeCaptions?: boolean },
  ): Record<string, string> {
    const { projectDir } = this.getProjectPaths(projectId);
    const allowedIds = options?.assetIds !== undefined ? new Set(options.assetIds) : undefined;
    const includeCaptions = options?.includeCaptions !== false;
    const entries: Array<[string, string]> = [];
    for (const asset of this.loadProject(projectId).assets) {
      if (allowedIds && !allowedIds.has(asset.id)) {
        continue;
      }
      const mime = EMBEDDED_MIME_TYPES.get(path.extname(asset.relativePath).toLowerCase());
      const isEmbeddableKind =
        asset.kind === "image" ||
        asset.kind === "ui_capture" ||
        asset.kind === "svg_blueprint" ||
        asset.kind === "model_3d" ||
        asset.kind === "env_hdr" ||
        (includeCaptions && asset.kind === "captions");
      if (!mime || !isEmbeddableKind) {
        continue;
      }
      const absolutePath = resolveContainedPath(projectDir, asset.relativePath);
      const stat = fs.statSync(absolutePath, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size > MAX_EMBEDDED_ASSET_BYTES) {
        continue;
      }
      const data = fs.readFileSync(absolutePath);
      if (data.byteLength <= MAX_EMBEDDED_ASSET_BYTES) {
        entries.push([asset.id, `data:${mime};base64,${data.toString("base64")}`]);
      }
    }
    return Object.fromEntries(entries);
  }

  resolveAssetMediaUrls(
    projectId: string,
    urlForRelativePath: (relativePath: string, sha256: string) => string,
  ): Record<string, string> {
    const { projectDir } = this.getProjectPaths(projectId);
    const entries: Array<[string, string]> = [];
    for (const { id, kind, relativePath, sha256 } of this.loadProject(projectId).assets) {
      const absolutePath = resolveContainedPath(projectDir, relativePath);
      if (!fs.statSync(absolutePath, { throwIfNoEntry: false })?.isFile()) continue;
      const url =
        kind === "captions"
          ? `data:application/json;base64,${fs.readFileSync(absolutePath).toString("base64")}`
          : urlForRelativePath(relativePath, sha256);
      entries.push([id, url]);
    }
    return Object.fromEntries(entries);
  }
}
