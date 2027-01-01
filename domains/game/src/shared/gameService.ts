import fs from "node:fs";
import path from "node:path";
import type { z } from "zod";
import type { HandoffAssetKind } from "../../../../platform/contracts/handoff.js";
import type {
  CheckResult,
  CreationProject,
  GamePromptSpec,
  ProjectBible,
  ProposalBundleRecord,
} from "../../../../platform/contracts/index.js";
import { atomicWritePlatformFile } from "../../../../platform/core/paths.js";
import type { compilePromptSpec } from "../../../../platform/prompt/compiler.js";
import {
  GodotWorkspaceDriver,
  isFile,
  readGameWorkspace,
  resolveGamePath,
  validateGodotWorkspace,
} from "../gameWorkspace.js";
import {
  type GameAssetImportSettingsSchema,
  type PrepareGameAssetImportsResult,
  prepareGameAssetImports,
} from "./assetPipeline.js";
import { GameJobLedger, type GameJobRecord, resolveGameStateDir } from "./gameJobLedger.js";
import { activeJobControllers, assertGameEnabled } from "./gameVerifyService.js";
import { type GameSourceValidationResult, validateGamePatchFiles } from "./gdscriptSandbox.js";

export {
  approveGameSlice,
  buildGameDeliveryReport,
  checkGameExportReadiness,
  cleanupGameWorkspace,
  exportGameProject,
  showGameDeliveryReport,
  upsertGameExportPreset,
} from "./gameExportService.js";
export { resolveGameStateDir } from "./gameJobLedger.js";
export {
  extractOpenFindingsFromGameReviewHistory,
  GAME_ROLE_PROVENANCE_REL,
  type GameStoredVisualReview,
  gameReviewLock,
  getGameAdvisories,
  loadGameRoleProvenance,
  readGameVisualReviews,
  recordGameRoleProvenance,
  recordGameVisualReview,
  resolveReadyGameRoleExecutors,
} from "./gameReviewService.js";
export {
  assertGameEnabled,
  findLatestPersistedCaptures,
  type GodotRuntimeProbeOptions,
  getLatestCurrentHeadlessOutcome,
  probeGodotGraphicsAsync,
  probeGodotViaDriver,
  runGameBatchCheck,
  runGameCaptureSheet,
  runGameHeadlessCheck,
  runGameMovieCapture,
  runGameVisualCapture,
} from "./gameVerifyService.js";

type CompiledPrompt = ReturnType<typeof compilePromptSpec>;

export interface GameDesignManifest {
  schemaVersion: 1;
  projectId: string;
  specId?: string;
  proposalBundleId?: string;
  proposalOptionId?: string;
  engineId: string;
  dimension?: "2d" | "3d";
  coreLoop: string;
  genre?: string;
  artDirection?: string;
  figureGroundReadability?: string;
  cameraViewportSpec?: string;
  playerControls: string[];
  winConditions: string[];
  audioCues: string[];
  levels: string[];
  entities: string[];
  verificationCriteria: string[];
  forbiddenLiteralCopy?: string[];
  positivePrompt: string;
  negativePrompt: string;
  executionTokens?: Record<string, unknown>;
  compiledAt: string;
}

