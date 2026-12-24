import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { WorkerAllocationSlot } from "../../../../platform/contracts/expertSlots.js";
import {
  atomicWritePlatformFile,
  normalizePlatformRelativePath,
} from "../../../../platform/core/paths.js";
import type { RoleExecutorRegistry } from "../../../../platform/workers/executorPlugin.js";
import { defaultRoleExecutorRegistry } from "../../../../platform/workers/executors/index.js";
import { resolveWorkerAllocationSet } from "../../../../platform/workers/roleSlots.js";
import { runRoleExecutor } from "../../../../platform/workers/runner.js";
import { resolveGamePath } from "../gameWorkspace.js";
import { validateGamePatchFiles } from "./gdscriptSandbox.js";

export const GameWorkerRoleSchema = z.enum(["game_script_coder", "game_scene_coder"]);
export type GameWorkerRole = z.infer<typeof GameWorkerRoleSchema>;

export const GameWorkerTaskSpecSchema = z.object({
  id: z.string().min(1),
  role: GameWorkerRoleSchema.default("game_script_coder"),
  targetPath: z.string().min(1),
  objective: z.string().min(1),
  contextFiles: z.record(z.string(), z.string()).default({}),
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
}): Promise<GameWorkerBatchResult> {
  const role: GameWorkerRole = input.role ?? "game_script_coder";
  const normalizedTasks = validateAndNormalizeTargets(input.projectRoot, input.tasks);
  const allocation = resolveWorkerAllocationSet({
    repoRoot: input.repoRoot,
    configPath: input.configPath,
    role,
    allocationOverride: input.allocationOverride,
    maxConcurrencyOverride: input.maxConcurrencyOverride,
    requireWorkersEnabled: input.requireWorkersEnabled !== false,
    registry: input.registry,
  });

  if (input.dryRun) {
    const planned: GameWorkerTaskResult[] = normalizedTasks.map(({ task, normalizedPath }, idx) => {
      const slot = allocation.allocationSet[idx % allocation.allocationSet.length]!;
      return {
        taskId: task.id,
        role: task.role,
        targetPath: normalizedPath,
        ok: true,
        executorId: slot.adapterId,
        model: slot.model,
        effort: slot.effort,
        durationMs: 0,
      };
    });
    return {
      ok: true,
      role,
      total: planned.length,
      succeeded: planned.length,
      failed: 0,
      results: planned,
      stagedFiles: [],
      registerScripts: [],
      registerScenes: [],
    };
  }

  const registry = input.registry ?? defaultRoleExecutorRegistry;
  const results = new Array<GameWorkerTaskResult>(normalizedTasks.length);
  const stagedByIndex = new Map<
    number,
    { relativePath: string; content: string; encoding: "utf8" }
  >();
  let cursor = 0;

  const workerCount = Math.max(
    1,
    Math.min(allocation.allocationSet.length, normalizedTasks.length),
  );
  const runWorker = async (workerIdx: number) => {
    const slot = allocation.allocationSet[workerIdx % allocation.allocationSet.length]!;
    while (true) {
      const taskIdx = cursor;
      cursor += 1;
      if (taskIdx >= normalizedTasks.length) break;
      const { task, normalizedPath } = normalizedTasks[taskIdx]!;
      const started = Date.now();
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vc-game-worker-"));
      try {
        const outputDir = path.join(workDir, "output");
        const contextDir = path.join(workDir, "context");
        fs.mkdirSync(outputDir, { recursive: true });
        fs.mkdirSync(contextDir, { recursive: true });
        for (const [rawName, body] of Object.entries(task.contextFiles)) {
          const safeName = normalizePlatformRelativePath(rawName);
          atomicWritePlatformFile(contextDir, path.join(contextDir, safeName), body);
        }
        const outputName = path.posix.basename(normalizedPath);
        const prompt = buildTaskBrief({
          task,
          normalizedPath,
          outputName,
          manifestSummary: input.manifestSummary,
        });
        atomicWritePlatformFile(workDir, path.join(workDir, "TASK_BRIEF.md"), prompt);

        const run = await runRoleExecutor({
          registry,
          request: {
            executorId: slot.adapterId,
            def: {
              id: slot.adapterId,
              kind: slot.kind,
              binary: slot.binary,
              model: slot.model,
              effort: slot.effort,
              extraArgs: slot.extraArgs,
              passEnv: slot.passEnv,
              apiBaseUrl: slot.apiBaseUrl,
              apiKeyEnv: slot.apiKeyEnv,
            },
            workDir,
            prompt,
            sandbox: "workspace-write",
            model: slot.model,
            effort: slot.effort,
            allowedMcps: [],
          },
          timeoutSec: task.timeoutSec ?? 240,
          allowedWritePrefixes: ["output"],
          useCircuitBreaker: false,
        });

        const outputPath = path.join(outputDir, outputName);
        const content = fs.existsSync(outputPath)
          ? fs.readFileSync(outputPath, "utf8")
          : run.parsed.text;
        if (!run.ok || typeof content !== "string" || !content.trim()) {
          results[taskIdx] = {
            taskId: task.id,
            role: task.role,
            targetPath: normalizedPath,
            ok: false,
            executorId: slot.adapterId,
            model: slot.model,
            effort: slot.effort,
            error: run.error ?? "Worker produced no output file or text.",
            durationMs: Date.now() - started,
          };
          continue;
        }

        const validation = validateGamePatchFiles([{ relativePath: normalizedPath, content }]);
        if (!validation.ok) {
          results[taskIdx] = {
            taskId: task.id,
            role: task.role,
            targetPath: normalizedPath,
            ok: false,
            executorId: slot.adapterId,
            model: slot.model,
            effort: slot.effort,
            error: "Generated game file failed gdscriptSandbox safety checks.",
            validationIssues: validation.blockingIssues.map(
              (issue) => `[${issue.code}] ${issue.message}`,
            ),
            durationMs: Date.now() - started,
          };
          continue;
        }

        stagedByIndex.set(taskIdx, {
          relativePath: normalizedPath,
          content,
          encoding: "utf8",
        });
        results[taskIdx] = {
          taskId: task.id,
          role: task.role,
          targetPath: normalizedPath,
          ok: true,
          executorId: slot.adapterId,
          model: slot.model,
          effort: slot.effort,
          writtenBytes: Buffer.byteLength(content, "utf8"),
          durationMs: Date.now() - started,
        };
      } catch (err) {
        results[taskIdx] = {
          taskId: task.id,
          role: task.role,
          targetPath: normalizedPath,
          ok: false,
          executorId: slot.adapterId,
          model: slot.model,
          effort: slot.effort,
          error: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - started,
        };
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, (_, idx) => runWorker(idx)));

  const stagedFiles = [...stagedByIndex.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, file]) => file);
  const registerScripts = stagedFiles
    .map((file) => file.relativePath)
    .filter((rel) => /\.gd$/i.test(rel));
  const registerScenes = stagedFiles
    .map((file) => file.relativePath)
    .filter((rel) => /\.tscn$/i.test(rel));
  const succeeded = results.filter((r) => r.ok).length;
  const failed = results.length - succeeded;

  return {
    ok: failed === 0,
    role,
    total: results.length,
    succeeded,
    failed,
    results,
    stagedFiles,
    registerScripts,
    registerScenes,
  };
}
