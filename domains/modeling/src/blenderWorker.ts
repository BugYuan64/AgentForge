import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { WorkerAllocationSlot } from "../../../platform/contracts/expertSlots.js";
import type {
  RoleContextFileValue,
  WorkerBatchTaskInput,
} from "../../../platform/contracts/roles.js";
import { platformShortId } from "../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  normalizePlatformRelativePath,
  PlatformPathError,
  resolveContainedPlatformPath,
} from "../../../platform/core/paths.js";
import {
  buildSafeSpawnInvocation,
  defaultRoleExecutorRegistry,
  type RoleExecutorRegistry,
  sanitizeWorkerEnv,
  terminateProcessTree,
  type WorkerAuditSummary,
  type WorkerEffortLevel,
} from "../../../platform/executors/index.js";
import {
  assertExpertSlotEnabled,
  DefaultWorkerPoolRolePort,
  defaultWorkerPoolRolePort,
  loadPlatformRoleSlotConfig,
  type ResolvedWorkerAllocationSlot,
  resolveWorkerAllocationSet,
  withRenderLock,
} from "../../../platform/roles/index.js";
import {
  assembleWorkerBundle,
  refreshWorkspaceIndex,
} from "../../../platform/roles/shared/bundleAssembler.js";
import {
  collectSafeSkillSupportFiles,
  resolveSafeSkillSource,
  type StagedSkillRecord,
} from "../../../platform/skills/staging.js";
import "./roleProfiles.js";
import { type BlenderScriptVerifyReport, verifyBlenderScript } from "./blenderVerify.js";
import {
  buildModelingCatalogInventory,
  findModelingPreset,
  inspectModelingPresetReadiness,
  type ModelingPresetSource,
  resolveActiveBlenderRigsDirOrNull,
  resolveModelingPresetFile,
} from "./modelingPresets.js";
import { blenderModelingCommand, probeModelingTool } from "./providerRegistry.js";
import { formatBlenderExecutionGuidance, loadCompiledModelingSpec } from "./shared/promptBridge.js";

export interface BlenderSceneWorkerBundle {
  workerId: string;
  sceneId: string;
  workerDir: string;
  outputDir: string;
  scriptOutputPath: string;
  agentsMdPath: string;
  common3dPath: string;
  storyboardSnapshotPath?: string;
  stagedSkills: StagedSkillRecord[];
  skillPaths: string[];
  briefPath: string;
}

export interface BlenderSmokeResult {
  ok: boolean;
  renderedFrames: string[];
  renderLogs: string;
  verify: BlenderScriptVerifyReport;
}

export interface BlenderSceneWorkerResult {
  ok: boolean;
  mode: "dry_run" | "executed";
  sceneId: string;
  workerId: string;
  selectedExecutorId?: string;
  executorKind?: string;
  isolatedWorkDir: string;
  scriptPath?: string;
  deliveredFiles?: string[];
  partialOutputRecovered?: boolean;
  recoveredFiles?: string[];
  rejectedRecoveryFiles?: Array<{ file: string; reason: string }>;
  streamLogPaths?: string[];
  skillPaths: string[];
  profileName?: string;
  attempts: number;
  smoke?: BlenderSmokeResult;
  audit?: WorkerAuditSummary;
  error?: string;
}

const DEFAULT_COMMON_3D_PY = `"""Shared Blender 4.2+ / 5.3+ scene helpers staged read-only for modeling workers."""
import os
import sys

_HELPER_DIR = os.environ.get("AGENTFORGE_BLENDER_HELPER_DIR", "")
if _HELPER_DIR and _HELPER_DIR not in sys.path:
    sys.path.insert(0, _HELPER_DIR)

try:
    from blender_helper import (
        configure_cycles_device,
        configure_eevee_safe_defaults,
        setup_compositor_glare,
    )
except ImportError:
    configure_cycles_device = None
    configure_eevee_safe_defaults = None
    setup_compositor_glare = None
`;

const BLENDER_SKILL_SEARCH_ROOTS = [
  "domains/modeling/skills/domain",
  "domains/modeling/skills/styles",
  "host/skills",
];
const BLENDER_REQUIRED_SKILLS = ["role-worker-core", "3d-blender-modeling"];

const BLENDER_WORKER_AGENTS_MD = [
  "# Blender Scene Coder Worker Charter (Zero-MCP Sandbox)",
  "",
  "- Follow staged `skills/role-worker-core/SKILL.md` and `skills/3d-blender-modeling/SKILL.md`.",
  "- Read `TASK_BRIEF.md` and use `context/workspace-index.json` to find staged context and attachments. Write only under `output/`.",
  "- Read assigned files via `context/workspace-index.json` first, avoid unbounded recursive scans, and reserve time to write runnable output before timeout.",
  "- Deliver runnable `output/scene.py` or the assigned module filename under `output/`, with any sibling helper modules. The host runs smoke and final renders.",
  "- Zero-MCP mode: no external MCP servers, browsers, Git commands, or `MEMORY.md` reads.",
  '- Return concise JSON: `{"summary":"...","outputFile":"output/scene.py"}`.',
  "- Set `outputFile` to the entry script you delivered.",
].join("\n");

