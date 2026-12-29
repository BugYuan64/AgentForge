import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { WorkerAllocationSlot } from "../../../../platform/contracts/expertSlots.js";
import type { WorkerBatchTaskInput } from "../../../../platform/contracts/roles.js";
import { normalizePlatformRelativePath } from "../../../../platform/core/paths.js";
import type { RoleExecutorRegistry } from "../../../../platform/executors/plugin.js";
import {
  DefaultWorkerPoolRolePort,
  defaultWorkerPoolRolePort,
} from "../../../../platform/roles/index.js";
import { resolveGamePath } from "../gameWorkspace.js";
import "../roleProfiles.js";
import { type GodotProbeOptions, probeGodotEnvironment } from "../gameAdapter.js";
import { runGameHeadlessCheck } from "./gameService.js";
import { validateGamePatchFiles } from "./gdscriptSandbox.js";

export const GameWorkerRoleSchema = z.enum(["game_script_coder", "game_scene_coder"]);
export type GameWorkerRole = z.infer<typeof GameWorkerRoleSchema>;

export const GameWorkerTaskSpecSchema = z.object({
  id: z.string().min(1),
  role: GameWorkerRoleSchema.default("game_script_coder"),
  targetPath: z.string().min(1),
  objective: z.string().min(1),
  contextFiles: z.record(z.string(), z.string()).default({}),
  styleSkills: z.array(z.string().min(1)).max(6).optional(),
  userStyleNotes: z.string().max(1500).optional(),
  timeoutSec: z.number().int().min(10).max(900).optional(),
});
export type GameWorkerTaskSpec = z.infer<typeof GameWorkerTaskSpecSchema>;

export interface GameWorkerTaskResult {
  taskId: string;
  role: GameWorkerRole;
  targetPath: string;
  ok: boolean;
  executorId?: string;
  model?: string;
  effort?: string;
  error?: string;
  writtenBytes?: number;
  validationIssues?: string[];
  durationMs: number;
}

export interface GameWorkerBatchResult {
  ok: boolean;
  role: GameWorkerRole;
  total: number;
  succeeded: number;
  failed: number;
  results: GameWorkerTaskResult[];
  stagedFiles: Array<{ relativePath: string; content: string; encoding: "utf8" }>;
  registerScripts: string[];
  registerScenes: string[];
}

