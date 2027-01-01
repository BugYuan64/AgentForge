import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { WorkerAllocationSlot } from "../../../platform/contracts/expertSlots.js";
import type {
  WorkerBatchItemResult,
  WorkerBatchRunRequest,
  WorkerBatchTaskInput,
} from "../../../platform/contracts/roles.js";
import { platformShortId } from "../../../platform/core/hash.js";
import type { RoleExecutorRegistry } from "../../../platform/executors/plugin.js";
import {
  DefaultWorkerPoolRolePort,
  defaultBrainGatePort,
  defaultWorkerPoolRolePort,
  PersistedWorkerJobManager,
  type WorkerAsyncBatchStartResult,
  type WorkerJobRecord,
} from "../../../platform/roles/index.js";
import "./roleProfiles.js";
import {
  type ProjectState,
  type Shot,
  ShotIdSchema,
  validateComponentProps,
} from "./shared/contracts/index.js";
import type { IVideoWorkspace } from "./shared/interfaces.js";
import { assertSharedShotCodePath, resolveContainedPath } from "./shared/paths.js";
import {
  containsJsxSyntax,
  typecheckFilesInProcess,
  validateCustomShotSource,
  writeCustomShotsBatch,
  writeSharedShotModule,
} from "./video-code/customShotSandbox.js";

const VIDEO_SKILL_SEARCH_ROOTS = [
  "domains/video/skills/domain",
  "domains/video/skills/styles",
  "host/skills",
] as const;

const FORBIDDEN_LEGACY_SLIDESHOW_PATTERN =
  /\b(?:LayeredParallaxScene|ParallaxStage|PlateMotionStage|CodeMvPlateStage)\b/;
