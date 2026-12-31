import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { WorkerAllocationSlot } from "../../../../platform/contracts/expertSlots.js";
import type {
  RoleContextFileValue,
  WorkerBatchTaskInput,
} from "../../../../platform/contracts/roles.js";
import { normalizePlatformRelativePath } from "../../../../platform/core/paths.js";
import type { RoleExecutorRegistry } from "../../../../platform/executors/plugin.js";
import {
  DefaultWorkerPoolRolePort,
  defaultWorkerPoolRolePort,
} from "../../../../platform/roles/index.js";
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
  "game_script_coder",
  "game_scene_coder",
]);
export type GameWorkerRole = z.infer<typeof GameWorkerRoleSchema>;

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
  stagedFiles: Array<{ relativePath: string; content: string; encoding: "utf8" }>;
  registerScripts: string[];
  registerScenes: string[];
}

const SMOKE_SKIP_DIRS = new Set([".godot", ".vc-game", "exports", "reports", "node_modules"]);
const SMOKE_MAX_BINARY_BYTES = 10 * 1024 * 1024;
const ALLOWED_DELIVERABLE_EXTS = new Set([".gd", ".tscn", ".tres", ".gdshader"]);
const GAME_WORKER_GUIDANCE_FILE = "game-worker-guidance.md";
const SHARED_CONTEXT_MAX_FILES = 12;
const SHARED_CONTEXT_MAX_BYTES = 64 * 1024;