function validateAndNormalizeTargets(
  projectRoot: string,
  tasks: readonly GameWorkerTaskSpec[],
): Array<{ task: GameWorkerTaskSpec; normalizedPath: string }> {
  const seen = new Set<string>();
  return tasks.map((rawTask) => {
    const task = GameWorkerTaskSpecSchema.parse(rawTask);
    const cleaned = task.targetPath.replace(/^res:\/\//, "");
    resolveGamePath(projectRoot, cleaned);
    const normalizedPath = normalizePlatformRelativePath(cleaned);
    const key = normalizedPath.toLowerCase();
    if (seen.has(key)) {
      throw new Error(`Duplicate game worker targetPath '${normalizedPath}' in batch.`);
    }
    seen.add(key);
    return { task, normalizedPath };
  });
}

function buildTaskBrief(input: {
  task: GameWorkerTaskSpec;
  normalizedPath: string;
  outputName: string;
  manifestSummary?: string;
}): string {
  const lines = [
    `# Game Worker Task: ${input.task.id}`,
    "",
    `- **Role**: \`${input.task.role}\` (Zero-MCP, isolated sandbox)`,
    `- **Target Path**: \`res://${input.normalizedPath}\``,
    `- **Write Output To**: \`output/${input.outputName}\``,
    "- **Engine**: Godot 4.x / GDScript (`config_version=5`)",
    "- **Conventions**: follow `game-godot-4` rules; GDScript must begin with `extends` or `class_name`, avoid `OS.execute`/network APIs; `.tscn` starts with `[gd_scene`; `.gdshader` declares `shader_type`.",
    "",
    "## Objective",
    input.task.objective,
  ];
  if (input.manifestSummary?.trim()) {
    lines.push("", "## Game Design Manifest Summary", input.manifestSummary.trim());
  }
  const ctxKeys = Object.keys(input.task.contextFiles);
  if (ctxKeys.length > 0) {
    lines.push("", "## Staged Context Files", ...ctxKeys.map((k) => `- \`context/${k}\``));
  }
  return `${lines.join("\n")}\n`;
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
  requireWorkersEnabled?: boolean;
  registry?: RoleExecutorRegistry;
  dryRun?: boolean;
  manifestSummary?: string;
  runGodotHeadlessCheck?: boolean;
  godotProbeOptions?: GodotProbeOptions;
}): Promise<GameWorkerBatchResult> {
  const role: GameWorkerRole = input.role ?? "game_script_coder";
  const normalizedTasks = validateAndNormalizeTargets(input.projectRoot, input.tasks);
  const workerPort = input.registry
    ? new DefaultWorkerPoolRolePort({ executorRegistry: input.registry })
    : defaultWorkerPoolRolePort;

  const batchTasks: WorkerBatchTaskInput[] = normalizedTasks.map(({ task, normalizedPath }) => {
    const outputName = path.posix.basename(normalizedPath);
    const instanceSkill =
      task.role === "game_scene_coder" ? "game-scene-shader" : "game-gdscript-logic";
    return {
      id: task.id,
      roleInstance: task.role,
      userStyleNotes: task.userStyleNotes,
      agentsMd: [
        `# Game Worker Charter (${task.role}, Zero-MCP)`,
        "Read TASK_BRIEF.md, staged context/, and designated skills under skills/.",
        `Write ONLY to output/${outputName}. Never call MCP servers or read MEMORY.md.`,
      ].join("\n\n"),
      brief: buildTaskBrief({
        task,
        normalizedPath,
        outputName,
        manifestSummary: input.manifestSummary,
      }),
      contextFiles: task.contextFiles,
      designatedSkills: [instanceSkill, "game-godot-4"],
      styleSkills: task.styleSkills,
      autoMatchStyles: task.styleSkills === undefined,
      toolDriverIds: ["godot"],
      skillSearchRoots: ["domains/game/skills/domain", "domains/game/skills/styles", "host/skills"],
      timeoutSec: task.timeoutSec ?? 240,
      metadata: {
        role: task.role,
        normalizedPath,
        outputName,
      },
    };
  });

  type StagedGameFile = { relativePath: string; content: string; encoding: "utf8" };
  const outcome = await workerPort.runBatch<StagedGameFile>({
    repoRoot: input.repoRoot,
    dataRoot: input.dataRoot,
    domain: "game",
    slotRole: role,
    configPath: input.configPath,
    allocationOverride: input.allocationOverride,
    maxConcurrencyOverride: input.maxConcurrencyOverride,
    requireWorkersEnabled: input.requireWorkersEnabled !== false,
    maxRepairAttempts: 1,
    allowedWritePrefixes: ["output"],
    useCircuitBreaker: true,
    cleanupWorkerDir: true,
    dryRun: input.dryRun,
    tasks: batchTasks,
    validator: {
      async validate({ task, outputDir, rawText }) {
        const normalizedPath = String(task.metadata?.normalizedPath ?? "");
        const outputName = String(task.metadata?.outputName ?? path.posix.basename(normalizedPath));
        const outputPath = path.join(outputDir, outputName);
        const content = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8") : rawText;
        if (typeof content !== "string" || !content.trim()) {
          return {
            ok: false,
            blockingIssues: ["Worker produced no output file or text."],
            repairPromptHint: `Write valid Godot 4.x content directly to output/${outputName}.`,
          };
        }
        const validation = validateGamePatchFiles([{ relativePath: normalizedPath, content }]);
        if (!validation.ok) {
          return {
            ok: false,
            blockingIssues: validation.blockingIssues.map(
              (issue) => `[${issue.code}] ${issue.message}`,
            ),
            repairPromptHint: `Fix all sandbox/syntax issues above and rewrite output/${outputName}.`,
          };
        }
        if (input.runGodotHeadlessCheck === true && /\.gd$/i.test(normalizedPath)) {
          const godotProbe = probeGodotEnvironment(input.godotProbeOptions);
          if (godotProbe.godot.available) {
            const tempProject = fs.mkdtempSync(path.join(outputDir, "__godot_smoke-"));
            try {
              const projGodot = path.join(input.projectRoot, "project.godot");
              if (fs.existsSync(projGodot)) {
                fs.copyFileSync(projGodot, path.join(tempProject, "project.godot"));
              }
              const targetFile = path.join(tempProject, normalizedPath);
              fs.mkdirSync(path.dirname(targetFile), { recursive: true });
              fs.writeFileSync(targetFile, content, "utf8");
              const headless = await runGameHeadlessCheck({
                projectRoot: tempProject,
                probeOptions: input.godotProbeOptions,
                quitAfter: 2,
              });
              if (headless.outcome.verdict === "failed") {
                return {
                  ok: false,
                  blockingIssues: [
                    `Godot --headless parse/script check failed: ${headless.outcome.summary}`,
                  ],
                  repairPromptHint: `Fix the GDScript headless error above and rewrite output/${outputName}.`,
                };
              }
            } finally {
              fs.rmSync(tempProject, { recursive: true, force: true });
            }
          }
        }
        return {
          ok: true,
          artifact: {
            relativePath: normalizedPath,
            content,
            encoding: "utf8",
          },
          blockingIssues: [],
        };
      },
    },
  });

  const stagedFiles: StagedGameFile[] = [];
  const results: GameWorkerTaskResult[] = outcome.results.map((item, idx) => {
    const meta = normalizedTasks[idx]!;
    if (item.ok && item.artifact) {
      stagedFiles.push(item.artifact);
    }
    return {
      taskId: item.taskId,
      role: meta.task.role,
      targetPath: meta.normalizedPath,
      ok: item.ok,
      executorId: item.executorId,
      model: item.model,
      effort: item.effort,
      ...(item.error ? { error: item.error } : {}),
      ...(item.artifact ? { writtenBytes: Buffer.byteLength(item.artifact.content, "utf8") } : {}),
      ...(item.validationIssues?.length ? { validationIssues: item.validationIssues } : {}),
      durationMs: item.durationMs,
    };
  });

  const registerScripts = stagedFiles
    .map((file) => file.relativePath)
    .filter((rel) => /\.gd$/i.test(rel));
  const registerScenes = stagedFiles
    .map((file) => file.relativePath)
    .filter((rel) => /\.tscn$/i.test(rel));

  return {
    ok: outcome.ok,
    role,
    total: outcome.total,
    succeeded: outcome.succeeded,
    failed: outcome.failed,
    results,
    stagedFiles,
    registerScripts,
    registerScenes,
  };
}