function stageBlenderSceneContext(
  contextDir: string,
  options: { common3dPath?: string; storyboardSnapshotPath?: string },
): { common3dPath: string; storyboardSnapshotPath?: string } {
  const sharedDir = path.join(contextDir, "shared");
  fs.mkdirSync(sharedDir, { recursive: true });
  const common3dPath = path.join(sharedDir, "common_3d.py");
  if (
    options.common3dPath &&
    fs.statSync(options.common3dPath, { throwIfNoEntry: false })?.isFile()
  ) {
    fs.copyFileSync(options.common3dPath, common3dPath);
  } else {
    fs.writeFileSync(common3dPath, DEFAULT_COMMON_3D_PY, "utf8");
  }
  if (
    options.storyboardSnapshotPath &&
    fs.statSync(options.storyboardSnapshotPath, { throwIfNoEntry: false })?.isFile()
  ) {
    const storyboardSnapshotPath = path.join(contextDir, "storyboard.snapshot.json");
    fs.copyFileSync(options.storyboardSnapshotPath, storyboardSnapshotPath);
    return { common3dPath, storyboardSnapshotPath };
  }
  return { common3dPath };
}

function safeId(value: string, fallback: string): string {
  const cleaned = value.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned.slice(0, 48) : fallback;
}

const catalogSources: Partial<
  Record<"pbr_set" | "hdri" | "reference_image" | "rig" | "model", ModelingPresetSource>
> = {
  pbr_set: "materials",
  hdri: "hdri",
  rig: "blender-rigs",
  model: "models",
};

