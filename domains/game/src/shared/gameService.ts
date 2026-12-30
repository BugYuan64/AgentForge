import fs from "node:fs";
import path from "node:path";
import {
  getActiveToolConfig,
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import type { HandoffAssetKind } from "../../../../platform/contracts/handoff.js";
import type {
  CheckResult,
  CreationProject,
  GamePromptSpec,
  PlatformGameScorecard,
  PlatformOpenFinding,
  PlatformVisualReviewReport,
  ProjectBible,
  ProposalBundleRecord,
  RoleProvenanceEntry,
} from "../../../../platform/contracts/index.js";
import { RoleProvenanceEntrySchema } from "../../../../platform/contracts/index.js";
import {
  platformShortId,
  sha256Buffer,
  sha256CanonicalJson,
  sha256FileStream,
} from "../../../../platform/core/hash.js";
import { atomicWritePlatformFile } from "../../../../platform/core/paths.js";
import { defaultRoleExecutorRegistry } from "../../../../platform/executors/builtin/index.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverSlotConfig,
} from "../../../../platform/plugins/toolDriver.js";
import type { compilePromptSpec } from "../../../../platform/prompt/compiler.js";
import { SingleInstanceSlotLock } from "../../../../platform/roles/shared/singleInstanceLock.js";
import { loadPlatformRoleSlotConfig } from "../../../../platform/roles/shared/slotConfig.js";

type CompiledPrompt = ReturnType<typeof compilePromptSpec>;

import type { z } from "zod";
import {
  classifyGodotFailure,
  extractGodotErrorLines,
  godotTemplatesToolDriver,
  godotToolDriver,
  probeGodotBinary,
  probeGodotGraphicsSession,
  probeGodotTemplatesDir,
} from "../drivers/godotDriver.js";
import {
  type GodotExportPresetInput,
  GodotWorkspaceDriver,
  isFile,
  listExportPresetNames,
  readGameWorkspace,
  resolveGamePath,
  upsertExportPresetConfig,
  validateGodotWorkspace,
} from "../gameWorkspace.js";
import { isGameReviewFindingClosed } from "../roleProfiles.js";
import {
  type GameAssetImportSettingsSchema,
  type PrepareGameAssetImportsResult,
  prepareGameAssetImports,
} from "./assetPipeline.js";
import { analyzeGameProjectDirection, type GameAdvisory } from "./gameAdvisories.js";
import {
  captureGameScene,
  captureGameSheet,
  type GameCaptureOutcome,
  type GameCapturePlan,
  type GameCaptureSheetOutcome,
} from "./gameCapture.js";
import {
  type CleanupGameOptionsSchema,
  cleanupGameProject,
  type GameCleanupReport,
} from "./gameCleanup.js";
import {
  computeGameJobCacheKey,
  computeGameWorkspaceContentHash,
  type GameArtifactDigest,
  GameJobLedger,
  type GameJobRecord,
  type VerifiedSliceReceipt,
} from "./gameJobLedger.js";
import { buildGameReport, type GameReportPackage, showGameReport } from "./gameReport.js";
import { type GameSourceValidationResult, validateGamePatchFiles } from "./gdscriptSandbox.js";

export interface GodotRuntimeProbeOptions {
  godotCommand?: string;
  exportTemplatesDir?: string;
  hasDisplaySession?: boolean;
  probeGraphicalContext?: (godotPath: string) => { available: boolean; detail: string };
}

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
  positivePrompt: string;
  negativePrompt: string;
  executionTokens?: Record<string, unknown>;
  compiledAt: string;
}

const activeJobControllers = new Map<string, AbortController>();
export const gameReviewLock = new SingleInstanceSlotLock();

export function assertGameEnabled(bypassDisabledCheck = false): void {
  if (!bypassDisabledCheck && isToolDisabled("godot")) {
    throw new ResourceDisabledError("gameTools", "godot");
  }
}

export function resolveGameStateDir(projectRoot: string): string {
  return path.join(path.resolve(projectRoot), ".vc-game");
}

export const GAME_ROLE_PROVENANCE_REL = "role-provenance.jsonl" as const;

export function recordGameRoleProvenance(
  projectRoot: string,
  entry: RoleProvenanceEntry,
): RoleProvenanceEntry {
  const parsed = RoleProvenanceEntrySchema.parse(entry);
  const stateDir = resolveGameStateDir(projectRoot);
  fs.mkdirSync(stateDir, { recursive: true });
  const target = path.join(stateDir, GAME_ROLE_PROVENANCE_REL);
  fs.appendFileSync(target, `${JSON.stringify(parsed)}\n`, "utf8");
  return parsed;
}

