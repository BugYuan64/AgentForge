import fs from "node:fs";
import path from "node:path";
import { transformSync } from "esbuild";
import { z } from "zod";
import type { WorkerAllocationSlot } from "../../../../platform/contracts/expertSlots.js";
import type {
  RoleContextFileValue,
  WorkerBatchItemResult,
  WorkerBatchRunOutcome,
  WorkerBatchRunRequest,
  WorkerBatchTaskInput,
} from "../../../../platform/contracts/roles.js";
import { normalizePlatformRelativePath } from "../../../../platform/core/paths.js";
import type { RoleExecutorRegistry } from "../../../../platform/executors/plugin.js";
import {
  DefaultWorkerPoolRolePort,
  defaultWorkerPoolRolePort,
  PersistedWorkerJobManager,
  type WorkerAsyncBatchStartResult,
  type WorkerJobRecord,
} from "../../../../platform/roles/index.js";
import {
  auditWebH5OfflineBundle,
  validateWebH5PatchFiles,
  type WebH5PublishTarget,
} from "../engines/webH5/webH5Sandbox.js";
import { readWebH5Workspace } from "../engines/webH5/webH5Workspace.js";
import { resolveGamePath, validateGodotWorkspace } from "../gameWorkspace.js";
import "../roleProfiles.js";
import { godotToolDriver } from "../drivers/godotDriver.js";
import { type GodotProbeOptions, probeGodotEnvironment } from "../gameAdapter.js";
import { buildGameCatalogInventory } from "../gamePresets.js";
import { runGameHeadlessCheck } from "./gameService.js";
import { extractFencedGameCode, validateGamePatchFiles } from "./gdscriptSandbox.js";
import { formatGameWorkerGuidance, loadCompiledGameSpec } from "./promptBridge.js";

export const GameWorkerRoleSchema = z.enum([
  "game_world_architect",
  "game_gameplay_coder",
  "game_level_math_coder",
  "game_scene_ui_coder",
  "game_audio_feel_coder",
  "game_playtest_coder",
  "game_script_coder",
  "game_scene_coder",
]);
export type GameWorkerRole = z.infer<typeof GameWorkerRoleSchema>;
export type GameWorkerEngineId = "godot4" | "web_h5";

const ContextFileValueSchema = z.union([
  z.string(),
  z.object({ kind: z.literal("inline"), content: z.string() }),
  z.object({ kind: z.literal("copy"), sourcePath: z.string().min(1) }),
]);

export const GameWorkerTaskSpecSchema = z.object({
  id: z.string().min(1),
  role: GameWorkerRoleSchema.default("game_script_coder"),
  targetPath: z.string().min(1),
  targetPaths: z.array(z.string().min(1)).max(16).optional(),
  objective: z.string().min(1),
  contextFiles: z.record(z.string(), ContextFileValueSchema).default({}),
  attachments: z.array(z.string().min(1)).max(8).optional(),
  resumeFromWorkDir: z.string().min(1).optional(),
  resolvedAnswers: z.record(z.string(), z.string()).optional(),
  styleSkills: z.array(z.string().min(1)).max(6).optional(),
  userStyleNotes: z.string().max(1500).optional(),
  timeoutSec: z.number().int().min(10).max(7200).optional(),
});
export type GameWorkerTaskSpec = z.infer<typeof GameWorkerTaskSpecSchema>;

export interface GameWorkerTaskResult {
  taskId: string;
  role: GameWorkerRole;
  targetPath: string;
  ok: boolean;
  status?: "succeeded" | "failed" | "needs_input";
  executorId?: string;
  model?: string;
  effort?: string;
  error?: string;
  writtenBytes?: number;
  attempts?: number;
  isolatedWorkDir?: string;
  deliveredFiles?: string[];
  partialOutputRecovered?: boolean;
  recoveredFiles?: string[];
  streamLogPaths?: string[];
  stagedSkillPaths?: string[];
  styleMode?: string;
  needsInput?: unknown;
  blockingQuestions?: unknown[];
  resumeWorkDir?: string;
  attemptTrace?: unknown[];
  audit?: unknown;
  validationIssues?: string[];
  durationMs: number;
}

export interface GameWorkerBatchResult {
  ok: boolean;
  role: GameWorkerRole;
  total: number;
  succeeded: number;
  failed: number;
  needsInputCount?: number;
  results: GameWorkerTaskResult[];
  stagedFiles: StagedGameFile[];
  registerScripts: string[];
  registerScenes: string[];
}

type StagedGameFile = { relativePath: string; content: string; encoding: "utf8" };

const SMOKE_SKIP_DIRS = new Set([".godot", ".vc-game", "exports", "reports", "node_modules"]);
const SMOKE_MAX_BINARY_BYTES = 64 * 1024 * 1024;
const GODOT_DELIVERABLE_EXTS = new Set([".gd", ".tscn", ".tres", ".gdshader"]);
const WEB_H5_DELIVERABLE_EXTS = new Set([
  ".js",
  ".mjs",
  ".ts",
  ".html",
  ".css",
  ".json",
  ".glsl",
  ".svg",
]);
const GAME_WORKER_GUIDANCE_FILE = "game-worker-guidance.md";
const SHARED_CONTEXT_MAX_FILES = 12;
const SHARED_CONTEXT_MAX_BYTES = 64 * 1024;

