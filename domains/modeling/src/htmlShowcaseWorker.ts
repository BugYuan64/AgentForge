import fs from "node:fs";
import path from "node:path";
import * as esbuild from "esbuild";
import { z } from "zod";
import type { WorkerAllocationSlot } from "../../../platform/contracts/expertSlots.js";
import type {
  RoleContextFileValue,
  WorkerBatchItemResult,
  WorkerBatchRunOutcome,
  WorkerBatchTaskInput,
} from "../../../platform/contracts/roles.js";
import {
  atomicWritePlatformFile,
  normalizePlatformRelativePath,
  PlatformPathError,
  resolveContainedPlatformPath,
} from "../../../platform/core/paths.js";
import type { RoleExecutorRegistry } from "../../../platform/executors/plugin.js";
import {
  DefaultWorkerPoolRolePort,
  defaultWorkerPoolRolePort,
} from "../../../platform/roles/index.js";
import "./roleProfiles.js";
import { inspectGlbFile } from "./shared/glbInspect.js";
import {
  generateParityStarterShowcaseTs,
  readModelingParityManifest,
} from "./shared/modelingParity.js";
import { loadCompiledModelingSpec } from "./shared/promptBridge.js";

export const HtmlShowcaseWorkerTaskInputSchema = z.object({
  id: z.string().regex(/^[\w-][\w.-]*$/),
  objective: z.string().trim().min(1),
  outputFilename: z
    .string()
    .regex(/^[\w-][\w.-]*\.(?:ts|js)$/i)
    .default("showcase.ts"),
  glbPath: z.string().min(1).optional(),
  parityManifestPath: z.string().min(1).optional(),
  hdriPath: z.string().min(1).optional(),
  compiledSpecPath: z.string().min(1).optional(),
  contextFiles: z.record(z.string(), z.string()).default({}),
  attachments: z.array(z.string().min(1)).optional(),
  styleSkills: z.array(z.string().min(1)).optional(),
  userStyleNotes: z.string().max(1500).optional(),
  timeoutSec: z.number().int().min(10).max(7200).optional(),
});

export interface HtmlShowcaseWorkerItemResult extends WorkerBatchItemResult<string> {
  entryScriptPath?: string;
  deliveredFiles?: string[];
}

export interface HtmlShowcaseWorkerBatchResult extends WorkerBatchRunOutcome<string> {
  results: HtmlShowcaseWorkerItemResult[];
}

const DELIVERABLE_SHOWCASE_EXTS = new Set([".ts", ".js", ".glsl", ".css", ".html"]);