export function loadGameRoleProvenance(projectRoot: string): RoleProvenanceEntry[] {
  const target = path.join(resolveGameStateDir(projectRoot), GAME_ROLE_PROVENANCE_REL);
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

export function resolveReadyGameRoleExecutors(
  repoRoot: string,
  role: "director" | "visual_reviewer" | "game_script_coder" | "game_scene_coder",
  configPath?: string,
): { enabled: boolean; readyExecutorIds: string[] } {
  try {
    const slot = loadPlatformRoleSlotConfig({ repoRoot, role, configPath });
    const isSingle = role === "director" || role === "visual_reviewer";
    const enabled = isSingle ? slot.enabled : slot.workersEnabled && slot.enabled;
    if (!enabled) return { enabled: false, readyExecutorIds: [] };
    const ready = new Set<string>();
    for (const adapter of slot.adapters) {
      if (!adapter.effectiveEnabled) continue;
      if (adapter.kind === "deterministic_local") continue;
      if (adapter.kind === "builtin_api") {
        ready.add(adapter.executorId);
        continue;
      }
      const plugin = defaultRoleExecutorRegistry.get(adapter.kind);
      const binary = adapter.executorId === slot.primary ? slot.primaryBinary : undefined;
      if (!plugin?.resolveBinary || plugin.resolveBinary({ binary })) {
        ready.add(adapter.executorId);
      }
    }
    return { enabled: true, readyExecutorIds: [...ready] };
  } catch {
    return { enabled: false, readyExecutorIds: [] };
  }
}

function buildGodotSlot(options?: GodotRuntimeProbeOptions): ToolDriverSlotConfig | undefined {
  const active = getActiveToolConfig("godot");
  const command = options?.godotCommand ?? active?.command;
  const enabled = options?.godotCommand ? true : !isToolDisabled("godot");
  if (!active && !command && enabled) return undefined;
  return {
    id: "godot",
    enabled,
    ...(command ? { command } : {}),
    ...(active?.args ? { args: active.args } : {}),
  };
}

export function probeGodotViaDriver(options: GodotRuntimeProbeOptions = {}) {
  const godotDisabled = !options.godotCommand && isToolDisabled("godot");
  if (godotDisabled) {
    return {
      godot: {
        toolId: "godot",
        available: false,
        required: false,
        detail: "Resource 'godot' is disabled in plugin registry (enabled: false)",
      },
      exportTemplates: {
        toolId: "godot-export-templates",
        available: false,
        required: false,
        detail: "Disabled because parent engine 'godot' is disabled in plugin registry",
      },
      versionMatch: false,
      hasGraphicalSession: false,
      graphicsDetail: "Disabled because parent engine 'godot' is disabled in plugin registry",
    };
  }

  const godotBinary = probeGodotBinary({
    configuredCommand: options.godotCommand,
    bypassDisabledCheck: Boolean(options.godotCommand),
  });
  const godotProbe = {
    toolId: "godot",
    available: godotBinary.available,
    required: false,
    ...(godotBinary.resolvedPath ? { resolvedPath: godotBinary.resolvedPath } : {}),
    ...(godotBinary.version ? { version: godotBinary.version } : {}),
    detail: godotBinary.detail,
  };

  const templatesBinary = probeGodotTemplatesDir({
    templatesDir: options.exportTemplatesDir,
    expectedGodotVersion: godotBinary.version,
    bypassParentDisabledCheck: Boolean(options.godotCommand),
  });
  const exportTemplates = {
    toolId: "godot-export-templates",
    available: templatesBinary.available,
    required: false,
    ...(templatesBinary.resolvedPath ? { resolvedPath: templatesBinary.resolvedPath } : {}),
    ...(templatesBinary.versionMatch && godotBinary.version
      ? { version: godotBinary.version }
      : {}),
    detail: templatesBinary.detail,
  };

  let hasGraphicalSession = false;
  let graphicsDetail = "No display session available";
  if (options.hasDisplaySession === false) {
    graphicsDetail = "No display session available";
  } else if (!godotBinary.available || !godotBinary.resolvedPath) {
    graphicsDetail = `Cannot verify a graphics context: ${godotBinary.detail}`;
  } else {
    const implicitDisplay =
      options.hasDisplaySession ??
      (!process.env.VIDEOCREATOR_HEADLESS_ONLY &&
        (process.platform === "win32" || process.platform === "darwin"
          ? !process.env.CI
          : Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)));
    if (implicitDisplay) {
      if (options.probeGraphicalContext) {
        try {
          const custom = options.probeGraphicalContext(godotBinary.resolvedPath);
          hasGraphicalSession = custom.available;
          graphicsDetail = custom.detail;
        } catch (err) {
          hasGraphicalSession = false;
          graphicsDetail = `Godot graphics probe failed: ${err instanceof Error ? err.message : String(err)}`;
        }
      } else {
        hasGraphicalSession = false;
        graphicsDetail =
          "Display signal detected; call async probe_graphics_session to verify live GPU startup.";
      }
    }
  }

  return {
    godot: godotProbe,
    exportTemplates,
    versionMatch: templatesBinary.versionMatch,
    hasGraphicalSession,
    graphicsDetail,
  };
}

