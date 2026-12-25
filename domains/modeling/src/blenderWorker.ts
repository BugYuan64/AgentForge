import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { WorkerAllocationSlot } from "../../../platform/contracts/expertSlots.js";
import type { WorkerBatchTaskInput } from "../../../platform/contracts/roles.js";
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
  runRoleExecutor,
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
import { assembleWorkerBundle } from "../../../platform/roles/shared/bundleAssembler.js";
import {
  collectSafeSkillSupportFiles,
  resolveSafeSkillSource,
  type StagedSkillRecord,
} from "../../../platform/skills/staging.js";
import "./roleProfiles.js";
import { type BlenderScriptVerifyReport, verifyBlenderScript } from "./blenderVerify.js";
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
  "- Read `BRIEF.md` and the staged context and attachments. Write only under `output/`.",
  "- Deliver runnable `output/scene.py` and any sibling helper modules under `output/*.py`. The host runs smoke and final renders.",
  "- Zero-MCP mode: no external MCP servers, browsers, Git commands, or `MEMORY.md` reads.",
  '- Return concise JSON: `{"summary":"...","outputFile":"output/scene.py"}`.',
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
  const compiledGuidance = formatBlenderExecutionGuidance(
    loadCompiledModelingSpec(options.compiledSpecPath),
  );
  const bundle = assembleWorkerBundle({
    repoRoot,
    workerDir,
    agentsMd: BLENDER_WORKER_AGENTS_MD,
    taskBrief: [options.brief.trim(), compiledGuidance].filter(Boolean).join("\n\n"),
    briefFilename: "BRIEF.md",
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

function deliverBlenderSceneScript(scriptPath: string, outputScriptPath: string): string {
  const finalScriptPath = path.resolve(outputScriptPath);
  const requestedDir = path.dirname(finalScriptPath);
  fs.mkdirSync(requestedDir, { recursive: true });
  const finalDir = fs.realpathSync(requestedDir);
  const sourceDir = fs.realpathSync(path.dirname(scriptPath));
  const finalName = path.basename(finalScriptPath);
  const finalTarget = resolveContainedPlatformPath(finalDir, finalName);

  // Keep generated imports beside the entrypoint when the caller relocates it.
  if (sourceDir !== finalDir) {
    for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".py")) continue;
      const moduleName = entry.name.toLowerCase();
      if (moduleName === "scene.py" || moduleName === finalName.toLowerCase()) continue;
      const source = path.join(sourceDir, entry.name);
      const sourceStat = fs.lstatSync(source, { throwIfNoEntry: false });
      if (!sourceStat?.isFile() || sourceStat.nlink !== 1) continue;

      let destination: string;
      try {
        if (normalizePlatformRelativePath(entry.name) !== entry.name) continue;
        destination = resolveContainedPlatformPath(finalDir, entry.name);
      } catch (error) {
        if (error instanceof PlatformPathError) continue;
        throw error;
      }
      const existing = fs.lstatSync(destination, { throwIfNoEntry: false });
      if (existing && !existing.isFile()) continue;
      atomicWritePlatformFile(finalDir, destination, fs.readFileSync(source));
    }
  }

  atomicWritePlatformFile(finalDir, finalTarget, fs.readFileSync(scriptPath));
  return finalScriptPath;
}

