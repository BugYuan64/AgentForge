import type { RoleProvenanceEntry } from "../../../../platform/contracts/roles.js";
import type {
  AspectPreset,
  AssetRecord,
  ProjectState,
  ReferenceArtifact,
  RenderArtifactRecord,
  Shot,
  Storyboard,
  ThemeId,
  VideoCreationMode,
  VisualComparisonReport,
  VisualReviewReport,
} from "./contracts/index.js";
import type { VideoCategoryInput } from "./contracts/templates.js";

export interface ProjectPaths {
  projectDir: string;
  stateFile: string;
  storyboardFile: string;
  assetsDir: string;
  shotsDir: string;
  rendersDir: string;
  shotRendersDir: string;
  stillsDir: string;
  referencesDir: string;
  comparisonsDir: string;
  qcDir: string;
  reportsDir: string;
  reviewsDir: string;
}

export interface CreateProjectOptions {
  id?: string;
  name: string;
  templateId?: string;
  /** Create a template-free project shell with one custom shot when no storyboard is supplied. */
  blankCustom?: boolean;
  category?: VideoCategoryInput;
  theme?: ThemeId;
  aspect?: AspectPreset;
  fps?: number;
  creationMode?: VideoCreationMode;
  /** Absolute user project working directory where build artifacts and outputs are stored. */
  projectDir?: string;
  storyboard?: Storyboard;
}

export interface IVideoWorkspace {
  readonly dataRoot: string;
  getProjectPaths(projectId: string): ProjectPaths;
  projectExists(projectId: string): boolean;
  createProject(options: CreateProjectOptions): ProjectState;
  loadProject(projectId: string): ProjectState;
  listProjects(): ProjectState[];
  saveProject(state: ProjectState, bumpRevision?: boolean): ProjectState;
  updateStoryboard(
    projectId: string,
    storyboard: Storyboard,
    expectedRevision?: number,
  ): ProjectState;
  setShotProps(
    projectId: string,
    shotId: string,
    props: Record<string, unknown>,
    expectedRevision?: number,
  ): ProjectState;
  upsertShot(
    projectId: string,
    shot: Shot,
    options?: { index?: number; expectedRevision?: number },
  ): ProjectState;
  deleteShot(projectId: string, shotId: string, expectedRevision?: number): ProjectState;
  registerAssetFromFile(
    projectId: string,
    sourcePath: string,
    options: {
      id?: string;
      kind: AssetRecord["kind"];
      filename?: string;
      durationSec?: number;
      width?: number;
      height?: number;
      sourceUrl?: string;
      origin?: AssetRecord["origin"];
      derivedFromAssetId?: string;
      editOperation?: string;
      editParams?: Record<string, unknown>;
      linkMode?: "copy" | "hardlink";
    },
  ): { project: ProjectState; asset: AssetRecord };
  writeAssetBuffer(
    projectId: string,
    buffer: Buffer,
    options: {
      id?: string;
      kind: AssetRecord["kind"];
      filename: string;
      durationSec?: number;
      width?: number;
      height?: number;
      sourceUrl?: string;
      origin?: AssetRecord["origin"];
      derivedFromAssetId?: string;
      editOperation?: string;
      editParams?: Record<string, unknown>;
    },
  ): { project: ProjectState; asset: AssetRecord };
  resolveAssetAbsolutePath(projectId: string, assetId: string): string;
  listReferencedAssetIds(projectId: string): Set<string>;
  deleteAsset(
    projectId: string,
    assetId: string,
    options?: { force?: boolean; expectedRevision?: number },
  ): { project: ProjectState; deletedAsset: AssetRecord };
  pruneUnusedAssets(
    projectId: string,
    expectedRevision?: number,
  ): { project: ProjectState; removedAssetIds: string[]; freedBytes: number };
  recordShotRender(projectId: string, artifact: RenderArtifactRecord): ProjectState;
  recordShotStill(projectId: string, artifact: RenderArtifactRecord): ProjectState;
  recordFinalRender(projectId: string, artifact: RenderArtifactRecord): ProjectState;
  clearProjectBuildMetadata(
    projectId: string,
    options: {
      clearShotRenders?: boolean;
      clearShotStills?: boolean;
      clearComparisons?: boolean;
    },
  ): ProjectState;
  recordReference(projectId: string, reference: ReferenceArtifact): ProjectState;
  listReferences(projectId: string, shotId?: string): ReferenceArtifact[];
  recordComparison(projectId: string, comparison: VisualComparisonReport): ProjectState;
  listComparisons(projectId: string, shotId?: string): VisualComparisonReport[];
  saveVisualReview(projectId: string, review: VisualReviewReport): VisualReviewReport;
  listVisualReviews(projectId: string): VisualReviewReport[];
  recordRoleProvenance?(projectId: string, entry: RoleProvenanceEntry): ProjectState;
  listRoleProvenance?(projectId: string): RoleProvenanceEntry[];
  computeLiveContentHash(projectId: string): string;
  resolveAssetDataUris(
    projectId: string,
    options?: { assetIds?: Iterable<string>; includeCaptions?: boolean },
  ): Record<string, string>;
}
