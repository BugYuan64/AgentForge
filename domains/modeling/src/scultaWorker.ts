import fs from "node:fs";
import { z } from "zod";
import type { WorkerAllocationSlot } from "../../../platform/contracts/expertSlots.js";
import type {
  WorkerBatchItemResult,
  WorkerBatchRunOutcome,
  WorkerBatchTaskInput,
} from "../../../platform/contracts/roles.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../platform/core/paths.js";
import type { RoleExecutorRegistry } from "../../../platform/executors/plugin.js";
import {
  DefaultWorkerPoolRolePort,
  defaultWorkerPoolRolePort,
} from "../../../platform/roles/index.js";
import "./roleProfiles.js";

export const ScultaWorkerTaskInputSchema = z.object({
  id: z.string().regex(/^[\w-][\w.-]*$/),
  objective: z.string().trim().min(1),
  outputFilename: z
    .string()
    .regex(/^[\w-][\w.-]*\.sculta$/i)
    .default("model.sculta"),
  contextFiles: z.record(z.string(), z.string()).default({}),
  attachments: z.array(z.string().min(1)).optional(),
  styleSkills: z.array(z.string().min(1)).optional(),
  userStyleNotes: z.string().max(1500).optional(),
  timeoutSec: z.number().int().min(10).max(7200).optional(),
});

export interface ScultaWorkerItemResult extends WorkerBatchItemResult<string> {
  scriptPath?: string;
}

export interface ScultaWorkerBatchResult extends WorkerBatchRunOutcome<string> {
  results: ScultaWorkerItemResult[];
}

// Check the recipe statically. The external Sculta companion owns geometry evaluation.
function validateRecipe(script: string): string | undefined {
  const code = script
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|#[^\n]*/g, (token) =>
      token.startsWith("#") ? "" : "0",
    )
    .trim();
  if (!code) return "Missing or empty Sculta recipe.";
  if (
    script.trimStart().startsWith("#!") ||
    /[\x00`"']|\$\(|^\s*(?:!|\$\s)|&&|\|\|/m.test(code) ||
    /(?:^|[;|])\s*(?:rm|del|echo|cat|chmod|sudo|node|python3?)\s+/im.test(code) ||
    /\b(?:import|require|child_process|process|eval|exec|spawn|system|bash|sh|cmd|powershell|pwsh|curl|wget)\b/i.test(
      code,
    )
  ) {
    return "Shell commands, imports and JavaScript execution are forbidden.";
  }
  if (!/^\s*(?:[A-Za-z_]\w*\s*=\s*)?(?!units\b)[A-Za-z_]\w*\s*\(/m.test(code)) {
    return "Expected a Sculta modeling operation such as Body = box(10, 10, 5).";
  }
  const stack: string[] = [];
  for (const char of code) {
    if (char === "(") stack.push(")");
    if (char === "[") stack.push("]");
    if ((char === ")" || char === "]") && stack.pop() !== char) return "Mismatched delimiters.";
  }
  if (stack.length) return "Unclosed Sculta expression.";
}

export async function dispatchScultaWorkerBatch(input: {
  repoRoot: string;
  dataRoot: string;
  tasks: z.input<typeof ScultaWorkerTaskInputSchema>[];
  outputDir?: string;
  configPath?: string;
  allocationOverride?: WorkerAllocationSlot[];
  maxConcurrency?: number;
  styleSkills?: string[];
  requireWorkersEnabled?: boolean;
  registry?: RoleExecutorRegistry;
  dryRun?: boolean;
  stageOnDryRun?: boolean;
  signal?: AbortSignal;
}): Promise<ScultaWorkerBatchResult> {
  const parsed = z.array(ScultaWorkerTaskInputSchema).min(1).parse(input.tasks);
  const ids = new Set<string>();
  const tasks: WorkerBatchTaskInput[] = parsed.map((task) => {
    const key = task.id.toLowerCase();
    if (ids.has(key)) throw new Error(`Duplicate Sculta task id: ${task.id}`);
    ids.add(key);
    return {
      id: task.id,
      roleInstance: "modeling_sculta_coder",
      brief: [
        task.objective,
        `Read the staged context and designated skills. Write only a complete Sculta recipe to output/${task.outputFilename}`,
        "Use native Sculta operations without shell commands, imports or Markdown fences.",
      ].join("\n\n"),
      contextFiles: task.contextFiles,
      attachments: task.attachments,
      styleSkills: task.styleSkills ?? input.styleSkills,
      userStyleNotes: task.userStyleNotes,
      timeoutSec: task.timeoutSec,
      designatedSkills: ["3d-sculta-showcase"],
      toolDriverIds: ["sculta-mcp"],
      skillSearchRoots: [
        "domains/modeling/skills/domain",
        "domains/modeling/skills/styles",
        "host/skills",
      ],
      metadata: { outputFilename: task.outputFilename },
    };
  });
  const workerPort = input.registry
    ? new DefaultWorkerPoolRolePort({ executorRegistry: input.registry })
    : defaultWorkerPoolRolePort;
  const batch = await workerPort.runBatch<string>({
    repoRoot: input.repoRoot,
    dataRoot: input.dataRoot,
    domain: "modeling",
    slotRole: "modeling_sculta_coder",
    tasks,
    configPath: input.configPath,
    allocationOverride: input.allocationOverride,
    maxConcurrencyOverride: input.maxConcurrency,
    requireWorkersEnabled: input.requireWorkersEnabled !== false,
    maxRepairAttempts: 1,
    allowedWritePrefixes: ["output"],
    useCircuitBreaker: true,
    cleanupWorkerDir: !(input.dryRun && input.stageOnDryRun),
    dryRun: input.dryRun,
    stageOnDryRun: input.stageOnDryRun,
    signal: input.signal,
    validator: {
      validate({ task, outputDir }) {
        const filename = String(task.metadata?.outputFilename);
        const file = resolveContainedPlatformPath(outputDir, filename);
        const script = fs.statSync(file, { throwIfNoEntry: false })?.isFile()
          ? fs.readFileSync(file, "utf8")
          : "";
        const issue = validateRecipe(script);
        if (issue) {
          return {
            ok: false,
            blockingIssues: [issue],
            repairPromptHint: `Rewrite the complete Sculta recipe at output/${filename}`,
          };
        }
        return { ok: true, artifact: script, blockingIssues: [] };
      },
    },
  });
  const results: ScultaWorkerItemResult[] = batch.results.map((item) => {
    if (input.dryRun || !input.outputDir || !item.ok || !item.artifact) return item;
    const scriptPath = resolveContainedPlatformPath(input.outputDir, `${item.taskId}.sculta`);
    atomicWritePlatformFile(input.outputDir, scriptPath, item.artifact);
    return { ...item, scriptPath };
  });
  return { ...batch, results };
}
