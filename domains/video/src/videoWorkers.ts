import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { WorkerAllocationSlot } from "../../../platform/contracts/expertSlots.js";
import type { WorkerBatchTaskInput } from "../../../platform/contracts/roles.js";
import type { RoleExecutorRegistry } from "../../../platform/executors/plugin.js";
import {
  DefaultWorkerPoolRolePort,
  defaultWorkerPoolRolePort,
} from "../../../platform/roles/index.js";
import "./roleProfiles.js";
import { type ProjectState, type Shot, validateComponentProps } from "./shared/contracts/index.js";
import type { IVideoWorkspace } from "./shared/interfaces.js";
import {
  typecheckFilesInProcess,
  validateCustomShotSource,
  writeCustomShot,
  writeSharedShotModule,
} from "./video-code/customShotSandbox.js";

const VIDEO_SKILL_SEARCH_ROOTS = [
  "domains/video/skills/domain",
  "domains/video/skills/styles",
  "host/skills",
] as const;

const FORBIDDEN_25D_PATTERN =
  /\b(?:LayeredParallaxScene|ParallaxStage|PlateMotionStage|CodeMvPlateStage)\b|<Img\b/;

const PROCEDURAL_CRAFT_PATTERN =
  /from\s+["']\.\/_shared\/|<canvas\b|getContext\(\s*["']2d["']\s*\)|getContext\(\s*["']webgl|\bTHREE\.|\b(?:GenerativeWorldShader|ProceduralCanvasStage|LayeredDepthCanvas|MorphingVectorStage|MorphPath2D|Procedural3DStage|EditorialKineticStage|ProceduralCamera2D|createProceduralTexturePattern|drawParticleGlyphs|drawProceduralTransitionMask)\b|<svg\b/i;

export type VideoWorkerInstanceId =
  | "video_world_architect"
  | "video_shot_coder"
  | "video_template_filler";

export const VideoWorkerTaskInputSchema = z.object({
  id: z.string().min(1),
  roleInstance: z
    .enum(["video_world_architect", "video_shot_coder", "video_template_filler"])
    .default("video_shot_coder"),
  objective: z.string().min(1),
  shotId: z.string().min(1).optional(),
  moduleName: z.string().min(1).max(64).optional(),
  contextFiles: z.record(z.string(), z.string()).default({}),
  attachments: z.array(z.string().min(1)).max(8).optional(),
  designatedSkills: z.array(z.string().min(1)).max(8).optional(),
  styleSkills: z.array(z.string().min(1)).max(6).optional(),
  userStyleNotes: z.string().max(1500).optional(),
  timeoutSec: z.number().int().min(10).max(900).optional(),
});
export type VideoWorkerTaskInput = z.infer<typeof VideoWorkerTaskInputSchema>;

export interface VideoWorkerItemResult {
  taskId: string;
  roleInstance: VideoWorkerInstanceId;
  shotId?: string;
  moduleName?: string;
  ok: boolean;
  applied: boolean;
  relativePath?: string;
  executorId: string;
  model?: string;
  effort?: string;
  attempts: number;
  stagedSkillPaths: string[];
  styleMode?: string;
  validationIssues?: string[];
  error?: string;
  durationMs: number;
}

export interface VideoWorkerBatchResult {
  ok: boolean;
  roleInstance: VideoWorkerInstanceId;
  mode: "dry_run" | "executed";
  concurrency: number;
  total: number;
  succeeded: number;
  failed: number;
  results: VideoWorkerItemResult[];
}

function extractFencedCode(raw: string, langs: readonly string[]): string {
  const trimmed = raw.trim();
  const re = new RegExp(`\`\`\`(?:${langs.join("|")})\\s*([\\s\\S]*?)\`\`\``, "i");
  const match = re.exec(trimmed);
  return match?.[1]?.trim() ? match[1].trim() : trimmed;
}

function listSharedModules(projectDir: string): Array<{ name: string; content: string }> {
  const sharedDir = path.join(projectDir, "shots", "_shared");
  if (!fs.existsSync(sharedDir)) return [];
  const entries: Array<{ name: string; content: string }> = [];
  for (const name of fs.readdirSync(sharedDir)) {
    if (!/\.(?:tsx|ts)$/.test(name)) continue;
    const full = path.join(sharedDir, name);
    if (!fs.statSync(full, { throwIfNoEntry: false })?.isFile()) continue;
    entries.push({ name, content: fs.readFileSync(full, "utf8") });
  }
  return entries;
}

function buildStoryboardSnapshot(project: ProjectState, targetShotId?: string): string {
  const shots = project.storyboard.shots;
  const idx = targetShotId ? shots.findIndex((s) => s.id === targetShotId) : -1;
  const prevShot = idx > 0 ? shots[idx - 1] : undefined;
  const targetShot = idx >= 0 ? shots[idx] : undefined;
  const nextShot = idx >= 0 && idx < shots.length - 1 ? shots[idx + 1] : undefined;

  const compactShot = (s: Shot | undefined) =>
    s
      ? {
          id: s.id,
          title: s.title,
          kind: s.kind,
          durationInFrames: s.durationInFrames,
          transition: s.transition,
          visualDriver: s.visualDriver,
          rhythmIntent: s.rhythmIntent,
          internalPhases: s.internalPhases,
          narrativeSpec: s.narrativeSpec,
          sceneDetail: s.sceneDetail,
          layerPlan: s.layerPlan,
          lightingMood: s.lightingMood,
          visualMetaphor: s.visualMetaphor,
          subtitle: s.subtitle,
          narrationText: s.narrationText,
          notes: s.notes,
        }
      : undefined;

  return `${JSON.stringify(
    {
      projectId: project.id,
      name: project.name,
      category: project.category,
      productionTrack: project.storyboard.productionTrack,
      width: project.storyboard.width,
      height: project.storyboard.height,
      fps: project.storyboard.fps,
      theme: project.storyboard.theme,
      themeOverrides: project.storyboard.themeOverrides,
      beatBpm: project.storyboard.beatBpm,
      beatPhaseSec: project.storyboard.beatPhaseSec,
      musicSections: project.storyboard.musicSections,
      styleBible: project.storyboard.styleBible,
      motionDesignBible: project.storyboard.motionDesignBible,
      storyBlueprint: project.storyboard.storyBlueprint,
      worldEngineSpec: project.storyboard.worldEngineSpec,
      pacingBlueprint: project.storyboard.pacingBlueprint,
      ...(targetShot ? { targetShot: compactShot(targetShot) } : {}),
      ...(prevShot || nextShot
        ? {
            neighborShots: {
              prev: compactShot(prevShot),
              next: compactShot(nextShot),
            },
          }
        : {}),
      allShots: shots.map(compactShot),
    },
    null,
    2,
  )}\n`;
}

function categoryTaskSkills(category: ProjectState["category"]): string[] {
  switch (category) {
    case "music_video":
      return ["music-beat-mv"];
    case "narrative_story":
    case "cinematic_short":
      return ["narrative-storytelling"];
    case "data_viz":
      return ["data-viz"];
    case "ui_demo":
      return ["ui-demo"];
    case "tech_explainer":
    case "cultural_explainer":
      return ["tech-explainer"];
    case "motion_poster":
      return ["motion-poster"];
    case "marketing_batch":
      return ["marketing-batch"];
    default:
      return [];
  }
}

export async function dispatchVideoWorkerBatch(input: {
  repoRoot: string;
  dataRoot: string;
  workspace: IVideoWorkspace;
  projectId: string;
  roleInstance: VideoWorkerInstanceId;
  tasks: z.input<typeof VideoWorkerTaskInputSchema>[];
  configPath?: string;
  allocationOverride?: WorkerAllocationSlot[];
  maxConcurrencyOverride?: number;
  requireWorkersEnabled?: boolean;
  autoApply?: boolean;
  skipTypecheck?: boolean;
  dryRun?: boolean;
  stageOnDryRun?: boolean;
  registry?: RoleExecutorRegistry;
  signal?: AbortSignal;
}): Promise<VideoWorkerBatchResult> {
  const project = input.workspace.loadProject(input.projectId);
  const { projectDir } = input.workspace.getProjectPaths(input.projectId);
  const parsedTasks = input.tasks.map((raw) =>
    VideoWorkerTaskInputSchema.parse({ roleInstance: input.roleInstance, ...raw }),
  );
  const sharedModules = listSharedModules(projectDir);
  const workerPort = input.registry
    ? new DefaultWorkerPoolRolePort({ executorRegistry: input.registry })
    : defaultWorkerPoolRolePort;

  const isWorldArchitect = input.roleInstance === "video_world_architect";
  const isShotCoder = input.roleInstance === "video_shot_coder";
  const isTemplateFiller = input.roleInstance === "video_template_filler";
  const categorySkills = isTemplateFiller
    ? ["marketing-batch", "motion-poster"]
    : categoryTaskSkills(project.category);

  const batchTasks: WorkerBatchTaskInput[] = parsedTasks.map((task) => {
    const targetFile = isWorldArchitect
      ? `${task.moduleName ?? project.storyboard.worldEngineSpec?.sharedModuleName ?? "world"}.tsx`
      : isShotCoder
        ? "shot.tsx"
        : "props-patch.json";

    const contextFiles: Record<string, string> = {
      "storyboard.snapshot.json": buildStoryboardSnapshot(project, task.shotId),
      ...task.contextFiles,
    };
    for (const shared of sharedModules) {
      contextFiles[`shared/${shared.name}`] = shared.content;
    }

    const briefLines = [
      `# Video Worker Task (${input.roleInstance})`,
      `- **Project**: ${project.name} (${project.id})`,
      `- **Canvas**: ${project.storyboard.width}x${project.storyboard.height} @ ${project.storyboard.fps}fps`,
      `- **Production Track**: ${project.storyboard.productionTrack ?? "code_motion"}`,
      `- **Write Output To**: \`output/${targetFile}\``,
      ...(task.shotId ? [`- **Target Shot ID**: \`${task.shotId}\``] : []),
      ...(task.moduleName
        ? [`- **Shared World Module**: \`shots/_shared/${task.moduleName}.tsx\``]
        : []),
      "",
      "## Objective",
      task.objective,
      "",
      "## Staged Context",
      "- `context/storyboard.snapshot.json` (full storyBlueprint, worldEngineSpec, motionDesignBible, pacingBlueprint, and neighbor shot causal states)",
      ...(sharedModules.length > 0
        ? sharedModules.map(
            (m) =>
              `- \`context/shared/${m.name}\` (import via \`./_shared/${m.name.replace(/\.tsx?$/, "")}\`)`,
          )
        : []),
    ];

    return {
      id: task.id,
      roleInstance: input.roleInstance,
      userStyleNotes: task.userStyleNotes,
      agentsMd: [
        `# Video Worker Charter (${input.roleInstance}, Zero-MCP)`,
        "Read TASK_BRIEF.md, context/storyboard.snapshot.json, and all staged skills under skills/.",
        `Write ONLY to output/${targetFile}. Never use 2.5D static-image slideshows (<Img>, LayeredParallaxScene, ParallaxStage), never call MCP servers, and never read MEMORY.md.`,
      ].join("\n\n"),
      brief: `${briefLines.join("\n")}\n`,
      contextFiles,
      attachments: task.attachments,
      designatedSkills: [...new Set([...categorySkills, ...(task.designatedSkills ?? [])])],
      styleSkills: task.styleSkills,
      autoMatchStyles: task.styleSkills === undefined,
      skillSearchRoots: [...VIDEO_SKILL_SEARCH_ROOTS],
      timeoutSec: task.timeoutSec ?? (isWorldArchitect ? 240 : 180),
      metadata: {
        roleInstance: input.roleInstance,
        shotId: task.shotId,
        moduleName:
          task.moduleName ?? project.storyboard.worldEngineSpec?.sharedModuleName ?? "world",
        targetFile,
      },
    };
  });

  type StagedVideoArtifact = {
    kind: "shared_module" | "custom_shot" | "template_props";
    code?: string;
    propsPatch?: Record<string, unknown>;
    shotId?: string;
    moduleName?: string;
  };

  const outcome = await workerPort.runBatch<StagedVideoArtifact>({
    repoRoot: input.repoRoot,
    dataRoot: input.dataRoot,
    domain: "video",
    slotRole: input.roleInstance,
    configPath: input.configPath,
    allocationOverride: input.allocationOverride,
    maxConcurrencyOverride: isWorldArchitect ? 1 : input.maxConcurrencyOverride,
    requireWorkersEnabled: input.requireWorkersEnabled ?? false,
    maxRepairAttempts: isTemplateFiller ? 1 : 2,
    allowedWritePrefixes: ["output"],
    useCircuitBreaker: true,
    cleanupWorkerDir: !input.stageOnDryRun,
    dryRun: input.dryRun,
    stageOnDryRun: input.stageOnDryRun,
    signal: input.signal,
    tasks: batchTasks,
    validator: {
      validate({ task, outputDir, rawText }) {
        const targetFile = String(task.metadata?.targetFile ?? "shot.tsx");
        const outPath = path.join(outputDir, targetFile);
        const raw = fs.existsSync(outPath) ? fs.readFileSync(outPath, "utf8") : (rawText ?? "");

        if (isTemplateFiller) {
          let parsed: unknown;
          try {
            const jsonText = extractFencedCode(raw, ["json"]);
            parsed = JSON.parse(jsonText);
          } catch (error) {
            return {
              ok: false,
              blockingIssues: [error instanceof Error ? error.message : String(error)],
              repairPromptHint: `Write valid JSON object to output/${targetFile}.`,
            };
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return {
              ok: false,
              blockingIssues: ["Template props patch must be a JSON object."],
              repairPromptHint: `Write a JSON object to output/${targetFile}.`,
            };
          }
          const shotId =
            typeof task.metadata?.shotId === "string" ? task.metadata.shotId : undefined;
          const targetShot = shotId
            ? project.storyboard.shots.find((s) => s.id === shotId)
            : undefined;
          if (targetShot?.kind === "template") {
            const merged = { ...targetShot.props, ...(parsed as Record<string, unknown>) };
            const check = validateComponentProps(targetShot.componentId, merged);
            if (!check.ok) {
              return {
                ok: false,
                blockingIssues: check.issues,
                repairPromptHint: `Fix the props schema violations for template '${targetShot.componentId}'.`,
              };
            }
          }
          return {
            ok: true,
            artifact: {
              kind: "template_props",
              propsPatch: parsed as Record<string, unknown>,
              shotId,
            },
            blockingIssues: [],
          };
        }

        const code = extractFencedCode(raw, ["tsx", "ts", "typescript", "jsx"]);
        if (!code.trim()) {
          return {
            ok: false,
            blockingIssues: [`Worker produced empty output for output/${targetFile}.`],
            repairPromptHint: `Write complete TypeScript/TSX source to output/${targetFile}.`,
          };
        }

        const blockingIssues: string[] = [];
        const sandboxDiags = validateCustomShotSource(code, {
          requireComponentExport: isShotCoder,
          allowSiblingSharedImports: isWorldArchitect,
        });
        blockingIssues.push(...sandboxDiags);

        if (
          project.storyboard.productionTrack !== "diffusion_cinema" &&
          FORBIDDEN_25D_PATTERN.test(code)
        ) {
          blockingIssues.push(
            "2.5D static-image slideshows (<Img>, LayeredParallaxScene, ParallaxStage, PlateMotionStage) are strictly forbidden in pure-code video.",
          );
        }
        if (isShotCoder && !PROCEDURAL_CRAFT_PATTERN.test(code)) {
          blockingIssues.push(
            "Shot lacks substantive procedural rendering craft (import from ./_shared/* or render via Canvas 2D / WebGL / Three.js / SVG / Procedural Theater 3.0 primitives).",
          );
        }

        if (blockingIssues.length === 0 && !input.skipTypecheck) {
          const checkDir = path.join(outputDir, "__typecheck_staging");
          const checkShotsDir = path.join(checkDir, "shots");
          const checkSharedDir = path.join(checkShotsDir, "_shared");
          fs.mkdirSync(checkSharedDir, { recursive: true });
          for (const shared of sharedModules) {
            fs.writeFileSync(path.join(checkSharedDir, shared.name), shared.content, "utf8");
          }
          const checkFile = isWorldArchitect
            ? path.join(checkSharedDir, targetFile)
            : path.join(checkShotsDir, `${String(task.metadata?.shotId ?? task.id)}.tsx`);
          fs.writeFileSync(checkFile, code, "utf8");
          try {
            const diags = typecheckFilesInProcess(checkDir, [checkFile], input.repoRoot);
            for (const list of diags.values()) {
              blockingIssues.push(...list);
            }
          } finally {
            fs.rmSync(checkDir, { recursive: true, force: true });
          }
        }

        if (blockingIssues.length > 0) {
          return {
            ok: false,
            blockingIssues,
            repairPromptHint: `Fix every TypeScript, sandbox, and procedural craft issue above and rewrite output/${targetFile}.`,
          };
        }

        return {
          ok: true,
          artifact: isWorldArchitect
            ? {
                kind: "shared_module",
                code,
                moduleName: String(task.metadata?.moduleName ?? "world"),
              }
            : {
                kind: "custom_shot",
                code,
                shotId:
                  typeof task.metadata?.shotId === "string" ? task.metadata.shotId : undefined,
              },
          blockingIssues: [],
        };
      },
    },
  });

  const results: VideoWorkerItemResult[] = [];
  for (let idx = 0; idx < outcome.results.length; idx++) {
    const item = outcome.results[idx]!;
    const task = parsedTasks[idx]!;
    let applied = false;
    let relativePath: string | undefined;
    let applyError: string | undefined;

    if (item.ok && item.artifact && !input.dryRun && input.autoApply !== false) {
      if (
        item.artifact.kind === "shared_module" &&
        item.artifact.code &&
        item.artifact.moduleName
      ) {
        const res = await writeSharedShotModule(
          input.workspace,
          input.projectId,
          item.artifact.moduleName,
          item.artifact.code,
          { repoRoot: input.repoRoot, skipTypecheck: input.skipTypecheck },
        );
        applied = res.ok;
        relativePath = res.relativePath;
        if (!res.ok) applyError = res.diagnostics.join("; ");
      } else if (
        item.artifact.kind === "custom_shot" &&
        item.artifact.code &&
        item.artifact.shotId
      ) {
        const res = await writeCustomShot(
          input.workspace,
          input.projectId,
          item.artifact.shotId,
          item.artifact.code,
          { repoRoot: input.repoRoot, skipTypecheck: input.skipTypecheck },
        );
        applied = res.ok;
        relativePath = res.relativePath;
        if (!res.ok) applyError = res.diagnostics.join("; ");
      } else if (
        item.artifact.kind === "template_props" &&
        item.artifact.propsPatch &&
        item.artifact.shotId
      ) {
        const latest = input.workspace.loadProject(input.projectId);
        const updatedShots = latest.storyboard.shots.map((shot) =>
          shot.id === item.artifact!.shotId && shot.kind === "template"
            ? { ...shot, props: { ...shot.props, ...item.artifact!.propsPatch } }
            : shot,
        );
        input.workspace.updateStoryboard(input.projectId, {
          ...latest.storyboard,
          shots: updatedShots,
        });
        applied = true;
      }
    }

    results.push({
      taskId: item.taskId,
      roleInstance: input.roleInstance,
      ...(task.shotId ? { shotId: task.shotId } : {}),
      ...(task.moduleName ? { moduleName: task.moduleName } : {}),
      ok: item.ok && !applyError,
      applied,
      ...(relativePath ? { relativePath } : {}),
      executorId: item.executorId,
      model: item.model,
      effort: item.effort,
      attempts: item.attempts,
      stagedSkillPaths: item.stagedSkillPaths,
      styleMode: item.styleMode,
      ...(item.validationIssues?.length ? { validationIssues: item.validationIssues } : {}),
      ...(applyError || item.error ? { error: applyError ?? item.error } : {}),
      durationMs: item.durationMs,
    });
  }

  const succeeded = results.filter((r) => r.ok).length;
  return {
    ok: succeeded === results.length,
    roleInstance: input.roleInstance,
    mode: outcome.mode,
    concurrency: outcome.concurrency,
    total: results.length,
    succeeded,
    failed: results.length - succeeded,
    results,
  };
}