function blenderAssetContext(
  repoRoot: string,
  compiled: ReturnType<typeof loadCompiledModelingSpec>,
  inventory = buildModelingCatalogInventory(repoRoot, { maxPerCategory: 16 }),
): Record<string, RoleContextFileValue> {
  const bindings = (compiled?.spec?.catalogBindings ?? [])
    .filter((binding) => binding.source === "catalog")
    .map((binding) => {
      const source = catalogSources[binding.kind];
      const base = { ...binding, uvScaleMeters: binding.application?.uvScaleMeters };
      if (!source) return { ...base, ready: false, reason: "No preset catalog for this kind" };
      try {
        const preset = findModelingPreset(repoRoot, source, binding.assetId);
        const readiness = inspectModelingPresetReadiness(repoRoot, source, preset);
        const channelPaths = Object.fromEntries(
          readiness.availableChannels.map((channel) => [
            channel,
            resolveModelingPresetFile(repoRoot, source, preset, preset.maps?.[channel]),
          ]),
        );
        return {
          ...base,
          ...readiness,
          id: binding.id,
          license: readiness.license ?? binding.license,
          channelPaths,
          uvScaleMeters: base.uvScaleMeters ?? preset.defaultUvScaleMeters,
        };
      } catch (error) {
        return {
          ...base,
          ready: false,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    });
  const files: Record<string, RoleContextFileValue> = {
    "asset-manifest.json": {
      kind: "inline",
      content: JSON.stringify({
        bindings,
        photographicHdris: inventory.hdri.filter(
          (item) => item.ready && item.origin === "photographic",
        ),
        scannedPbrMaterials: inventory.materials.filter(
          (item) => item.ready && item.origin === "download",
        ),
      }),
    },
  };
  if (
    compiled?.refinedSpecPath &&
    fs.statSync(compiled.refinedSpecPath, { throwIfNoEntry: false })?.isFile()
  ) {
    files["refined-spec.json"] = { kind: "copy", sourcePath: compiled.refinedSpecPath };
  }
  if (compiled?.path && fs.statSync(compiled.path, { throwIfNoEntry: false })?.isFile()) {
    files["compiled-spec.json"] = { kind: "copy", sourcePath: compiled.path };
  }
  return files;
}

export function prepareBlenderSceneWorkerBundle(options: {
  repoRoot: string;
  dataRoot: string;
  runId?: string;
  sceneId: string;
  brief: string;
  common3dPath?: string;
  storyboardSnapshotPath?: string;
  skills?: string[];
  styleSkills?: string[];
  autoMatchStyles?: boolean;
  attachments?: string[];
  compiledSpecPath?: string;
}): BlenderSceneWorkerBundle {
  const repoRoot = path.resolve(options.repoRoot);
  const dataRoot = path.resolve(options.dataRoot);
  const runId = safeId(options.runId ?? platformShortId("blendrun"), "blendrun");
  const sceneId = safeId(options.sceneId, "scene_01");
  const workerId = `${sceneId}-${platformShortId("w")}`;
  const workerDir = resolveContainedPlatformPath(dataRoot, `modeling-runs/${runId}/${workerId}`);
  const compiled = loadCompiledModelingSpec(options.compiledSpecPath);
  const compiledGuidance = formatBlenderExecutionGuidance(compiled);
  const bundle = assembleWorkerBundle({
    repoRoot,
    workerDir,
    agentsMd: BLENDER_WORKER_AGENTS_MD,
    taskBrief: [options.brief.trim(), compiledGuidance].filter(Boolean).join("\n\n"),
    briefFilename: "TASK_BRIEF.md",
    contextFiles: blenderAssetContext(repoRoot, compiled),
    attachments: options.attachments,
    role: "worker:blender_scene_coder",
    domain: "modeling",
    requiredSkills: BLENDER_REQUIRED_SKILLS,
    designatedSkills: options.skills,
    styleSkills: options.styleSkills,
    autoMatchStyles: options.autoMatchStyles ?? options.styleSkills === undefined,
    toolDriverIds: ["blender-3d"],
    skillSearchRoots: BLENDER_SKILL_SEARCH_ROOTS,
  });
  const { common3dPath, storyboardSnapshotPath } = stageBlenderSceneContext(
    bundle.contextDir,
    options,
  );
  refreshWorkspaceIndex(bundle.workerDir, { briefFile: "TASK_BRIEF.md" });

  // Preserve the detailed staging records exposed by the single-scene bundle.
  const stagedSkills = bundle.stagedSkillPaths.map((stagedSkillPath): StagedSkillRecord => {
    const stagedSkillDir = path.dirname(stagedSkillPath);
    const name = path.basename(stagedSkillDir);
    const relativeSkillFile = `skills/${name}/SKILL.md`;
    const sourceSkill = resolveSafeSkillSource({
      repoRoot,
      skillName: name,
      skillSearchRoots: BLENDER_SKILL_SEARCH_ROOTS,
    });
    return {
      name,
      relativeSkillFile,
      stagedSkillPath,
      sourceSkillPath: sourceSkill?.source ?? stagedSkillPath,
      stagedSupportFiles: collectSafeSkillSupportFiles(stagedSkillDir).map(
        (file) => `skills/${name}/${file}`,
      ),
    };
  });

  return {
    workerId,
    sceneId,
    workerDir: bundle.workerDir,
    outputDir: bundle.outputDir,
    scriptOutputPath: path.join(bundle.outputDir, "scene.py"),
    agentsMdPath: bundle.agentsMdPath,
    common3dPath,
    storyboardSnapshotPath,
    stagedSkills,
    skillPaths: bundle.stagedSkillPaths,
    briefPath: bundle.briefPath,
  };
}

const MAX_BLENDER_LOG_CHARS = 8 * 1024 * 1024;
const BLENDER_LOG_TRUNCATION_PREFIX = "[...output truncated...]\n";

function appendBoundedTail(current: string, chunk: string, maxChars: number): string {
  const output = current + chunk;
  if (output.length <= maxChars) return output;
  const tailLength = maxChars - BLENDER_LOG_TRUNCATION_PREFIX.length;
  return BLENDER_LOG_TRUNCATION_PREFIX + output.slice(-tailLength);
}

async function runBlenderHelperProcess(options: {
  repoRoot: string;
  args: string[];
  lockName: "preview_render" | "gpu_render";
  maxConcurrency?: number;
  label: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const blenderCmd = blenderModelingCommand();
  const resolvedExists =
    Boolean(blenderCmd.resolvedPath) &&
    fs.statSync(blenderCmd.resolvedPath, { throwIfNoEntry: false })?.isFile();
  if (!resolvedExists && !probeModelingTool("blender-3d", blenderCmd).available) {
    throw new Error("Tool unavailable: blender-3d");
  }
  const helperPath = resolveContainedPlatformPath(
    options.repoRoot,
    "domains/modeling/tools/blender_helper.py",
  );
  const rigsDir = resolveActiveBlenderRigsDirOrNull(options.repoRoot);
  const fullArgs = [
    "--background",
    "--factory-startup",
    "--disable-autoexec",
    "--python-exit-code",
    "1",
    "--python",
    helperPath,
    "--",
    ...options.args,
  ];
  return withRenderLock(
    {
      lockName: options.lockName,
      maxConcurrency: options.maxConcurrency ?? (options.lockName === "gpu_render" ? 1 : 2),
      repoRoot: options.repoRoot,
      label: options.label,
      signal: options.signal,
    },
    () =>
      new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve, reject) => {
        const invocation = buildSafeSpawnInvocation(blenderCmd.filename, [
          ...blenderCmd.args,
          ...fullArgs,
        ]);
        const child = spawn(invocation.command, invocation.args, {
          cwd: options.repoRoot,
          windowsHide: true,
          windowsVerbatimArguments: invocation.windowsVerbatimArguments,
          stdio: ["ignore", "pipe", "pipe"],
          env: sanitizeWorkerEnv({
            AGENTFORGE_BLENDER_HELPER_DIR: path.dirname(helperPath),
            ...(rigsDir ? { AGENTFORGE_BLENDER_RIGS_DIR: rigsDir } : {}),
          }),
        });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
          if (child.pid) terminateProcessTree(child.pid);
          reject(new Error(`Blender process timed out after ${options.timeoutMs ?? 300_000}ms`));
        }, options.timeoutMs ?? 300_000);
        const onAbort = () => {
          if (child.pid) terminateProcessTree(child.pid);
        };
        options.signal?.addEventListener("abort", onAbort, { once: true });
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          stdout = appendBoundedTail(stdout, chunk, MAX_BLENDER_LOG_CHARS);
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          stderr = appendBoundedTail(stderr, chunk, MAX_BLENDER_LOG_CHARS);
        });
        child.once("error", (err) => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          reject(err);
        });
        child.once("close", (code) => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          resolve({ stdout, stderr, exitCode: code ?? 1 });
        });
      }),
  );
}