export function compileGameDesignManifest(input: {
  projectId: string;
  spec: GamePromptSpec & { dimension?: "2d" | "3d" };
  bible?: ProjectBible;
  compiled: CompiledPrompt;
  specId?: string;
  proposalBundleId?: string;
  proposalOptionId?: string;
}): GameDesignManifest {
  const probeText = [
    input.spec.cameraViewportSpec ?? "",
    input.spec.genre ?? "",
    input.spec.artDirection ?? "",
    input.spec.coreLoop,
  ].join(" ");
  const has2d = /\b2d\b|二维|横版|平台跳跃|俯视角|顶视|像素|弹幕/i.test(probeText);
  const has3d = /\b3d\b|三维|第一人称|第三人称|等距\s*3d|低模/i.test(probeText);
  const dimension: "2d" | "3d" | undefined =
    input.spec.dimension ??
    (has2d && !has3d ? "2d" : has3d && !has2d ? "3d" : has2d ? "2d" : has3d ? "3d" : undefined);
  return {
    schemaVersion: 1,
    projectId: input.projectId,
    ...(input.specId ? { specId: input.specId } : {}),
    ...(input.proposalBundleId ? { proposalBundleId: input.proposalBundleId } : {}),
    ...(input.proposalOptionId ? { proposalOptionId: input.proposalOptionId } : {}),
    engineId: input.spec.targetEngineId?.trim() || "godot4",
    ...(dimension ? { dimension } : {}),
    coreLoop: input.spec.coreLoop,
    ...(input.spec.genre ? { genre: input.spec.genre } : {}),
    ...(input.spec.artDirection ? { artDirection: input.spec.artDirection } : {}),
    ...(input.spec.figureGroundReadability
      ? { figureGroundReadability: input.spec.figureGroundReadability }
      : {}),
    ...(input.spec.cameraViewportSpec ? { cameraViewportSpec: input.spec.cameraViewportSpec } : {}),
    playerControls: input.spec.playerControls,
    winConditions: input.spec.winConditions,
    audioCues: input.spec.audioCues,
    levels: input.spec.levels,
    entities: input.spec.entities,
    verificationCriteria: input.spec.verificationCriteria,
    ...(input.spec.forbiddenLiteralCopy
      ? { forbiddenLiteralCopy: input.spec.forbiddenLiteralCopy }
      : {}),
    positivePrompt: input.compiled.positivePrompt,
    negativePrompt: input.compiled.negativePrompt,
    ...(input.compiled.executionTokens
      ? { executionTokens: input.compiled.executionTokens as Record<string, unknown> }
      : {}),
    compiledAt: input.compiled.createdAt,
  };
}

export function starterSceneForDimension(dimension: "2d" | "3d", mainScript: string): string {
  if (dimension === "2d") {
    return `[gd_scene load_steps=2 format=3]

[ext_resource type="Script" path="res://${mainScript}" id="1"]

[node name="Main" type="Node2D"]
script = ExtResource("1")

[node name="Camera2D" type="Camera2D" parent="."]
`;
  }
  return `[gd_scene load_steps=3 format=3]

[ext_resource type="Script" path="res://${mainScript}" id="1"]

[sub_resource type="BoxMesh" id="BoxMesh_main"]

[node name="Main" type="Node3D"]
script = ExtResource("1")

[node name="Camera" type="Camera3D" parent="."]
position = Vector3(0, 0, 4)
current = true

[node name="Light" type="DirectionalLight3D" parent="."]
rotation_degrees = Vector3(-30, -30, 0)

[node name="Box" type="MeshInstance3D" parent="."]
mesh = SubResource("BoxMesh_main")
`;
}

export function starterScriptForDimension(dimension: "2d" | "3d"): string {
  return dimension === "2d"
    ? "extends Node2D\n\nfunc _ready() -> void:\n\tpass\n"
    : "extends Node3D\n\nfunc _ready() -> void:\n\tpass\n";
}

export function readGameDesignManifest(projectRoot: string): GameDesignManifest | undefined {
  const manifestPath = path.join(path.resolve(projectRoot), "prompts", "game-design-manifest.json");
  if (!isFile(manifestPath)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Partial<GameDesignManifest>;
    if (parsed.schemaVersion !== 1 || typeof parsed.coreLoop !== "string") return undefined;
    return parsed as GameDesignManifest;
  } catch {
    return undefined;
  }
}