async function runSingleBlenderWorkerPass(options: {
  registry: RoleExecutorRegistry;
  executorId: string;
  kind: string;
  binary?: string;
  extraArgs?: string[];
  passEnv?: string[];
  apiBaseUrl?: string;
  apiKeyEnv?: string;
  bundle: BlenderSceneWorkerBundle;
  prompt: string;
  model?: string;
  effort?: string;
  attachments?: string[];
  timeoutSec?: number;
  signal?: AbortSignal;
}): Promise<{
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  profileName?: string;
  audit: WorkerAuditSummary;
  error?: string;
}> {
  const lastMsgPath = path.join(options.bundle.outputDir, "last-message.txt");
  const run = await runRoleExecutor({
    registry: options.registry,
    request: {
      executorId: options.executorId,
      def: {
        id: options.executorId,
        kind: options.kind,
        binary: options.binary,
        model: options.model,
        effort: options.effort,
        extraArgs: options.extraArgs,
        passEnv: options.passEnv,
        apiBaseUrl: options.apiBaseUrl,
        apiKeyEnv: options.apiKeyEnv,
      },
      workDir: options.bundle.workerDir,
      prompt: options.prompt,
      sandbox: "workspace-write",
      model: options.model,
      effort: options.effort,
      attachments: options.attachments,
      outputLastMessagePath: lastMsgPath,
      allowedMcps: [],
    },
    timeoutSec: options.timeoutSec ?? 300,
    allowedWritePrefixes: ["output"],
    signal: options.signal,
    useCircuitBreaker: true,
  });
  return {
    ok: run.ok,
    exitCode: run.exitCode ?? 1,
    stdout: run.stdout,
    stderr: run.stderr,
    profileName: run.profileName,
    audit: run.audit,
    error: run.error,
  };
}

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

  const bundle = prepareBlenderSceneWorkerBundle({
    repoRoot: options.repoRoot,
    dataRoot: options.dataRoot,
    runId: options.runId,
    sceneId: options.sceneId,
    brief: options.brief,
    common3dPath: options.common3dPath,
    storyboardSnapshotPath: options.storyboardSnapshotPath,
    skills: options.skills ?? (slot.skills.length > 0 ? slot.skills : undefined),
    styleSkills: options.styleSkills,
    autoMatchStyles: options.autoMatchStyles,
    attachments: options.attachments,
    compiledSpecPath: options.compiledSpecPath,
  });

  if (options.dryRun) {
    return {
      ok: true,
      mode: "dry_run",
      sceneId: bundle.sceneId,
      workerId: bundle.workerId,
      selectedExecutorId: slot.primary,
      executorKind: slot.primaryKind,
      isolatedWorkDir: bundle.workerDir,
      scriptPath: bundle.scriptOutputPath,
      skillPaths: bundle.skillPaths,
      attempts: 0,
    };
  }

  const maxRepairs = Math.max(0, Math.min(1, options.maxSelfRepairs ?? 1));
  let attempts = 0;
  let lastAudit: WorkerAuditSummary | undefined;
  let lastProfile: string | undefined;
  let lastSmoke: BlenderSmokeResult | undefined;
  let repairContext = "";
  let extraAttachments: string[] = [];

  let activeExecutorId = slot.primary;
  let activeExecutorKind = slot.primaryKind;
  let activeBinary = slot.primaryBinary;
  let activeExtraArgs = slot.primaryExtraArgs;
  let activePassEnv = slot.primaryPassEnv;
  let activeApiBaseUrl = slot.primaryApiBaseUrl;
  let activeApiKeyEnv = slot.primaryApiKeyEnv;
  let activeModel = options.model ?? slot.effectiveModel;
  let activeEffort = options.effort ?? slot.effectiveEffort;
  const fallbackIds = options.executorId
    ? []
    : [...new Set([slot.fallback, ...slot.availableExecutorIds])].filter((id): id is string =>
        Boolean(id && id !== slot.primary),
      );
  let fallbackCursor = 0;

  for (let round = 0; round <= maxRepairs; round++) {
    attempts++;
    const prompt = [
      "Read AGENTS.md, designated files under skills/, context/shared/common_3d.py, and BRIEF.md.",
      "Author the complete Blender 5.3+ Python scene script at `output/scene.py`.",
      repairContext,
    ]
      .filter(Boolean)
      .join("\n\n");

    let pass = await runSingleBlenderWorkerPass({
      registry,
      executorId: activeExecutorId,
      kind: activeExecutorKind,
      binary: activeBinary,
      extraArgs: activeExtraArgs,
      passEnv: activePassEnv,
      apiBaseUrl: activeApiBaseUrl,
      apiKeyEnv: activeApiKeyEnv,
      bundle,
      prompt,
      model: activeModel,
      effort: activeEffort,
      attachments: [...(options.attachments ?? []), ...extraAttachments],
      timeoutSec: options.timeoutSec ?? slot.timeoutSec,
      signal: options.signal,
    });
    while (!pass.ok && fallbackCursor < fallbackIds.length) {
      const nextId = fallbackIds[fallbackCursor++]!;
      const fbSlot = loadPlatformRoleSlotConfig({
        repoRoot: options.repoRoot,
        role: "blender_scene_coder",
        configPath: options.configPath,
        executorOverride: nextId,
        defaultPrimary: "codex-cli",
        defaultMaxConcurrency: 4,
        registry,
      });
      if (!fbSlot.primaryEnabled) continue;
      activeExecutorId = nextId;
      activeExecutorKind = fbSlot.primaryKind;
      activeBinary = fbSlot.primaryBinary;
      activeExtraArgs = fbSlot.primaryExtraArgs;
      activePassEnv = fbSlot.primaryPassEnv;
      activeApiBaseUrl = fbSlot.primaryApiBaseUrl;
      activeApiKeyEnv = fbSlot.primaryApiKeyEnv;
      activeModel = options.model ?? fbSlot.effectiveModel;
      activeEffort = options.effort ?? fbSlot.effectiveEffort;
      pass = await runSingleBlenderWorkerPass({
        registry,
        executorId: activeExecutorId,
        kind: activeExecutorKind,
        binary: activeBinary,
        extraArgs: activeExtraArgs,
        passEnv: activePassEnv,
        apiBaseUrl: activeApiBaseUrl,
        apiKeyEnv: activeApiKeyEnv,
        bundle,
        prompt,
        model: activeModel,
        effort: activeEffort,
        attachments: [...(options.attachments ?? []), ...extraAttachments],
        timeoutSec: options.timeoutSec ?? slot.timeoutSec,
        signal: options.signal,
      });
    }
    lastAudit = pass.audit;
    lastProfile = pass.profileName;

    if (!hasBlenderSceneScript(bundle.scriptOutputPath)) {
      if (round < maxRepairs) {
        repairContext =
          "REPAIR REQUIRED: output/scene.py was not created. Write the complete scene script strictly to `output/scene.py`.";
        continue;
      }
      return {
        ok: false,
        mode: "executed",
        sceneId: bundle.sceneId,
        workerId: bundle.workerId,
        selectedExecutorId: activeExecutorId,
        executorKind: activeExecutorKind,
        isolatedWorkDir: bundle.workerDir,
        skillPaths: bundle.skillPaths,
        profileName: lastProfile,
        attempts,
        audit: lastAudit,
        error: pass.error || "Blender worker did not produce output/scene.py",
      };
    }

    lastSmoke = await smokeVerifyBlenderScene({
      repoRoot: options.repoRoot,
      scriptPath: bundle.scriptOutputPath,
      smokeOutDir: path.join(bundle.workerDir, `smoke-round-${round + 1}`),
      frames: options.smokeFrames,
      runSmokeRender: options.smokeRender !== false,
      signal: options.signal,
    });
    if (lastSmoke.ok) {
      const finalScriptPath = options.outputScriptPath
        ? deliverBlenderSceneScript(bundle.scriptOutputPath, options.outputScriptPath)
        : bundle.scriptOutputPath;
      return {
        ok: true,
        mode: "executed",
        sceneId: bundle.sceneId,
        workerId: bundle.workerId,
        selectedExecutorId: activeExecutorId,
        executorKind: activeExecutorKind,
        isolatedWorkDir: bundle.workerDir,
        scriptPath: finalScriptPath,
        skillPaths: bundle.skillPaths,
        profileName: lastProfile,
        attempts,
        smoke: lastSmoke,
        audit: lastAudit,
      };
    }

    if (round < maxRepairs) {
      repairContext = [
        "HOST SMOKE CHECK FAILED — BOUNDED SELF-REPAIR (1/1):",
        ...lastSmoke.verify.blockingIssues.map((issue) => `- ${issue}`),
        "Fix output/scene.py and re-verify syntax.",
      ].join("\n");
      extraAttachments = lastSmoke.renderedFrames.slice(0, 1);
    }
  }

  return {
    ok: false,
    mode: "executed",
    sceneId: bundle.sceneId,
    workerId: bundle.workerId,
    selectedExecutorId: activeExecutorId,
    executorKind: activeExecutorKind,
    isolatedWorkDir: bundle.workerDir,
    scriptPath: bundle.scriptOutputPath,
    skillPaths: bundle.skillPaths,
    profileName: lastProfile,
    attempts,
    smoke: lastSmoke,
    audit: lastAudit,
    error: lastSmoke?.verify.blockingIssues.join("; ") || "Blender scene smoke verification failed",
  };
}