function normalizeResTarget(projectRoot: string, rawPath: string): string {
  const cleaned = rawPath.replace(/^res:\/\//, "");
  resolveGamePath(projectRoot, cleaned);
  return normalizePlatformRelativePath(cleaned);
}

function resolveWorkerEngine(
  projectRoot: string,
  explicit?: GameWorkerEngineId,
): GameWorkerEngineId {
  if (explicit) return explicit;
  const workspacePath = resolveGamePath(projectRoot, "workspace.json");
  if (!isRegularNonSymlinkFile(workspacePath)) return "godot4";
  const workspace = z
    .object({ engine: z.string().optional(), engineId: z.string().optional() })
    .parse(JSON.parse(fs.readFileSync(workspacePath, "utf8").replace(/^\uFEFF/, "")));
  const engine = workspace.engine ?? workspace.engineId;
  if (engine === undefined || engine === "godot4" || engine === "web_h5") return engine ?? "godot4";
  throw new Error(`Unsupported game worker engine '${engine}' in workspace.json.`);
}

function validateAndNormalizeTargets(
  projectRoot: string,
  tasks: readonly GameWorkerTaskSpec[],
  engineId: GameWorkerEngineId,
  defaultRole?: GameWorkerRole,
): Array<{
  task: GameWorkerTaskSpec;
  normalizedPath: string;
  normalizedPaths: string[];
}> {
  const schema = defaultRole
    ? GameWorkerTaskSpecSchema.extend({ role: GameWorkerRoleSchema.default(defaultRole) })
    : GameWorkerTaskSpecSchema;
  const seen = new Set<string>();
  return tasks.map((rawTask) => {
    const task = schema.parse(rawTask);
    const normalizedPath = normalizeResTarget(projectRoot, task.targetPath);
    const extras = (task.targetPaths ?? []).map((p) => normalizeResTarget(projectRoot, p));
    const normalizedPaths = [...new Set([normalizedPath, ...extras])];
    for (const target of normalizedPaths) {
      if (!isGameWorkerDeliverable(engineId, "game_world_architect", target)) {
        throw new Error(`Unsupported ${engineId} targetPath '${target}' for ${task.role}.`);
      }
      const key = target.toLowerCase();
      if (seen.has(key)) {
        throw new Error(`Duplicate game worker targetPath '${target}' in batch.`);
      }
      seen.add(key);
    }
    return { task, normalizedPath, normalizedPaths };
  });
}

function isRegularNonSymlinkFile(filePath: string): boolean {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  return Boolean(stat?.isFile() && !stat.isSymbolicLink());
}

export function buildGameWorkerContextFiles(
  projectRoot: string,
  task: Pick<GameWorkerTaskSpec, "contextFiles">,
  repoRoot?: string,
  engineId = resolveWorkerEngine(projectRoot),
): Record<string, RoleContextFileValue> {
  const files: Record<string, RoleContextFileValue> = {};
  const maybeCopy = (relSource: string, contextKey: string) => {
    const abs = path.join(projectRoot, relSource);
    if (isRegularNonSymlinkFile(abs)) {
      files[contextKey] = { kind: "copy", sourcePath: abs };
    }
  };
  maybeCopy("prompts/game-design-manifest.json", "game-design-manifest.json");
  maybeCopy("prompts/refined-spec.json", "refined-spec.json");
  maybeCopy("prompts/catalog-inventory.json", "catalog-inventory.json");
  if (!files["catalog-inventory.json"] && repoRoot) {
    files["catalog-inventory.json"] = {
      kind: "inline",
      content: `${JSON.stringify(buildGameCatalogInventory(repoRoot, { engineId }), null, 2)}\n`,
    };
  }
  maybeCopy("workspace.json", "workspace.json");
  const isWebH5 = engineId === "web_h5";
  if (isWebH5) {
    maybeCopy("index.html", "index.html");
  } else {
    maybeCopy("project.godot", "project.godot");
  }

  let sharedCount = 0;
  const sharedDirs = isWebH5 ? ["src/core", "src/shared"] : ["scripts/autoload", "scripts/core"];
  const sharedExtension = isWebH5 ? /\.(?:js|mjs|ts)$/i : /\.gd$/i;
  for (const subDir of sharedDirs) {
    const absDir = path.join(projectRoot, subDir);
    if (!fs.lstatSync(absDir, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const entry of fs.readdirSync(absDir, { recursive: true, withFileTypes: true })) {
      if (sharedCount >= SHARED_CONTEXT_MAX_FILES) break;
      if (!entry.isFile() || !sharedExtension.test(entry.name)) continue;
      const fullPath = path.join(entry.parentPath, entry.name);
      const stat = fs.lstatSync(fullPath, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > SHARED_CONTEXT_MAX_BYTES) {
        continue;
      }
      const rel = path.relative(projectRoot, fullPath).split(path.sep).join("/");
      files[`shared/${rel}`] = { kind: "copy", sourcePath: fullPath };
      sharedCount += 1;
    }
  }

  for (const [key, value] of Object.entries(task.contextFiles ?? {})) {
    files[key] = typeof value === "string" ? { kind: "inline", content: value } : value;
  }
  return files;
}

function buildTaskBrief(input: {
  task: GameWorkerTaskSpec;
  normalizedPaths: string[];
  engineId: GameWorkerEngineId;
  manifestSummary?: string;
  hasCompiledGuidance: boolean;
}): string {
  const isWebH5 = input.engineId === "web_h5";
  const outputLines = input.normalizedPaths.map((p) => {
    const output = outputPathForTarget(p, input.normalizedPaths);
    return `- \`output/${output}\` -> \`${isWebH5 ? "" : "res://"}${p}\``;
  });
  const lines = [
    `# Game Worker Task: ${input.task.id}`,
    "",
    `- **Role**: \`${input.task.role}\` (Zero-MCP, isolated sandbox)`,
    "- **Target Outputs**:",
    ...outputLines,
    ...(isWebH5
      ? [
          "- **Engine**: Web/H5 (offline browser game)",
          "- **Conventions**: follow `game-web-h5` rules. Use local dependencies and asset paths, honor forbiddenLiteralCopy, and keep gameplay controls and telemetry testable.",
        ]
      : [
          "- **Engine**: Godot 4.x / GDScript (`config_version=5`)",
          "- **Conventions**: follow `game-godot-4` rules; GDScript must begin with `extends` or `class_name`, avoid `OS.execute`/network APIs; `.tscn` starts with `[gd_scene`; `.gdshader` declares `shader_type`.",
        ]),
    "- If an unresolvable design ambiguity blocks safe implementation, write structured questions to `output/needs-input.json` instead of guessing.",
    "",
    "## Objective",
    input.task.objective,
  ];
  if (input.manifestSummary?.trim()) {
    lines.push("", "## Game Design Manifest Summary", input.manifestSummary.trim());
  }
  if (input.hasCompiledGuidance) {
    lines.push("", "Follow the compiled game guidance in `context/game-worker-guidance.md`.");
  }
  const ctxKeys = Object.keys(input.task.contextFiles);
  if (ctxKeys.length > 0) {
    lines.push("", "## Caller Context Files", ...ctxKeys.map((k) => `- \`context/${k}\``));
  }
  return `${lines.join("\n")}\n`;
}

function copyDirLightweight(srcDir: string, dstDir: string): void {
  const stat = fs.lstatSync(srcDir, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      if (SMOKE_SKIP_DIRS.has(entry.name)) continue;
      copyDirLightweight(srcPath, dstPath);
      continue;
    }
    if (!entry.isFile()) continue;
    const fileStat = fs.lstatSync(srcPath, { throwIfNoEntry: false });
    if (!fileStat?.isFile() || fileStat.isSymbolicLink()) continue;
    if (fileStat.size > SMOKE_MAX_BINARY_BYTES) continue;
    fs.copyFileSync(srcPath, dstPath);
  }
}

function stageLightweightWorkspaceOverlay(
  projectRoot: string,
  tempProject: string,
  stagedFiles: ReadonlyArray<{ relativePath: string; content: string }>,
): void {
  fs.mkdirSync(tempProject, { recursive: true });
  for (const fileName of ["project.godot", "workspace.json", "default_bus_layout.tres"]) {
    const src = path.join(projectRoot, fileName);
    if (isRegularNonSymlinkFile(src)) {
      fs.copyFileSync(src, path.join(tempProject, fileName));
    }
  }
  for (const dirName of ["scenes", "scripts", "assets"]) {
    copyDirLightweight(path.join(projectRoot, dirName), path.join(tempProject, dirName));
  }
  for (const file of stagedFiles) {
    const dst = resolveGamePath(tempProject, file.relativePath);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, file.content, "utf8");
  }

  // A standalone script may be smoke-checked before its workspace is scaffolded.
  const configPath = path.join(tempProject, "project.godot");
  const workspacePath = path.join(tempProject, "workspace.json");
  if (!fs.existsSync(path.join(projectRoot, "workspace.json"))) {
    fs.writeFileSync(
      workspacePath,
      JSON.stringify({
        schemaVersion: 1,
        workspaceId: "worker-smoke",
        engine: "godot4",
        revision: 1,
        scenes: [],
        scripts: [],
        assets: [],
        autoloads: {},
        inputActions: {},
        updatedAt: new Date().toISOString(),
      }),
      "utf8",
    );
    if (!fs.existsSync(configPath)) fs.writeFileSync(configPath, "config_version=5\n", "utf8");
  }
}