export function inheritProposalIntoGameSpec(input: {
  spec: GamePromptSpec;
  bible?: ProjectBible;
  bundleRecord: ProposalBundleRecord;
  optionId?: string;
}): {
  spec: GamePromptSpec;
  bible: ProjectBible | undefined;
  proposalOptionId: string;
  inheritedFields: string[];
} {
  const targetId =
    input.optionId ??
    input.bundleRecord.selectedProposalId ??
    input.bundleRecord.bundle.recommendedProposalId;
  const option = input.bundleRecord.bundle.proposals.find((p) => p.id === targetId);
  if (!option) {
    throw new Error(
      `Proposal option '${targetId}' not found in bundle '${input.bundleRecord.id}'.`,
    );
  }
  const inheritedFields: string[] = [];
  const nextSpec: GamePromptSpec = { ...input.spec };
  const nextBible: ProjectBible = {
    genreGrammar: input.bible?.genreGrammar ?? [],
    ...(input.bible ?? {}),
  };

  if (!nextSpec.artDirection && option.styleDirection) {
    nextSpec.artDirection = option.styleDirection.slice(0, 600);
    inheritedFields.push("spec.artDirection");
  }
  if (!nextSpec.title && option.title) {
    nextSpec.title = option.title.slice(0, 120);
    inheritedFields.push("spec.title");
  }
  if (nextSpec.levels.length === 0 && option.flowStructure.length > 0) {
    nextSpec.levels = option.flowStructure.slice(0, 16);
    inheritedFields.push("spec.levels");
  }
  if (!nextBible.worldMedium && option.visualWorld?.medium) {
    nextBible.worldMedium = option.visualWorld.medium;
    inheritedFields.push("bible.worldMedium");
  }
  if (!nextBible.typographyVoice && option.visualWorld?.typographyVoice) {
    nextBible.typographyVoice = option.visualWorld.typographyVoice;
    inheritedFields.push("bible.typographyVoice");
  }
  if (!nextBible.semanticColorPairs && option.visualWorld?.semanticColorPairs) {
    nextBible.semanticColorPairs = option.visualWorld.semanticColorPairs;
    inheritedFields.push("bible.semanticColorPairs");
  }
  if (!nextBible.microSurface && option.lookAndCraft?.microSurface) {
    nextBible.microSurface = option.lookAndCraft.microSurface;
    inheritedFields.push("bible.microSurface");
  }
  if (!nextBible.lightingArchitecture && option.lookAndCraft?.lightingArchitecture) {
    nextBible.lightingArchitecture = option.lookAndCraft.lightingArchitecture;
    inheritedFields.push("bible.lightingArchitecture");
  }
  if (option.lookAndCraft?.antiDriftNegatives?.length) {
    const merged = new Set([
      ...(nextSpec.antiDriftNegatives ?? []),
      ...option.lookAndCraft.antiDriftNegatives,
    ]);
    nextSpec.antiDriftNegatives = [...merged].slice(0, 32);
    inheritedFields.push("spec.antiDriftNegatives");
  }
  const hasBible = Object.keys(nextBible).length > 0;
  return {
    spec: nextSpec,
    bible: hasBible ? nextBible : input.bible,
    proposalOptionId: option.id,
    inheritedFields,
  };
}

export function scaffoldGameProject(input: {
  dataRoot: string;
  project: CreationProject;
  workspaceId: string;
  projectRoot: string;
  mainScene?: string;
  dimension?: "2d" | "3d";
  viewportSize?: [number, number];
  renderingMethod?: "forward_plus" | "mobile" | "gl_compatibility";
  promptSpecId?: string;
  proposalBundleId?: string;
  proposalOptionId?: string;
  creationMode?: "direct_generate" | "guided_debug";
  bypassDisabledCheck?: boolean;
}) {
  assertGameEnabled(input.bypassDisabledCheck);
  const driver = new GodotWorkspaceDriver(input.dataRoot);
  driver.ensureWorkspace(input.project, input.workspaceId, input.projectRoot);
  const existing = readGameWorkspace(input.projectRoot);
  const manifest = readGameDesignManifest(input.projectRoot);
  const dimension = input.dimension ?? existing?.dimension ?? manifest?.dimension ?? "3d";
  const mainScene = input.mainScene ?? existing?.mainScene ?? "scenes/main.tscn";
  const mainScript = "scripts/main.gd";
  const promptSpecId = input.promptSpecId ?? existing?.promptSpecId ?? manifest?.specId;
  const proposalBundleId =
    input.proposalBundleId ?? existing?.proposalBundleId ?? manifest?.proposalBundleId;
  const proposalOptionId =
    input.proposalOptionId ?? existing?.proposalOptionId ?? manifest?.proposalOptionId;
  const audioBuses =
    !existing?.audioBuses?.length && manifest?.audioCues?.length
      ? ["Master", "BGM", "SFX", "UI"]
      : undefined;
  const writeFiles: Array<{ relativePath: string; content: string; encoding: "utf8" }> = [];
  if (!isFile(resolveGamePath(input.projectRoot, mainScene))) {
    writeFiles.push({
      relativePath: mainScene,
      content: starterSceneForDimension(dimension, mainScript),
      encoding: "utf8",
    });
  }
  if (!isFile(resolveGamePath(input.projectRoot, mainScript))) {
    writeFiles.push({
      relativePath: mainScript,
      content: starterScriptForDimension(dimension),
      encoding: "utf8",
    });
  }
  const currentRev = existing?.revision ?? 1;
  const patchRes = driver.applyPatch(
    input.project,
    {
      workspaceKind: "game",
      workspaceId: input.workspaceId,
      patchKind: "godot_project_patch",
      baseRevision: currentRev,
      summary: "Scaffold Godot 4.x workspace (non-destructive)",
      payload: {
        mainScene,
        dimension,
        ...(input.viewportSize ? { viewportSize: input.viewportSize } : {}),
        ...(input.renderingMethod ? { renderingMethod: input.renderingMethod } : {}),
        ...(audioBuses ? { audioBuses } : {}),
        ...(promptSpecId ? { promptSpecId } : {}),
        ...(proposalBundleId ? { proposalBundleId } : {}),
        ...(proposalOptionId ? { proposalOptionId } : {}),
        ...(input.creationMode ? { creationMode: input.creationMode } : {}),
        registerScenes: [mainScene],
        registerScripts: [mainScript],
        ...(writeFiles.length > 0 ? { writeFiles } : {}),
      },
    },
    { workspaceRootOverride: input.projectRoot },
  );
  if (!patchRes.ok) throw new Error(patchRes.conflict.message);
  return {
    projectId: input.project.id,
    workspaceId: input.workspaceId,
    root: input.projectRoot,
    revision: patchRes.newRevision,
    dimension,
    consumedManifest: Boolean(manifest),
    ...(promptSpecId ? { promptSpecId } : {}),
    ...(proposalBundleId ? { proposalBundleId } : {}),
    ...(proposalOptionId ? { proposalOptionId } : {}),
    createdFiles: writeFiles.map((f) => f.relativePath),
    skippedExisting: [mainScene, mainScript].filter(
      (p) => !writeFiles.some((f) => f.relativePath === p),
    ),
    lint: validateGodotWorkspace(input.projectRoot),
  };
}

