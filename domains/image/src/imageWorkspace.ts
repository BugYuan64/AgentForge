import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  CreationModeSchema,
  type CreationProject,
  type DomainPatchOperation,
  type DomainPatchResult,
  type DomainWorkspaceHandler,
  EntityIdSchema,
  ImageHandoffMetadataSchema,
  PlatformImageScorecardSchema,
  type RoleProvenanceEntry,
  RoleProvenanceEntrySchema,
  type RoleProvenanceSummary,
  Sha256Schema,
  type WorkspaceArtifactResolver,
} from "../../../platform/contracts/index.js";
import { platformShortId, sha256FileStream } from "../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  normalizePlatformRelativePath,
  resolveContainedPlatformPath,
} from "../../../platform/core/paths.js";
import {
  ProjectRootRegistry,
  resolveDomainOutputRoot,
} from "../../../platform/core/projectRoots.js";
import { extractPlatformImageVisualTokens } from "../../../platform/media-utils/imageMetrics.js";
import { defaultBrainGatePort } from "../../../platform/roles/index.js";

export const IMAGE_ROLE_PROVENANCE_REL = "role-provenance.jsonl" as const;

export function recordImageRoleProvenance(
  projectDir: string,
  entry: RoleProvenanceEntry,
): RoleProvenanceEntry {
  const parsed = RoleProvenanceEntrySchema.parse(entry);
  const root = path.resolve(projectDir);
  const target = resolveContainedPlatformPath(root, IMAGE_ROLE_PROVENANCE_REL);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.appendFileSync(target, `${JSON.stringify(parsed)}\n`, "utf8");
  return parsed;
}

export function loadImageRoleProvenance(projectDir: string): RoleProvenanceEntry[] {
  const root = path.resolve(projectDir);
  const target = resolveContainedPlatformPath(root, IMAGE_ROLE_PROVENANCE_REL);
  if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) return [];
  const entries: RoleProvenanceEntry[] = [];
  for (const rawLine of fs.readFileSync(target, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = RoleProvenanceEntrySchema.safeParse(JSON.parse(line));
      if (parsed.success) entries.push(parsed.data);
    } catch {
      // Ignore malformed trailing line.
    }
  }
  return entries;
}

export const IMAGE_REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const dimensions = z.number().int().positive().max(16384);
const visualBibleSchema = z.record(z.string(), z.unknown());
const reviewSchema = z.record(z.string(), z.unknown());
export const ImageReviewAxesSchema = PlatformImageScorecardSchema;
const assetLocation = z.string().refine((value) => {
  try {
    return value.startsWith("assets/") && normalizePlatformRelativePath(value) === value;
  } catch {
    return false;
  }
}, "Expected a normalized path under assets/");

export const ImageApprovalStatusSchema = z.enum(["draft", "approved", "rejected"]);
export type ImageApprovalStatus = z.infer<typeof ImageApprovalStatusSchema>;

export const ImageAppliedReferenceSchema = z.object({
  role: z.string().min(1),
  resolvedPath: z.string().min(1),
  label: z.string().optional(),
  gridCell: z.string().optional(),
});
export type ImageAppliedReference = z.infer<typeof ImageAppliedReferenceSchema>;

export const ImageDroppedReferenceSchema = z.object({
  role: z.string().min(1),
  label: z.string().optional(),
  reason: z.string().min(1),
});
export type ImageDroppedReference = z.infer<typeof ImageDroppedReferenceSchema>;

export const ImageResolutionMismatchSchema = z.object({
  requestedWidth: dimensions,
  requestedHeight: dimensions,
  actualWidth: dimensions,
  actualHeight: dimensions,
});
export type ImageResolutionMismatch = z.infer<typeof ImageResolutionMismatchSchema>;

export const ImageAssetRecordSchema = ImageHandoffMetadataSchema.extend({
  assetId: EntityIdSchema,
  relativePath: assetLocation,
  sha256: Sha256Schema,
  size: z.number().int().positive(),
  notes: z.string().optional(),
  approvalStatus: ImageApprovalStatusSchema.optional(),
  approvalNotes: z.string().max(1000).optional(),
  approvedAt: z.string().optional(),
  derivedFromAssetId: EntityIdSchema.optional(),
  editOperation: z.string().max(64).optional(),
  editParams: z.record(z.string(), z.unknown()).optional(),
  appliedReferences: z.array(ImageAppliedReferenceSchema).max(16).optional(),
  droppedReferences: z.array(ImageDroppedReferenceSchema).max(16).optional(),
  jobId: z.string().min(1).max(120).optional(),
  seriesPage: z.number().int().positive().max(64).optional(),
  resolutionMismatch: ImageResolutionMismatchSchema.optional(),
  createdAt: z.string(),
});
export type ImageAssetRecord = z.infer<typeof ImageAssetRecordSchema>;

export const ImageSeriesPageSchema = z.object({
  pageIndex: z.number().int().positive().max(64),
  role: z.string().max(120).optional(),
  exactCopy: z.array(z.string().max(400)).max(24).optional(),
  assetId: EntityIdSchema.optional(),
  status: z.enum(["pending", "draft", "approved", "rejected"]).default("pending"),
  notes: z.string().max(600).optional(),
});
export type ImageSeriesPage = z.infer<typeof ImageSeriesPageSchema>;

export const ImageSeriesStateSchema = z.object({
  seriesId: EntityIdSchema,
  title: z.string().trim().min(1).max(160).optional(),
  targetCount: z.number().int().min(1).max(64),
  aspectRatio: z.string().regex(/^\d+:\d+$/),
  overviewAssetId: EntityIdSchema.optional(),
  overviewConfirmed: z.boolean().default(false),
  canaryPages: z.array(z.number().int().positive().max(64)).max(16).default([]),
  pages: z.array(ImageSeriesPageSchema).max(64).default([]),
  updatedAt: z.string(),
});
export type ImageSeriesState = z.infer<typeof ImageSeriesStateSchema>;

export const ImageQcAssetCheckSchema = z.object({
  assetId: EntityIdSchema,
  passed: z.boolean(),
  width: z.number().int().nonnegative().optional(),
  height: z.number().int().nonnegative().optional(),
  aspectRatio: z.string().optional(),
  sha256Verified: z.boolean(),
  hasAlpha: z.boolean().optional(),
  blackBorderDetected: z.boolean().optional(),
  averageLuminance: z.number().optional(),
  contrastSpread: z.number().optional(),
  blockingIssues: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
});
export type ImageQcAssetCheck = z.infer<typeof ImageQcAssetCheckSchema>;