function isGameWorkerDeliverable(
  engineId: GameWorkerEngineId,
  role: GameWorkerRole,
  relativePath: string,
): boolean {
  const extension = path.posix.extname(relativePath).toLowerCase();
  if (engineId === "web_h5") return WEB_H5_DELIVERABLE_EXTS.has(extension);
  return (
    GODOT_DELIVERABLE_EXTS.has(extension) ||
    (role === "game_world_architect" && relativePath === "project.godot")
  );
}

function outputPathForTarget(target: string, targets: readonly string[]): string {
  const basename = path.posix.basename(target);
  return targets.filter((p) => path.posix.basename(p).toLowerCase() === basename.toLowerCase())
    .length > 1
    ? target
    : basename;
}

function isSaneGodotProjectConfig(content: string): boolean {
  let hasConfigVersion = false;
  let inSection = false;
  const pendingClosers: string[] = [];
  const closingDelimiter: Record<string, string> = { "[": "]", "{": "}", "(": ")" };
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";")) continue;
    let value = line;
    if (pendingClosers.length === 0) {
      if (/^\[[^[\]\r\n]+\]\s*(?:;.*)?$/.test(line)) {
        inSection = true;
        continue;
      }
      const assignment = /^("(?:[^"\\]|\\.)*"|[\w./ -]+?)\s*=\s*([^;\s].*)$/.exec(line);
      if (!assignment) return false;
      const [, key, setting] = assignment;
      if (!inSection && key === "config_version") {
        if (hasConfigVersion || !/^5\s*(?:;.*)?$/.test(setting!)) return false;
        hasConfigVersion = true;
      }
      value = setting!;
    }
    for (const [token] of value.matchAll(/"(?:[^"\\]|\\.)*"|;.*$|[[\]{}()"]/g)) {
      if (token === '"') return false;
      const closer = closingDelimiter[token];
      if (closer) pendingClosers.push(closer);
      else if (/^[\]})]$/.test(token) && pendingClosers.pop() !== token) return false;
    }
  }
  return hasConfigVersion && pendingClosers.length === 0;
}