function parseBlenderJsonPayload(stdout: string): Record<string, unknown> | undefined {
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const idx = line.indexOf("VIDEOCREATOR_BLENDER_JSON:");
    if (idx >= 0) {
      try {
        return JSON.parse(line.slice(idx + "VIDEOCREATOR_BLENDER_JSON:".length)) as Record<
          string,
          unknown
        >;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export async function smokeVerifyBlenderScene(options: {
  repoRoot: string;
  scriptPath: string;
  smokeOutDir: string;
  frames?: number[];
  width?: number;
  height?: number;
  samples?: number;
  engine?: "EEVEE" | "CYCLES";
  device?: "auto" | "gpu" | "cpu";
  runSmokeRender?: boolean;
  signal?: AbortSignal;
}): Promise<BlenderSmokeResult> {
  const staticCheck = verifyBlenderScript({
    scriptPath: options.scriptPath,
    repoRoot: options.repoRoot,
  });
  if (!staticCheck.ok || options.runSmokeRender === false) {
    return {
      ok: staticCheck.ok,
      renderedFrames: [],
      renderLogs: "",
      verify: staticCheck,
    };
  }

  fs.mkdirSync(options.smokeOutDir, { recursive: true });
  const framesArg = (options.frames?.length ? options.frames : [1]).join(",");
  const run = await runBlenderHelperProcess({
    repoRoot: options.repoRoot,
    lockName: "preview_render",
    maxConcurrency: 2,
    label: `blender-smoke:${path.basename(options.scriptPath)}`,
    args: [
      "run-script",
      "--script",
      path.resolve(options.scriptPath),
      "--out-dir",
      path.resolve(options.smokeOutDir),
      "--frames",
      framesArg,
      "--width",
      String(options.width ?? 640),
      "--height",
      String(options.height ?? 360),
      "--samples",
      String(options.samples ?? 8),
      ...(options.engine ? ["--engine", options.engine] : []),
      "--device",
      options.device ?? "auto",
    ],
    signal: options.signal,
  });

  const payload = parseBlenderJsonPayload(run.stdout);
  const renderedFrames = Array.isArray(payload?.renderedFiles)
    ? payload.renderedFiles.filter((f): f is string => typeof f === "string")
    : [];
  const combinedLogs = [run.stderr, run.stdout].filter(Boolean).join("\n");
  const verify = verifyBlenderScript({
    scriptPath: options.scriptPath,
    framePaths: renderedFrames,
    renderLogs: combinedLogs,
    repoRoot: options.repoRoot,
  });
  const ok = run.exitCode === 0 && renderedFrames.length > 0 && verify.ok;
  if (run.exitCode !== 0 && !verify.blockingIssues.some((msg) => msg.includes("exit"))) {
    verify.blockingIssues.push(`Blender smoke render exited with code ${run.exitCode}`);
    verify.ok = false;
  }
  return {
    ok,
    renderedFrames,
    renderLogs: combinedLogs.slice(-16_000),
    verify,
  };
}

export async function renderBlenderSceneFinal(options: {
  repoRoot: string;
  scriptPath: string;
  outDir: string;
  frames?: number[];
  width?: number;
  height?: number;
  samples?: number;
  engine?: "EEVEE" | "CYCLES";
  device?: "auto" | "gpu" | "cpu";
  signal?: AbortSignal;
}): Promise<{
  ok: boolean;
  renderedFrames: string[];
  blenderVersion?: string;
  engine?: string;
  logs: string;
  verify: BlenderScriptVerifyReport;
}> {
  fs.mkdirSync(options.outDir, { recursive: true });
  const args = [
    "run-script",
    "--script",
    path.resolve(options.scriptPath),
    "--out-dir",
    path.resolve(options.outDir),
    "--width",
    String(options.width ?? 1920),
    "--height",
    String(options.height ?? 1080),
    ...(options.samples ? ["--samples", String(options.samples)] : []),
    ...(options.engine ? ["--engine", options.engine] : []),
    "--device",
    options.device ?? "auto",
    ...(options.frames?.length ? ["--frames", options.frames.join(",")] : []),
  ];
  const run = await runBlenderHelperProcess({
    repoRoot: options.repoRoot,
    lockName: "gpu_render",
    maxConcurrency: 1,
    label: `blender-final:${path.basename(options.scriptPath)}`,
    timeoutMs: 900_000,
    args,
    signal: options.signal,
  });
  const payload = parseBlenderJsonPayload(run.stdout);
  const renderedFrames = Array.isArray(payload?.renderedFiles)
    ? payload.renderedFiles.filter((f): f is string => typeof f === "string")
    : [];
  const combinedLogs = [run.stderr, run.stdout].filter(Boolean).join("\n");
  const verify = verifyBlenderScript({
    scriptPath: options.scriptPath,
    framePaths: renderedFrames.slice(0, 5),
    renderLogs: combinedLogs,
    repoRoot: options.repoRoot,
  });
  return {
    ok: run.exitCode === 0 && renderedFrames.length > 0 && verify.ok,
    renderedFrames,
    blenderVersion:
      typeof payload?.blenderVersion === "string" ? payload.blenderVersion : undefined,
    engine: typeof payload?.engine === "string" ? payload.engine : undefined,
    logs: combinedLogs.slice(-16_000),
    verify,
  };
}

function hasBlenderSceneScript(scriptPath: string): boolean {
  return (
    fs.lstatSync(path.dirname(scriptPath), { throwIfNoEntry: false })?.isDirectory() === true &&
    fs.lstatSync(scriptPath, { throwIfNoEntry: false })?.isFile() === true
  );
}

function findRecoverableBlenderEntry(
  outputDir: string,
  sceneId: string,
  moduleId?: string,
): string | undefined {
  if (!fs.lstatSync(outputDir, { throwIfNoEntry: false })?.isDirectory()) return undefined;

  for (const id of ["scene", moduleId, sceneId]) {
    if (!id || id.startsWith(".") || /[:\\/]/.test(id)) continue;
    const candidate = path.join(outputDir, `${id}.py`);
    if (hasBlenderSceneScript(candidate)) return candidate;
  }

  const scripts = fs
    .readdirSync(outputDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith(".") && entry.name.endsWith(".py"));
  return scripts.length === 1 ? path.join(outputDir, scripts[0]!.name) : undefined;
}

const DELIVERABLE_COMPANION_EXTS = new Set([
  ".py",
  ".glb",
  ".gltf",
  ".blend",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".exr",
  ".hdr",
]);

function deliverBlenderSceneArtifacts(
  scriptPath: string,
  outputScriptPath: string,
  options?: { verifyPythonSiblings?: boolean; repoRoot?: string },
): {
  scriptPath: string;
  deliveredFiles: string[];
  rejectedFiles: Array<{ file: string; reason: string }>;
} {
  const finalScriptPath = path.resolve(outputScriptPath);
  const requestedDir = path.dirname(finalScriptPath);
  fs.mkdirSync(requestedDir, { recursive: true });
  const finalDir = fs.realpathSync(requestedDir);
  const sourceDir = fs.realpathSync(path.dirname(scriptPath));
  const finalName = path.basename(finalScriptPath);
  const finalTarget = resolveContainedPlatformPath(finalDir, finalName);
  const deliveredFiles: string[] = [];
  const rejectedFiles: Array<{ file: string; reason: string }> = [];

  // Deliver modular Python siblings, textures/, and exported 3D artifacts safely.
  if (sourceDir !== finalDir) {
    const walkAndCopy = (relDir: string, depth: number): void => {
      if (depth > 4) return;
      const absDir = relDir ? path.join(sourceDir, relDir) : sourceDir;
      for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || entry.name.startsWith(".") || entry.name === "__pycache__") {
          continue;
        }
        const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
        const source = path.join(sourceDir, relPath);
        const sourceStat = fs.lstatSync(source, { throwIfNoEntry: false });
        if (!sourceStat || sourceStat.isSymbolicLink()) continue;

        if (sourceStat.isDirectory()) {
          if (relDir === "" && entry.name.toLowerCase() === "logs") continue;
          walkAndCopy(relPath, depth + 1);
          continue;
        }
        if (!sourceStat.isFile() || sourceStat.nlink !== 1) continue;

        const ext = path.extname(entry.name).toLowerCase();
        if (!DELIVERABLE_COMPANION_EXTS.has(ext)) continue;
        if (
          relDir === "" &&
          (entry.name.toLowerCase() === "scene.py" ||
            entry.name.toLowerCase() === finalName.toLowerCase() ||
            (options?.verifyPythonSiblings && entry.name === path.basename(scriptPath)))
        ) {
          continue;
        }

        let destination: string;
        try {
          const normalized = normalizePlatformRelativePath(relPath);
          if (normalized !== relPath) continue;
          destination = resolveContainedPlatformPath(finalDir, normalized);
        } catch (error) {
          if (error instanceof PlatformPathError) continue;
          throw error;
        }
        const existing = fs.lstatSync(destination, { throwIfNoEntry: false });
        if (existing && !existing.isFile()) continue;
        if (options?.verifyPythonSiblings && ext === ".py") {
          const check = verifyBlenderScript({
            scriptPath: source,
            repoRoot: options.repoRoot,
            includeSiblings: false,
          });
          if (!check.ok) {
            rejectedFiles.push({
              file: relPath,
              reason: check.blockingIssues.join("; ") || "verification failed",
            });
            continue;
          }
        }
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        atomicWritePlatformFile(finalDir, destination, fs.readFileSync(source));
        deliveredFiles.push(destination);
      }
    };
    walkAndCopy("", 0);
  }

  atomicWritePlatformFile(finalDir, finalTarget, fs.readFileSync(scriptPath));
  deliveredFiles.unshift(finalTarget);
  return { scriptPath: finalScriptPath, deliveredFiles, rejectedFiles };
}

/**
 * Thin single-scene adapter over `dispatchBlenderSceneWorkers` (`WorkerPoolRolePort`),
 * preserving primary -> bounded fallback failover when `executorId` is not pinned.
 */
export async function dispatchBlenderSceneWorker(options: {
  repoRoot: string;
  dataRoot: string;
  runId?: string;
  sceneId: string;
  brief: string;
  outputScriptPath?: string;
  common3dPath?: string;
  storyboardSnapshotPath?: string;
  skills?: string[];
  styleSkills?: string[];
  autoMatchStyles?: boolean;
  attachments?: string[];
  compiledSpecPath?: string;
  executorId?: string;
  configPath?: string;
  executorRegistry?: RoleExecutorRegistry;
  model?: string;
  effort?: WorkerEffortLevel;
  timeoutSec?: number;
  smokeRender?: boolean;
  smokeFrames?: number[];
  maxSelfRepairs?: number;
  dryRun?: boolean;
  signal?: AbortSignal;
  onSpawn?: (pid: number | undefined) => void;
  onActivity?: () => void;
}): Promise<BlenderSceneWorkerResult> {
  const registry = options.executorRegistry ?? defaultRoleExecutorRegistry;
  const slot = loadPlatformRoleSlotConfig({
    repoRoot: options.repoRoot,
    role: "blender_scene_coder",
    configPath: options.configPath,
    executorOverride: options.executorId,
    skillsOverride: options.skills,
    timeoutSecOverride: options.timeoutSec,
    defaultPrimary: "codex-cli",
    defaultMaxConcurrency: 4,
    registry,
  });
  assertExpertSlotEnabled(slot, options.executorId);

  const fallbackIds = options.executorId
    ? []
    : [...new Set([slot.fallback, ...slot.availableExecutorIds])]
        .filter((id): id is string => Boolean(id && id !== slot.primary))
        .slice(0, 1);
  const candidateIds = [slot.primary, ...fallbackIds];
  const singleTask = {
    sceneId: options.sceneId,
    brief: options.brief,
    outputScriptPath: options.outputScriptPath,
    common3dPath: options.common3dPath,
    storyboardSnapshotPath: options.storyboardSnapshotPath,
    skills: options.skills,
    styleSkills: options.styleSkills,
    autoMatchStyles: options.autoMatchStyles,
    attachments: options.attachments,
    compiledSpecPath: options.compiledSpecPath,
    smokeFrames: options.smokeFrames,
  };

  let lastResult: BlenderSceneWorkerResult | undefined;
  const allLogs: string[] = [];
  for (let i = 0; i < candidateIds.length; i++) {
    const execId = candidateIds[i]!;
    if (i > 0) {
      const fbSlot = loadPlatformRoleSlotConfig({
        repoRoot: options.repoRoot,
        role: "blender_scene_coder",
        configPath: options.configPath,
        executorOverride: execId,
        defaultPrimary: "codex-cli",
        defaultMaxConcurrency: 4,
        registry,
      });
      if (!fbSlot.primaryEnabled) continue;
    }
    const batch = await dispatchBlenderSceneWorkers({
      repoRoot: options.repoRoot,
      dataRoot: options.dataRoot,
      runId: options.runId ? (i === 0 ? options.runId : `${options.runId}-fb${i}`) : undefined,
      tasks: [singleTask],
      compiledSpecPath: options.compiledSpecPath,
      executorId: execId,
      configPath: options.configPath,
      executorRegistry: registry,
      model: i === 0 ? options.model : undefined,
      effort: i === 0 ? options.effort : undefined,
      timeoutSec: options.timeoutSec ?? slot.timeoutSec,
      maxConcurrency: 1,
      smokeRender: options.smokeRender,
      maxSelfRepairs: options.maxSelfRepairs,
      dryRun: options.dryRun,
      signal: options.signal,
      onSpawn: options.onSpawn,
      onActivity: options.onActivity,
    });
    const item = batch.results[0];
    if (!item) continue;
    if (item.streamLogPaths?.length) allLogs.push(...item.streamLogPaths);
    lastResult = {
      ...item,
      ...(allLogs.length > 0 ? { streamLogPaths: [...allLogs] } : {}),
    };
    // Stop failover if succeeded, dryRun, or the worker actually produced a script that reached smoke verification.
    if (item.ok || options.dryRun || item.smoke !== undefined) {
      return lastResult;
    }
  }

  return (
    lastResult ?? {
      ok: false,
      mode: options.dryRun ? "dry_run" : "executed",
      sceneId: safeId(options.sceneId, "scene"),
      workerId: `${safeId(options.sceneId, "scene")}-1`,
      selectedExecutorId: slot.primary,
      executorKind: slot.primaryKind,
      isolatedWorkDir: options.dataRoot,
      skillPaths: [],
      attempts: 0,
      error: "No runnable blender_scene_coder executor available.",
    }
  );
}

export async function dispatchBlenderSceneWorkers(options: {
  repoRoot: string;
  dataRoot: string;
  runId?: string;
  tasks: Array<{
    sceneId: string;
    moduleId?: string;
    brief: string;
    outputScriptPath?: string;
    common3dPath?: string;
    storyboardSnapshotPath?: string;
    skills?: string[];
    styleSkills?: string[];
    autoMatchStyles?: boolean;
    attachments?: string[];
    compiledSpecPath?: string;
    smokeFrames?: number[];
  }>;
  allocationSet?: WorkerAllocationSlot[];
  attachments?: string[];
  compiledSpecPath?: string;
  executorId?: string;
  configPath?: string;
  executorRegistry?: RoleExecutorRegistry;
  model?: string;
  effort?: WorkerEffortLevel;
  timeoutSec?: number;
  maxConcurrency?: number;
  smokeRender?: boolean;
  maxSelfRepairs?: number;
  dryRun?: boolean;
  signal?: AbortSignal;
  onSpawn?: (pid: number | undefined) => void;
  onActivity?: () => void;
}): Promise<{
  runId: string;
  total: number;
  succeeded: number;
  failed: number;
  allocationSet?: Array<Pick<WorkerAllocationSlot, "slotIndex" | "adapterId" | "model" | "effort">>;
  results: BlenderSceneWorkerResult[];
}> {
  const runId = safeId(options.runId ?? platformShortId("blendbatch"), "blendbatch");
  const registry = options.executorRegistry ?? defaultRoleExecutorRegistry;
  const slotConfig = loadPlatformRoleSlotConfig({
    repoRoot: options.repoRoot,
    role: "blender_scene_coder",
    configPath: options.configPath,
    executorOverride: options.executorId,
    defaultPrimary: "codex-cli",
    defaultMaxConcurrency: 4,
    registry,
  });
  assertExpertSlotEnabled(slotConfig, options.executorId);

  let resolvedSlots: ResolvedWorkerAllocationSlot[] = [];
  let effectiveAllocationOverride: WorkerAllocationSlot[] | undefined = options.allocationSet;
  if (options.allocationSet?.length) {
    resolvedSlots = resolveWorkerAllocationSet({
      repoRoot: options.repoRoot,
      configPath: options.configPath,
      role: "blender_scene_coder",
      allocationOverride: options.allocationSet,
      maxConcurrencyOverride: options.maxConcurrency,
      registry,
    }).allocationSet;
  } else if (options.executorId) {
    const count = Math.max(1, Math.min(64, options.maxConcurrency ?? slotConfig.maxConcurrency));
    effectiveAllocationOverride = Array.from({ length: count }, (_, idx) => ({
      slotIndex: idx,
      adapterId: slotConfig.primary,
      candidateId: slotConfig.primaryCandidateId,
      model: options.model ?? slotConfig.effectiveModel ?? null,
      effort: (options.effort ??
        slotConfig.effectiveEffort ??
        null) as WorkerAllocationSlot["effort"],
    }));
    resolvedSlots = resolveWorkerAllocationSet({
      repoRoot: options.repoRoot,
      configPath: options.configPath,
      role: "blender_scene_coder",
      allocationOverride: effectiveAllocationOverride,
      maxConcurrencyOverride: count,
      registry,
    }).allocationSet;
  } else {
    try {
      const resolved = resolveWorkerAllocationSet({
        repoRoot: options.repoRoot,
        configPath: options.configPath,
        role: "blender_scene_coder",
        maxConcurrencyOverride: options.maxConcurrency,
        registry,
      });
      resolvedSlots = resolved.allocationSet;
      if (options.model || options.effort) {
        effectiveAllocationOverride = resolvedSlots.map((slot) => ({
          slotIndex: slot.slotIndex,
          adapterId: slot.adapterId,
          candidateId: slot.candidateId,
          model: options.model ?? slot.model ?? null,
          effort: (options.effort ?? slot.effort ?? null) as WorkerAllocationSlot["effort"],
        }));
      }
    } catch {
      const count = Math.max(1, Math.min(64, options.maxConcurrency ?? slotConfig.maxConcurrency));
      effectiveAllocationOverride = Array.from({ length: count }, (_, idx) => ({
        slotIndex: idx,
        adapterId: slotConfig.primary,
        candidateId: slotConfig.primaryCandidateId,
        model: options.model ?? slotConfig.effectiveModel ?? null,
        effort: (options.effort ??
          slotConfig.effectiveEffort ??
          null) as WorkerAllocationSlot["effort"],
      }));
      resolvedSlots = [];
    }
  }

  const limit = Math.max(
    1,
    Math.min(64, options.maxConcurrency ?? (resolvedSlots.length > 0 ? resolvedSlots.length : 4)),
  );
  const workerPort = options.executorRegistry
    ? new DefaultWorkerPoolRolePort({ executorRegistry: options.executorRegistry })
    : defaultWorkerPoolRolePort;

  const smokeByIndex = new Map<number, BlenderSmokeResult>();
  const deliveredByIndex = new Map<number, string[]>();
  const inventory = buildModelingCatalogInventory(options.repoRoot, { maxPerCategory: 16 });
  const batchTasks: WorkerBatchTaskInput[] = options.tasks.map((task, idx) => {
    const loadedCompiledSpec = loadCompiledModelingSpec(
      task.compiledSpecPath ?? options.compiledSpecPath,
    );
    const assemblyContract = loadedCompiledSpec?.spec?.assemblyContract;
    const moduleId =
      task.moduleId ??
      assemblyContract?.modules?.find((module) => module.moduleId === task.sceneId)?.moduleId;
    const compiledGuidance = formatBlenderExecutionGuidance(loadedCompiledSpec, { moduleId });
    const fullBrief = [task.brief.trim(), compiledGuidance].filter(Boolean).join("\n\n");
    return {
      id: safeId(task.sceneId, `scene_${idx + 1}`),
      briefFilename: "TASK_BRIEF.md",
      brief: fullBrief,
      agentsMd: BLENDER_WORKER_AGENTS_MD,
      contextFiles: {
        ...blenderAssetContext(options.repoRoot, loadedCompiledSpec, inventory),
        ...(assemblyContract && {
          "assembly-contract.json": {
            kind: "inline",
            content: JSON.stringify(assemblyContract, null, 2),
          },
        }),
      },
      attachments: [...new Set([...(options.attachments ?? []), ...(task.attachments ?? [])])],
      designatedSkills: task.skills?.length ? task.skills : slotConfig.skills,
      styleSkills: task.styleSkills,
      autoMatchStyles: task.autoMatchStyles,
      toolDriverIds: ["blender-3d"],
      skillSearchRoots: BLENDER_SKILL_SEARCH_ROOTS,
      timeoutSec: options.timeoutSec,
      metadata: {
        taskIndex: idx,
        sceneId: safeId(task.sceneId, `scene_${idx + 1}`),
        outputScriptPath: task.outputScriptPath,
        common3dPath: task.common3dPath,
        storyboardSnapshotPath: task.storyboardSnapshotPath,
        smokeFrames: task.smokeFrames,
      },
    };
  });

  type BlenderValidatedArtifact = {
    scriptPath: string;
    deliveredFiles: string[];
    smoke: BlenderSmokeResult;
  };
  const maxRepairs = options.dryRun ? 0 : Math.max(0, Math.min(1, options.maxSelfRepairs ?? 1));
  const outcome = await workerPort.runBatch<BlenderValidatedArtifact>({
    repoRoot: options.repoRoot,
    dataRoot: options.dataRoot,
    domain: "modeling",
    slotRole: "blender_scene_coder",
    runId,
    configPath: options.configPath,
    allocationOverride: effectiveAllocationOverride,
    maxConcurrencyOverride: limit,
    requireWorkersEnabled: false,
    maxRepairAttempts: maxRepairs,
    allowedWritePrefixes: ["output"],
    useCircuitBreaker: true,
    dryRun: options.dryRun,
    stageOnDryRun: true,
    cleanupWorkerDir: false,
    signal: options.signal,
    onSpawn: options.onSpawn,
    onActivity: options.onActivity,
    tasks: batchTasks,
    defaultSkills: BLENDER_REQUIRED_SKILLS,
    prepareTaskWorkspace({ task, contextDir }) {
      const { common3dPath, storyboardSnapshotPath } = task.metadata ?? {};
      stageBlenderSceneContext(contextDir, {
        common3dPath: typeof common3dPath === "string" ? common3dPath : undefined,
        storyboardSnapshotPath:
          typeof storyboardSnapshotPath === "string" ? storyboardSnapshotPath : undefined,
      });
    },
    validator: {
      async validate({ task, attempt, workerDir, outputDir }) {
        const scriptOutputPath = path.join(outputDir, "scene.py");
        if (!hasBlenderSceneScript(scriptOutputPath)) {
          return {
            ok: false,
            blockingIssues: ["Blender worker did not produce output/scene.py"],
            repairPromptHint:
              "REPAIR REQUIRED: output/scene.py was not created. Write the complete scene script strictly to `output/scene.py`.",
          };
        }
        const taskIndex = Number(task.metadata?.taskIndex ?? 0);
        const smokeFrames = Array.isArray(task.metadata?.smokeFrames)
          ? (task.metadata.smokeFrames as number[])
          : undefined;
        const smoke = await smokeVerifyBlenderScene({
          repoRoot: options.repoRoot,
          scriptPath: scriptOutputPath,
          smokeOutDir: path.join(workerDir, `smoke-round-${attempt}`),
          frames: smokeFrames,
          runSmokeRender: options.smokeRender !== false,
          signal: options.signal,
        });
        smokeByIndex.set(taskIndex, smoke);
        if (smoke.ok) {
          const outScript = task.metadata?.outputScriptPath;
          const delivered =
            typeof outScript === "string" && outScript
              ? deliverBlenderSceneArtifacts(scriptOutputPath, outScript)
              : { scriptPath: scriptOutputPath, deliveredFiles: [scriptOutputPath] };
          deliveredByIndex.set(taskIndex, delivered.deliveredFiles);
          return {
            ok: true,
            artifact: {
              scriptPath: delivered.scriptPath,
              deliveredFiles: delivered.deliveredFiles,
              smoke,
            },
            blockingIssues: [],
          };
        }
        return {
          ok: false,
          blockingIssues: smoke.verify.blockingIssues,
          repairPromptHint: "Fix output/scene.py and re-verify syntax.",
          repairAttachments: smoke.renderedFrames.slice(0, 1),
        };
      },
    },
  });

  const results: BlenderSceneWorkerResult[] = outcome.results.map((item, idx) => {
    const task = options.tasks[idx]!;
    const sceneId = safeId(task.sceneId, `scene_${idx + 1}`);
    const rawScriptPath = path.join(item.workerDir, "output", "scene.py");
    let recovered: ReturnType<typeof deliverBlenderSceneArtifacts> | undefined;
    if (!item.ok && task.outputScriptPath && item.workerDir) {
      try {
        const candidateEntry = findRecoverableBlenderEntry(
          path.join(item.workerDir, "output"),
          sceneId,
          task.moduleId,
        );
        if (
          candidateEntry &&
          verifyBlenderScript({
            scriptPath: candidateEntry,
            repoRoot: options.repoRoot,
            includeSiblings: false,
          }).ok
        ) {
          recovered = deliverBlenderSceneArtifacts(candidateEntry, task.outputScriptPath, {
            verifyPythonSiblings: true,
            repoRoot: options.repoRoot,
          });
        }
      } catch {
        // Recovery is best-effort and must preserve the original batch failure.
      }
    }
    const scriptPath = recovered?.scriptPath ?? item.artifact?.scriptPath ?? rawScriptPath;
    const deliveredFiles =
      recovered?.deliveredFiles ?? item.artifact?.deliveredFiles ?? deliveredByIndex.get(idx);
    const smoke = item.artifact?.smoke ?? smokeByIndex.get(idx);
    return {
      ok: item.ok,
      mode: item.mode,
      sceneId,
      workerId: `${sceneId}-${idx + 1}`,
      selectedExecutorId: item.executorId,
      executorKind: item.executorKind,
      isolatedWorkDir: item.workerDir,
      scriptPath,
      ...(deliveredFiles?.length ? { deliveredFiles } : {}),
      ...(recovered
        ? { partialOutputRecovered: true, recoveredFiles: recovered.deliveredFiles }
        : {}),
      ...(recovered?.rejectedFiles.length
        ? { rejectedRecoveryFiles: recovered.rejectedFiles }
        : {}),
      ...(item.streamLogPaths?.length ? { streamLogPaths: item.streamLogPaths } : {}),
      skillPaths: item.stagedSkillPaths,
      attempts: item.attempts,
      ...(smoke ? { smoke } : {}),
      ...(item.audit ? { audit: item.audit } : {}),
      ...(item.error ? { error: item.error } : {}),
    };
  });

  return {
    runId,
    total: outcome.total,
    succeeded: outcome.succeeded,
    failed: outcome.failed,
    ...(resolvedSlots.length > 0
      ? {
          allocationSet: resolvedSlots.map((s) => ({
            slotIndex: s.slotIndex,
            adapterId: s.adapterId,
            model: s.model ?? null,
            effort: (s.effort as WorkerAllocationSlot["effort"]) ?? null,
          })),
        }
      : {}),
    results,
  };
}