export const ImageQcReportSchema = z.object({
  qcId: z.string().min(1).max(120),
  projectId: EntityIdSchema,
  passed: z.boolean(),
  blockingIssues: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
  assetChecks: z.array(ImageQcAssetCheckSchema).default([]),
  checkedAt: z.string(),
});
export type ImageQcReport = z.infer<typeof ImageQcReportSchema>;

export const ImageProjectStateSchema = z.object({
  schemaVersion: z.literal(1),
  projectId: EntityIdSchema,
  title: z.string().trim().min(1),
  projectDir: z.string().refine(path.isAbsolute, "Expected an absolute project directory"),
  width: dimensions,
  height: dimensions,
  aspectRatio: z.string().regex(/^\d+:\d+$/),
  revision: z.number().int().positive(),
  creationMode: CreationModeSchema.optional(),
  proposalBundleId: EntityIdSchema.optional(),
  proposalOptionId: z.string().min(1).max(80).optional(),
  promptSpecId: EntityIdSchema.optional(),
  visualBible: visualBibleSchema.optional(),
  series: ImageSeriesStateSchema.optional(),
  assets: z.array(ImageAssetRecordSchema),
  reviews: z.array(reviewSchema),
  qcReports: z.array(ImageQcReportSchema).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ImageProjectState = z.infer<typeof ImageProjectStateSchema>;

const createProjectSchema = ImageProjectStateSchema.pick({
  projectId: true,
  title: true,
  projectDir: true,
  width: true,
  height: true,
  creationMode: true,
  proposalBundleId: true,
  proposalOptionId: true,
  promptSpecId: true,
  visualBible: true,
}).partial({ projectId: true, width: true, height: true });

export const ImageImportOptionsSchema = ImageAssetRecordSchema.pick({
  assetId: true,
  role: true,
  providerId: true,
  promptHash: true,
  seed: true,
  styleAnchorId: true,
  notes: true,
  approvalStatus: true,
  approvalNotes: true,
  derivedFromAssetId: true,
  editOperation: true,
  editParams: true,
  appliedReferences: true,
  droppedReferences: true,
  jobId: true,
  seriesPage: true,
  resolutionMismatch: true,
  transparentAlpha: true,
})
  .partial()
  .extend({ sourcePath: z.string().min(1) })
  .strip();
export type ImageImportOptions = z.input<typeof ImageImportOptionsSchema>;

export interface ImageCleanupOptions {
  dryRun?: boolean;
  expertRuns?: boolean;
  tempDirs?: boolean;
  rejectedDrafts?: boolean;
}

export interface ImageCleanupResult {
  projectId: string;
  dryRun: boolean;
  removedPaths: string[];
  removedAssetIds: string[];
  reclaimedBytes: number;
  preservedAssetCount: number;
}

export interface ImageDeliveryReport {
  schemaVersion: 1;
  projectId: string;
  title: string;
  projectDir: string;
  dimensions: { width: number; height: number; aspectRatio: string };
  creationMode?: string;
  proposalBundleId?: string;
  proposalOptionId?: string;
  promptSpecId?: string;
  hasVisualBible: boolean;
  assetSummary: {
    total: number;
    approved: number;
    draft: number;
    rejected: number;
    derived: number;
  };
  assets: Array<{
    assetId: string;
    relativePath: string;
    sha256: string;
    size: number;
    width?: number;
    height?: number;
    aspectRatio?: string;
    role?: string;
    approvalStatus: ImageApprovalStatus;
    derivedFromAssetId?: string;
    editOperation?: string;
    providerId?: string;
    seriesPage?: number;
  }>;
  latestQc?: ImageQcReport;
  reviewCount: number;
  latestReviewVerdict?: string;
  latestImageScorecard?: z.infer<typeof ImageReviewAxesSchema> & {
    minAxisScore: number;
    meanScore: number;
    passedFloor: boolean;
  };
  roleProvenance?: RoleProvenanceSummary;
  deliveryGateStatus?:
    | "tech_qc_failed"
    | "pending_visual_review"
    | "visual_review_failed"
    | "delivery_approved"
    | "approved_with_role_bypass_warning";
  series?: ImageSeriesState;
  handoffManifests: string[];
  generatedAt: string;
}

function readState(root: string): ImageProjectState {
  return ImageProjectStateSchema.parse(
    JSON.parse(fs.readFileSync(resolveContainedPlatformPath(root, "project.json"), "utf8")),
  );
}

function writeState(root: string, state: ImageProjectState): void {
  atomicWritePlatformFile(
    root,
    resolveContainedPlatformPath(root, "project.json"),
    `${JSON.stringify(ImageProjectStateSchema.parse(state), null, 2)}\n`,
  );
}

function initialState(input: z.input<typeof createProjectSchema>): ImageProjectState {
  const {
    projectId = platformShortId("image"),
    width = 1024,
    height = 1024,
    ...rest
  } = createProjectSchema.parse(input);
  let a = width;
  let b = height;
  while (b !== 0) [a, b] = [b, a % b];
  const now = new Date().toISOString();
  return {
    ...rest,
    schemaVersion: 1,
    projectId,
    width,
    height,
    aspectRatio: `${width / a}:${height / a}`,
    revision: 1,
    assets: [],
    reviews: [],
    createdAt: now,
    updatedAt: now,
  };
}

function updateState(
  root: string,
  state: ImageProjectState,
  changes: Partial<ImageProjectState>,
): ImageProjectState {
  const next = {
    ...state,
    ...changes,
    revision: state.revision + 1,
    updatedAt: new Date().toISOString(),
  };
  writeState(root, next);
  return next;
}

const IMAGE_LOCK_TIMEOUT_MS = 10_000;
const IMAGE_LOCK_STALE_MS = 30_000;
const IMAGE_LOCK_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function prepareImageLock(root: string, name: string): string {
  fs.mkdirSync(root, { recursive: true });
  return resolveContainedPlatformPath(
    root,
    path.isAbsolute(name) ? path.relative(root, name) : name,
  );
}

function isSameLock(left: fs.BigIntStats, right: fs.BigIntStats | undefined): boolean {
  return right?.isFile() === true && left.dev === right.dev && left.ino === right.ino;
}

function unlinkOwnedLock(filename: string, owner: fs.BigIntStats): void {
  if (!isSameLock(owner, fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false }))) return;
  try {
    fs.unlinkSync(filename);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function isStaleImageLock(fd: number, owner: fs.BigIntStats): boolean {
  const now = Date.now();
  if (now - Number(owner.mtimeMs) > IMAGE_LOCK_STALE_MS) return true;
  // Lock metadata is small. An empty or malformed record can still expire by mtime.
  const buffer = Buffer.alloc(128);
  const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
  let metadata: { pid?: number; createdAtMs?: number } | null;
  try {
    metadata = JSON.parse(buffer.toString("utf8", 0, length));
  } catch {
    return false;
  }
  const createdAtMs = metadata?.createdAtMs;
  if (typeof createdAtMs === "number" && Number.isFinite(createdAtMs)) {
    if (now - createdAtMs > IMAGE_LOCK_STALE_MS) return true;
  }
  const pid = metadata?.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function recoverImageLock(filename: string): void {
  const observed = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
  if (!observed?.isFile()) return;
  let fd: number;
  try {
    fd = fs.openSync(
      filename,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") return;
    throw error;
  }
  try {
    const owner = fs.fstatSync(fd, { bigint: true });
    if (isSameLock(observed, owner) && isStaleImageLock(fd, owner)) {
      unlinkOwnedLock(filename, owner);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function tryAcquireImageLock(filename: string): (() => void) | undefined {
  let fd: number;
  try {
    fd = fs.openSync(filename, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    recoverImageLock(filename);
    return undefined;
  }
  const release = () => {
    try {
      unlinkOwnedLock(filename, fs.fstatSync(fd, { bigint: true }));
    } finally {
      fs.closeSync(fd);
    }
  };
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAtMs: Date.now() }));
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

function imageLockRetryDelay(filename: string, deadline: number): number {
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw new Error(`Timed out waiting for image write lock: ${filename}`);
  return Math.min(remaining, 15 + Math.random() * 25);
}

export function withWriteLock<T>(root: string, name: string, run: () => T): T {
  const filename = prepareImageLock(root, name);
  const deadline = performance.now() + IMAGE_LOCK_TIMEOUT_MS;
  let release = tryAcquireImageLock(filename);
  while (!release) {
    Atomics.wait(IMAGE_LOCK_WAIT_BUFFER, 0, 0, imageLockRetryDelay(filename, deadline));
    release = tryAcquireImageLock(filename);
  }
  try {
    return run();
  } finally {
    release();
  }
}

export async function withWriteLockAsync<T>(
  root: string,
  name: string,
  run: () => Promise<T> | T,
): Promise<T> {
  const filename = prepareImageLock(root, name);
  const deadline = performance.now() + IMAGE_LOCK_TIMEOUT_MS;
  let release = tryAcquireImageLock(filename);
  while (!release) {
    await delay(imageLockRetryDelay(filename, deadline));
    release = tryAcquireImageLock(filename);
  }
  try {
    return await run();
  } finally {
    release();
  }
}

function computeDirSizeBytes(targetPath: string): number {
  const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (!stat) return 0;
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory()) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    total += computeDirSizeBytes(path.join(targetPath, entry.name));
  }
  return total;
}

function copyAsset(
  root: string,
  existing: ImageAssetRecord[],
  input: ImageImportOptions,
  derivedFolder?: string,
): ImageAssetRecord {
  const {
    sourcePath,
    assetId = platformShortId("asset"),
    ...metadata
  } = ImageImportOptionsSchema.parse(input);
  if (existing.some((asset) => asset.assetId.toLowerCase() === assetId.toLowerCase())) {
    throw new Error(`Image asset already exists: ${assetId}`);
  }
  const extension = path.extname(sourcePath).toLowerCase();
  if (
    !/^\.(png|jpe?g|webp|gif|bmp|tiff?|avif)$/.test(extension) ||
    !fs.statSync(sourcePath).isFile()
  ) {
    throw new Error(`Expected an existing image file: ${sourcePath}`);
  }
  const relativePath = derivedFolder
    ? `${derivedFolder}/${assetId}${extension}`
    : `assets/${assetId}${extension}`;
  const destination = resolveContainedPlatformPath(root, relativePath);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(sourcePath, destination, fs.constants.COPYFILE_EXCL);
  try {
    let visualTokens: Record<string, unknown> = {};
    try {
      visualTokens = { ...extractPlatformImageVisualTokens(destination) };
    } catch {
      // Tool availability and unsupported encodings can prevent optional analysis.
    }
    return ImageAssetRecordSchema.parse({
      ...visualTokens,
      ...metadata,
      ...sha256FileStream(destination),
      assetId,
      relativePath,
      createdAt: new Date().toISOString(),
    });
  } catch (error) {
    fs.unlinkSync(destination);
    throw error;
  }
}

function importAssets(
  root: string,
  state: ImageProjectState,
  inputs: ImageImportOptions[],
  derivedFolder?: string,
): ImageAssetRecord[] {
  const assets = [...state.assets];
  try {
    for (const input of inputs) assets.push(copyAsset(root, assets, input, derivedFolder));
    updateState(root, state, { assets });
    return assets.slice(state.assets.length);
  } catch (error) {
    for (const asset of assets.slice(state.assets.length))
      fs.unlinkSync(resolveContainedPlatformPath(root, asset.relativePath));
    throw error;
  }
}

export class ImageWorkspace {
  private readonly registry: ProjectRootRegistry;

  constructor(
    readonly dataRoot: string,
    readonly repoRoot: string = IMAGE_REPO_ROOT,
  ) {
    this.registry = new ProjectRootRegistry(dataRoot);
  }

  private projectRoot(projectDir: string): string {
    // Resolve the nearest existing ancestor first to catch symlinked ancestors of new directories.
    if (!path.isAbsolute(projectDir)) throw new Error("projectDir must be absolute");
    let ancestor = path.resolve(projectDir);
    while (!fs.lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = path.dirname(ancestor);
    const checkedDir =
      ancestor === path.resolve(projectDir)
        ? projectDir
        : path.resolve(fs.realpathSync(ancestor), path.relative(ancestor, projectDir));
    return resolveDomainOutputRoot({
      dataRoot: this.dataRoot,
      repoRoot: this.repoRoot,
      toolName: "image_project",
      projectDir: checkedDir,
    }).rootDir;
  }

  createProject(input: z.input<typeof createProjectSchema>): ImageProjectState {
    const state = initialState(input);
    if (state.projectId === "constructor") throw new Error("Reserved project ID");
    const root = this.projectRoot(state.projectDir);
    state.projectDir = root;
    return withWriteLock(this.dataRoot, ".image-registry.lock", () => {
      if (this.registry.get(state.projectId))
        throw new Error(`Image project already exists: ${state.projectId}`);
      return withWriteLock(root, ".image-project.lock", () => {
        const filename = resolveContainedPlatformPath(root, "project.json");
        if (fs.existsSync(filename))
          throw new Error(`Directory already contains project.json: ${root}`);
        writeState(root, state);
        if (state.visualBible) {
          atomicWritePlatformFile(
            root,
            resolveContainedPlatformPath(root, "visual-bible.json"),
            `${JSON.stringify(state.visualBible, null, 2)}\n`,
          );
        }
        try {
          this.registry.set(state.projectId, root);
        } catch (error) {
          fs.unlinkSync(filename);
          throw error;
        }
        return state;
      });
    });
  }

  hasProject(projectId: string): boolean {
    if (!projectId || projectId === "constructor") return false;
    return Boolean(this.registry.get(projectId));
  }

  getProjectPaths(projectId: string) {
    EntityIdSchema.parse(projectId);
    if (projectId === "constructor") throw new Error("Reserved project ID");
    const registered = this.registry.get(projectId);
    if (!registered) throw new Error(`Unknown image project: ${projectId}`);
    const projectDir = this.projectRoot(registered);
    return {
      projectDir,
      projectFile: resolveContainedPlatformPath(projectDir, "project.json"),
      assetsDir: resolveContainedPlatformPath(projectDir, "assets"),
      derivedDir: resolveContainedPlatformPath(projectDir, "assets/derived"),
      sheetsDir: resolveContainedPlatformPath(projectDir, "sheets"),
      promptsDir: resolveContainedPlatformPath(projectDir, "prompts"),
      proposalsDir: resolveContainedPlatformPath(projectDir, "proposals"),
      jobsDir: resolveContainedPlatformPath(projectDir, "jobs"),
      qcDir: resolveContainedPlatformPath(projectDir, "qc"),
      reportsDir: resolveContainedPlatformPath(projectDir, "reports"),
      handoffsDir: resolveContainedPlatformPath(projectDir, "handoffs"),
    };
  }

  loadProject(projectId: string): ImageProjectState {
    const { projectDir } = this.getProjectPaths(projectId);
    const state = readState(projectDir);
    if (state.projectId !== projectId || state.projectDir !== projectDir) {
      throw new Error("Image project identity does not match its registered directory");
    }
    return state;
  }

  saveProject(state: ImageProjectState): ImageProjectState {
    const { projectDir } = this.getProjectPaths(state.projectId);
    return withWriteLock(projectDir, ".image-project.lock", () => {
      const current = this.loadProject(state.projectId);
      if (state.projectDir !== projectDir || state.revision !== current.revision) {
        throw new Error("Image project path or revision changed");
      }
      return updateState(projectDir, current, state);
    });
  }

  listProjects(): ImageProjectState[] {
    return this.registry.list().map(({ projectId }) => this.loadProject(projectId));
  }

  importImageAsset(projectId: string, input: ImageImportOptions): ImageAssetRecord {
    return this.storeAssets(projectId, [input])[0]!;
  }

  importDerivedImageAsset(projectId: string, input: ImageImportOptions): ImageAssetRecord {
    return this.importDerivedImageAssets(projectId, [input])[0]!;
  }

  importDerivedImageAssets(projectId: string, inputs: ImageImportOptions[]): ImageAssetRecord[] {
    return this.storeAssets(projectId, inputs, "assets/derived");
  }

  private storeAssets(
    projectId: string,
    inputs: ImageImportOptions[],
    derivedFolder?: string,
  ): ImageAssetRecord[] {
    const { projectDir } = this.getProjectPaths(projectId);
    return withWriteLock(projectDir, ".image-project.lock", () =>
      importAssets(projectDir, this.loadProject(projectId), inputs, derivedFolder),
    );
  }

  resolveAssetPath(projectId: string, assetId: string): string {
    const state = this.loadProject(projectId);
    const asset = state.assets.find((item) => item.assetId === assetId);
    if (!asset) throw new Error(`Unknown image asset: ${assetId}`);
    return resolveContainedPlatformPath(state.projectDir, asset.relativePath);
  }

  saveReview(projectId: string, review: Record<string, unknown>): ImageProjectState {
    const { projectDir } = this.getProjectPaths(projectId);
    return withWriteLock(projectDir, ".image-project.lock", () => {
      const state = this.loadProject(projectId);
      return updateState(projectDir, state, {
        reviews: [...state.reviews, reviewSchema.parse(review)],
      });
    });
  }

  setVisualBible(
    projectId: string,
    visualBible: Record<string, unknown>,
    options?: { proposalBundleId?: string; proposalOptionId?: string; promptSpecId?: string },
  ): ImageProjectState {
    const { projectDir } = this.getProjectPaths(projectId);
    const parsedBible = visualBibleSchema.parse(visualBible);
    return withWriteLock(projectDir, ".image-project.lock", () => {
      const state = this.loadProject(projectId);
      atomicWritePlatformFile(
        projectDir,
        resolveContainedPlatformPath(projectDir, "visual-bible.json"),
        `${JSON.stringify(parsedBible, null, 2)}\n`,
      );
      return updateState(projectDir, state, {
        visualBible: parsedBible,
        ...(options?.proposalBundleId ? { proposalBundleId: options.proposalBundleId } : {}),
        ...(options?.proposalOptionId ? { proposalOptionId: options.proposalOptionId } : {}),
        ...(options?.promptSpecId ? { promptSpecId: options.promptSpecId } : {}),
      });
    });
  }

  approveAsset(
    projectId: string,
    assetId: string,
    verdict: ImageApprovalStatus,
    notes?: string,
  ): { project: ImageProjectState; asset: ImageAssetRecord } {
    const { projectDir } = this.getProjectPaths(projectId);
    const status = ImageApprovalStatusSchema.parse(verdict);
    return withWriteLock(projectDir, ".image-project.lock", () => {
      const state = this.loadProject(projectId);
      const index = state.assets.findIndex((item) => item.assetId === assetId);
      if (index === -1) throw new Error(`Unknown image asset: ${assetId}`);
      const now = new Date().toISOString();
      const updatedAsset: ImageAssetRecord = ImageAssetRecordSchema.parse({
        ...state.assets[index]!,
        approvalStatus: status,
        ...(notes !== undefined ? { approvalNotes: notes } : {}),
        ...(status === "approved" ? { approvedAt: now } : {}),
      });
      const assets = [...state.assets];
      assets[index] = updatedAsset;
      let nextSeries = state.series;
      if (nextSeries) {
        const pages = nextSeries.pages.map((page) =>
          page.assetId === assetId ? { ...page, status } : page,
        );
        nextSeries = { ...nextSeries, pages, updatedAt: now };
      }
      const project = updateState(projectDir, state, {
        assets,
        ...(nextSeries ? { series: nextSeries } : {}),
      });
      return { project, asset: updatedAsset };
    });
  }

  saveQcReport(projectId: string, report: ImageQcReport): ImageProjectState {
    const { projectDir, qcDir } = this.getProjectPaths(projectId);
    const parsed = ImageQcReportSchema.parse(report);
    return withWriteLock(projectDir, ".image-project.lock", () => {
      const state = this.loadProject(projectId);
      fs.mkdirSync(qcDir, { recursive: true });
      atomicWritePlatformFile(
        projectDir,
        resolveContainedPlatformPath(qcDir, `${parsed.qcId}.json`),
        `${JSON.stringify(parsed, null, 2)}\n`,
      );
      atomicWritePlatformFile(
        projectDir,
        resolveContainedPlatformPath(qcDir, "latest-qc.json"),
        `${JSON.stringify(parsed, null, 2)}\n`,
      );
      const prev = state.qcReports ?? [];
      return updateState(projectDir, state, {
        qcReports: [...prev.slice(-19), parsed],
      });
    });
  }

  upsertSeriesPlan(
    projectId: string,
    input: {
      seriesId?: string;
      title?: string;
      targetCount: number;
      aspectRatio?: string;
      overviewAssetId?: string;
      overviewConfirmed?: boolean;
      canaryPages?: number[];
      pages?: Array<z.input<typeof ImageSeriesPageSchema>>;
    },
  ): ImageProjectState {
    const { projectDir } = this.getProjectPaths(projectId);
    return withWriteLock(projectDir, ".image-project.lock", () => {
      const state = this.loadProject(projectId);
      const now = new Date().toISOString();
      const existingPages = new Map((state.series?.pages ?? []).map((p) => [p.pageIndex, p]));
      const nextPages: ImageSeriesPage[] = [];
      if (input.pages?.length) {
        for (const page of input.pages) {
          nextPages.push(ImageSeriesPageSchema.parse(page));
        }
      } else {
        for (let i = 1; i <= input.targetCount; i++) {
          nextPages.push(
            existingPages.get(i) ??
              ImageSeriesPageSchema.parse({ pageIndex: i, status: "pending" }),
          );
        }
      }
      nextPages.sort((a, b) => a.pageIndex - b.pageIndex);
      const series = ImageSeriesStateSchema.parse({
        seriesId: input.seriesId ?? state.series?.seriesId ?? platformShortId("series"),
        title: input.title ?? state.series?.title ?? state.title,
        targetCount: input.targetCount,
        aspectRatio: input.aspectRatio ?? state.series?.aspectRatio ?? state.aspectRatio,
        overviewAssetId: input.overviewAssetId ?? state.series?.overviewAssetId,
        overviewConfirmed: input.overviewConfirmed ?? state.series?.overviewConfirmed ?? false,
        canaryPages: input.canaryPages ?? state.series?.canaryPages ?? [],
        pages: nextPages,
        updatedAt: now,
      });
      return updateState(projectDir, state, { series });
    });
  }

  bindSeriesPage(
    projectId: string,
    input: {
      pageIndex: number;
      assetId?: string;
      role?: string;
      exactCopy?: string[];
      status?: "pending" | "draft" | "approved" | "rejected";
      notes?: string;
    },
  ): ImageProjectState {
    const { projectDir } = this.getProjectPaths(projectId);
    return withWriteLock(projectDir, ".image-project.lock", () => {
      const state = this.loadProject(projectId);
      if (!state.series) {
        throw new Error(`Project '${projectId}' has no series plan; call series_upsert first.`);
      }
      if (input.assetId && !state.assets.some((a) => a.assetId === input.assetId)) {
        throw new Error(`Unknown image asset: ${input.assetId}`);
      }
      const now = new Date().toISOString();
      const pages = [...state.series.pages];
      const idx = pages.findIndex((p) => p.pageIndex === input.pageIndex);
      const existing =
        idx >= 0 ? pages[idx]! : { pageIndex: input.pageIndex, status: "pending" as const };
      const updatedPage = ImageSeriesPageSchema.parse({
        ...existing,
        ...(input.assetId !== undefined ? { assetId: input.assetId } : {}),
        ...(input.role !== undefined ? { role: input.role } : {}),
        ...(input.exactCopy !== undefined ? { exactCopy: input.exactCopy } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        status: input.status ?? (input.assetId ? "draft" : existing.status),
      });
      if (idx >= 0) pages[idx] = updatedPage;
      else pages.push(updatedPage);
      pages.sort((a, b) => a.pageIndex - b.pageIndex);

      const assets = input.assetId
        ? state.assets.map((a) =>
            a.assetId === input.assetId ? { ...a, seriesPage: input.pageIndex } : a,
          )
        : state.assets;

      return updateState(projectDir, state, {
        assets,
        series: { ...state.series, pages, updatedAt: now },
      });
    });
  }

  mirrorPromptSpec(projectId: string, specId: string, payload: unknown): string | undefined {
    if (!this.hasProject(projectId)) return undefined;
    const { projectDir, promptsDir } = this.getProjectPaths(projectId);
    fs.mkdirSync(promptsDir, { recursive: true });
    const safeId = EntityIdSchema.parse(specId);
    const target = resolveContainedPlatformPath(promptsDir, `${safeId}.json`);
    const content = `${JSON.stringify(payload, null, 2)}\n`;
    atomicWritePlatformFile(projectDir, target, content);
    atomicWritePlatformFile(
      projectDir,
      resolveContainedPlatformPath(promptsDir, "latest-compiled-spec.json"),
      content,
    );
    withWriteLock(projectDir, ".image-project.lock", () => {
      const state = this.loadProject(projectId);
      if (state.promptSpecId !== safeId) {
        updateState(projectDir, state, { promptSpecId: safeId });
      }
    });
    return target;
  }

  mirrorProposalBundle(projectId: string, bundleId: string, payload: unknown): string | undefined {
    if (!this.hasProject(projectId)) return undefined;
    const { projectDir, proposalsDir } = this.getProjectPaths(projectId);
    fs.mkdirSync(proposalsDir, { recursive: true });
    const safeId = EntityIdSchema.parse(bundleId);
    const target = resolveContainedPlatformPath(proposalsDir, `${safeId}.json`);
    atomicWritePlatformFile(projectDir, target, `${JSON.stringify(payload, null, 2)}\n`);
    return target;
  }

  cleanupProjectArtifacts(
    projectId: string,
    options: ImageCleanupOptions = {},
  ): ImageCleanupResult {
    const dryRun = options.dryRun === true;
    const removeExpertRuns = options.expertRuns !== false;
    const removeTempDirs = options.tempDirs !== false;
    const removeRejectedDrafts = options.rejectedDrafts === true;
    const { projectDir, derivedDir } = this.getProjectPaths(projectId);

    const removedPaths: string[] = [];
    const removedAssetIds: string[] = [];
    let reclaimedBytes = 0;

    const scheduleRemove = (absPath: string) => {
      if (!fs.lstatSync(absPath, { throwIfNoEntry: false })) return;
      reclaimedBytes += computeDirSizeBytes(absPath);
      removedPaths.push(path.relative(projectDir, absPath).replaceAll("\\", "/"));
      if (!dryRun) {
        fs.rmSync(absPath, { recursive: true, force: true });
      }
    };

    if (removeExpertRuns) {
      const expertDir = resolveContainedPlatformPath(projectDir, "expert-runs");
      if (fs.lstatSync(expertDir, { throwIfNoEntry: false })?.isDirectory()) {
        scheduleRemove(expertDir);
      }
    }

    if (removeTempDirs && fs.lstatSync(derivedDir, { throwIfNoEntry: false })?.isDirectory()) {
      for (const entry of fs.readdirSync(derivedDir, { withFileTypes: true })) {
        if (entry.isDirectory() && /^\.(?:gen|image)-/.test(entry.name)) {
          scheduleRemove(path.join(derivedDir, entry.name));
        }
      }
    }

    const state = this.loadProject(projectId);
    let remainingAssets = state.assets;
    if (removeRejectedDrafts) {
      const referencedParentIds = new Set(
        state.assets
          .filter((a) => a.approvalStatus !== "rejected" && a.derivedFromAssetId)
          .map((a) => a.derivedFromAssetId!),
      );
      const seriesBoundIds = new Set(
        [
          state.series?.overviewAssetId,
          ...(state.series?.pages.map((p) => p.assetId) ?? []),
        ].filter((id): id is string => Boolean(id)),
      );
      const keep: ImageAssetRecord[] = [];
      for (const asset of state.assets) {
        if (
          asset.approvalStatus === "rejected" &&
          !referencedParentIds.has(asset.assetId) &&
          !seriesBoundIds.has(asset.assetId)
        ) {
          const abs = resolveContainedPlatformPath(projectDir, asset.relativePath);
          scheduleRemove(abs);
          removedAssetIds.push(asset.assetId);
        } else {
          keep.push(asset);
        }
      }
      remainingAssets = keep;
      if (!dryRun && removedAssetIds.length > 0) {
        withWriteLock(projectDir, ".image-project.lock", () => {
          const current = this.loadProject(projectId);
          updateState(projectDir, current, {
            assets: current.assets.filter((a) => !removedAssetIds.includes(a.assetId)),
          });
        });
      }
    }

    return {
      projectId,
      dryRun,
      removedPaths,
      removedAssetIds,
      reclaimedBytes,
      preservedAssetCount: remainingAssets.length,
    };
  }

  clearProjectCache(projectId: string, dryRun = false): ImageCleanupResult {
    return this.cleanupProjectArtifacts(projectId, {
      dryRun,
      expertRuns: true,
      tempDirs: true,
      rejectedDrafts: false,
    });
  }

  buildProjectReport(
    projectId: string,
    options?: { cleanupBuild?: boolean },
  ): {
    report: ImageDeliveryReport;
    reportJsonPath: string;
    reportMarkdownPath: string;
    cleanup?: ImageCleanupResult;
  } {
    const cleanup =
      options?.cleanupBuild === true ? this.clearProjectCache(projectId, false) : undefined;
    const state = this.loadProject(projectId);
    const { projectDir, reportsDir, handoffsDir } = this.getProjectPaths(projectId);

    const handoffManifests: string[] = [];
    if (fs.lstatSync(handoffsDir, { throwIfNoEntry: false })?.isDirectory()) {
      for (const entry of fs.readdirSync(handoffsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const manifest = path.join(handoffsDir, entry.name, "handoff.manifest.json");
        if (fs.lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) {
          handoffManifests.push(path.relative(projectDir, manifest).replaceAll("\\", "/"));
        }
      }
    }

    const latestQc = state.qcReports?.at(-1);
    const latestReview = state.reviews.at(-1);
    const latestReviewVerdict =
      latestReview && typeof latestReview.verdict === "string" ? latestReview.verdict : undefined;
    const rawCard = latestReview?.imageScorecard ?? latestReview?.scores;
    const card = ImageReviewAxesSchema.safeParse(rawCard).data;
    let latestImageScorecard: ImageDeliveryReport["latestImageScorecard"];
    if (card) {
      const axes = Object.values(card);
      const minAxisScore = Math.min(...axes);
      const mean = axes.reduce((sum, score) => sum + score, 0) / axes.length;
      latestImageScorecard = {
        ...card,
        minAxisScore,
        meanScore: Math.round(mean * 100) / 100,
        passedFloor: minAxisScore >= 6,
      };
    }
    const hasBlockingIssues =
      (Array.isArray(latestReview?.blockingIssues) && latestReview.blockingIssues.length > 0) ||
      (Array.isArray(latestReview?.issues) &&
        latestReview.issues.some((issue) => issue?.severity === "blocking"));
    let deliveryGateStatus: ImageDeliveryReport["deliveryGateStatus"];
    if (latestQc && !latestQc.passed) {
      deliveryGateStatus = "tech_qc_failed";
    } else if (!latestReview || latestReviewVerdict === "needs_brain_visual_review") {
      deliveryGateStatus = "pending_visual_review";
    } else if (
      latestReviewVerdict === "revise" ||
      latestReviewVerdict === "rejected" ||
      hasBlockingIssues ||
      (latestImageScorecard && !latestImageScorecard.passedFloor)
    ) {
      deliveryGateStatus = "visual_review_failed";
    } else if (latestReviewVerdict === "approve" && latestImageScorecard?.passedFloor) {
      deliveryGateStatus = "delivery_approved";
    } else if (latestReviewVerdict === "pending") {
      deliveryGateStatus = "pending_visual_review";
    } else {
      deliveryGateStatus = "visual_review_failed";
    }

    const provenanceEntries = loadImageRoleProvenance(projectDir);
    const roleProvenance =
      provenanceEntries.length > 0
        ? defaultBrainGatePort.summarizeRoleProvenance(provenanceEntries)
        : undefined;
    if (deliveryGateStatus === "delivery_approved" && roleProvenance?.downgraded) {
      deliveryGateStatus = "approved_with_role_bypass_warning";
    }

    const assets = state.assets.map((asset) => ({
      assetId: asset.assetId,
      relativePath: asset.relativePath,
      sha256: asset.sha256,
      size: asset.size,
      width: asset.width,
      height: asset.height,
      aspectRatio: asset.aspectRatio,
      role: asset.role,
      approvalStatus: asset.approvalStatus ?? ("draft" as const),
      derivedFromAssetId: asset.derivedFromAssetId,
      editOperation: asset.editOperation,
      providerId: asset.providerId,
      seriesPage: asset.seriesPage,
    }));

    const report: ImageDeliveryReport = {
      schemaVersion: 1,
      projectId: state.projectId,
      title: state.title,
      projectDir: state.projectDir,
      dimensions: { width: state.width, height: state.height, aspectRatio: state.aspectRatio },
      creationMode: state.creationMode,
      proposalBundleId: state.proposalBundleId,
      proposalOptionId: state.proposalOptionId,
      promptSpecId: state.promptSpecId,
      hasVisualBible: Boolean(state.visualBible),
      assetSummary: {
        total: assets.length,
        approved: assets.filter((a) => a.approvalStatus === "approved").length,
        draft: assets.filter((a) => a.approvalStatus === "draft").length,
        rejected: assets.filter((a) => a.approvalStatus === "rejected").length,
        derived: assets.filter((a) => Boolean(a.derivedFromAssetId)).length,
      },
      assets,
      ...(latestQc ? { latestQc } : {}),
      reviewCount: state.reviews.length,
      ...(latestReviewVerdict ? { latestReviewVerdict } : {}),
      ...(latestImageScorecard ? { latestImageScorecard } : {}),
      ...(roleProvenance ? { roleProvenance } : {}),
      deliveryGateStatus,
      ...(state.series ? { series: state.series } : {}),
      handoffManifests: handoffManifests.sort(),
      generatedAt: new Date().toISOString(),
    };

    const mdLines = [
      `# Image Studio Delivery Report: ${report.title}`,
      "",
      `- **Project ID**: \`${report.projectId}\``,
      `- **Dimensions**: \`${report.dimensions.width}x${report.dimensions.height}\` (\`${report.dimensions.aspectRatio}\`)`,
      `- **Assets**: total=${report.assetSummary.total}, approved=${report.assetSummary.approved}, draft=${report.assetSummary.draft}, rejected=${report.assetSummary.rejected}`,
      `- **Machine QC**: ${latestQc ? (latestQc.passed ? "PASSED" : `FAILED (${latestQc.blockingIssues.length} blocking)`) : "not run"}`,
      `- **Visual Reviews**: ${report.reviewCount}${latestReviewVerdict ? ` (latest: \`${latestReviewVerdict}\`)` : ""}`,
      `- **Delivery Gate**: ${deliveryGateStatus}`,
      `- **Handoffs**: ${report.handoffManifests.length}`,
      "",
    ];
    if (roleProvenance?.downgraded) {
      mdLines.push(
        "> [!CAUTION]",
        `> **ROLE BYPASS DETECTED — DELIVERY REPORT DOWNGRADED** — ${roleProvenance.warningBanner ?? ""}`,
        "",
      );
    }
    if (latestImageScorecard) {
      const scores = latestImageScorecard;
      mdLines.push(
        "## Image Scorecard",
        "",
        "| Framing aspect | Typography accuracy | Material lighting | Series continuity | Cutout cleanliness | Minimum | Mean | Passed floor (≥6) |",
        "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
        `| ${scores.framingAspect}/10 | ${scores.typographyAccuracy}/10 | ${scores.materialLighting}/10 | ${scores.seriesContinuity}/10 | ${scores.cutoutCleanliness}/10 | ${scores.minAxisScore}/10 | ${scores.meanScore.toFixed(2)}/10 | ${scores.passedFloor ? "Yes" : "No"} |`,
        "",
      );
    }
    mdLines.push(
      "## Assets",
      "| Asset ID | Path | Size | Aspect | Status | Provider | SHA-256 (prefix) |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      ...assets.map(
        (a) =>
          `| \`${a.assetId}\` | \`${a.relativePath}\` | ${a.width ?? "?"}x${a.height ?? "?"} | ${a.aspectRatio ?? "?"} | ${a.approvalStatus} | ${a.providerId ?? "-"} | \`${a.sha256.slice(0, 12)}\` |`,
      ),
    );

    fs.mkdirSync(reportsDir, { recursive: true });
    const reportJsonPath = resolveContainedPlatformPath(reportsDir, "delivery-report.json");
    const reportMarkdownPath = resolveContainedPlatformPath(reportsDir, "delivery-report.md");
    atomicWritePlatformFile(projectDir, reportJsonPath, `${JSON.stringify(report, null, 2)}\n`);
    atomicWritePlatformFile(projectDir, reportMarkdownPath, `${mdLines.join("\n")}\n`);
    return { report, reportJsonPath, reportMarkdownPath, ...(cleanup ? { cleanup } : {}) };
  }

  readProjectReport(projectId: string): {
    report: ImageDeliveryReport;
    reportJsonPath: string;
    reportMarkdownPath: string;
  } {
    const { reportsDir } = this.getProjectPaths(projectId);
    const reportJsonPath = resolveContainedPlatformPath(reportsDir, "delivery-report.json");
    const reportMarkdownPath = resolveContainedPlatformPath(reportsDir, "delivery-report.md");
    if (!fs.lstatSync(reportJsonPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`No delivery report found for '${projectId}'. Run build_report first.`);
    }
    return {
      report: JSON.parse(fs.readFileSync(reportJsonPath, "utf8")) as ImageDeliveryReport,
      reportJsonPath,
      reportMarkdownPath,
    };
  }
}

// Control-plane workspaces use the platform's candidate-directory transaction lifecycle.
export class ImageDomainWorkspaceHandler implements DomainWorkspaceHandler {
  readonly kind = "image" as const;
  readonly workspaceKind = this.kind;

  constructor(
    private readonly dataRoot: string,
    private readonly repoRoot = IMAGE_REPO_ROOT,
  ) {}

  resolveWorkspaceRoot(project: CreationProject, workspaceId: string): string {
    return (
      project.workspaceRefs.find((ref) => ref.kind === this.kind && ref.workspaceId === workspaceId)
        ?.rootRelativePath ??
      "creation-projects/" +
        EntityIdSchema.parse(project.id) +
        "/workspaces/image/" +
        EntityIdSchema.parse(workspaceId)
    );
  }

  ensureWorkspace(
    project: CreationProject,
    workspaceId: string,
    metadata?: Record<string, unknown>,
  ) {
    const root = resolveContainedPlatformPath(
      this.dataRoot,
      this.resolveWorkspaceRoot(project, workspaceId),
    );
    return this.ensureWorkspaceAtRoot(project, workspaceId, root, metadata);
  }

  ensureWorkspaceAtRoot(
    project: CreationProject,
    workspaceId: string,
    root: string,
    metadata: Record<string, unknown> = {},
  ) {
    const rootRelativePath = this.resolveWorkspaceRoot(project, workspaceId);
    if (!fs.existsSync(resolveContainedPlatformPath(root, "project.json"))) {
      if (!project.projectDir?.trim()) throw new Error("Image workspace requires projectDir");
      const projectDir = resolveDomainOutputRoot({
        dataRoot: this.dataRoot,
        repoRoot: this.repoRoot,
        toolName: "image_workspace",
        projectDir: project.projectDir,
      }).rootDir;
      writeState(
        root,
        initialState({
          projectId: workspaceId,
          title: project.name,
          projectDir,
          creationMode: project.creationMode,
          width: dimensions.optional().parse(metadata.width),
          height: dimensions.optional().parse(metadata.height),
        }),
      );
    }
    return { rootRelativePath, revision: readState(root).revision, metadata };
  }

  getRevision(project: CreationProject, workspaceId: string): number {
    return this.getRevisionAtRoot(
      project,
      workspaceId,
      resolveContainedPlatformPath(this.dataRoot, this.resolveWorkspaceRoot(project, workspaceId)),
    );
  }

  getRevisionAtRoot(_project: CreationProject, _workspaceId: string, root: string): number {
    return fs.existsSync(resolveContainedPlatformPath(root, "project.json"))
      ? readState(root).revision
      : 1;
  }

  applyPatch(project: CreationProject, patch: DomainPatchOperation): DomainPatchResult {
    const root = resolveContainedPlatformPath(
      this.dataRoot,
      this.resolveWorkspaceRoot(project, patch.workspaceId),
    );
    return this.applyPatchAtRoot(project, patch, root);
  }

  applyPatchAtRoot(
    project: CreationProject,
    patch: DomainPatchOperation,
    root: string,
    resolveArtifact?: WorkspaceArtifactResolver,
  ): DomainPatchResult {
    const { workspaceId, baseRevision, patchKind, payload } = patch;
    const revision = this.getRevisionAtRoot(project, workspaceId, root);
    const failure = (
      code: "revision_conflict" | "schema_invalid" | "unsupported_patch" | "scope_violation",
      message: string,
    ): DomainPatchResult => ({
      ok: false,
      conflict: {
        code,
        message,
        workspaceKind: this.kind,
        workspaceId,
        expectedRevision: baseRevision,
        actualRevision: revision,
        details: {},
      },
    });
    if (patch.workspaceKind !== this.kind)
      return failure("scope_violation", "Expected an image patch");
    if (revision !== baseRevision)
      return failure("revision_conflict", "Image workspace revision changed");
    if (!["import_image_asset", "update_visual_bible", "record_review"].includes(patchKind))
      return failure("unsupported_patch", `Unsupported image patch: ${patchKind}`);

    const changedPaths = ["project.json"];
    try {
      this.ensureWorkspaceAtRoot(project, workspaceId, root);
      const state = readState(root);
      if (patchKind === "import_image_asset") {
        let sourcePath: string;
        if (payload.artifactId !== undefined) {
          const artifact = resolveArtifact?.(EntityIdSchema.parse(payload.artifactId));
          if (artifact?.kind !== "image")
            return failure("schema_invalid", "Expected a committed image artifact");
          const artifactPath = resolveContainedPlatformPath(
            this.dataRoot,
            artifact.casRelativePath,
          );
          const actual = sha256FileStream(artifactPath);
          if (actual.sha256 !== artifact.sha256 || actual.size !== artifact.size)
            return failure("schema_invalid", "Image artifact failed integrity verification");
          const filename = normalizePlatformRelativePath(artifact.filename);
          if (filename.includes("/"))
            return failure("schema_invalid", "Expected an image artifact filename");
          const temp = fs.mkdtempSync(path.join(root, ".image-artifact-"));
          try {
            sourcePath = resolveContainedPlatformPath(temp, filename);
            fs.copyFileSync(artifactPath, sourcePath, fs.constants.COPYFILE_EXCL);
            changedPaths.push(
              importAssets(root, state, [{ ...payload, sourcePath }])[0]!.relativePath,
            );
          } finally {
            fs.rmSync(temp, { recursive: true, force: true });
          }
        } else {
          // Local patch sources must belong to the user project. Candidate patches may bind CAS artifacts.
          const requested = z.string().min(1).parse(payload.sourcePath);
          const projectDir = state.projectDir;
          sourcePath = resolveContainedPlatformPath(
            projectDir,
            path.isAbsolute(requested) ? path.relative(projectDir, requested) : requested,
          );
          changedPaths.push(
            importAssets(root, state, [{ ...payload, sourcePath }])[0]!.relativePath,
          );
        }
      } else if (patchKind === "update_visual_bible") {
        updateState(root, state, { visualBible: visualBibleSchema.parse(payload.visualBible) });
      } else {
        updateState(root, state, {
          reviews: [...state.reviews, reviewSchema.parse(payload.review)],
        });
      }
      return {
        ok: true,
        workspaceKind: this.kind,
        workspaceId,
        newRevision: revision + 1,
        changedPaths,
        summary: patch.summary,
      };
    } catch (error) {
      return failure("schema_invalid", error instanceof Error ? error.message : String(error));
    }
  }

  runChecks(
    project: CreationProject,
    workspaceId: string,
    checkerId = "image.workspace_lint",
    workspaceRootOverride?: string,
  ) {
    if (checkerId !== "image.workspace_lint")
      throw new Error(`Unknown image checker: ${checkerId}`);
    const issues: string[] = [];
    let assetCount = 0;
    try {
      const root =
        workspaceRootOverride ??
        resolveContainedPlatformPath(
          this.dataRoot,
          this.resolveWorkspaceRoot(project, workspaceId),
        );
      const state = readState(root);
      assetCount = state.assets.length;
      if (state.projectId !== workspaceId) issues.push("Image workspace ID mismatch");
      if (new Set(state.assets.map(({ assetId }) => assetId.toLowerCase())).size !== assetCount)
        issues.push("Duplicate image asset IDs");
      for (const asset of state.assets) {
        try {
          const actual = sha256FileStream(resolveContainedPlatformPath(root, asset.relativePath));
          if (actual.size !== asset.size || actual.sha256 !== asset.sha256)
            issues.push(`Asset integrity mismatch: ${asset.assetId}`);
        } catch {
          issues.push(`Missing or inaccessible asset: ${asset.assetId}`);
        }
      }
    } catch (error) {
      issues.push(error instanceof Error ? error.message : String(error));
    }
    return {
      checkerId,
      kind: "automatic" as const,
      verdict: issues.length ? ("failed" as const) : ("passed" as const),
      blocking: true,
      summary: issues.length
        ? issues.join("; ").slice(0, 600)
        : "Image project and asset integrity verified",
      metrics: { assetCount, issues },
      evidence: [],
    };
  }
}