export async function probeGodotGraphicsAsync(
  options: GodotRuntimeProbeOptions = {},
): Promise<{ available: boolean; detail: string }> {
  if (options.hasDisplaySession === false) {
    return { available: false, detail: "No display session available" };
  }
  const godotBinary = probeGodotBinary({
    configuredCommand: options.godotCommand,
    bypassDisabledCheck: Boolean(options.godotCommand),
  });
  if (!godotBinary.available || !godotBinary.resolvedPath) {
    return { available: false, detail: `Cannot verify a graphics context: ${godotBinary.detail}` };
  }
  if (options.probeGraphicalContext) {
    return options.probeGraphicalContext(godotBinary.resolvedPath);
  }
  return probeGodotGraphicsSession(godotBinary.resolvedPath);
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

function digestFileArtifact(filePath: string, kind: string): GameArtifactDigest {
  const { sha256, size } = sha256FileStream(filePath);
  return { relativePath: path.resolve(filePath), sha256, bytes: size, kind };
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
  changedPaths: string[];
  validation: GameSourceValidationResult;
  lint: Pick<CheckResult, "verdict" | "summary" | "metrics">;
} {
  assertGameEnabled(input.bypassDisabledCheck);
  const driver = new GodotWorkspaceDriver(input.dataRoot);
  driver.ensureWorkspace(input.project, input.workspaceId, input.projectRoot);
  const currentRev = readGameWorkspace(input.projectRoot)?.revision ?? 1;
  const effectiveBaseRev = input.baseRevision ?? currentRev;
  if (input.baseRevision !== undefined && input.baseRevision !== currentRev) {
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
      baseRevision: effectiveBaseRev,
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

export async function runGameHeadlessCheck(input: {
  projectRoot: string;
  repoRoot?: string;
  testScript?: string;
  sceneOverride?: string;
  customArgs?: string[];
  quitAfter?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  probeOptions?: GodotRuntimeProbeOptions;
  useCache?: boolean;
}): Promise<{
  outcome: Pick<CheckResult, "verdict" | "summary" | "metrics">;
  job: GameJobRecord;
  cached: boolean;
}> {
  assertGameEnabled(Boolean(input.probeOptions?.godotCommand));
  const stateDir = resolveGameStateDir(input.projectRoot);
  const ledger = new GameJobLedger(stateDir);
  ledger.reconcileStaleRunningJobs();
  const workspace = readGameWorkspace(input.projectRoot);
  const workspaceRevision = workspace?.revision ?? 1;
  const contentHash = computeGameWorkspaceContentHash(input.projectRoot);

  let scriptHash: string | undefined;
  let scriptPath: string | undefined;
  if (input.testScript) {
    scriptPath = resolveGamePath(input.projectRoot, input.testScript.replace(/^res:\/\//, ""));
    if (!isFile(scriptPath)) {
      throw new Error(`Godot test script '${input.testScript}' does not exist.`);
    }
    scriptHash = sha256FileStream(scriptPath).sha256;
  }

  const effectiveScene = input.sceneOverride ?? workspace?.mainScene;
  const probe = probeGodotViaDriver(input.probeOptions);
  if (!probe.godot.available || !probe.godot.resolvedPath) {
    const jobId = platformShortId("gjob");
    const now = new Date().toISOString();
    const cacheKey = computeGameJobCacheKey({
      kind: "headless_check",
      workspaceRevision,
      contentHash,
      engineId: "godot4",
      scene: effectiveScene,
      testScriptHash: scriptHash,
      headlessOnly: true,
    });
    const job = ledger.upsert({
      jobId,
      kind: "headless_check",
      status: "unavailable",
      cacheKey,
      workspaceRevision,
      contentHash,
      engineId: "godot4",
      scene: effectiveScene,
      testScript: input.testScript,
      artifacts: [],
      errorCode: "BINARY_MISSING",
      error: probe.godot.detail,
      summary: probe.godot.detail,
      createdAt: now,
      updatedAt: now,
    });
    return {
      outcome: { verdict: "unavailable", summary: probe.godot.detail, metrics: { jobId } },
      job,
      cached: false,
    };
  }

  const cacheKey = computeGameJobCacheKey({
    kind: "headless_check",
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    engineVersion: probe.godot.version,
    scene: effectiveScene,
    testScriptHash: scriptHash,
    headlessOnly: true,
  });
  if (input.useCache) {
    const cached = ledger.findCachedCompleted(cacheKey);
    if (cached) {
      return {
        outcome: {
          verdict: "passed",
          summary: cached.summary ?? "Reused cached headless verification.",
          metrics: { jobId: cached.jobId, cached: true },
        },
        job: cached,
        cached: true,
      };
    }
  }

  const jobId = platformShortId("gjob");
  const now = new Date().toISOString();
  const controller = new AbortController();
  activeJobControllers.set(jobId, controller);
  const combinedSignal = input.signal
    ? AbortSignal.any([input.signal, controller.signal])
    : controller.signal;

  ledger.upsert({
    jobId,
    kind: "headless_check",
    status: "running",
    cacheKey,
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    engineVersion: probe.godot.version,
    scene: effectiveScene,
    testScript: input.testScript,
    artifacts: [],
    summary: "Running Godot headless check",
    createdAt: now,
    updatedAt: now,
  });

  try {
    const slot = buildGodotSlot(input.probeOptions);
    const bypass = Boolean(input.probeOptions?.godotCommand);
    const invokeDirect = (action: string, args: Record<string, unknown>) =>
      bypass
        ? godotToolDriver.invoke!(slot, {
            action,
            cwd: input.projectRoot,
            repoRoot: input.repoRoot,
            timeoutMs: input.timeoutMs ?? 60_000,
            signal: combinedSignal,
            args: {
              ...args,
              bypassDisabledCheck: true,
              godotCommand: input.probeOptions?.godotCommand,
            },
          })
        : defaultToolDriverRegistry.invoke("godot", slot, {
            action,
            cwd: input.projectRoot,
            repoRoot: input.repoRoot,
            timeoutMs: input.timeoutMs ?? 60_000,
            signal: combinedSignal,
            args,
          });

    const importRes = await invokeDirect("import_scan", { projectDir: input.projectRoot });
    let finalRes = importRes;
    if (importRes.ok) {
      let args: string[];
      if (input.customArgs && input.customArgs.length > 0) {
        const separator = input.customArgs.indexOf("--");
        const flags = separator < 0 ? input.customArgs : input.customArgs.slice(0, separator);
        if (flags.some((a) => ["--version", "--help", "-h", "-?"].includes(a))) {
          throw new Error("Godot checker arguments must run a project check.");
        }
        args = input.customArgs.filter((a) => a !== "--headless");
      } else if (scriptPath) {
        args = ["--script", scriptPath];
      } else {
        args = ["--quit-after", String(input.quitAfter ?? 1)];
      }
      finalRes = await invokeDirect("run_headless", {
        projectDir: input.projectRoot,
        args,
        quitAfter: input.quitAfter ?? 60,
      });
    }

    const errors = extractGodotErrorLines(`${finalRes.stdout ?? ""}\n${finalRes.stderr ?? ""}`);
    const classified = finalRes.ok
      ? undefined
      : classifyGodotFailure({
          message: finalRes.error,
          stdout: finalRes.stdout,
          stderr: finalRes.stderr,
          exitCode: finalRes.exitCode,
          aborted: finalRes.data?.aborted === true,
          timedOut: finalRes.data?.timedOut === true,
        });
    const status = finalRes.ok
      ? "completed"
      : classified?.code === "CANCELLED"
        ? "cancelled"
        : "failed";
    const summary = finalRes.ok
      ? "Godot headless import and check completed successfully"
      : (classified?.message ?? finalRes.error ?? "Godot headless check failed");
    const updated = ledger.updateStatus(jobId, {
      status,
      ...(classified ? { errorCode: classified.code, error: classified.message } : {}),
      summary,
    });
    return {
      outcome: {
        verdict: status === "completed" ? "passed" : "failed",
        summary,
        metrics: {
          jobId,
          exitCode: finalRes.exitCode,
          errors,
          ...(classified ? { errorCode: classified.code } : {}),
          skippedBecauseCancelled: updated.skippedBecauseCancelled,
        },
      },
      job: updated.job,
      cached: false,
    };
  } catch (err) {
    const classified = classifyGodotFailure({
      message: err instanceof Error ? err.message : String(err),
      aborted: combinedSignal.aborted,
    });
    const updated = ledger.updateStatus(jobId, {
      status: classified.code === "CANCELLED" ? "cancelled" : "failed",
      errorCode: classified.code,
      error: classified.message,
      summary: classified.message,
    });
    return {
      outcome: {
        verdict: "failed",
        summary: classified.message,
        metrics: { jobId, errorCode: classified.code },
      },
      job: updated.job,
      cached: false,
    };
  } finally {
    activeJobControllers.delete(jobId);
  }
}

export async function runGameVisualCapture(input: {
  projectRoot: string;
  repoRoot?: string;
  scene?: string;
  label?: string;
  waitFrames?: number;
  captureOptions?: GameCapturePlan;
  includeHitboxOverlay?: boolean;
  headlessOnly?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  probeOptions?: GodotRuntimeProbeOptions;
}): Promise<{ capture: GameCaptureOutcome; job: GameJobRecord }> {
  assertGameEnabled(Boolean(input.probeOptions?.godotCommand));
  const stateDir = resolveGameStateDir(input.projectRoot);
  const ledger = new GameJobLedger(stateDir);
  const workspace = readGameWorkspace(input.projectRoot);
  const workspaceRevision = workspace?.revision ?? 1;
  const contentHash = computeGameWorkspaceContentHash(input.projectRoot);
  const jobId = platformShortId("gcap");
  const now = new Date().toISOString();
  const cacheKey = computeGameJobCacheKey({
    kind: "visual_capture",
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    scene: input.scene ?? workspace?.mainScene,
    headlessOnly: input.headlessOnly,
  });

  const controller = new AbortController();
  activeJobControllers.set(jobId, controller);
  const signal = input.signal
    ? AbortSignal.any([input.signal, controller.signal])
    : controller.signal;

  ledger.upsert({
    jobId,
    kind: "visual_capture",
    status: "running",
    cacheKey,
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    scene: input.scene ?? workspace?.mainScene,
    artifacts: [],
    summary: "Running Godot visual capture",
    createdAt: now,
    updatedAt: now,
  });

  try {
    const capturePlan = input.includeHitboxOverlay
      ? { ...input.captureOptions, debugCollisions: true }
      : input.captureOptions;
    const capture = await captureGameScene({
      projectRoot: input.projectRoot,
      stateDir,
      jobId,
      scene: input.scene,
      label: input.label,
      waitFrames: input.waitFrames,
      capturePlan,
      timeoutMs: input.timeoutMs,
      signal,
      godotSlot: buildGodotSlot(input.probeOptions),
      godotCommand: input.probeOptions?.godotCommand,
      repoRoot: input.repoRoot,
      hasDisplaySession: input.probeOptions?.hasDisplaySession,
      headlessOnly: input.headlessOnly,
    });
    const artifacts: GameArtifactDigest[] =
      capture.verdict === "passed" && capture.capturePath
        ? [digestFileArtifact(capture.capturePath, "image")]
        : [];
    if (capture.verdict === "passed" && capturePlan?.debugCollisions === true) {
      atomicWritePlatformFile(
        stateDir,
        path.join(capture.captureDir, "capture-manifest.json"),
        '{"hasHitboxOverlay":true}\n',
      );
    }
    const status =
      capture.verdict === "passed"
        ? "completed"
        : capture.verdict === "unavailable"
          ? "unavailable"
          : capture.errorCode === "CANCELLED"
            ? "cancelled"
            : "failed";
    const { job } = ledger.updateStatus(jobId, {
      status,
      artifacts,
      errorCode: capture.errorCode,
      error: status === "completed" ? undefined : capture.summary,
      summary: capture.summary,
    });
    return { capture, job };
  } finally {
    activeJobControllers.delete(jobId);
  }
}

export async function runGameCaptureSheet(input: {
  projectRoot: string;
  repoRoot?: string;
  states?: Parameters<typeof captureGameSheet>[0]["states"];
  scene?: string;
  label?: string;
  waitFrames?: number;
  captureOptions?: GameCapturePlan;
  includeHitboxOverlay?: boolean;
  headlessOnly?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  probeOptions?: GodotRuntimeProbeOptions;
}): Promise<{ sheet: GameCaptureSheetOutcome; job: GameJobRecord }> {
  assertGameEnabled(Boolean(input.probeOptions?.godotCommand));
  const stateDir = resolveGameStateDir(input.projectRoot);
  const ledger = new GameJobLedger(stateDir);
  const workspace = readGameWorkspace(input.projectRoot);
  const workspaceRevision = workspace?.revision ?? 1;
  const contentHash = computeGameWorkspaceContentHash(input.projectRoot);
  const jobId = platformShortId("gsheet");
  const now = new Date().toISOString();
  const states = (input.states?.length ? input.states : [{ label: input.label ?? "boot" }]).map(
    (state) => ({ ...input.captureOptions, scene: input.scene, ...state }),
  );
  const cacheKey = computeGameJobCacheKey({
    kind: "capture_sheet",
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    mode: JSON.stringify({
      states,
      waitFrames: input.waitFrames,
      includeHitboxOverlay: input.includeHitboxOverlay,
    }),
    headlessOnly: input.headlessOnly,
  });

  const controller = new AbortController();
  activeJobControllers.set(jobId, controller);
  const signal = input.signal
    ? AbortSignal.any([input.signal, controller.signal])
    : controller.signal;

  ledger.upsert({
    jobId,
    kind: "capture_sheet",
    status: "running",
    cacheKey,
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    artifacts: [],
    summary: "Running Godot multi-state capture sheet",
    createdAt: now,
    updatedAt: now,
  });

  try {
    const sheet = await captureGameSheet({
      projectRoot: input.projectRoot,
      stateDir,
      jobId,
      states,
      waitFrames: input.waitFrames,
      includeHitboxOverlay: input.includeHitboxOverlay,
      timeoutMs: input.timeoutMs,
      signal,
      godotSlot: buildGodotSlot(input.probeOptions),
      godotCommand: input.probeOptions?.godotCommand,
      repoRoot: input.repoRoot,
      hasDisplaySession: input.probeOptions?.hasDisplaySession,
      headlessOnly: input.headlessOnly,
    });
    const artifacts: GameArtifactDigest[] = sheet.capturePaths.map((p) =>
      digestFileArtifact(p, "image"),
    );
    if (sheet.contactSheetPath && isFile(sheet.contactSheetPath)) {
      artifacts.push(digestFileArtifact(sheet.contactSheetPath, "image"));
    }
    const status =
      sheet.verdict === "passed"
        ? "completed"
        : sheet.verdict === "unavailable"
          ? "unavailable"
          : "failed";
    const { job } = ledger.updateStatus(jobId, {
      status,
      artifacts,
      error: status === "completed" ? undefined : sheet.summary,
      summary: sheet.summary,
    });
    return { sheet, job };
  } finally {
    activeJobControllers.delete(jobId);
  }
}

export async function runGameMovieCapture(input: {
  projectRoot: string;
  repoRoot?: string;
  scene?: string;
  label?: string;
  fps?: number;
  frames?: number;
  format?: "avi" | "png" | "mp4";
  transcodeMp4?: boolean;
  captureOptions?: GameCapturePlan;
  headlessOnly?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  probeOptions?: GodotRuntimeProbeOptions;
}): Promise<{
  capture: {
    verdict: "passed" | "failed" | "unavailable";
    summary: string;
    outputPaths: string[];
  };
  job: GameJobRecord;
}> {
  const { projectRoot, repoRoot, probeOptions } = input;
  const godotCommand = probeOptions?.godotCommand;
  assertGameEnabled(Boolean(godotCommand));
  const stateDir = resolveGameStateDir(projectRoot);
  const ledger = new GameJobLedger(stateDir);
  const workspace = readGameWorkspace(projectRoot);
  const scene = input.scene ?? workspace?.mainScene;
  const scenePath = scene?.replace(/^res:\/\//, "");
  if (scenePath) resolveGamePath(projectRoot, scenePath);
  const jobId = platformShortId("gmovie");
  const name = input.label?.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 100) || "gameplay";
  const outputPath = path.join(stateDir, "movies", jobId, `${name}.${input.format ?? "avi"}`);
  const now = new Date().toISOString();
  const workspaceRevision = workspace?.revision ?? 1;
  const contentHash = computeGameWorkspaceContentHash(projectRoot);
  // Movie recording is tracked under the existing capture kind for ledger compatibility.
  const kind = "visual_capture";
  ledger.upsert({
    jobId,
    kind,
    status: "running",
    cacheKey: computeGameJobCacheKey({
      kind,
      workspaceRevision,
      contentHash,
      engineId: "godot4",
      scene,
      headlessOnly: input.headlessOnly,
      mode: JSON.stringify({
        action: "record_movie",
        fps: input.fps,
        frames: input.frames,
        format: input.format,
        transcodeMp4: input.transcodeMp4,
        captureOptions: input.captureOptions,
      }),
    }),
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    scene,
    targetPath: outputPath,
    artifacts: [],
    summary: "Recording Godot gameplay movie.",
    createdAt: now,
    updatedAt: now,
  });

  const controller = new AbortController();
  activeJobControllers.set(jobId, controller);
  const signal = input.signal
    ? AbortSignal.any([input.signal, controller.signal])
    : controller.signal;
  const failure = (summary: string, errorCode: string) => {
    const verdict =
      errorCode === "GRAPHICS_UNAVAILABLE" || errorCode === "BINARY_MISSING"
        ? ("unavailable" as const)
        : ("failed" as const);
    const { job } = ledger.updateStatus(jobId, {
      status: errorCode === "CANCELLED" ? "cancelled" : verdict,
      errorCode,
      error: summary,
      summary,
    });
    return { capture: { verdict, summary, outputPaths: [] }, job };
  };
  try {
    signal.throwIfAborted();
    if (input.headlessOnly || probeOptions?.hasDisplaySession === false) {
      return failure(
        "Movie recording requires a graphical display session.",
        "GRAPHICS_UNAVAILABLE",
      );
    }
    const result = await godotToolDriver.invoke!(buildGodotSlot(probeOptions), {
      action: "record_movie",
      cwd: projectRoot,
      repoRoot,
      timeoutMs: input.timeoutMs ?? 120_000,
      signal,
      args: {
        projectDir: projectRoot,
        outputPath,
        sceneResource: scenePath ? `res://${scenePath.replaceAll("\\", "/")}` : undefined,
        fps: input.fps,
        frames: input.frames,
        transcodeMp4: input.transcodeMp4,
        capturePlan: input.captureOptions,
        bypassDisabledCheck: Boolean(godotCommand),
        godotCommand,
      },
    });
    signal.throwIfAborted();
    if (!result.ok) {
      const error = classifyGodotFailure({
        message: result.error,
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        aborted: result.data?.aborted === true,
        timedOut: result.data?.timedOut === true,
      });
      return failure(error.message, error.code);
    }
    const outputPaths = result.outputPaths ?? [];
    const verification = await godotToolDriver.verifyArtifact!({
      repoRoot,
      artifactPaths: outputPaths,
    });
    signal.throwIfAborted();
    if (!verification.ok)
      return failure(verification.blockingIssues.join("; "), "MOVIE_ARTIFACT_INVALID");
    const summary = `Verified ${outputPaths.length} Godot movie output file(s).`;
    const { job } = ledger.updateStatus(jobId, {
      status: "completed",
      targetPath: outputPaths[0],
      artifacts: outputPaths.map((file) => digestFileArtifact(file, "godot_movie")),
      summary,
    });
    return { capture: { verdict: "passed", summary, outputPaths }, job };
  } catch (error) {
    const classified = classifyGodotFailure({
      message: error instanceof Error ? error.message : String(error),
      aborted: signal.aborted,
    });
    return failure(classified.message, classified.code);
  } finally {
    activeJobControllers.delete(jobId);
  }
}

export function approveGameSlice(input: {
  projectRoot: string;
  jobId: string;
  verdict: "approved" | "rejected";
  expectedContentHash?: string;
  expectedSha256Map?: Record<string, string>;
  notes?: string;
  approvedBy?: string;
  headlessPassed?: boolean;
  allowVisualUnverified?: boolean;
  visualReviewId?: string;
  visualReviewVerdict?: "approve" | "revise" | "needs_brain_visual_review";
}): { job: GameJobRecord; receipt: VerifiedSliceReceipt } {
  const stateDir = resolveGameStateDir(input.projectRoot);
  const ledger = new GameJobLedger(stateDir);
  const liveHash = computeGameWorkspaceContentHash(input.projectRoot);
  return ledger.approveSlice({
    jobId: input.jobId,
    verdict: input.verdict,
    expectedContentHash: input.expectedContentHash ?? liveHash,
    expectedSha256Map: input.expectedSha256Map,
    artifactBaseDir: stateDir,
    notes: input.notes,
    approvedBy: input.approvedBy,
    headlessPassed: input.headlessPassed,
    allowVisualUnverified: input.allowVisualUnverified,
    visualReviewId: input.visualReviewId,
    visualReviewVerdict: input.visualReviewVerdict,
  });
}

export function checkGameExportReadiness(input: {
  projectRoot?: string;
  preset?: string;
  probeOptions?: GodotRuntimeProbeOptions;
}): Pick<CheckResult, "verdict" | "summary" | "metrics"> {
  const probe = probeGodotViaDriver(input.probeOptions);
  if (!probe.godot.available) {
    return { verdict: "unavailable", summary: probe.godot.detail, metrics: {} };
  }
  if (!probe.exportTemplates.available || !probe.versionMatch) {
    return { verdict: "unavailable", summary: probe.exportTemplates.detail, metrics: {} };
  }
  let presets: string[] = [];
  if (input.projectRoot) {
    presets = listExportPresetNames(input.projectRoot);
    if (input.preset && !presets.includes(input.preset)) {
      return {
        verdict: "failed",
        summary: `Export preset '${input.preset}' not found in export_presets.cfg (found: [${presets.join(", ")}]).`,
        metrics: { version: probe.godot.version, versionMatch: probe.versionMatch, presets },
      };
    }
  }
  return {
    verdict: "passed",
    summary: `Godot export template preflight passed. ${probe.exportTemplates.detail}`,
    metrics: {
      version: probe.godot.version,
      versionMatch: probe.versionMatch,
      presets,
      templatesProbe: godotTemplatesToolDriver.id,
    },
  };
}

export function upsertGameExportPreset(input: {
  dataRoot: string;
  project: CreationProject;
  workspaceId: string;
  projectRoot: string;
  preset: GodotExportPresetInput;
  bypassDisabledCheck?: boolean;
}) {
  assertGameEnabled(input.bypassDisabledCheck);
  const driver = new GodotWorkspaceDriver(input.dataRoot);
  driver.ensureWorkspace(input.project, input.workspaceId, input.projectRoot);
  const updated = upsertExportPresetConfig(input.projectRoot, input.preset);
  const currentRev = readGameWorkspace(input.projectRoot)?.revision ?? 1;
  driver.applyPatch(
    input.project,
    {
      workspaceKind: "game",
      workspaceId: input.workspaceId,
      patchKind: "godot_project_patch",
      baseRevision: currentRev,
      summary: `Register export preset '${input.preset.name}'`,
      payload: { exportPresets: updated.presets },
    },
    { workspaceRootOverride: input.projectRoot },
  );
  return updated;
}

export async function exportGameProject(input: {
  projectRoot: string;
  repoRoot?: string;
  preset: string;
  filename: string;
  debug?: boolean;
  pack?: boolean;
  outputDir?: string;
  requireVisualVerified?: boolean;
  allowUnverifiedSlice?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  probeOptions?: GodotRuntimeProbeOptions;
}): Promise<{
  ok: boolean;
  verdict: "passed" | "failed" | "unavailable";
  summary: string;
  outputPath?: string;
  sha256?: string;
  bytes?: number;
  job: GameJobRecord;
}> {
  assertGameEnabled(Boolean(input.probeOptions?.godotCommand));
  const readiness = checkGameExportReadiness({
    projectRoot: input.projectRoot,
    preset: input.preset,
    probeOptions: input.probeOptions,
  });
  const stateDir = resolveGameStateDir(input.projectRoot);
  const ledger = new GameJobLedger(stateDir);
  const workspace = readGameWorkspace(input.projectRoot);
  const workspaceRevision = workspace?.revision ?? 1;
  const contentHash = computeGameWorkspaceContentHash(input.projectRoot);
  const kind = input.debug ? "export_debug" : "export_release";
  const action = input.pack ? "export_pack" : kind;
  const cacheKey = computeGameJobCacheKey({
    kind,
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    preset: input.preset,
    exportDebug: input.debug === true,
    ...(input.pack ? { mode: action } : {}),
  });

  if (readiness.verdict !== "passed") {
    const mappedVerdict: "failed" | "unavailable" =
      readiness.verdict === "unavailable" ? "unavailable" : "failed";
    const now = new Date().toISOString();
    const job = ledger.upsert({
      jobId: platformShortId("gexp"),
      kind,
      status: mappedVerdict,
      cacheKey,
      workspaceRevision,
      contentHash,
      engineId: "godot4",
      preset: input.preset,
      artifacts: [],
      errorCode:
        mappedVerdict === "unavailable" ? "TEMPLATE_VERSION_MISMATCH" : "EXPORT_PRESET_MISSING",
      error: readiness.summary,
      summary: readiness.summary,
      createdAt: now,
      updatedAt: now,
    });
    return { ok: false, verdict: mappedVerdict, summary: readiness.summary, job };
  }

  ledger.assertCanExport({
    expectedContentHash: contentHash,
    requireVisualVerified: input.requireVisualVerified,
    allowUnverifiedSlice: input.allowUnverifiedSlice,
  });

  const safeName = path.basename(input.filename.replaceAll("\\", "/")).trim();
  if (!/^[A-Za-z0-9_][A-Za-z0-9_. -]{0,159}$/.test(safeName)) {
    throw new Error(`Invalid Godot export output filename '${input.filename}'.`);
  }
  const exportDir = input.outputDir
    ? path.resolve(input.outputDir)
    : path.join(input.projectRoot, "exports");
  fs.mkdirSync(exportDir, { recursive: true });
  const outputPath = path.join(exportDir, safeName);
  const jobId = platformShortId("gexp");
  const now = new Date().toISOString();
  const controller = new AbortController();
  activeJobControllers.set(jobId, controller);
  const signal = input.signal
    ? AbortSignal.any([input.signal, controller.signal])
    : controller.signal;

  ledger.upsert({
    jobId,
    kind,
    status: "running",
    cacheKey,
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    preset: input.preset,
    targetPath: outputPath,
    artifacts: [],
    summary: `Exporting '${input.preset}' (${input.debug ? "debug" : "release"})`,
    createdAt: now,
    updatedAt: now,
  });

  try {
    const slot = buildGodotSlot(input.probeOptions);
    const bypass = Boolean(input.probeOptions?.godotCommand);
    const invokeRes = bypass
      ? await godotToolDriver.invoke!(slot, {
          action,
          cwd: input.projectRoot,
          repoRoot: input.repoRoot,
          timeoutMs: input.timeoutMs ?? 180_000,
          signal,
          args: {
            projectDir: input.projectRoot,
            preset: input.preset,
            outputPath,
            bypassDisabledCheck: true,
            godotCommand: input.probeOptions?.godotCommand,
          },
        })
      : await defaultToolDriverRegistry.invoke("godot", slot, {
          action,
          cwd: input.projectRoot,
          repoRoot: input.repoRoot,
          timeoutMs: input.timeoutMs ?? 180_000,
          signal,
          args: { projectDir: input.projectRoot, preset: input.preset, outputPath },
        });
    if (!invokeRes.ok) {
      const classified = classifyGodotFailure({
        message: invokeRes.error,
        stdout: invokeRes.stdout,
        stderr: invokeRes.stderr,
        exitCode: invokeRes.exitCode,
        aborted: invokeRes.data?.aborted === true,
        timedOut: invokeRes.data?.timedOut === true,
      });
      const { job } = ledger.updateStatus(jobId, {
        status: classified.code === "CANCELLED" ? "cancelled" : "failed",
        errorCode: classified.code,
        error: classified.message,
        summary: classified.message,
      });
      return { ok: false, verdict: "failed", summary: classified.message, job };
    }
    const verify = await godotToolDriver.verifyArtifact!({
      filePath: outputPath,
      repoRoot: input.repoRoot,
    });
    if (!verify.ok) {
      const errText = verify.blockingIssues.join("; ");
      const { job } = ledger.updateStatus(jobId, {
        status: "failed",
        errorCode: "EXPORT_ARTIFACT_INVALID",
        error: errText,
        summary: errText,
      });
      return { ok: false, verdict: "failed", summary: errText, job };
    }
    const digest = digestFileArtifact(
      outputPath,
      input.pack ? "godot_export_pack" : "godot_export",
    );
    const { job } = ledger.updateStatus(jobId, {
      status: "completed",
      targetPath: outputPath,
      artifacts: [digest],
      summary: `Godot ${input.pack ? "pack" : input.debug ? "debug" : "release"} export verified (${safeName}, ${digest.bytes} bytes).`,
    });
    return {
      ok: true,
      verdict: "passed",
      summary: job.summary ?? "Godot export completed.",
      outputPath,
      sha256: digest.sha256,
      bytes: digest.bytes,
      job,
    };
  } finally {
    activeJobControllers.delete(jobId);
  }
}

export interface GameStoredVisualReview {
  reviewId: string;
  round: number;
  reviewer: string;
  verdict: string;
  summary: string;
  blockingCount: number;
  gameScorecard?: PlatformGameScorecard;
  report?: PlatformVisualReviewReport;
  openFindings?: PlatformOpenFinding[];
  contentHash?: string;
  createdAt: string;
}

export function readGameVisualReviews(projectRoot: string): GameStoredVisualReview[] {
  const reviewsPath = path.join(resolveGameStateDir(projectRoot), "reviews.json");
  if (!isFile(reviewsPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(reviewsPath, "utf8")) as unknown;
    return Array.isArray(parsed) ? (parsed as GameStoredVisualReview[]) : [];
  } catch {
    return [];
  }
}

export function recordGameVisualReview(
  projectRoot: string,
  entry: Omit<GameStoredVisualReview, "round" | "contentHash" | "createdAt"> & {
    round?: number;
    contentHash?: string;
    createdAt?: string;
  },
): GameStoredVisualReview {
  const stateDir = resolveGameStateDir(projectRoot);
  fs.mkdirSync(stateDir, { recursive: true });
  const existing = readGameVisualReviews(projectRoot);
  const record: GameStoredVisualReview = {
    reviewId: entry.reviewId,
    round: entry.round ?? existing.length + 1,
    reviewer: entry.reviewer,
    verdict: entry.verdict,
    summary: entry.summary,
    blockingCount: entry.blockingCount,
    ...(entry.gameScorecard ? { gameScorecard: entry.gameScorecard } : {}),
    ...(entry.report ? { report: entry.report } : {}),
    ...(entry.openFindings ? { openFindings: entry.openFindings } : {}),
    contentHash:
      entry.contentHash ??
      (fs.existsSync(projectRoot) ? computeGameWorkspaceContentHash(projectRoot) : undefined),
    createdAt: entry.createdAt ?? new Date().toISOString(),
  };
  existing.push(record);
  atomicWritePlatformFile(
    stateDir,
    path.join(stateDir, "reviews.json"),
    `${JSON.stringify(existing, null, 2)}\n`,
  );
  return record;
}

function truncateFindingMessage(raw: string): string {
  return raw
    .trim()
    .slice(0, 1800)
    .replace(/[\uD800-\uDBFF]$/u, "");
}

export function extractOpenFindingsFromGameReviewHistory(
  history: GameStoredVisualReview[],
  callerIssues?: string[],
): PlatformOpenFinding[] {
  const findings = new Map<string, PlatformOpenFinding>();
  const closed = new Set<string>();
  for (const { round, report, openFindings } of history) {
    for (const finding of openFindings ?? []) {
      if (closed.has(finding.findingId)) continue;
      findings.set(finding.findingId, {
        ...finding,
        message: truncateFindingMessage(finding.message) || "Visual review finding",
      });
    }
    if (!report) continue;
    (report.issues ?? []).forEach((issue, index) => {
      if (issue.severity !== "blocking") return;
      if (/^Unresolved prior-round open findings block approval:/i.test(issue.message.trim()))
        return;
      const slug = issue.message
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .slice(0, 40)
        .replace(/_$/, "");
      const findingId = `r${round}_issue_${index + 1}_${slug || "blocking"}`;
      if (closed.has(findingId)) return;
      findings.set(findingId, {
        findingId,
        targetId: issue.targetId,
        severity: "blocking",
        category: issue.category,
        message: truncateFindingMessage(issue.message) || "Visual review finding",
        round,
        source: "issue",
      });
    });
    (report.styleFidelityFindings ?? []).forEach((finding, index) => {
      const status = /^\s*(?:\[(partial|fail)\]|(partial|fail)\b)/i.exec(finding);
      if (!status) return;
      const findingId = `r${round}_finding_${index + 1}`;
      if (closed.has(findingId)) return;
      findings.set(findingId, {
        findingId,
        targetId: report.projectId,
        severity: (status[1] ?? status[2])?.toLowerCase() === "fail" ? "blocking" : "partial",
        category: "style_fidelity",
        message: truncateFindingMessage(finding),
        round,
        source: "finding",
      });
    });
    for (const [findingId, finding] of findings) {
      if (!isGameReviewFindingClosed(finding, report)) continue;
      findings.delete(findingId);
      closed.add(findingId);
    }
  }
  const priority = { blocking: 0, partial: 1, suggestion: 2 };
  const open = [...findings.values()]
    .sort(
      (left, right) =>
        Number(left.source === "caller") - Number(right.source === "caller") ||
        priority[left.severity] - priority[right.severity] ||
        right.round - left.round,
    )
    .slice(0, 32);
  const seen = new Set([...findings.values()].map((finding) => finding.message.toLowerCase()));
  const latest = history.at(-1);
  const targetId = history.findLast((entry) => entry.report)?.report?.projectId ?? "game";
  for (const issue of callerIssues ?? []) {
    if (open.length >= 32) break;
    const message = truncateFindingMessage(issue);
    const key = message.toLowerCase();
    const findingId = `caller_${sha256CanonicalJson(key).slice(0, 16)}`;
    if (!message || seen.has(key) || closed.has(findingId)) continue;
    seen.add(key);
    open.push({
      findingId,
      targetId,
      severity: "blocking",
      category: "style_fidelity",
      message,
      round: (latest?.round ?? 0) + 1,
      source: "caller",
    });
  }
  return open;
}

export async function runGameBatchCheck(input: {
  projectRoot: string;
  repoRoot?: string;
  testScripts?: string[];
  scenes?: string[];
  retryFailedOnly?: boolean;
  quitAfter?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  probeOptions?: GodotRuntimeProbeOptions;
}): Promise<{
  total: number;
  passed: number;
  failed: number;
  unavailable: number;
  skippedCached: number;
  results: Array<{
    target: string;
    verdict: "passed" | "failed" | "unavailable";
    cached: boolean;
    jobId: string;
    summary: string;
  }>;
  job: GameJobRecord;
}> {
  assertGameEnabled(Boolean(input.probeOptions?.godotCommand));
  const stateDir = resolveGameStateDir(input.projectRoot);
  const ledger = new GameJobLedger(stateDir);
  const workspace = readGameWorkspace(input.projectRoot);
  const workspaceRevision = workspace?.revision ?? 1;
  const contentHash = computeGameWorkspaceContentHash(input.projectRoot);
  const targets: Array<{ kind: "script" | "scene"; value: string }> = [
    ...(input.testScripts ?? []).map((value) => ({ kind: "script" as const, value })),
    ...(input.scenes ?? []).map((value) => ({ kind: "scene" as const, value })),
  ];
  if (targets.length === 0) {
    targets.push({ kind: "scene", value: workspace?.mainScene ?? "scenes/main.tscn" });
  }

  const results: Array<{
    target: string;
    verdict: "passed" | "failed" | "unavailable";
    cached: boolean;
    jobId: string;
    summary: string;
  }> = [];
  let passed = 0;
  let failed = 0;
  let unavailable = 0;
  let skippedCached = 0;

  const batchJobId = platformShortId("gbatch");
  const now = new Date().toISOString();
  const batchCacheKey = computeGameJobCacheKey({
    kind: "batch_check",
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    mode: JSON.stringify({ targets, retryFailedOnly: input.retryFailedOnly === true }),
  });
  ledger.upsert({
    jobId: batchJobId,
    kind: "batch_check",
    status: "running",
    cacheKey: batchCacheKey,
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    artifacts: [],
    summary: `Running batch check across ${targets.length} target(s)`,
    createdAt: now,
    updatedAt: now,
  });

  const summaryDir = path.join(stateDir, "batches", batchJobId);
  const writeCheckpoint = (status: GameJobRecord["status"]) => {
    const summary = {
      batchJobId,
      status,
      total: targets.length,
      passed,
      failed,
      unavailable,
      skippedCached,
      results,
    };
    atomicWritePlatformFile(
      stateDir,
      path.join(summaryDir, "batch-summary.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
    );
    const lines = [
      "# Godot batch check",
      "",
      `Batch ${batchJobId} ? ${status}`,
      `${results.length}/${targets.length} checked ? ${passed} passed ? ${failed} failed ? ${unavailable} unavailable ? ${skippedCached} cached`,
      "",
      ...results.map(
        ({ target, verdict, cached, summary }) =>
          `- ${target} ? ${verdict}${cached ? " (cached)" : ""}. ${summary}`,
      ),
      "",
    ];
    atomicWritePlatformFile(stateDir, path.join(summaryDir, "batch-summary.md"), lines.join("\n"));
  };

  try {
    writeCheckpoint("running");
    for (const target of targets) {
      const check = await runGameHeadlessCheck({
        projectRoot: input.projectRoot,
        repoRoot: input.repoRoot,
        ...(target.kind === "script"
          ? { testScript: target.value }
          : {
              sceneOverride: target.value,
              customArgs: ["--quit-after", String(input.quitAfter ?? 1), target.value],
            }),
        quitAfter: input.quitAfter,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        probeOptions: input.probeOptions,
        useCache: input.retryFailedOnly === true,
      });
      const verdict = check.outcome.verdict;
      if (verdict === "passed") passed += 1;
      else if (verdict === "unavailable") unavailable += 1;
      else failed += 1;
      if (check.cached) skippedCached += 1;
      results.push({
        target: target.value,
        verdict: verdict === "passed" || verdict === "unavailable" ? verdict : "failed",
        cached: check.cached,
        jobId: check.job.jobId,
        summary: check.outcome.summary,
      });
      if (input.signal?.aborted || ledger.get(batchJobId)?.status === "cancelled") break;
      writeCheckpoint("running");
    }

    const batchStatus = input.signal?.aborted
      ? "cancelled"
      : failed > 0
        ? "failed"
        : unavailable > 0 && passed === 0
          ? "unavailable"
          : "completed";
    const { job } = ledger.updateStatus(batchJobId, {
      status: batchStatus,
      summary: `Batch check: ${passed} passed, ${failed} failed, ${unavailable} unavailable (${skippedCached} cached).`,
    });
    writeCheckpoint(job.status);
    return { total: targets.length, passed, failed, unavailable, skippedCached, results, job };
  } catch (error) {
    const summary = error instanceof Error ? error.message : String(error);
    const { job } = ledger.updateStatus(batchJobId, {
      status: input.signal?.aborted ? "cancelled" : "failed",
      error: summary,
      summary,
    });
    writeCheckpoint(job.status);
    throw error;
  }
}

export function buildGameDeliveryReport(input: {
  projectId: string;
  projectRoot: string;
  visualReviews?: Parameters<typeof buildGameReport>[0]["visualReviews"];
}): GameReportPackage {
  const ws = readGameWorkspace(input.projectRoot);
  const storedReviews = input.visualReviews ?? readGameVisualReviews(input.projectRoot);
  return buildGameReport({
    projectId: input.projectId,
    projectRoot: input.projectRoot,
    stateDir: resolveGameStateDir(input.projectRoot),
    engineId: ws?.engine ?? "godot4",
    workspaceRevision: ws?.revision,
    visualReviews: storedReviews,
  });
}

export function showGameDeliveryReport(input: {
  projectId: string;
  projectRoot: string;
  reportId?: string;
}): GameReportPackage {
  return showGameReport({
    projectId: input.projectId,
    projectRoot: input.projectRoot,
    stateDir: resolveGameStateDir(input.projectRoot),
    ...(input.reportId ? { reportId: input.reportId } : {}),
  });
}

export function cleanupGameWorkspace(input: {
  projectId: string;
  projectRoot: string;
  options?: z.input<typeof CleanupGameOptionsSchema>;
  referencedAssetPaths?: readonly string[];
}): GameCleanupReport {
  const stateDir = resolveGameStateDir(input.projectRoot);
  const ledger = new GameJobLedger(stateDir);
  const activeCount = ledger.list({ status: "running" }).length;
  return cleanupGameProject({
    projectId: input.projectId,
    projectRoot: input.projectRoot,
    stateDir,
    options: input.options,
    referencedAssetPaths: input.referencedAssetPaths,
    activeJobCount: activeCount,
  });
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

export function getGameAdvisories(input: {
  projectRoot: string;
  spec?: GamePromptSpec;
  hasGraphicalSession?: boolean;
  reviewerSameFamily?: boolean;
}): GameAdvisory[] {
  const ws = readGameWorkspace(input.projectRoot);
  const stateDir = resolveGameStateDir(input.projectRoot);
  const ledger = new GameJobLedger(stateDir);
  const receipt = ledger.readSliceReceipt();
  const liveContentHash = fs.existsSync(input.projectRoot)
    ? computeGameWorkspaceContentHash(input.projectRoot)
    : undefined;
  return analyzeGameProjectDirection({
    spec: input.spec,
    workspace: ws,
    hasExportPresetsCfg: isFile(resolveGamePath(input.projectRoot, "export_presets.cfg")),
    hasGraphicalSession: input.hasGraphicalSession,
    sliceReceiptContentHash: receipt?.contentHash,
    liveContentHash,
    reviewerSameFamily: input.reviewerSameFamily,
  });
}

export function findLatestPersistedCaptures(projectRoot: string): {
  capturePaths: string[];
  captureSha256Map: Record<string, string>;
  hasHitboxOverlay: boolean;
} {
  const stateDir = resolveGameStateDir(projectRoot);
  const ledger = new GameJobLedger(stateDir);
  const latest = ledger
    .list({ status: "completed" })
    .find(
      (job) =>
        job.kind === "capture_sheet" ||
        (job.kind === "visual_capture" &&
          !job.artifacts.some((artifact) => artifact.kind === "godot_movie")),
    );
  if (!latest) return { capturePaths: [], captureSha256Map: {}, hasHitboxOverlay: false };
  const capturePaths: string[] = [];
  const captureSha256Map: Record<string, string> = {};
  for (const art of latest.artifacts) {
    if (art.kind !== "image" && !/\.png$/i.test(art.relativePath)) continue;
    const capturePath = path.isAbsolute(art.relativePath)
      ? art.relativePath
      : resolveGamePath(stateDir, art.relativePath);
    if (!isFile(capturePath)) continue;
    const sha = sha256FileStream(capturePath).sha256;
    if (sha.toLowerCase() !== art.sha256.toLowerCase()) continue;
    capturePaths.push(capturePath);
    captureSha256Map[path.basename(capturePath)] = sha;
  }
  let hasHitboxOverlay = capturePaths.some((capturePath) =>
    /hitbox/i.test(path.basename(capturePath)),
  );
  if (!hasHitboxOverlay && capturePaths.length > 0) {
    const manifestPath = path.join(stateDir, "captures", latest.jobId, "capture-manifest.json");
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      hasHitboxOverlay = manifest?.hasHitboxOverlay === true;
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT")
        throw error;
    }
  }
  return { capturePaths, captureSha256Map, hasHitboxOverlay };
}

export function persistGameManifestFiles(input: {
  outRoot: string;
  projectId: string;
  spec: GamePromptSpec;
  bible?: ProjectBible;
  compiled: CompiledPrompt;
  specId?: string;
  proposalBundleId?: string;
  proposalOptionId?: string;
}): { compiledSpecPath: string; designManifestPath: string; manifest: GameDesignManifest } {
  fs.mkdirSync(input.outRoot, { recursive: true });
  const compiledSpecPath = path.join(input.outRoot, "compiled-spec.json");
  const designManifestPath = path.join(input.outRoot, "game-design-manifest.json");
  const manifest = compileGameDesignManifest(input);
  atomicWritePlatformFile(
    input.outRoot,
    compiledSpecPath,
    `${JSON.stringify(
      {
        compiledAt: input.compiled.createdAt,
        domain: "game",
        projectId: input.projectId,
        ...(input.specId ? { specId: input.specId } : {}),
        ...(input.proposalBundleId ? { proposalBundleId: input.proposalBundleId } : {}),
        ...(input.proposalOptionId ? { proposalOptionId: input.proposalOptionId } : {}),
        bible: input.bible,
        spec: input.spec,
        positivePrompt: input.compiled.positivePrompt,
        negativePrompt: input.compiled.negativePrompt,
        ...(input.compiled.executionTokens
          ? { executionTokens: input.compiled.executionTokens }
          : {}),
        digest: sha256Buffer(input.compiled.positivePrompt),
      },
      null,
      2,
    )}\n`,
  );
  atomicWritePlatformFile(
    input.outRoot,
    designManifestPath,
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return { compiledSpecPath, designManifestPath, manifest };
}