export async function validateShowcaseSource(
  script: string,
  filename: string,
  options?: { entryFile?: string; repoRoot?: string; smokeBundle?: boolean },
): Promise<string | undefined> {
  if (!script.trim()) return `Missing or empty HTML showcase script (${filename}).`;
  if (
    /\b(?:child_process|node:fs|node:child_process)\b/.test(script) ||
    /(?:^|[^.\w])(?:eval|Function)\s*\(/.test(script)
  ) {
    return "Dynamic eval/Function or Node system imports are forbidden in browser showcase scripts.";
  }
  if (/https?:\/\/(?:cdn\.|unpkg\.com|esm\.sh|jsdelivr\.net)/i.test(script)) {
    return "External CDN URLs are forbidden; import local `three` packages for offline esbuild bundling.";
  }
  try {
    await esbuild.transform(script, {
      loader: filename.toLowerCase().endsWith(".ts") ? "ts" : "js",
      target: "es2022",
    });
  } catch (error) {
    return `Showcase syntax error in ${filename}: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (options?.smokeBundle !== false && options?.entryFile && options?.repoRoot) {
    try {
      await esbuild.build({
        entryPoints: [options.entryFile],
        bundle: true,
        write: false,
        format: "esm",
        platform: "browser",
        nodePaths: [path.join(options.repoRoot, "node_modules")],
        logLevel: "silent",
      });
    } catch (error) {
      return `Showcase offline bundle smoke failed for ${filename}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return undefined;
}

function deliverShowcaseFiles(
  outputDir: string,
  targetDir: string,
  entryFilename: string,
): { entryScriptPath: string; deliveredFiles: string[] } {
  fs.mkdirSync(targetDir, { recursive: true });
  const finalDir = fs.realpathSync(targetDir);
  const sourceDir = fs.realpathSync(outputDir);
  const deliveredFiles: string[] = [];

  const walkAndCopy = (relDir: string, depth: number): void => {
    if (depth > 4) return;
    const absDir = path.join(sourceDir, relDir);
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const name = entry.name.toLowerCase();
      if (
        entry.isSymbolicLink() ||
        entry.name.startsWith(".") ||
        name === "node_modules" ||
        name === "__pycache__" ||
        (depth === 0 && name === "logs")
      ) {
        continue;
      }

      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      const source = path.join(sourceDir, relPath);
      const stat = fs.lstatSync(source, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walkAndCopy(relPath, depth + 1);
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1) continue;
      if (!DELIVERABLE_SHOWCASE_EXTS.has(path.extname(name))) continue;

      let dest: string;
      try {
        const normalized = normalizePlatformRelativePath(relPath);
        if (normalized !== relPath) continue;
        dest = resolveContainedPlatformPath(finalDir, normalized);
      } catch (error) {
        if (error instanceof PlatformPathError) continue;
        throw error;
      }
      const existing = fs.lstatSync(dest, { throwIfNoEntry: false });
      if (existing && !existing.isFile()) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      atomicWritePlatformFile(finalDir, dest, fs.readFileSync(source));
      deliveredFiles.push(dest);
    }
  };
  walkAndCopy("", 0);

  const entryScriptPath = resolveContainedPlatformPath(finalDir, entryFilename);
  return { entryScriptPath, deliveredFiles };
}

/**
 * Thin WorkerPoolRolePort adapter for `modeling_html_showcase_coder`, delegating Three.js /
 * WebGL2 dynamic showcase authoring into isolated Zero-MCP worker sandboxes.
 */
export async function dispatchHtmlShowcaseWorkerBatch(input: {
  repoRoot: string;
  dataRoot: string;
  tasks: z.input<typeof HtmlShowcaseWorkerTaskInputSchema>[];
  outputDir?: string;
  configPath?: string;
  allocationOverride?: WorkerAllocationSlot[];
  maxConcurrency?: number;
  styleSkills?: string[];
  requireWorkersEnabled?: boolean;
  registry?: RoleExecutorRegistry;
  dryRun?: boolean;
  stageOnDryRun?: boolean;
  smokeBundle?: boolean;
  signal?: AbortSignal;
}): Promise<HtmlShowcaseWorkerBatchResult> {
  const parsed = z.array(HtmlShowcaseWorkerTaskInputSchema).min(1).parse(input.tasks);
  const ids = new Set<string>();
  const deliveredByTask = new Map<string, { entryScriptPath: string; deliveredFiles: string[] }>();

  const tasks: WorkerBatchTaskInput[] = parsed.map((task) => {
    const key = task.id.toLowerCase();
    if (ids.has(key)) throw new Error(`Duplicate HTML showcase task id: ${task.id}`);
    ids.add(key);

    const contextFiles: Record<string, RoleContextFileValue> = { ...task.contextFiles };
    const glbPath = task.glbPath ? path.resolve(task.glbPath) : null;
    if (
      task.glbPath &&
      fs.statSync(path.resolve(task.glbPath), { throwIfNoEntry: false })?.isFile()
    ) {
      const inspection = inspectGlbFile(path.resolve(task.glbPath));
      contextFiles["glb-inspection.json"] = {
        kind: "inline",
        content: `${JSON.stringify({ glbFilename: path.basename(task.glbPath), ...inspection }, null, 2)}\n`,
      };
    }
    const compiled = loadCompiledModelingSpec(task.compiledSpecPath);
    if (compiled) {
      contextFiles["compiled-modeling-spec.json"] = { kind: "copy", sourcePath: compiled.path };
    }
    const loadedParity = readModelingParityManifest(task.parityManifestPath);
    const parity = loadedParity?.manifest;
    const hudMode = compiled?.spec?.htmlShowcaseSpec?.hudMode ?? parity?.hudMode ?? "clean_gallery";
    const hdriPath = task.hdriPath
      ? path.resolve(task.hdriPath)
      : loadedParity && parity?.world?.hdriPath
        ? path.resolve(path.dirname(loadedParity.path), parity.world.hdriPath)
        : null;
    const hdriStat = hdriPath ? fs.statSync(hdriPath, { throwIfNoEntry: false }) : undefined;
    contextFiles["showcase-assets.json"] = {
      kind: "inline",
      content: JSON.stringify(
        {
          glbPath,
          hdriPath,
          hdriAvailable: Boolean(hdriStat?.isFile() && hdriStat.size > 0),
          hdriOrigin: task.hdriPath ? "task" : hdriPath ? "parity" : null,
          parityManifestPath: loadedParity?.path ?? null,
          hudMode,
          compiledSpecHash: compiled?.compiledSpecHash ?? null,
        },
        null,
        2,
      ),
    };
    if (parity) {
      contextFiles["parity-manifest.json"] = {
        kind: "inline",
        content: `${JSON.stringify(parity, null, 2)}\n`,
      };
    }
    contextFiles["starter-showcase.ts"] = {
      kind: "inline",
      content: generateParityStarterShowcaseTs(parity && { ...parity, hudMode }),
    };

    return {
      id: task.id,
      roleInstance: "modeling_html_showcase_coder",
      brief: [
        task.objective,
        `Read the staged context and designated skills. Write the complete offline Three.js WebGL2 showcase entrypoint to \`output/${task.outputFilename}\` (plus any sibling helpers under \`output/\`).`,
        "Build on `context/starter-showcase.ts` using local Three.js imports, and use `context/parity-manifest.json` when staged to match Cycles cameras, exposure, and environment settings. Preserve `window.__SHOWCASE__` and its readiness and preset controls.",
        "Load embedded GLB bytes from `window.__AGENTFORGE_GLB_BASE64__` with GLTFLoader.parse(). Use PMREM with the optional `window.__AGENTFORGE_HDRI_BASE64__` payload. Keep ACESFilmic tone mapping and prefer native hardware MSAA over aggressive UnrealBloomPass under bright HDRIs.",
        "Read context/showcase-assets.json for the resolved GLB and HDRI payloads and the required HUD mode.",
        ...(hudMode === "clean_gallery"
          ? [
              "Keep the clean_gallery HUD minimal. Place diagnostics inside the ? popover and keep it closed by default.",
            ]
          : []),
      ].join("\n\n"),
      contextFiles,
      attachments: task.attachments,
      styleSkills: task.styleSkills ?? input.styleSkills,
      userStyleNotes: task.userStyleNotes,
      timeoutSec: task.timeoutSec,
      designatedSkills: ["3d-webgl-html-showcase", "3d-uv-bake-and-realtime-parity"],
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
    slotRole: "modeling_html_showcase_coder",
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
      async validate({ task, outputDir }) {
        const filename = String(task.metadata?.outputFilename ?? "showcase.ts");
        const file = resolveContainedPlatformPath(outputDir, filename);
        const script = fs.statSync(file, { throwIfNoEntry: false })?.isFile()
          ? fs.readFileSync(file, "utf8")
          : "";
        const issue = await validateShowcaseSource(script, filename, {
          entryFile: file,
          repoRoot: input.repoRoot,
          smokeBundle: input.smokeBundle,
        });
        if (issue) {
          return {
            ok: false,
            blockingIssues: [issue],
            repairPromptHint: `Fix \`output/${filename}\` so it passes TypeScript/esbuild syntax and offline security checks.`,
          };
        }
        if (input.outputDir) {
          const targetDir = path.join(path.resolve(input.outputDir), task.id);
          deliveredByTask.set(task.id, deliverShowcaseFiles(outputDir, targetDir, filename));
        }
        return { ok: true, artifact: script, blockingIssues: [] };
      },
    },
  });

  const results: HtmlShowcaseWorkerItemResult[] = batch.results.map((item) => {
    const delivered = deliveredByTask.get(item.taskId);
    if (!delivered) return item;
    return {
      ...item,
      entryScriptPath: delivered.entryScriptPath,
      deliveredFiles: delivered.deliveredFiles,
    };
  });

  return { ...batch, results };
}