function snapshotFilesForRollback(
  root: string,
  paths: readonly string[],
): Map<string, Buffer | undefined> {
  const snap = new Map<string, Buffer | undefined>();
  for (const rel of paths) {
    try {
      const normalized = rel.replace(/^res:\/\//i, "");
      const abs = resolveGamePath(root, normalized);
      snap.set(abs, isFile(abs) ? fs.readFileSync(abs) : undefined);
    } catch {
      // Invalid paths are rejected before write anyway.
    }
  }
  return snap;
}

function restoreSnapshot(root: string, snap: Map<string, Buffer | undefined>): void {
  for (const [abs, content] of snap) {
    if (content !== undefined) atomicWritePlatformFile(root, abs, content);
    else fs.rmSync(abs, { force: true });
  }
}

export function authorGameWorkspace(input: {
  dataRoot: string;
  project: CreationProject;
  workspaceId: string;
  projectRoot: string;
  baseRevision?: number;
  allowAutoRebase?: boolean;
  allowSystemCalls?: boolean;
  allowBrokenReferences?: boolean;
  summary?: string;
  payload: Record<string, unknown>;
  bypassDisabledCheck?: boolean;
}): {
  projectId: string;
  workspaceId: string;
  root: string;
  revision: number;
  rebasedFromRevision?: number;
  changedPaths: string[];
  validation: GameSourceValidationResult;
  lint: Pick<CheckResult, "verdict" | "summary" | "metrics">;
} {
  assertGameEnabled(input.bypassDisabledCheck);
  const driver = new GodotWorkspaceDriver(input.dataRoot);
  driver.ensureWorkspace(input.project, input.workspaceId, input.projectRoot);
  const currentRev = readGameWorkspace(input.projectRoot)?.revision ?? 1;
  const rebasedFromRevision = input.baseRevision !== currentRev ? input.baseRevision : undefined;
  if (rebasedFromRevision !== undefined && input.allowAutoRebase !== true) {
    throw new Error(
      `Revision conflict: expected workspace revision ${input.baseRevision}, found ${currentRev}. Re-read workspace.json and resubmit.`,
    );
  }

  const rawWriteFiles = Array.isArray(input.payload.writeFiles)
    ? (input.payload.writeFiles as Array<{
        relativePath: string;
        content: string;
        encoding?: "utf8" | "base64";
      }>)
    : [];
  const validation = validateGamePatchFiles(rawWriteFiles, {
    allowSystemCalls: input.allowSystemCalls === true,
  });
  if (!validation.ok) {
    const details = validation.blockingIssues
      .map(
        (issue) =>
          `${issue.relativePath}${issue.line ? `:${issue.line}` : ""} [${issue.code}] ${issue.message}`,
      )
      .join("; ");
    throw new Error(`Game source safety check failed: ${details}`);
  }

  const deleteList = Array.isArray(input.payload.deleteFiles)
    ? input.payload.deleteFiles.filter((p): p is string => typeof p === "string")
    : [];
  const rollbackPaths = [
    "workspace.json",
    "project.godot",
    "default_bus_layout.tres",
    ...rawWriteFiles.map((f) => f.relativePath),
    ...deleteList,
  ];
  const snapshot = snapshotFilesForRollback(input.projectRoot, rollbackPaths);

  const patchRes = driver.applyPatch(
    input.project,
    {
      workspaceKind: "game",
      workspaceId: input.workspaceId,
      patchKind: "godot_project_patch",
      baseRevision: currentRev,
      summary: input.summary ?? "Author Godot workspace files",
      payload: input.payload,
    },
    { workspaceRootOverride: input.projectRoot },
  );
  if (!patchRes.ok) throw new Error(patchRes.conflict.message);

  const lint = validateGodotWorkspace(input.projectRoot);
  if (
    lint.verdict === "failed" &&
    input.allowBrokenReferences !== true &&
    input.payload.allowBrokenReferences !== true
  ) {
    restoreSnapshot(input.projectRoot, snapshot);
    throw new Error(`Godot patch rolled back due to workspace lint failure: ${lint.summary}`);
  }

  return {
    projectId: input.project.id,
    workspaceId: input.workspaceId,
    root: input.projectRoot,
    revision: patchRes.newRevision,
    ...(rebasedFromRevision !== undefined ? { rebasedFromRevision } : {}),
    changedPaths: patchRes.changedPaths,
    validation,
    lint,
  };
}

export function importGameAssets(input: {
  dataRoot: string;
  project: CreationProject;
  workspaceId: string;
  projectRoot: string;
  filePath?: string;
  filePaths?: string[];
  handoffBundlePath?: string;
  expectedKinds?: HandoffAssetKind[];
  settings?: z.input<typeof GameAssetImportSettingsSchema>;
  bypassDisabledCheck?: boolean;
}): {
  projectId: string;
  workspaceId: string;
  prepared: PrepareGameAssetImportsResult;
  revision: number;
  lint: Pick<CheckResult, "verdict" | "summary" | "metrics">;
} {
  assertGameEnabled(input.bypassDisabledCheck);
  const driver = new GodotWorkspaceDriver(input.dataRoot);
  driver.ensureWorkspace(input.project, input.workspaceId, input.projectRoot);
  const existingWs = readGameWorkspace(input.projectRoot);
  const prepared = prepareGameAssetImports({
    projectRoot: input.projectRoot,
    existingAssets: existingWs?.assets ?? [],
    filePath: input.filePath,
    filePaths: input.filePaths,
    handoffBundlePath: input.handoffBundlePath,
    expectedKinds: input.expectedKinds,
    settings: input.settings,
  });
  const currentRev = existingWs?.revision ?? 1;
  const patchRes = driver.applyPatch(
    input.project,
    {
      workspaceKind: "game",
      workspaceId: input.workspaceId,
      patchKind: "godot_project_patch",
      baseRevision: currentRev,
      summary: `Import ${prepared.assets.length} game asset(s)`,
      payload: {
        registerAssets: prepared.registerAssets,
        ...(prepared.registerScenes.length > 0 ? { registerScenes: prepared.registerScenes } : {}),
        ...(prepared.writeFiles.length > 0 ? { writeFiles: prepared.writeFiles } : {}),
      },
    },
    { workspaceRootOverride: input.projectRoot },
  );
  if (!patchRes.ok) throw new Error(patchRes.conflict.message);
  return {
    projectId: input.project.id,
    workspaceId: input.workspaceId,
    prepared,
    revision: patchRes.newRevision,
    lint: validateGodotWorkspace(input.projectRoot),
  };
}

export function listGameJobs(
  projectRoot: string,
  filter?: { kind?: GameJobRecord["kind"]; status?: GameJobRecord["status"] },
): GameJobRecord[] {
  return new GameJobLedger(resolveGameStateDir(projectRoot)).list(filter);
}

export function getGameJob(projectRoot: string, jobId: string): GameJobRecord | undefined {
  return new GameJobLedger(resolveGameStateDir(projectRoot)).get(jobId);
}

export function cancelGameJob(projectRoot: string, jobId: string, note?: string): GameJobRecord {
  const controller = activeJobControllers.get(jobId);
  if (controller) {
    controller.abort(new Error(note ?? "Cancelled by caller."));
  }
  return new GameJobLedger(resolveGameStateDir(projectRoot)).markCancelled(jobId, note);
}