function normalizeResTarget(projectRoot: string, rawPath: string): string {
  const cleaned = rawPath.replace(/^res:\/\//, "");
  resolveGamePath(projectRoot, cleaned);
  return normalizePlatformRelativePath(cleaned);
}

function validateAndNormalizeTargets(
  projectRoot: string,
  tasks: readonly GameWorkerTaskSpec[],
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
      content: `${JSON.stringify(buildGameCatalogInventory(repoRoot), null, 2)}\n`,
    };
  }
  maybeCopy("workspace.json", "workspace.json");
  maybeCopy("project.godot", "project.godot");

  let sharedCount = 0;
  for (const subDir of ["scripts/autoload", "scripts/core"]) {
    const absDir = path.join(projectRoot, subDir);
    if (!fs.lstatSync(absDir, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const entry of fs.readdirSync(absDir, { recursive: true, withFileTypes: true })) {
      if (sharedCount >= SHARED_CONTEXT_MAX_FILES) break;
      if (!entry.isFile() || entry.isSymbolicLink() || !/\.gd$/i.test(entry.name)) continue;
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
  manifestSummary?: string;
  hasCompiledGuidance: boolean;
}): string {
  const outputLines = input.normalizedPaths.map(
    (p) => `- \`output/${path.posix.basename(p)}\` -> \`res://${p}\``,
  );
  const lines = [
    `# Game Worker Task: ${input.task.id}`,
    "",
    `- **Role**: \`${input.task.role}\` (Zero-MCP, isolated sandbox)`,
    "- **Target Outputs**:",
    ...outputLines,
    "- **Engine**: Godot 4.x / GDScript (`config_version=5`)",
    "- **Conventions**: follow `game-godot-4` rules; GDScript must begin with `extends` or `class_name`, avoid `OS.execute`/network APIs; `.tscn` starts with `[gd_scene`; `.gdshader` declares `shader_type`.",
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
}

function isGameWorkerDeliverable(role: GameWorkerRole, relativePath: string): boolean {
  return (
    ALLOWED_DELIVERABLE_EXTS.has(path.posix.extname(relativePath).toLowerCase()) ||
    (role === "game_world_architect" && relativePath === "project.godot")
  );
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

function collectOutputDeliverables(
  projectRoot: string,
  outputDir: string,
  role: GameWorkerRole,
  normalizedPaths: string[],
  rawText: string | undefined,
): Array<{ relativePath: string; content: string; encoding: "utf8" }> {
  const deliverables: Array<{ relativePath: string; content: string; encoding: "utf8" }> = [];
  const seen = new Set<string>();
  const targetByBase = new Map<string, string>();
  for (const rel of normalizedPaths) {
    targetByBase.set(path.posix.basename(rel).toLowerCase(), rel);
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
        if (!isGameWorkerDeliverable(role, relOut)) continue;
        const mappedRel =
          relOut === "project.godot"
            ? relOut
            : (targetByBase.get(entry.name.toLowerCase()) ??
              normalizeResTarget(
                projectRoot,
                relOut.includes("/") || primaryDir === "." ? relOut : `${primaryDir}/${relOut}`,
              ));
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
    const extracted = extractFencedGameCode(rawText, primary);
    if (isGameWorkerDeliverable(role, primary) && extracted.trim()) {
      deliverables.push({
        relativePath: primary,
        content: extracted,
        encoding: "utf8",
      });
    }
  }
  return deliverables;
}

function defaultSkillsForGameRole(role: GameWorkerRole): string[] {
  if (role === "game_world_architect") {
    return ["game-gdscript-logic", "game-scene-shader", "game-godot-4"];
  }
  if (role === "game_scene_coder") {
    return ["game-scene-shader", "game-godot-4"];
  }
  return ["game-gdscript-logic", "game-godot-4"];
}

export async function dispatchGameWorkerBatch(input: {
  repoRoot: string;
  dataRoot: string;
  projectRoot: string;
  role?: GameWorkerRole;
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
  manifestSummary?: string;
  runGodotHeadlessCheck?: boolean;
  godotProbeOptions?: GodotProbeOptions;
  signal?: AbortSignal;
  onSpawn?: (pid: number | undefined) => void;
  onActivity?: () => void;
}): Promise<GameWorkerBatchResult> {
  const normalizedTasks = validateAndNormalizeTargets(input.projectRoot, input.tasks, input.role);
  const role = input.role ?? normalizedTasks[0]?.task.role ?? "game_script_coder";
  const workerPort = input.registry
    ? new DefaultWorkerPoolRolePort({ executorRegistry: input.registry })
    : defaultWorkerPoolRolePort;
  const compiledSpec = loadCompiledGameSpec(input.projectRoot);
  const guidance =
    compiledSpec.status === "ok" ? formatGameWorkerGuidance(compiledSpec) : undefined;

  const batchTasks: WorkerBatchTaskInput[] = normalizedTasks.map(
    ({ task, normalizedPath, normalizedPaths }) => {
      const outputName = path.posix.basename(normalizedPath);
      const mergedAttachments = [
        ...new Set([...(input.attachments ?? []), ...(task.attachments ?? [])]),
      ];
      const contextFiles = buildGameWorkerContextFiles(input.projectRoot, task, input.repoRoot);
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
        designatedSkills: defaultSkillsForGameRole(task.role),
        styleSkills: task.styleSkills,
        autoMatchStyles: task.styleSkills === undefined,
        toolDriverIds: ["godot"],
        skillSearchRoots: [
          "domains/game/skills/domain",
          "domains/game/skills/styles",
          "host/skills",
        ],
        timeoutSec: task.timeoutSec,
        metadata: {
          role: task.role,
          normalizedPath,
          normalizedPaths,
          outputName,
        },
      };
    },
  );

  type StagedGameFile = { relativePath: string; content: string; encoding: "utf8" };
  const outcome = await workerPort.runBatch<StagedGameFile[]>({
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
    cleanupWorkerDir: false,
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
          taskRole,
          normalizedPaths,
          rawText,
        );
        if (deliverables.length === 0) {
          return {
            ok: false,
            blockingIssues: ["Worker produced no output file or text."],
            repairPromptHint: `Write valid Godot 4.x content directly to output/${outputName}.`,
          };
        }
        const projectConfig = deliverables.find((file) => file.relativePath === "project.godot");
        if (projectConfig && !isSaneGodotProjectConfig(projectConfig.content)) {
          return {
            ok: false,
            blockingIssues: [
              "project.godot must contain config_version=5 in its preamble and valid Godot INI sections and assignments.",
            ],
            repairPromptHint: "Rewrite output/project.godot as a valid Godot 4 project config.",
          };
        }
        const validation = validateGamePatchFiles(deliverables);
        if (!validation.ok) {
          return {
            ok: false,
            blockingIssues: validation.blockingIssues.map(
              (issue) => `[${issue.code}] ${issue.message}`,
            ),
            repairPromptHint: `Fix all sandbox/syntax issues above and rewrite output/${outputName}.`,
          };
        }

        if (input.runGodotHeadlessCheck === true) {
          const godotProbe = probeGodotEnvironment(input.godotProbeOptions);
          if (godotProbe.godot.available) {
            const tempProject = fs.mkdtempSync(path.join(outputDir, "__godot_smoke-"));
            try {
              stageLightweightWorkspaceOverlay(input.projectRoot, tempProject, deliverables);
              const lint = validateGodotWorkspace(tempProject);
              if (
                lint.verdict === "failed" &&
                deliverables.some((d) => /\.tscn$/i.test(d.relativePath))
              ) {
                return {
                  ok: false,
                  blockingIssues: [`Workspace lint failed: ${lint.summary}`],
                  repairPromptHint: `Fix all missing res:// or ExtResource/SubResource errors above and rewrite affected outputs.`,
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
  });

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
          meta.task.role,
          meta.normalizedPaths,
          undefined,
        );
        const safeRecovered = candidates.filter(
          (candidate) =>
            (candidate.relativePath !== "project.godot" ||
              isSaneGodotProjectConfig(candidate.content)) &&
            validateGamePatchFiles([candidate]).ok,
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
      isolatedWorkDir: item.workerDir,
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