const IMG_TAG_PATTERN = /<Img\b/;
const REMOTE_IMG_SRC_PATTERN = /<Img\b[^>]*src\s*=\s*(?:\{\s*)?["']https?:\/\//i;

function extractReferencedAssetIds(code: string): string[] {
  const ids = new Set<string>();
  for (const m of code.matchAll(/\bassets\s*\[\s*["']([^"']+)["']\s*\]/g)) {
    if (m[1]) ids.add(m[1]);
  }
  for (const m of code.matchAll(/\bassets\.([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    if (m[1]) ids.add(m[1]);
  }
  for (const m of code.matchAll(/\bresolveAsset\w*\(\s*["']([^"']+)["']/g)) {
    if (m[1]) ids.add(m[1]);
  }
  return [...ids];
}

function checkUserArtworkImgPolicy(
  code: string,
  policy: "disabled" | "user_supplied_only" | undefined,
  assets: readonly { id: string; kind: string; origin?: string }[],
): string | undefined {
  if (!IMG_TAG_PATTERN.test(code)) return undefined;
  if (policy !== "user_supplied_only") {
    return "2.5D static-image slideshows (<Img>, LayeredParallaxScene, ParallaxStage, PlateMotionStage) are strictly forbidden in pure-code video.";
  }
  if (REMOTE_IMG_SRC_PATTERN.test(code)) {
    return "userArtworkMotionPolicy='user_supplied_only' forbids remote http(s):// <Img> sources.";
  }
  const userImports = assets.filter((a) => a.kind === "image" && a.origin === "user_import");
  if (userImports.length === 0) {
    return "userArtworkMotionPolicy='user_supplied_only' requires at least one image asset with origin='user_import'.";
  }
  const byId = new Map(assets.map((a) => [a.id, a]));
  for (const id of extractReferencedAssetIds(code)) {
    const asset = byId.get(id);
    if (asset?.origin !== "user_import") {
      return `userArtworkMotionPolicy='user_supplied_only' forbids non-user-import asset '${id}' (origin='${asset?.origin ?? "unknown"}').`;
    }
  }
  return undefined;
}

const PROCEDURAL_CRAFT_PATTERN =
  /from\s+["']\.\/_shared\/|<canvas\b|getContext\(\s*["']2d["']\s*\)|getContext\(\s*["']webgl|\bTHREE\.|\b(?:GenerativeWorldShader|ProceduralCanvasStage|LayeredDepthCanvas|MorphingVectorStage|MorphPath2D|Procedural3DStage|EditorialKineticStage|ProceduralCamera2D|TrackingCameraRig|DepthParallaxStage|DropletOrPortalLens|CinematicFramingMask|DiegeticStoryHud|createProceduralTexturePattern|drawParticleGlyphs|drawProceduralTransitionMask)\b|<svg\b/i;

export type VideoWorkerInstanceId =
  | "video_world_architect"
  | "video_shot_coder"
  | "video_template_filler";

export const RECOMMENDED_MAX_SHOTS_PER_CODER_SHARD = 4;

export const VideoWorkerTaskInputSchema = z.object({
  id: z.string().min(1),
  roleInstance: z
    .enum(["video_world_architect", "video_shot_coder", "video_template_filler"])
    .default("video_shot_coder"),
  objective: z.string().min(1),
  shotId: z.string().min(1).optional(),
  shotIds: z.array(z.string().min(1)).max(16).optional(),
  moduleName: z.string().min(1).max(64).optional(),
  contextFiles: z.record(z.string(), z.string()).default({}),
  attachments: z.array(z.string().min(1)).max(8).optional(),
  designatedSkills: z.array(z.string().min(1)).max(8).optional(),
  styleSkills: z.array(z.string().min(1)).max(6).optional(),
  userStyleNotes: z.string().max(1500).optional(),
  timeoutSec: z.number().int().min(10).max(7200).optional(),
});
export type VideoWorkerTaskInput = z.infer<typeof VideoWorkerTaskInputSchema>;

export interface VideoWorkerItemResult {
  taskId: string;
  roleInstance: VideoWorkerInstanceId;
  shotId?: string;
  shotIds?: string[];
  shardAdvisory?: string;
  moduleName?: string;
  ok: boolean;
  applied: boolean;
  relativePath?: string;
  relativePaths?: string[];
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

function resolveTargetShotIds(task: VideoWorkerTaskInput): string[] {
  if (task.shotIds?.length) return [...new Set(task.shotIds)];
  return task.shotId ? [task.shotId] : [];
}

function buildStoryboardSnapshot(project: ProjectState, targetShotIds: string[]): string {
  const shots = project.storyboard.shots;
  const targets = new Set(targetShotIds);
  const targetShots = shots.filter((shot) => targets.has(shot.id));
  const first = shots.findIndex((shot) => targets.has(shot.id));
  const last = shots.findLastIndex((shot) => targets.has(shot.id));
  const prevShot = first > 0 ? shots[first - 1] : undefined;
  const nextShot = last >= 0 ? shots[last + 1] : undefined;

  const compactShot = (s: Shot | undefined) =>
    s
      ? {
          id: s.id,
          title: s.title,
          kind: s.kind,
          durationInFrames: s.durationInFrames,
          transition: s.transition,
          visualDriver: s.visualDriver,
          sceneGroup: s.sceneGroup,
          place: s.place,
          view: s.view,
          shotScale: s.shotScale,
          cameraAngle: s.cameraAngle,
          cameraMove: s.cameraMove,
          cameraDirection: s.cameraDirection,
          shotRole: s.shotRole,
          framingDevice: s.framingDevice,
          matchCutAxis: s.matchCutAxis,
          diegeticHudHint: s.diegeticHudHint,
          continuityProps: s.continuityProps,
          colorDirection: s.colorDirection,
          beatIntent: s.beatIntent,
          beatEvents: s.beatEvents,
          impactProfile: s.impactProfile,
          sideAnnotation: s.sideAnnotation,
          endingMaskOverlay: s.endingMaskOverlay,
          diffusionStaging: s.diffusionStaging,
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
      ...(targetShotIds.length ? { targetShots: targetShots.map(compactShot) } : {}),
      ...(targetShotIds.length === 1 ? { targetShot: compactShot(targetShots[0]) } : {}),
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

interface VideoWorkerBatchInput {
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
}

type StagedVideoArtifact =
  | { kind: "shared_module"; code: string; moduleName: string; preTypechecked: boolean }
  | { kind: "custom_shot"; code: string; shotId?: string; preTypechecked: boolean }
  | {
      kind: "custom_shots_batch";
      shots: Array<{ shotId: string; code: string }>;
      preTypechecked: boolean;
    }
  | { kind: "template_props"; propsPatch: Record<string, unknown>; shotId?: string };

interface VideoWorkerTaskMetadata {
  roleInstance: VideoWorkerInstanceId;
  shotId?: string;
  shotIds: string[];
  sharded: boolean;
  moduleName: string;
  targetFile: string;
}

function readWorkerOutput(outputDir: string, filename: string): string | undefined {
  const file = resolveContainedPath(outputDir, filename);
  return fs.statSync(file, { throwIfNoEntry: false })?.isFile()
    ? fs.readFileSync(file, "utf8")
    : undefined;
}

function prepareVideoWorkerBatch(input: VideoWorkerBatchInput) {
  const project = input.workspace.loadProject(input.projectId);
  const { projectDir } = input.workspace.getProjectPaths(input.projectId);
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

  const tasks = input.tasks.map((raw) => {
    const task = VideoWorkerTaskInputSchema.parse({ roleInstance: input.roleInstance, ...raw });
    const shotIds = isShotCoder
      ? resolveTargetShotIds(task).map((shotId) => ShotIdSchema.parse(shotId))
      : task.shotId
        ? [task.shotId]
        : [];
    const sharded = isShotCoder && Boolean(task.shotIds?.length);
    const moduleName =
      task.moduleName ?? project.storyboard.worldEngineSpec?.sharedModuleName ?? "world";
    const targetFile = isWorldArchitect
      ? path.posix.basename(assertSharedShotCodePath(moduleName, { preferTsx: true }))
      : isShotCoder
        ? "shot.tsx"
        : "props-patch.json";
    const outputFiles = sharded ? shotIds.map((id) => `${id}.tsx`) : [targetFile];
    const outputPaths = outputFiles.map((file) => `output/${file}`);

    const contextFiles: Record<string, string> = {
      "storyboard.snapshot.json": buildStoryboardSnapshot(project, shotIds),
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
      ...outputPaths.map((file) => `- **Write Output To**: \`${file}\``),
      ...(sharded ? ["Write one complete TSX component per target shot."] : []),
      ...(shotIds.length ? [`- **Target Shot IDs**: ${shotIds.join(", ")}`] : []),
      ...(task.moduleName
        ? [`- **Shared World Module**: \`shots/_shared/${task.moduleName}.tsx\``]
        : []),
      "",
      "## Objective",
      task.objective,
      ...(isWorldArchitect
        ? [
            `Implement every declared worldEngineSpec.sceneModules environment renderer and every declared worldEngineSpec.cameraPerspectiveRigs helper in shots/_shared/${moduleName}.tsx. Author distinct perspectives including wide side-parallax, low-angle, top-down/flat-lay, first-person POV, macro ECU detail, and frame-within-frame as declared. A single static eye-level backdrop cannot satisfy the world spec.`,
          ]
        : []),
      ...(isShotCoder
        ? [
            "Honor each target shot's shotScale, cameraAngle, cameraMove, cameraDirection, sceneGroup, framingDevice, shotRole, matchCutAxis, and diegeticHudHint.",
            'Draw genuine magnified macro or detail framing for closeup, extreme_closeup, and detail_insert. Build the detail at its intended scale rather than CSS-zooming a wide card. Use CinematicFramingMask for non-none framingDevice cues, choosing a supported kind that matches the staging. Use ProceduralCamera2D with zoomCurve="exponential" for dramatic pulls and perspectivePx / tiltXDeg for angle tilts.',
            "Use DiegeticStoryHud whenever diegeticHudHint is present or shotRole is diegetic_ui_beat, matching the project's palette and aesthetic.",
          ]
        : []),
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

    const workerTask = {
      id: task.id,
      roleInstance: input.roleInstance,
      userStyleNotes: task.userStyleNotes,
      agentsMd: [
        `# Video Worker Charter (${input.roleInstance}, Zero-MCP)`,
        "Read TASK_BRIEF.md, context/storyboard.snapshot.json, and all staged skills under skills/.",
        `Write ONLY to ${outputPaths.join(", ")}. Never use 2.5D static-image slideshows (<Img>, LayeredParallaxScene, ParallaxStage), never call MCP servers, and never read MEMORY.md.`,
      ].join("\n\n"),
      brief: `${briefLines.join("\n")}\n`,
      contextFiles,
      attachments: task.attachments,
      designatedSkills: [...new Set([...categorySkills, ...(task.designatedSkills ?? [])])],
      styleSkills: task.styleSkills,
      autoMatchStyles: task.styleSkills === undefined,
      skillSearchRoots: [...VIDEO_SKILL_SEARCH_ROOTS],
      timeoutSec: task.timeoutSec,
      metadata: {
        roleInstance: input.roleInstance,
        shotId: shotIds.length === 1 ? shotIds[0] : undefined,
        shotIds,
        sharded,
        moduleName,
        targetFile,
      } satisfies VideoWorkerTaskMetadata,
    } satisfies WorkerBatchTaskInput;
    return { task, workerTask };
  });

  const batchRequest: WorkerBatchRunRequest<StagedVideoArtifact> = {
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
    tasks: tasks.map(({ workerTask }) => workerTask),
    validator: {
      validate({ task, outputDir, rawText }) {
        const { shotIds, shotId, sharded, moduleName, targetFile } =
          task.metadata as unknown as VideoWorkerTaskMetadata;

        if (isTemplateFiller) {
          const raw = readWorkerOutput(outputDir, targetFile) ?? rawText ?? "";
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

        const sources = sharded
          ? shotIds.map((id) => ({ filename: `${id}.tsx`, shotId: id }))
          : [{ filename: targetFile, shotId }];
        const outputs = sources.map(({ filename, shotId: id }) => {
          const namedFallback = !sharded && isShotCoder && id ? `${id}.tsx` : undefined;
          const raw =
            readWorkerOutput(outputDir, filename) ??
            (namedFallback ? readWorkerOutput(outputDir, namedFallback) : undefined) ??
            (sharded ? "" : (rawText ?? ""));
          return {
            filename,
            shotId: id,
            code: extractFencedCode(raw, ["tsx", "ts", "typescript", "jsx"]),
          };
        });

        const blockingIssues: string[] = [];
        for (const { filename, code } of outputs) {
          const label = `output/${filename}`;
          if (!code) {
            blockingIssues.push(`Worker produced empty output for ${label}.`);
            continue;
          }
          const sandboxDiags = validateCustomShotSource(code, {
            requireComponentExport: isShotCoder,
            allowSiblingSharedImports: isWorldArchitect,
          });
          blockingIssues.push(...sandboxDiags.map((issue) => `${label}: ${issue}`));
          if (project.storyboard.productionTrack !== "diffusion_cinema") {
            if (FORBIDDEN_LEGACY_SLIDESHOW_PATTERN.test(code)) {
              blockingIssues.push(
                `${label}: Legacy 2.5D slideshow primitives (LayeredParallaxScene, ParallaxStage, PlateMotionStage, CodeMvPlateStage) are strictly forbidden.`,
              );
            }
            const imgIssue = checkUserArtworkImgPolicy(
              code,
              project.storyboard.userArtworkMotionPolicy,
              project.assets,
            );
            if (imgIssue) {
              blockingIssues.push(`${label}: ${imgIssue}`);
            }
          }
          if (isShotCoder && !PROCEDURAL_CRAFT_PATTERN.test(code)) {
            blockingIssues.push(
              `${label}: Shot lacks substantive procedural rendering craft (import from ./_shared/* or render via Canvas 2D / WebGL / Three.js / SVG / Procedural Theater 3.0 primitives).`,
            );
          }
        }

        if (blockingIssues.length === 0 && !input.skipTypecheck) {
          const checkDir = fs.mkdtempSync(path.join(outputDir, "__typecheck_staging-"));
          try {
            const checkSharedDir = path.join(checkDir, "shots", "_shared");
            fs.mkdirSync(checkSharedDir, { recursive: true });
            for (const shared of listSharedModules(projectDir)) {
              fs.writeFileSync(path.join(checkSharedDir, shared.name), shared.content, "utf8");
            }
            const checkFiles = outputs.map(({ shotId: id, code }) => {
              const relativePath = isWorldArchitect
                ? assertSharedShotCodePath(moduleName, { preferTsx: containsJsxSyntax(code) })
                : `shots/${id ?? "shot"}.tsx`;
              const file = resolveContainedPath(checkDir, relativePath);
              fs.writeFileSync(file, code, "utf8");
              return file;
            });
            const diags = typecheckFilesInProcess(checkDir, checkFiles, input.repoRoot);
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
            repairPromptHint: `Fix every TypeScript, sandbox, and procedural craft issue above. Write the complete source files to ${sources.map(({ filename }) => `output/${filename}`).join(", ")}.`,
          };
        }

        const preTypechecked = !input.skipTypecheck;
        if (sharded) {
          return {
            ok: true,
            artifact: {
              kind: "custom_shots_batch",
              shots: outputs.map(({ shotId, code }) => ({ shotId: shotId!, code })),
              preTypechecked,
            },
            blockingIssues: [],
          };
        }

        const { code } = outputs[0]!;
        const artifact: StagedVideoArtifact = isWorldArchitect
          ? { kind: "shared_module", code, moduleName, preTypechecked }
          : { kind: "custom_shot", code, shotId, preTypechecked };
        return { ok: true, artifact, blockingIssues: [] };
      },
    },
  };
  return { workerPort, batchRequest, tasks, projectDir };
}

interface AppliedVideoArtifact {
  applied: boolean;
  relativePath?: string;
  relativePaths?: string[];
  applyError?: string;
}

async function applyArtifact(
  input: VideoWorkerBatchInput,
  artifact: StagedVideoArtifact,
): Promise<AppliedVideoArtifact> {
  if (artifact.kind === "template_props") {
    const { shotId, propsPatch } = artifact;
    if (!shotId) return { applied: false };
    const latest = input.workspace.loadProject(input.projectId);
    const shots = latest.storyboard.shots.map((shot) =>
      shot.id === shotId && shot.kind === "template"
        ? { ...shot, props: { ...shot.props, ...propsPatch } }
        : shot,
    );
    input.workspace.updateStoryboard(input.projectId, { ...latest.storyboard, shots });
    return { applied: true };
  }

  const options = {
    repoRoot: input.repoRoot,
    skipTypecheck: input.skipTypecheck || artifact.preTypechecked,
  };
  if (artifact.kind === "shared_module") {
    const res = await writeSharedShotModule(
      input.workspace,
      input.projectId,
      artifact.moduleName,
      artifact.code,
      options,
    );
    return res.ok
      ? { applied: true, relativePath: res.relativePath }
      : {
          applied: false,
          applyError: res.diagnostics.join("; ") || "Could not apply shared shot module.",
        };
  }

  const shots =
    artifact.kind === "custom_shots_batch"
      ? artifact.shots
      : artifact.shotId
        ? [{ shotId: artifact.shotId, code: artifact.code }]
        : [];
  if (shots.length === 0) return { applied: false };
  const res = await writeCustomShotsBatch(
    input.workspace,
    input.projectId,
    shots.map(({ shotId, code }) => ({ shotId, tsxCode: code })),
    options,
  );
  if (!res.ok) {
    return {
      applied: false,
      applyError: res.diagnostics.join("; ") || "Could not apply custom shots.",
    };
  }
  const relativePaths = res.results.flatMap(({ relativePath }) =>
    relativePath ? [relativePath] : [],
  );
  return {
    applied: true,
    ...(shots.length === 1 ? { relativePath: relativePaths[0] } : {}),
    ...(artifact.kind === "custom_shots_batch" ? { relativePaths } : {}),
  };
}

async function completeVideoWorkerItem(
  input: VideoWorkerBatchInput,
  item: WorkerBatchItemResult<StagedVideoArtifact>,
  batchRunId: string,
): Promise<AppliedVideoArtifact> {
  let result: AppliedVideoArtifact = { applied: false };
  if (input.dryRun || !item.ok) return result;
  try {
    if (input.autoApply !== false && item.artifact) {
      result = await applyArtifact(input, item.artifact);
    }
    if (!result.applyError) {
      input.workspace.recordRoleProvenance?.(
        input.projectId,
        defaultBrainGatePort.evaluateRoleDispatchGate({
          role: "worker",
          roleInstance: input.roleInstance,
          action: "worker_batch",
          roleEnabled: true,
          readyExecutorIds: [item.executorId],
          usedPlatformRole: true,
          executorId: item.executorId,
          model: item.model,
          runId: batchRunId,
        }).provenance,
      );
    }
  } catch (error) {
    result.applyError = error instanceof Error ? error.message : String(error);
  }
  return result;
}

export async function dispatchVideoWorkerBatch(
  input: VideoWorkerBatchInput,
): Promise<VideoWorkerBatchResult> {
  const { workerPort, batchRequest, tasks } = prepareVideoWorkerBatch(input);
  const runId = platformShortId("batch");
  const outcome = await workerPort.runBatch({ ...batchRequest, runId });
  const results: VideoWorkerItemResult[] = [];
  for (const [idx, item] of outcome.results.entries()) {
    const {
      task,
      workerTask: { metadata },
    } = tasks[idx]!;
    const { applied, relativePath, relativePaths, applyError } = await completeVideoWorkerItem(
      input,
      item,
      runId,
    );
    const shotCount = metadata.shotIds.length;
    const shardAdvisory =
      input.roleInstance === "video_shot_coder" && shotCount > RECOMMENDED_MAX_SHOTS_PER_CODER_SHARD
        ? `Shard contains ${shotCount} shots (> ${RECOMMENDED_MAX_SHOTS_PER_CODER_SHARD} recommended); prefer 2–4 shots per video_shot_coder shard at effort='medium' to avoid timeouts.`
        : undefined;
    results.push({
      taskId: item.taskId,
      roleInstance: input.roleInstance,
      ...(metadata.shotId ? { shotId: metadata.shotId } : {}),
      ...(metadata.sharded ? { shotIds: metadata.shotIds } : {}),
      ...(shardAdvisory ? { shardAdvisory } : {}),
      ...(task.moduleName ? { moduleName: task.moduleName } : {}),
      ok: item.ok && !applyError,
      applied,
      ...(relativePath ? { relativePath } : {}),
      ...(relativePaths ? { relativePaths } : {}),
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

export function startVideoWorkerBatchAsync(
  input: VideoWorkerBatchInput & { jobManager?: PersistedWorkerJobManager; batchId?: string },
): Omit<WorkerAsyncBatchStartResult<StagedVideoArtifact>, "domain" | "slotRole"> & {
  roleInstance: VideoWorkerInstanceId;
} {
  if (input.dryRun) throw new Error("Use dispatchVideoWorkerBatch for a dry run.");
  const { workerPort, batchRequest, projectDir } = prepareVideoWorkerBatch(input);
  const batchId = input.batchId ?? platformShortId("wbatch");
  const started = workerPort.startBatchAsync<StagedVideoArtifact>({
    ...batchRequest,
    // Role groups under one batch ID can contain identical task IDs and indices.
    dataRoot: input.batchId
      ? path.join(input.dataRoot, "worker-batch-roles", input.roleInstance)
      : input.dataRoot,
    projectId: input.projectId,
    batchId,
    jobManager: input.jobManager ?? new PersistedWorkerJobManager(input.dataRoot),
    async onTaskComplete({ task, result, job }): Promise<Partial<WorkerJobRecord>> {
      if (job.status === "cancelled" || input.signal?.aborted) {
        result.ok = false;
        result.error ??= "Worker job was cancelled.";
        return { applied: false, error: result.error, status: "cancelled" };
      }
      const { applied, relativePath, relativePaths, applyError } = await completeVideoWorkerItem(
        input,
        result,
        job.batchId ?? batchId,
      );
      if (applyError) {
        result.ok = false;
        result.error = applyError;
      }
      const { shotId, shotIds, sharded } = task.metadata as unknown as VideoWorkerTaskMetadata;
      const firstPath = relativePath ?? relativePaths?.[0];
      return {
        applied,
        outputFilePath: firstPath ? path.join(projectDir, firstPath) : undefined,
        outputMeta: {
          ...(shotId ? { shotId } : {}),
          ...(sharded ? { shotIds } : {}),
          ...(relativePath ? { relativePath } : {}),
          ...(relativePaths ? { relativePaths } : {}),
          ...(result.validationIssues?.length ? { validationIssues: result.validationIssues } : {}),
        },
        error: result.error,
        status: applyError ? "failed" : undefined,
      };
    },
  });
  return {
    async: true,
    batchId: started.batchId,
    roleInstance: input.roleInstance,
    concurrency: started.concurrency,
    total: started.total,
    jobIds: started.jobIds,
    jobs: started.jobs,
    waitForCompletion: started.waitForCompletion,
  };
}