function validateWorkerDeliverables(
  engineId: GameWorkerEngineId,
  files: readonly StagedGameFile[],
  forbiddenLiteralCopy: readonly string[],
  publishTargets?: readonly WebH5PublishTarget[],
): string[] {
  if (engineId === "godot4") {
    const config = files.find((file) => file.relativePath === "project.godot");
    const issues = validateGamePatchFiles(files).blockingIssues.map(
      ({ code, message }) => `[${code}] ${message}`,
    );
    if (config && !isSaneGodotProjectConfig(config.content)) {
      issues.push(
        "project.godot must contain config_version=5 in its preamble and valid Godot INI sections and assignments.",
      );
    }
    return issues;
  }

  const issues = validateWebH5PatchFiles(files, {
    forbiddenLiteralCopy,
    publishTargets,
  }).blockingIssues.map(
    ({ code, relativePath, message }) => `[${code}] ${relativePath}: ${message}`,
  );
  for (const { relativePath, content } of files) {
    const extension = path.posix.extname(relativePath).toLowerCase();
    try {
      if (!content.trim()) throw new Error("Source file is empty.");
      if (extension === ".json") JSON.parse(content.replace(/^\uFEFF/, ""));
      if (extension === ".css") {
        const { warnings } = transformSync(content, {
          loader: "css",
          sourcefile: relativePath,
          logLevel: "silent",
        });
        for (const warning of warnings) {
          if (warning.id === "css-syntax-error") issues.push(`${relativePath}: ${warning.text}`);
        }
      }
      if (
        extension === ".html" &&
        !/<(?:!doctype\s+html\b|[a-z][\w:-]*(?:\s|\/?>))/i.test(content)
      ) {
        throw new Error("Expected HTML markup.");
      }
      if (extension === ".svg" && !/<svg(?:\s|>)/i.test(content)) {
        throw new Error("Expected an SVG root element.");
      }
      // The shared sandbox currently covers Web markup, styles and scripts.
      if (extension === ".json" || extension === ".glsl") {
        const { externalUrls } = auditWebH5OfflineBundle(content);
        if (externalUrls.length) throw new Error(`External URLs: ${externalUrls.join(", ")}`);
        const forbidden = forbiddenLiteralCopy.find((literal) => content.includes(literal));
        if (forbidden)
          throw new Error(`Found forbidden literal copy ${JSON.stringify(forbidden)}.`);
      }
    } catch (error) {
      issues.push(`${relativePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return issues;
}

function collectOutputDeliverables(
  projectRoot: string,
  outputDir: string,
  engineId: GameWorkerEngineId,
  role: GameWorkerRole,
  normalizedPaths: string[],
  rawText: string | undefined,
): StagedGameFile[] {
  const deliverables: StagedGameFile[] = [];
  const seen = new Set<string>();
  const targetByOutput = new Map<string, string>();
  for (const rel of normalizedPaths) {
    targetByOutput.set(rel.toLowerCase(), rel);
    targetByOutput.set(outputPathForTarget(rel, normalizedPaths).toLowerCase(), rel);
  }

  if (fs.lstatSync(outputDir, { throwIfNoEntry: false })?.isDirectory()) {
    const primaryDir = path.posix.dirname(normalizedPaths[0]!);
    const walk = (dir: string, depth: number) => {
      if (depth > 4) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || entry.name === "needs-input.json") continue;
        if (entry.name.startsWith("__godot_smoke-")) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const stat = fs.lstatSync(full, { throwIfNoEntry: false });
        if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) continue;
        const relOut = path.relative(outputDir, full).split(path.sep).join("/");
        if (!isGameWorkerDeliverable(engineId, role, relOut)) continue;
        const inferredPath =
          relOut === "project.godot" || relOut.includes("/") || primaryDir === "."
            ? relOut
            : `${primaryDir}/${relOut}`;
        const mappedRel = normalizeResTarget(
          projectRoot,
          targetByOutput.get(relOut.toLowerCase()) ?? inferredPath,
        );
        const key = mappedRel.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        deliverables.push({
          relativePath: mappedRel,
          content: fs.readFileSync(full, "utf8"),
          encoding: "utf8",
        });
      }
    };
    walk(outputDir, 0);
  }

  if (deliverables.length === 0 && typeof rawText === "string" && rawText.trim()) {
    const primary = normalizedPaths[0]!;
    const webFence =
      /^\s*(`{3,})(?:javascript|js|mjs|typescript|ts|html|css|json|glsl|svg|xml)?[\t ]*\r?\n([\s\S]*?)^\1[\t ]*(?=\r?$)/im;
    const extracted =
      engineId === "web_h5"
        ? (webFence.exec(rawText)?.[2] ?? rawText).trim()
        : extractFencedGameCode(rawText, primary);
    if (extracted.trim()) {
      deliverables.push({
        relativePath: primary,
        content: extracted,
        encoding: "utf8",
      });
    }
  }
  return deliverables;
}

export interface GameWorkerBatchInput {
  repoRoot: string;
  dataRoot: string;
  projectRoot: string;
  role?: GameWorkerRole;
  engineId?: GameWorkerEngineId;
  tasks: GameWorkerTaskSpec[];
  configPath?: string;
  maxConcurrencyOverride?: number;
  allocationOverride?: WorkerAllocationSlot[];
  attachments?: string[];
  resumeFromWorkDir?: string;
  resolvedAnswers?: Record<string, string>;
  requireWorkersEnabled?: boolean;
  registry?: RoleExecutorRegistry;
  dryRun?: boolean;
  cleanupWorkerDir?: boolean;
  manifestSummary?: string;
  runGodotHeadlessCheck?: boolean;
  godotProbeOptions?: GodotProbeOptions;
  signal?: AbortSignal;
  onSpawn?: (pid: number | undefined) => void;
  onActivity?: () => void;
}

const WEB_H5_WORKER_SKILLS: Record<GameWorkerRole, string[]> = {
  game_world_architect: ["game-feel-and-level-math"],
  game_gameplay_coder: ["game-feel-and-level-math"],
  game_level_math_coder: ["game-feel-and-level-math", "game-playtest-and-telemetry"],
  game_scene_ui_coder: ["game-audio-feel-and-juice"],
  game_audio_feel_coder: ["game-audio-feel-and-juice"],
  game_playtest_coder: ["game-playtest-and-telemetry"],
  game_script_coder: ["game-feel-and-level-math"],
  game_scene_coder: ["game-audio-feel-and-juice"],
};

function readWorkerWebH5PublishTargets(
  projectRoot: string,
): readonly WebH5PublishTarget[] | undefined {
  try {
    return (
      readWebH5Workspace(projectRoot) as { publishTargets?: WebH5PublishTarget[] } | undefined
    )?.publishTargets;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

function prepareGameWorkerBatch(input: GameWorkerBatchInput) {
  const engineId = resolveWorkerEngine(input.projectRoot, input.engineId);
  const isWebH5 = engineId === "web_h5";
  const webPublishTargets = isWebH5 ? readWorkerWebH5PublishTargets(input.projectRoot) : undefined;
  const normalizedTasks = validateAndNormalizeTargets(
    input.projectRoot,
    input.tasks,
    engineId,
    input.role,
  );
  const owners = new Map(
    normalizedTasks.flatMap(({ task, normalizedPaths }) =>
      normalizedPaths.map((target) => [target.toLowerCase(), task.id] as const),
    ),
  );
  const role = input.role ?? normalizedTasks[0]?.task.role ?? "game_script_coder";
  const workerPort = input.registry
    ? new DefaultWorkerPoolRolePort({ executorRegistry: input.registry })
    : defaultWorkerPoolRolePort;
  const compiledSpec = loadCompiledGameSpec(input.projectRoot);
  const guidance =
    compiledSpec.status === "ok" ? formatGameWorkerGuidance(compiledSpec) : undefined;
  const forbiddenLiteralCopy = [
    ...(compiledSpec.spec?.forbiddenLiteralCopy ?? []),
    ...z
      .array(z.string())
      .catch([])
      .parse(compiledSpec.executionTokens?.forWebGame?.forbiddenLiteralCopy),
  ]
    .map((literal) => literal.trim())
    .filter(Boolean);

  const batchTasks: WorkerBatchTaskInput[] = normalizedTasks.map(
    ({ task, normalizedPath, normalizedPaths }) => {
      const outputName = outputPathForTarget(normalizedPath, normalizedPaths);
      const mergedAttachments = [
        ...new Set([...(input.attachments ?? []), ...(task.attachments ?? [])]),
      ];
      const contextFiles = buildGameWorkerContextFiles(
        input.projectRoot,
        task,
        input.repoRoot,
        engineId,
      );
      if (guidance !== undefined) {
        contextFiles[GAME_WORKER_GUIDANCE_FILE] = { kind: "inline", content: guidance };
      }
      return {
        id: task.id,
        roleInstance: task.role,
        userStyleNotes: task.userStyleNotes,
        agentsMd: [
          `# Game Worker Charter (${task.role}, Zero-MCP)`,
          "Read TASK_BRIEF.md, staged context/, and designated skills under skills/.",
          `Write outputs under output/ (primary: output/${outputName}). Never call MCP servers or read MEMORY.md.`,
        ].join("\n\n"),
        brief: buildTaskBrief({
          task,
          normalizedPaths,
          engineId,
          manifestSummary: input.manifestSummary,
          hasCompiledGuidance: guidance !== undefined,
        }),
        contextFiles,
        ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
        ...((task.resumeFromWorkDir ?? input.resumeFromWorkDir)
          ? { resumeFromWorkDir: task.resumeFromWorkDir ?? input.resumeFromWorkDir }
          : {}),
        ...((task.resolvedAnswers ?? input.resolvedAnswers)
          ? { resolvedAnswers: task.resolvedAnswers ?? input.resolvedAnswers }
          : {}),
        designatedSkills: isWebH5
          ? ["game-web-h5", ...WEB_H5_WORKER_SKILLS[task.role]]
          : [...new Set(["game-godot-4", ...(workerPort.getSlot(task.role)?.defaultSkills ?? [])])],
        styleSkills: task.styleSkills,
        autoMatchStyles: task.styleSkills === undefined,
        toolDriverIds: [isWebH5 ? "web-h5-runtime" : "godot"],
        skillSearchRoots: [
          "domains/game/skills/domain",
          "domains/game/skills/styles",
          "host/skills",
        ],
        timeoutSec: task.timeoutSec,
        metadata: {
          role: task.role,
          engineId,
          normalizedPath,
          normalizedPaths,
          outputName,
        },
      };
    },
  );

  const request: WorkerBatchRunRequest<StagedGameFile[]> = {
    repoRoot: input.repoRoot,
    dataRoot: input.dataRoot,
    domain: "game",
    slotRole: role,
    configPath: input.configPath,
    allocationOverride: input.allocationOverride,
    maxConcurrencyOverride: input.maxConcurrencyOverride,
    requireWorkersEnabled: input.requireWorkersEnabled !== false,
    maxRepairAttempts: input.dryRun ? 0 : 2,
    allowedWritePrefixes: ["output"],
    useCircuitBreaker: true,
    cleanupWorkerDir: !input.dryRun && input.cleanupWorkerDir === true,
    dryRun: input.dryRun,
    signal: input.signal,
    onSpawn: input.onSpawn,
    onActivity: input.onActivity,
    tasks: batchTasks,
    validator: {
      async validate({ task, outputDir, rawText }) {
        const taskRole = (task.metadata?.role as GameWorkerRole | undefined) ?? role;
        const normalizedPaths = (task.metadata?.normalizedPaths as string[] | undefined) ?? [
          String(task.metadata?.normalizedPath ?? ""),
        ];
        const outputName = String(
          task.metadata?.outputName ?? path.posix.basename(normalizedPaths[0] ?? "output.gd"),
        );
        const deliverables = collectOutputDeliverables(
          input.projectRoot,
          outputDir,
          engineId,
          taskRole,
          normalizedPaths,
          rawText,
        );
        if (deliverables.length === 0) {
          return {
            ok: false,
            blockingIssues: ["Worker produced no output file or text."],
            repairPromptHint: `Write valid ${isWebH5 ? "Web/H5" : "Godot 4.x"} content directly to output/${outputName}.`,
          };
        }
        const blockingIssues = validateWorkerDeliverables(
          engineId,
          deliverables,
          forbiddenLiteralCopy,
          webPublishTargets,
        );
        for (const { relativePath } of deliverables) {
          const owner = owners.get(relativePath.toLowerCase());
          if (owner !== undefined && owner !== task.id) {
            blockingIssues.push(`${relativePath} belongs to worker task '${owner}'.`);
          }
        }
        if (blockingIssues.length) {
          return {
            ok: false,
            blockingIssues,
            repairPromptHint: `Fix all sandbox/syntax issues above and rewrite output/${outputName}.`,
          };
        }

        if (!isWebH5 && input.runGodotHeadlessCheck === true) {
          const godotProbe = probeGodotEnvironment(input.godotProbeOptions);
          if (godotProbe.godot.available) {
            const tempProject = fs.mkdtempSync(path.join(outputDir, "__godot_smoke-"));
            try {
              stageLightweightWorkspaceOverlay(input.projectRoot, tempProject, deliverables);
              const lint = validateGodotWorkspace(tempProject);
              if (lint.verdict === "failed") {
                return {
                  ok: false,
                  blockingIssues: [`Workspace lint failed: ${lint.summary}`],
                  repairPromptHint:
                    "Resolve the workspace lint errors and rewrite affected outputs.",
                };
              }
              const bypass = Boolean(input.godotProbeOptions?.godotCommand);
              const godotSlot = {
                id: "godot",
                enabled: true,
                ...(input.godotProbeOptions?.godotCommand
                  ? { command: input.godotProbeOptions.godotCommand }
                  : {}),
              };
              const gdFiles = deliverables.filter((d) => /\.gd$/i.test(d.relativePath));
              for (const gd of gdFiles) {
                const checkRes = await godotToolDriver.invoke!(godotSlot, {
                  action: "check_script",
                  cwd: tempProject,
                  repoRoot: input.repoRoot,
                  timeoutMs: 30_000,
                  signal: input.signal,
                  args: {
                    projectDir: tempProject,
                    scriptPath: gd.relativePath,
                    ...(bypass
                      ? {
                          godotCommand: input.godotProbeOptions?.godotCommand,
                          bypassDisabledCheck: true,
                        }
                      : {}),
                  },
                });
                if (!checkRes.ok) {
                  const errs =
                    Array.isArray(checkRes.data?.errors) && checkRes.data.errors.length > 0
                      ? (checkRes.data.errors as string[]).join("; ")
                      : (checkRes.error ?? "GDScript --check-only failed");
                  return {
                    ok: false,
                    blockingIssues: [`Godot --check-only failed for '${gd.relativePath}': ${errs}`],
                    repairPromptHint: `Fix the GDScript parse/type error above in ${gd.relativePath} and rewrite output/${path.posix.basename(gd.relativePath)}.`,
                  };
                }
              }
              const needsFullHeadless =
                taskRole === "game_world_architect" ||
                deliverables.some((d) => /\.(?:tscn|tres|gdshader)$/i.test(d.relativePath));
              if (needsFullHeadless) {
                const headless = await runGameHeadlessCheck({
                  projectRoot: tempProject,
                  repoRoot: input.repoRoot,
                  probeOptions: input.godotProbeOptions,
                  quitAfter: 2,
                  timeoutMs: 30_000,
                  signal: input.signal,
                });
                if (headless.outcome.verdict === "failed") {
                  return {
                    ok: false,
                    blockingIssues: [
                      `Godot --headless import/boot check failed: ${headless.outcome.summary}`,
                    ],
                    repairPromptHint:
                      "Fix the Godot headless error above and rewrite affected output files.",
                  };
                }
              }
            } finally {
              fs.rmSync(tempProject, { recursive: true, force: true });
            }
          }
        }

        return {
          ok: true,
          artifact: deliverables,
          blockingIssues: [],
        };
      },
    },
  };

  return { workerPort, request, role, normalizedTasks, engineId, forbiddenLiteralCopy };
}

export async function dispatchGameWorkerBatch(
  input: GameWorkerBatchInput,
): Promise<GameWorkerBatchResult> {
  const prepared = prepareGameWorkerBatch(input);
  const outcome = await prepared.workerPort.runBatch(prepared.request);
  return summarizeGameWorkerBatch(input, prepared, outcome);
}

function summarizeGameWorkerBatch(
  input: GameWorkerBatchInput,
  prepared: ReturnType<typeof prepareGameWorkerBatch>,
  outcome: WorkerBatchRunOutcome<StagedGameFile[]>,
): GameWorkerBatchResult {
  const { role, normalizedTasks, engineId, forbiddenLiteralCopy } = prepared;

  const stagedFiles: StagedGameFile[] = [];
  const results: GameWorkerTaskResult[] = outcome.results.map((item, idx) => {
    const meta = normalizedTasks[idx]!;
    const mappedStatus: GameWorkerTaskResult["status"] =
      item.status === "needs_input"
        ? "needs_input"
        : item.ok || item.status === "completed"
          ? "succeeded"
          : "failed";
    let deliveredFiles: string[] | undefined;
    let recoveredFiles: string[] | undefined;
    if (item.ok && item.artifact) {
      stagedFiles.push(...item.artifact);
      deliveredFiles = item.artifact.map((file) => file.relativePath);
    } else if (mappedStatus === "failed" && item.workerDir) {
      try {
        const candidates = collectOutputDeliverables(
          input.projectRoot,
          path.join(item.workerDir, "output"),
          engineId,
          meta.task.role,
          meta.normalizedPaths,
          undefined,
        );
        const safeRecovered = candidates.filter(
          (candidate) =>
            validateWorkerDeliverables(engineId, [candidate], forbiddenLiteralCopy).length === 0,
        );
        if (safeRecovered.length > 0) {
          recoveredFiles = safeRecovered.map((f) => f.relativePath);
        }
      } catch {
        // Best-effort partial recovery never masks the original failure.
      }
    }
    const writtenBytes = item.artifact?.reduce(
      (sum, f) => sum + Buffer.byteLength(f.content, "utf8"),
      0,
    );
    return {
      taskId: item.taskId,
      role: meta.task.role,
      targetPath: meta.normalizedPath,
      ok: item.ok,
      status: mappedStatus,
      executorId: item.executorId,
      model: item.model,
      effort: item.effort,
      ...(item.error ? { error: item.error } : {}),
      ...(writtenBytes !== undefined ? { writtenBytes } : {}),
      attempts: item.attempts,
      ...(item.mode === "dry_run" || !input.cleanupWorkerDir || mappedStatus === "needs_input"
        ? { isolatedWorkDir: item.workerDir }
        : {}),
      ...(deliveredFiles?.length ? { deliveredFiles } : {}),
      ...(recoveredFiles?.length ? { partialOutputRecovered: true, recoveredFiles } : {}),
      ...(item.streamLogPaths?.length ? { streamLogPaths: item.streamLogPaths } : {}),
      ...(item.stagedSkillPaths?.length ? { stagedSkillPaths: item.stagedSkillPaths } : {}),
      ...(item.styleMode ? { styleMode: item.styleMode } : {}),
      ...(item.needsInput !== undefined ? { needsInput: item.needsInput } : {}),
      ...(item.blockingQuestions?.length ? { blockingQuestions: item.blockingQuestions } : {}),
      ...(item.resumeWorkDir ? { resumeWorkDir: item.resumeWorkDir } : {}),
      ...(item.attemptTrace?.length ? { attemptTrace: item.attemptTrace } : {}),
      ...(item.audit ? { audit: item.audit } : {}),
      ...(item.validationIssues?.length ? { validationIssues: item.validationIssues } : {}),
      durationMs: item.durationMs,
    };
  });

  const registerScripts = [
    ...new Set(stagedFiles.map((file) => file.relativePath).filter((rel) => /\.gd$/i.test(rel))),
  ];
  const registerScenes = [
    ...new Set(stagedFiles.map((file) => file.relativePath).filter((rel) => /\.tscn$/i.test(rel))),
  ];

  return {
    ok: outcome.ok,
    role,
    total: outcome.total,
    succeeded: outcome.succeeded,
    failed: outcome.failed,
    ...(outcome.needsInputCount ? { needsInputCount: outcome.needsInputCount } : {}),
    results,
    stagedFiles,
    registerScripts,
    registerScenes,
  };
}

export interface GameWorkerAsyncBatchInput extends GameWorkerBatchInput {
  projectId: string;
  batchId?: string;
  jobManager?: PersistedWorkerJobManager;
  onTaskComplete?(ctx: {
    task: WorkerBatchTaskInput;
    result: WorkerBatchItemResult<StagedGameFile[]>;
    job: WorkerJobRecord;
  }): Promise<Partial<WorkerJobRecord> | undefined> | Partial<WorkerJobRecord> | undefined;
  onBatchComplete?(outcome: WorkerBatchRunOutcome<StagedGameFile[]>): Promise<void> | void;
}

export function startGameWorkerBatchAsync(
  input: GameWorkerAsyncBatchInput,
): WorkerAsyncBatchStartResult<StagedGameFile[]> & { role: GameWorkerRole } {
  if (input.dryRun) throw new Error("Use dispatchGameWorkerBatch for a dry run.");
  const { workerPort, request, role } = prepareGameWorkerBatch(input);
  const started = workerPort.startBatchAsync({
    ...request,
    // Role groups with the same batch ID may reuse task IDs and indices.
    dataRoot: input.batchId
      ? path.join(input.dataRoot, "worker-batch-roles", role)
      : input.dataRoot,
    projectId: input.projectId,
    batchId: input.batchId,
    jobManager: input.jobManager ?? new PersistedWorkerJobManager(input.dataRoot),
    async onTaskComplete(ctx) {
      const outputMeta = {
        ...ctx.job.outputMeta,
        ...(ctx.result.artifact
          ? { deliveredFiles: ctx.result.artifact.map((f) => f.relativePath) }
          : {}),
        ...(ctx.result.validationIssues?.length
          ? { validationIssues: ctx.result.validationIssues }
          : {}),
      };
      const patch = await input.onTaskComplete?.(ctx);
      return { ...patch, outputMeta: { ...outputMeta, ...patch?.outputMeta } };
    },
    onBatchComplete: input.onBatchComplete,
  });
  return { ...started, role };
}