export async function dispatchBlenderSceneWorkers(options: {
  repoRoot: string;
  dataRoot: string;
  runId?: string;
  tasks: Array<{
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
    smokeFrames?: number[];
  }>;
  allocationSet?: WorkerAllocationSlot[];
  compiledSpecPath?: string;
  executorId?: string;
  configPath?: string;
  executorRegistry?: RoleExecutorRegistry;
  model?: string;
  effort?: WorkerEffortLevel;
  maxConcurrency?: number;
  smokeRender?: boolean;
  dryRun?: boolean;
  signal?: AbortSignal;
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
    const count = Math.max(1, Math.min(8, options.maxConcurrency ?? slotConfig.maxConcurrency));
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
      const count = Math.max(1, Math.min(8, options.maxConcurrency ?? slotConfig.maxConcurrency));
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
    Math.min(8, options.maxConcurrency ?? (resolvedSlots.length > 0 ? resolvedSlots.length : 4)),
  );
  const workerPort = options.executorRegistry
    ? new DefaultWorkerPoolRolePort({ executorRegistry: options.executorRegistry })
    : defaultWorkerPoolRolePort;

  const smokeByIndex = new Map<number, BlenderSmokeResult>();
  const batchTasks: WorkerBatchTaskInput[] = options.tasks.map((task, idx) => {
    const compiledGuidance = formatBlenderExecutionGuidance(
      loadCompiledModelingSpec(task.compiledSpecPath ?? options.compiledSpecPath),
    );
    const fullBrief = [task.brief.trim(), compiledGuidance].filter(Boolean).join("\n\n");
    return {
      id: safeId(task.sceneId, `scene_${idx + 1}`),
      briefFilename: "BRIEF.md",
      brief: fullBrief,
      agentsMd: BLENDER_WORKER_AGENTS_MD,
      attachments: task.attachments,
      designatedSkills: task.skills?.length ? task.skills : slotConfig.skills,
      styleSkills: task.styleSkills,
      autoMatchStyles: task.autoMatchStyles,
      toolDriverIds: ["blender-3d"],
      skillSearchRoots: BLENDER_SKILL_SEARCH_ROOTS,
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
    smoke: BlenderSmokeResult;
  };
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
    maxRepairAttempts: options.dryRun ? 0 : 1,
    allowedWritePrefixes: ["output"],
    useCircuitBreaker: true,
    dryRun: options.dryRun,
    stageOnDryRun: true,
    signal: options.signal,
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
          const finalScriptPath =
            typeof outScript === "string" && outScript
              ? deliverBlenderSceneScript(scriptOutputPath, outScript)
              : scriptOutputPath;
          return {
            ok: true,
            artifact: { scriptPath: finalScriptPath, smoke },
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
    const sceneId = safeId(options.tasks[idx]!.sceneId, `scene_${idx + 1}`);
    const scriptPath = item.artifact?.scriptPath ?? path.join(item.workerDir, "output", "scene.py");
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
